import * as THREE from 'three/webgpu';
import { pass, renderOutput } from 'three/tsl';
import { lensBlur } from 'three-cinematic-dof';
import { LensQuality } from 'three-cinematic-dof/quality';
import { buildScene } from './scene.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';

import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Inspector } from 'three/addons/inspector/Inspector.js';

let camera, scene, renderer, controls;
let renderPipeline, scenePass, blurPass;
let lastTime, focusStops, pullPhase = 0, orbitPhase = 0;
// The Inspector owns document listeners and live controls for the page lifetime.
const consoleHandler = THREE.getConsoleFunction();
const inspector = new Inspector();
let qualityControl, listeners;
let starting = false, lost = false;
const narrow = window.matchMedia( '(max-width: 700px)' );
const quality = new LensQuality();
const motion = ! window.matchMedia( '(prefers-reduced-motion: reduce)' ).matches;

const overlay = document.getElementById( 'status' );

const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
const down = new THREE.Vector2();
const offset = new THREE.Vector3();
const direction = new THREE.Vector3();

const params = {
	enabled: true,
	focalLength: 61,
	quality: 'auto',
	fStop: 1.53,
	curvature: 0.15,
	squeeze: 1,
	aperture: 'blades',
	blades: 6,
	rotation: 0,
	focus: 7.06,
	focusPull: motion,
	orbit: motion
};

function updateAperture() {

	blurPass.bladeCount = params.aperture === 'round' ? 0 : params.blades;

}

function buildPanel() {

	const gui = renderer.inspector.createParameters( 'Settings' );
	gui.add( params, 'enabled' ).onChange( updateOutput );
	gui.add( params, 'focusPull' ).name( 'focus pull' ).listen();
	gui.add( params, 'orbit' ).name( 'slow orbit' ).listen();

	const focus = gui.add( params, 'focus', 0.1, 30, 0.001 ).name( 'focus distance' ).listen();
	focus.domElement.addEventListener( 'pointerdown', stopMotion, true );
	focus.domElement.addEventListener( 'keydown', stopMotion, true );
	gui.add( params, 'fStop', 1, 16, 0.01 ).name( 'f-stop' ).onChange( value => blurPass.fStop.value = value );
	gui.add( params, 'focalLength', 24, 135, 0.01 ).name( 'lens (mm)' ).onChange( value => camera.setFocalLength( value ) );

	gui.add( params, 'aperture', [ 'blades', 'round' ] ).onChange( updateAperture );
	gui.add( params, 'blades', 3, 9, 1 ).onChange( updateAperture );
	gui.add( params, 'curvature', 0, 1, 0.01 ).name( 'roundness' ).onChange( value => blurPass.bladeCurvature = value );
	gui.add( params, 'rotation', - 180, 180, 1 ).name( 'rotation (°)' ).onChange( value => blurPass.bladeRotation = THREE.MathUtils.degToRad( value ) );
	gui.add( params, 'squeeze', 1, 2, 0.01 ).name( 'squeeze' ).onChange( value => blurPass.anamorphicSqueeze.value = value );
	qualityControl = gui.add( params, 'quality', [ 'auto', 'low', 'medium', 'high' ] ).onChange( resetQuality );
	if ( narrow.matches ) gui.close();
	narrow.addEventListener( 'change', () => { if ( narrow.matches ) gui.close(); } );
	resetQuality();

}

start();

function deviceLost( owner ) {

	if ( owner !== renderer || lost ) return;
	lost = true;
	if ( ! starting ) start();

}

// The scene includes GPU-generated environment maps. Rebuild those too,
// using the original scene orientation before restoring the viewer's pose.
async function release() {

	if ( ! renderer ) return;
	const previous = renderer;
	renderer = null;
	listeners.abort();
	previous.setAnimationLoop( null );
	previous.domElement.remove();
	controls?.dispose();
	controls = null;
	blurPass?.dispose();
	scenePass?.dispose();
	renderPipeline?.dispose();
	blurPass = scenePass = renderPipeline = null;
	scene.environment?.dispose();
	scene.clear();
	try {

		await previous.dispose();

	} catch ( error ) {

		// Outstanding GPU queries can be rejected when the device disappears.
		console.warn( 'Renderer cleanup failed.', error );

	}

	// r187 keeps the frame history and wraps the logging callback on attach.
	// Drop references to the retired scene before reconnecting the inspector.
	inspector.frames.length = 0;
	inspector.framesLib = {};
	inspector.lastFrame = null;
	THREE.setConsoleFunction( consoleHandler );

}

async function start() {

	if ( starting ) return;
	starting = true;
	const saved = controls && { eye: camera.position.clone(), target: controls.target.clone() };

	if ( saved ) {

		overlay.textContent = 'Restoring graphics…';
		document.body.appendChild( overlay );

	}

	try {

		for ( const fallback of [ false, true ] ) {

			await release();
			lost = false;
			try {

				await init( saved, fallback );
				if ( lost ) throw new Error( 'Device lost during startup.' );
				renderer.domElement.style.visibility = 'visible';
				syncVisibility();
				overlay.remove();
				return;

			} catch ( error ) {

				if ( fallback ) throw error;
				console.warn( 'Retrying with WebGL 2.', error );

			}

		}

	} catch ( error ) {

		overlay.textContent = 'Could not render the scene. Check graphics support and reload.';
		console.error( error );
		await release();

	} finally {

		starting = false;

	}

}

// Read the first actual scene frame before removing the status message.
// A clear-color probe alone cannot detect broken passes after device loss.
function hasPicture( canvas ) {

	const context = document.createElement( 'canvas' ).getContext( '2d' );
	context.drawImage( canvas, 0, 0, 16, 16 );
	const pixels = context.getImageData( 0, 0, 16, 16 ).data;
	return pixels.some( ( value, i ) => i % 4 !== 3 && Math.abs( value - pixels[ i % 4 ] ) > 8 );

}

// Some remote desktops can render to GPU textures but present an empty canvas.
// Check a known pixel once before attaching the inspector or building the scene.
async function createRenderer( forceWebGL ) {

	const candidate = new THREE.WebGPURenderer( { forceWebGL } );
	await candidate.init();
	if ( ! candidate.backend.isWebGPUBackend ) return candidate;

	candidate.setSize( 4, 4, false );
	candidate.setClearColor( 0xff0000, 1 );
	candidate.clear();
	const context = document.createElement( 'canvas' ).getContext( '2d', { willReadFrequently: true } );
	context.drawImage( candidate.domElement, 0, 0 );
	const red = context.getImageData( 0, 0, 1, 1 ).data[ 0 ];
	candidate.setClearColor( 0, 0 );
	if ( red > 128 ) return candidate;

	await candidate.dispose();
	throw new Error( 'WebGPU canvas presentation check failed.' );

}

async function init( saved, fallback ) {

	camera = new THREE.PerspectiveCamera( 30, 1, 0.1, 100 );
	camera.position.set( - 3.6, 0.9, 6.45 );

	scene = new THREE.Scene();

	listeners = new AbortController();
	const owner = await createRenderer( fallback );
	renderer = owner;
	owner.onDeviceLost = () => deviceLost( owner );
	// Three ignores explicit destroy(), which can also end a shared device.
	if ( owner.backend.isWebGPUBackend ) owner.backend.device.lost.then( () => deviceLost( owner ) );
	onWindowResize();
	renderer.toneMapping = THREE.NeutralToneMapping;
	renderer.inspector = inspector;
	renderer.domElement.dataset.backend = renderer.backend.isWebGPUBackend ? 'WebGPU' : 'WebGL2';
	renderer.domElement.style.visibility = 'hidden';
	document.body.appendChild( renderer.domElement );

	// post processing

	// The blur needs one depth per pixel, so the scene is rendered without multisampling
	// and the edges are smoothed after the blur and the tone mapping.

	renderPipeline = new THREE.RenderPipeline( renderer );
	renderPipeline.outputColorTransform = false;

	scenePass = pass( scene, camera, { samples: 0 } );

	blurPass = lensBlur( scenePass.getTextureNode(), scenePass.getViewZNode(), camera, { halfResolution: true, kernelRadius: 5 } );
	blurPass.focusDistance.value = params.focus;
	blurPass.fStop.value = params.fStop;
	// Reserve portrait and landscape bands to avoid recompiling on orientation changes.
	blurPass.layoutHeight = Math.max( 2160, quality.layoutHeight );
	updateAperture();
	blurPass.bladeCurvature = params.curvature;
	blurPass.anamorphicSqueeze.value = params.squeeze;
	blurPass.bladeRotation = THREE.MathUtils.degToRad( params.rotation );
	blurPass.worldScale = 0.15;

	updateOutput();

	// controls

	controls = new OrbitControls( camera, renderer.domElement );
	controls.target.set( 0.32, 0, 0.2 );
	controls.minDistance = 1.5;
	controls.maxDistance = 12;
	controls.enableDamping = true;
	controls.addEventListener( 'start', stopMotion );

	renderer.domElement.addEventListener( 'pointerdown', ( event ) => down.set( event.clientX, event.clientY ), { signal: listeners.signal } );
	renderer.domElement.addEventListener( 'pointerup', onPointerUp, { signal: listeners.signal } );
	window.addEventListener( 'resize', onWindowResize, { signal: listeners.signal } );

	focusStops = buildScene( scene, renderer, controls.target, camera.position );

	if ( ! qualityControl ) buildPanel();

	// Probe from the original pose. A user can legitimately pan onto a uniform background.
	controls.update();
	// The first render can still be a clear frame while passes initialize.
	for ( let frame = 0; frame < 4; frame ++ ) {

		await new Promise( requestAnimationFrame );
		if ( lost ) throw new Error( 'Device lost during startup.' );
		renderPipeline.render();
		if ( hasPicture( renderer.domElement ) ) break;
		if ( frame === 3 ) throw new Error( 'No visible scene frame.' );

	}

	if ( saved ) {

		camera.position.copy( saved.eye );
		controls.target.copy( saved.target );
		controls.update();
		renderPipeline.render();

	}

	document.addEventListener( 'visibilitychange', syncVisibility, { signal: listeners.signal } );

}

function syncVisibility() {

	resetTiming();
	renderer.setAnimationLoop( document.hidden ? null : animate );

}

function updateOutput() {

	applyQuality();
	resetTiming();
	renderPipeline.outputNode = fxaa( renderOutput( params.enabled ? blurPass : scenePass ) );
	renderPipeline.needsUpdate = true;

}

function onPointerUp( event ) {

	// a click (not a drag) focuses on what is under the pointer

	if ( down.distanceTo( pointer.set( event.clientX, event.clientY ) ) > 4 ) return;

	pointer.set( ( event.clientX / window.innerWidth ) * 2 - 1, - ( event.clientY / window.innerHeight ) * 2 + 1 );
	raycaster.setFromCamera( pointer, camera );

	const hit = raycaster.intersectObjects( scene.children, true )[ 0 ];

	if ( hit === undefined ) return;

	// the focus distance is measured along the view direction

	params.focus = THREE.MathUtils.clamp( offset.subVectors( hit.point, camera.position ).dot( camera.getWorldDirection( direction ) ), 0.1, 30 );

}

function onWindowResize() {

	camera.aspect = Math.max( 4, window.innerWidth ) / Math.max( 4, window.innerHeight );
	camera.zoom = Math.min( 0.77, camera.aspect * 1.19 );
	camera.setFocalLength( params.focalLength );

	resetQuality();

}

function stopMotion() {

	params.focusPull = false;
	params.orbit = false;

}

function resetTiming() {

	quality.restart();
	lastTime = performance.now();

}

function applyQuality() {

	quality.applyTo( renderer );
	if ( blurPass ) blurPass.layoutHeight = Math.max( blurPass.layoutHeight, quality.layoutHeight );
	qualityControl?.name( params.quality === 'auto' ? 'quality (' + ( quality.level === 'medium' ? 'med' : quality.level ) + ')' : 'quality' );

}

function resetQuality() {

	quality.reset( params.quality, Math.max( 4, window.innerWidth ), Math.max( 4, window.innerHeight ), window.devicePixelRatio );
	applyQuality();
	resetTiming();

}

function animate() {

	const now = performance.now();
	const dt = now - lastTime;
	lastTime = now;
	if ( quality.dpr !== window.devicePixelRatio ) resetQuality();
	else if ( params.enabled && ! document.hidden && quality.sample( dt ) ) applyQuality();

	// Keep the pull on time at low frame rates while bounding jumps after a stall.
	const step = dt > 1000 ? 0 : Math.min( dt, 200 );

	if ( params.orbit ) {

		// A shallow arc around the current target keeps the subject in the frame.
		const previous = Math.sin( orbitPhase * Math.PI * 2 );
		orbitPhase = ( orbitPhase + step / 72000 ) % 1;
		const angle = THREE.MathUtils.degToRad( 6.9 ) * ( Math.sin( orbitPhase * Math.PI * 2 ) - previous );
		camera.position.sub( controls.target ).applyAxisAngle( camera.up, angle ).add( controls.target );

	}

	controls.update();

	if ( params.focusPull ) {

		// Pause briefly at each bearing and return through the dial between them.
		pullPhase = ( pullPhase + step / 3000 ) % focusStops.length;
		const index = Math.floor( pullPhase );
		const t = THREE.MathUtils.smoothstep( pullPhase - index, 0.24, 0.96 );
		offset.lerpVectors( focusStops[ index ], focusStops[ ( index + 1 ) % focusStops.length ], t ).sub( camera.position );

		params.focus = THREE.MathUtils.clamp( offset.dot( camera.getWorldDirection( direction ) ), 0.1, 30 );

	}

	blurPass.focusDistance.value = params.focus;
	renderPipeline.render();

}

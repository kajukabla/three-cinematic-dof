import * as T from 'three/webgpu';
import { abs, attribute, cameraProjectionMatrix, cos as nodeCos, log2, max, modelViewMatrix, pass, positionGeometry, screenSize, sin as nodeSin, smoothstep, sqrt, texture, uniform, uv, varying, vec2, vec3, vec4 } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { lensBlur } from 'three-cinematic-dof';
import { lensLevels } from './levels.js';

const { sin, cos, PI } = Math;
const turn = PI * 2;
const ice = '#a1ecff', white = '#e3fcff', cyan = '#27caff', teal = '#27ffdb';
const amber = '#ff7826', hot = '#ffb85a', steel = '#326483', dim = '#183348';
const width = 2700, height = 1350;

function display( ctx ) {

	function stroke( color, weight ) {

		ctx.strokeStyle = color;
		ctx.lineWidth = weight;
		ctx.stroke();

	}

	function line( x, y, u, v, color = steel, weight = 1 ) {

		ctx.beginPath();
		ctx.moveTo( x, y );
		ctx.lineTo( u, v );
		stroke( color, weight );

	}

	function rect( x, y, w, h, color ) {

		ctx.fillStyle = color;
		ctx.fillRect( x, y, w, h );

	}

	function label( text, x, y, size = 14, color = ice, align = 'left' ) {

		ctx.fillStyle = color;
		ctx.font = 'bold ' + size + 'px "Liberation Mono", monospace';
		ctx.textAlign = align;
		ctx.textBaseline = 'middle';
		ctx.fillText( text, x, y );

	}

	function arc( r, a, b, color, weight = 1 ) {

		ctx.beginPath();
		ctx.arc( 0, 0, r, a, b );
		stroke( color, weight );

	}

	function pip( x, y, color, r = 3 ) {

		ctx.fillStyle = color;
		ctx.beginPath();
		ctx.arc( x, y, r, 0, turn );
		ctx.fill();

	}

	function cross( x, y, color = ice, size = 6 ) {

		line( x - size, y, x + size, y, color, 1.5 );
		line( x, y - size, x, y + size, color, 1.5 );

	}

	function scale( r, count, color, length, major ) {

		for ( let i = 0; i < count; i ++ ) {

			const a = i * turn / count;
			const d = r - ( i % major ? length * 0.4 : length );
			line( r * cos( a ), r * sin( a ), d * cos( a ), d * sin( a ), color, i % major ? 1.2 : 3 );

		}

	}

	// The globe and satellites are projected into the flat emissive display.
	function globe( t ) {

		ctx.save();
		ctx.rotate( - 0.32 );
		const r = 166, tilt = 0.24;
		for ( let j = - 17; j <= 17; j ++ ) {

			const lat = j * PI / 36;
			for ( let i = 0; i < 112; i ++ ) {

				const a = i * turn / 112 + t;
				const z = cos( lat ) * sin( a );
				const y = cos( tilt ) * sin( lat ) - sin( tilt ) * z;
				if ( z * cos( tilt ) + sin( lat ) * sin( tilt ) < 0 ) continue;
				const field = sin( i * turn / 28 + lat * 3 ) + cos( i * turn / 16 - lat * 8 ) + sin( i * turn / 8 + lat * 6 );
				pip( r * cos( lat ) * cos( a ), r * y, field > 0.5 ? cyan : steel, field > 0.5 ? 1.9 : 0.85 );

			}

		}
		arc( r + 2, 0, turn, ice, 1.6 );
		arc( r + 7, 0, turn, steel );
		for ( let i = 0; i < 3; i ++ ) {

			const a = t * ( i + 1 ) + i * 2, ry = 58 + i * 21;
			ctx.rotate( 1.02 );
			ctx.beginPath();
			ctx.ellipse( 0, 0, 214, ry, 0, 0, turn );
			stroke( i ? steel : amber, 1.7 );
			const x = cos( a ) * 214, y = sin( a ) * ry;
			pip( x, y, i ? white : hot, 5 );
			cross( x, y, i ? teal : amber, 13 );

		}
		ctx.restore();

	}

	function azimuth( t ) {

		ctx.save();
		ctx.translate( 1010, 658 );
		for ( const r of [ 202, 244, 283, 302, 360, 384, 435 ] ) arc( r, 0, turn, steel, 1.3 );
		scale( 275, 240, ice, 18, 10 );
		scale( 355, 360, cyan, 23, 10 );
		scale( 426, 120, steel, 10, 5 );
		for ( let j = 0; j < 24; j ++ ) {

			const a = j * turn / 24 - PI / 2;
			const active = T.MathUtils.smoothstep( sin( a - t ), 0.12, 0.44 );
			arc( 293, a + 0.01, a + 0.248, dim, 10 );
			ctx.globalAlpha = active;
			arc( 293, a + 0.01, a + 0.248, amber, 10 );
			ctx.globalAlpha = 1;
			arc( 306, a + 0.053, a + 0.147, steel, 2 );
			label( String( j * 15 ).padStart( 3, '0' ), cos( a ) * 321, sin( a ) * 321, 16, j % 3 ? ice : hot, 'center' );
			if ( j % 3 === 0 ) {

				arc( 372, a - 0.21, a + 0.21, j % 6 ? steel : cyan, 4 );
				cross( cos( a ) * 400, sin( a ) * 400, ice, 9 );

			}
			arc( 393, a + 0.038, a + 0.195, j % 2 ? steel : ice, 1.5 );

		}

		for ( let i = 0; i < 80; i ++ ) {

			const a = t * 2 - i / 120;
			arc( 233, a - 0.008, a, 'rgba(45,213,255,' + ( 1 - i / 80 ) + ')', 8 );

		}
		ctx.save();
		ctx.rotate( t + 0.36 );
		arc( 411, - 0.65, 0, amber, 7 );
		line( 234, 0, 438, 0, hot, 2.5 );
		ctx.fillStyle = amber;
		ctx.beginPath();
		ctx.moveTo( 355, 0 );
		ctx.lineTo( 384, 12 );
		ctx.lineTo( 384, - 12 );
		ctx.fill();
		ctx.restore();
		// Three banks of staggered telemetry around the outer limb.
		for ( let k = 0; k < 3; k ++ ) {

			const start = k * turn / 3 + 0.22;
			for ( let i = 0; i < 64; i ++ ) {

				const a = start + i * 0.013;
				const r = 443 + 19 * ( 0.5 + 0.5 * sin( 6 * t + i * 0.43 ) ) ** 2;
				line( 439 * cos( a ), 439 * sin( a ), r * cos( a ), r * sin( a ), i % 8 ? steel : hot, 2 );

			}

		}
		globe( t );
		ctx.restore();

	}

	function band( x, y, w, t, channel ) {

		const signal = channel ? amber : cyan;
		label( channel ? '02   DOPPLER' : '01   CARRIER', x, y - 98, 19, signal );
		label( channel ? ( 4 * sin( t ) ).toFixed( 3 ) + ' kHz' : ( 2330 + 2 * sin( 2 * t ) ).toFixed( 3 ) + ' MHz', x + w, y - 98, 17, white, 'right' );
		for ( let i = 0; i < 11; i ++ ) {

			const u = x + i * w / 10;
			line( u, y - 74, u, y + 74, dim );
			cross( u, y - 74, steel, 4 );
			label( i * 10, u, y + 92, 12, ice, 'center' );

		}
		for ( let j = - 2; j <= 2; j ++ ) line( x, y + 36 * j, x + w, y + 36 * j, j ? dim : steel );
		for ( let j = 0; j < 4; j ++ ) {

			ctx.beginPath();
			for ( let i = 0; i <= w; i += 2 ) {

				const a = i / w * turn, p = t + j * 0.12;
				const envelope = 0.36 + 0.64 * cos( a - p ) ** 6;
				const sample = sin( a * 6 - 4 * p ) * 39 + cos( a * 15 + p ) * 16 + sin( a * 30 - 3 * p ) * 8;
				ctx.lineTo( x + i, y + sample * envelope );

			}
			stroke( j === 3 ? signal : channel ? '#713317' : '#145376', j === 3 ? 3 : 1 );

		}
		const cursor = x + w * ( 0.5 + 0.42 * sin( t ) );
		line( cursor, y - 72, cursor, y + 72, white, 1.5 );
		rect( cursor - 5, y - 76, 10, 7, white );

	}

	function receiver( t ) {

		const x = 1510;
		label( 'RX   /   07', x, 295, 20, hot );
		label( 'S-BAND', x + 490, 295, 16, steel, 'right' );
		label( ( 2330 + 2 * sin( t * 2 ) ).toFixed( 3 ), x - 5, 361, 76, white );
		label( 'MHz', x + 385, 372, 25, cyan );
		for ( let i = 0; i < 11; i ++ ) {

			rect( x + i * 15, 422, 10, 11, i < 8 + 2 * sin( t ) ? teal : dim );

		}
		label( 'PHASE LOCK', x + 187, 428, 15, teal );
		label( '−' + ( 37.2 + 3 * sin( t * 4 ) ).toFixed( 1 ) + ' dB', x + 490, 428, 18, hot, 'right' );
		band( x, 590, 492, t, 0 );
		band( x, 849, 492, - 2 * t + 1, 1 );
		for ( let i = 0; i < 98; i ++ ) {

			const v = i / 98 * turn;
			const h = 9 + 60 * cos( v - t ) ** 12 + 32 * sin( v * 4 + 2 * t ) ** 6;
			rect( x + 5 * i, 1090 - h, 2.8, h, h > 53 ? hot : cyan );

		}
		label( 'SPECTRAL DENSITY', x, 1119, 15, ice );

	}

	function tracker( x, y, t, title, size ) {

		ctx.save();
		ctx.translate( x, y );
		ctx.scale( size, size );
		scale( 199, 160, cyan, 26, 8 );
		arc( 209, 0, turn, steel, 2 );
		arc( 161, 0, turn, steel, 1 );
		const progress = 0.56 + 0.32 * sin( t );
		for ( let i = 0; i < 84; i ++ ) {

			const a = 2.38 + i * 0.056;
			arc( 143, a, a + 0.037, i / 84 > progress ? dim : i < 55 ? amber : hot, 16 );

		}
		label( title, 0, - 63, 19, cyan, 'center' );
		label( ( progress * 100 ).toFixed( 1 ), 0, - 2, 68, white, 'center' );
		label( 'PCT', 0, 51, 15, ice, 'center' );
		cross( 0, 101, amber, 12 );
		ctx.rotate( 2.38 + progress * 4.7 );
		line( 118, 0, 217, 0, white, 3 );
		pip( 209, 0, hot, 6 );
		ctx.restore();

	}

	function ruler( y, t ) {

		for ( let i = 0; i <= 250; i ++ ) {

			const x = 100 + 10 * i;
			rect( x, y, i % 10 ? 1.2 : 3, i % 10 ? i % 5 ? 8 : 16 : 24, i % 10 ? steel : ice );
			if ( i % 10 === 0 ) label( String( i ).padStart( 3, '0' ), x, y + 44, 16, ice, 'center' );

		}
		for ( let i = 0; i < 7; i ++ ) {

			const x = 200 + 350 * i + 130 * cos( t + i );
			rect( x, y - 8, 40, 6, amber );
			line( x + 20, y - 8, x + 20, y + 20, hot, 2 );

		}

	}

	return t => {

		rect( 0, 0, width, height, 'black' );
		for ( let x = 50; x < width; x += 50 ) {

			for ( let y = 50; y < height; y += 50 ) {

				if ( x % 200 === 0 && y % 200 === 0 ) cross( x, y, dim, 4 );
				else rect( x, y, 1.6, 1.6, dim );

			}

		}
		ruler( 96, t );
		ruler( 1204, - t );
		azimuth( t );
		receiver( t );
		tracker( 315, 845, t + 0.3, 'THRUST', 1.1 );
		tracker( 2320, 500, t * 2, 'RETURN', 1.23 );
		band( 123, 378, 365, t, 1 );
		band( 2130, 941, 398, t, 0 );
		label( 'AZ   ' + ( 180 + 25 * sin( t ) ).toFixed( 2 ) + '°', 570, 247, 23, hot );
		label( 'EL   ' + ( 35 + 3 * cos( t ) ).toFixed( 2 ) + '°', 570, 281, 20, ice );
		label( 'ORBITAL  /  04', 1008, 1136, 21, ice, 'center' );
		for ( let i = 0; i < 9; i ++ ) {

			const y = 342 + 79 * i;
			rect( 1461, y, 3, 58, steel );
			rect( 1461, y + 49 * ( 0.5 + 0.5 * sin( i + t ) ), 4, 10, hot );
			for ( let j = 0; j < 5; j ++ ) rect( 1470, y + 12 * j, 7, 1.5, ice );

		}

	};

}

// The motes are all above the glass. Add their scattered light separately so
// a transparent speck never replaces the panel depth in the opaque lens pass.
function dustLayer( panel, camera, lens ) {

	const count = 720;
	const geometry = new T.InstancedBufferGeometry();
	const quad = new T.PlaneGeometry( 2, 2 );
	geometry.setIndex( quad.index );
	geometry.setAttribute( 'position', quad.attributes.position );
	geometry.setAttribute( 'uv', quad.attributes.uv );
	geometry.instanceCount = count;
	let seed = 7231;
	const random = () => ( seed = Math.imul( seed, 1664525 ) + 1013904223 >>> 0 ) / 4294967296;
	const data = new Float32Array( count * 4 );
	for ( let i = 0; i < count; i ++ ) {

		data.set( [ ( random() - 0.5 ) * 2.5, ( random() - 0.5 ) * 1.22, 0.031 + 0.43 * random() ** 0.93, random() ], 4 * i );

	}
	geometry.setAttribute( 'mote', new T.InstancedBufferAttribute( data, 4 ) );

	const time = uniform( 0 );
	const mote = attribute( 'mote', 'vec4' );
	const phase = time.add( mote.w.mul( 71 ) );
	const center = mote.xyz.add( vec3(
		nodeCos( phase ).mul( 0.052 ), nodeSin( phase.add( mote.x ) ).mul( 0.026 ),
		nodeSin( phase.add( time ).add( mote.y ) ).mul( 0.012 )
	) );

	// A wider patch of the animated display illuminates higher particles.
	// Sample the mip chain at the footprint directly beneath each grain.
	const size = vec2( width / 1000, height / 1000 );
	const footprint = center.z.mul( panel.material.emissiveMap.image.width / ( width / 1000 ) );
	const light = texture( panel.material.emissiveMap, varying( center.xy.div( size ).add( 0.5 ) ) ).level( varying( log2( footprint ) ) );
	const tint = light.rgb.mul( panel.material.emissiveIntensity ).mul( varying( mote.w.mul( 24 ).add( 3 ) ) );

	// Same thin-lens radius as LensBlurNode, in full-resolution pixels.
	const view = modelViewMatrix.mul( vec4( center, 1 ) );
	const depth = view.z.negate();
	const focus = lens.focusDistance;
	const focal = camera.getFocalLength() / ( 1000 * lens.worldScale );
	const projection = cameraProjectionMatrix.element( 1 ).y.mul( screenSize.y ).mul( 0.5 );
	const radius = abs( depth.sub( focus ) ).mul( projection ).mul( focal )
		.div( depth.mul( focus.sub( focal ) ).mul( lens.fStop ).mul( 2 ) );
	const grain = projection.mul( mote.w.mul( 0.00023 ).add( 0.00014 ) ).div( depth );
	const blur = varying( sqrt( radius.mul( radius ).add( grain.mul( grain ) ).add( 0.25 ) ) );
	const energy = varying( grain.mul( grain ) ).div( blur.mul( blur ) );
	const extent = blur.mul( 1.12 ).add( 0.85 );
	const clip = cameraProjectionMatrix.mul( view );
	const offset = positionGeometry.xy.mul( extent ).mul( 2 ).div( screenSize ).mul( clip.w );
	const material = new T.MeshBasicNodeMaterial( {
		transparent: true, blending: T.AdditiveBlending, depthWrite: false, depthTest: false
	} );
	material.vertexNode = clip.add( vec4( offset, 0, 0 ) );
	// Six flat blades with the area of a circle of the same blur radius.
	const p = abs( uv().mul( 2 ).sub( 1 ) ).mul( extent );
	const edge = max( p.y, p.x.mul( Math.sqrt( 3 ) / 2 ).add( p.y.mul( 0.5 ) ) );
	const inside = blur.mul( Math.sqrt( PI / ( 2 * Math.sqrt( 3 ) ) ) ).sub( edge );
	material.colorNode = tint.mul( energy ).mul( smoothstep( -0.75, 0.75, inside ) );

	const motes = new T.Mesh( geometry, material );
	motes.frustumCulled = false;
	motes.position.copy( panel.position );
	motes.quaternion.copy( panel.quaternion );
	const air = new T.Scene();
	air.add( motes );
	return { time, color: pass( air, camera, { samples: 0 } ).getTextureNode().rgb };

}

export function meridian( renderer ) {

	const density = window.innerWidth < 800 ? .5 : .75;
	const canvas = document.createElement( 'canvas' );
	canvas.width = width * density;
	canvas.height = Math.round( height * density );
	const ctx = canvas.getContext( '2d', { alpha: false } );
	ctx.scale( density, density );
	const paint = display( ctx );
	const map = new T.CanvasTexture( canvas );
	map.colorSpace = T.SRGBColorSpace;
	map.anisotropy = 8;
	const panel = new T.Mesh( new T.PlaneGeometry( width / 1000, height / 1000 ),
		new T.MeshPhysicalMaterial( {
			color: 0x020509, metalness: 0, roughness: 0.17, ior: 1.5,
			emissive: 0xffffff, emissiveMap: map, emissiveIntensity: 2.1
		} ) );
	const scene = new T.Scene();
	scene.add( panel );
	// Grazing reflections on the single, flat cover glass.
	const key = new T.PointLight( 0x99ccff, 0.075 );
	key.position.set( -0.84, 1.25, -3.7 );
	const rim = new T.PointLight( 0xffcca1, 0.012 );
	rim.position.set( 0.95, 1.16, -2.9 );
	scene.add( key, rim );
	const camera = new T.PerspectiveCamera( 30, 16 / 9, 0.1, 12 );
	camera.position.z = 3.05;
	camera.setFocalLength( 66 );
	// Leave space below the near dial without tilting the optical axis.
	camera.setViewOffset( 1920, 1080, 0, 116, 1920, 1080 );
	const source = pass( scene, camera, { samples: 0 } );
	const fx = lensLevels( renderer, level => lensBlur( source.getTextureNode(), source.getViewZNode(), camera, {
		worldScale: 0.43, fStop: 1, bladeCount: 6, bladeCurvature: 0,
		halfResolution: true, ...level
	} ) );
	const { lens } = fx;
	// The camera and glass stay fixed. The view is 13 degrees above the display.
	panel.rotation.x = T.MathUtils.degToRad( -77 );
	panel.rotateZ( 1.29 );
	panel.position.set( 0.13, 0, 0 ).applyQuaternion( panel.quaternion );
	const dust = dustLayer( panel, camera, lens );
	fx.output( node => {

		const lit = node.rgb.add( dust.color );
		return lit.add( bloom( lit, 0.25, 0.28, 0.55 ).rgb );

	} );
	const nearFocus = camera.position.z - 0.89;
	const farFocus = camera.position.z + 0.72;

	// Keep the displays moving at 20 Hz while the lens and dust run every frame.
	let painted = -Infinity;
	function draw( phase, elapsed, manualFocus ) {

		const t = phase * turn * 179 / 480;
		if ( elapsed - painted >= 50 ) {

			paint( t );
			map.needsUpdate = true;
			painted = elapsed;

		}
		dust.time.value = t;
		lens.focusDistance.value = manualFocus ?? (T.MathUtils.lerp( nearFocus, farFocus, 0.5 - 0.5 * cos( phase * PI ) ));
		fx.render();

	}
	return { draw, lens, fx, focusRange: [nearFocus, farFocus], duration: 5000 };

}

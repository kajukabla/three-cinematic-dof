import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import puppeteer from 'puppeteer-core';
import { serve } from '../demo/server.js';

const executablePath = process.env.CHROME;
const browser = await puppeteer.launch( {
	...( executablePath ? { executablePath } : { channel: 'chrome' } ),
	headless: ! process.env.VISIBLE,
	args: JSON.parse( process.env.CHROME_ARGS || '[]' )
} );
const server = serve();
const errors = [];
try {

	await once( server, 'listening' );
	const base = 'http://127.0.0.1:' + server.address().port;
	for ( const gl of [ false, true ] ) {

		const page = await browser.newPage();
		let destroyingDevice = false;
		page.setDefaultTimeout( 90000 );
		page.on( 'pageerror', err => errors.push( err.message ) );
		page.on( 'console', message => {

			// Destroying a device can also cancel an in-flight Inspector timestamp query.
			if ( destroyingDevice && message.text().startsWith( 'THREE.Error resolving queries:' ) ) {

				console.log( 'Inspector query cancelled during forced device loss.' );
				return;

			}

			if ( message.type() === 'error' ) errors.push( message.text().slice( 0, 400 ) );

		} );
		await page.setViewport( { width: 1280, height: 740, deviceScaleFactor: 2 } );
		await page.goto( base + '/test/probe.html' );
		for ( const [ kernel, half ] of [ [ 5, false ], [ 7, false ], [ 9, false ], [ 5, true ], [ 7, true ] ] ) {

			const result = await page.evaluate( async ( gl, kernel, half ) => ( await import( '/test/probe.js' ) ).probe( gl, kernel, half ), gl, kernel, half );
			assert.equal( result.backend, gl ? 'WebGLBackend' : 'WebGPUBackend' );
			if ( half && kernel === 5 ) assert.equal( result.motion.length, 6 );
			for ( const { blades, side, samples } of result.motion ) {

				const x = samples.map( row => row[ 1 ] );
				const drift = Math.max( ...x ) - Math.min( ...x );
				console.log( result.backend, blades, 'blades', side, 'drift', drift.toFixed( 3 ) );
				assert.ok( drift < 0.25 );
				for ( const [ energy ] of samples ) assert.ok( Math.abs( energy - 240 * Math.PI ) < 18 );

			}
			for ( const side of [ 'near', 'far' ] ) {

				const samples = result[ side ];
				const sweep = result[ side + 'Sweep' ];
				for ( const [ energy, offset ] of sweep ) {

					assert.ok( Math.abs( energy - 240 * Math.PI ) < 22, 'light preserved across bands at ' + energy );
					assert.ok( Math.abs( offset ) < 0.35, 'highlight drift across bands at ' + offset );

				}
				const x = samples.map( row => row[ 1 ] );
				const drift = Math.max( ...x ) - Math.min( ...x );
				console.log( result.backend, half ? 'half' : 'full', kernel, side, 'drift', drift.toFixed( 3 ) );
				assert.ok( drift < 0.25 );
				for ( const [ energy, , sharpness ] of samples ) {

					assert.ok( Math.abs( energy - 240 * Math.PI ) < 18 );
					assert.ok( sharpness > 0.10 && sharpness < 0.12 );

				}

			}

		}
		const edge = await page.evaluate( async gl => ( await import( '/test/probe.js' ) ).measureNearEdge( gl ), gl );
		console.log( 'Defocused foreground edge error', edge );
		assert.ok( edge < 0.015, 'sharp detail leaked into the foreground at the frame edge' );

		const rim = await page.evaluate( async gl => ( await import( '/test/probe.js' ) ).measureRim( gl ), gl );
		console.log( 'Intensity around focused light', rim );
		for ( const { minimum, maximum } of rim ) {

			assert.ok( Math.abs( minimum - 0.5 ) < 0.01, 'background darkened around a focused light' );
			assert.ok( Math.abs( maximum - 20 ) < 0.01, 'lost the focused light' );

		}

		if ( gl ) {

			await page.evaluateOnNewDocument( () => Object.defineProperty( navigator, 'gpu', { value: undefined } ) );
			await page.emulateMediaFeatures( [ { name: 'prefers-reduced-motion', value: 'reduce' } ] );

		}
		if ( ! gl ) await page.evaluateOnNewDocument( () => {

			const configure = GPUCanvasContext.prototype.configure;
			GPUCanvasContext.prototype.configure = function ( options ) {

				window.testDevice = options.device;
				return configure.call( this, options );

			};

		} );
		await page.goto( base + '/test/clockwork.html' );
		await page.waitForFunction( () => ! document.getElementById( 'status' ) );
		await wait( 1500 );
		let canvas = await page.waitForSelector( 'body > canvas' );
		const dimensions = () => canvas.evaluate( c => [ c.width, c.height ] );
		assert.equal( await canvas.evaluate( c => c.dataset.backend ), gl ? 'WebGL2' : 'WebGPU' );
		await page.evaluate( () => {

			window.inputs = selector => {

				const roots = [ document ];
				for ( const root of roots ) for ( const el of root.querySelectorAll( '*' ) ) if ( el.shadowRoot ) roots.push( el.shadowRoot );
				return roots.flatMap( root => Array.from( root.querySelectorAll( selector ) ) );

			};

		} );
		const select = async ( first, value ) => {

			const element = await page.evaluateHandle( first => window.inputs( 'select' ).find( s => s.options[ 0 ].value === first ), first );
			await element.asElement().select( value );
			await element.dispose();
			await wait( 500 );

		};
		const checked = () => page.evaluate( () => window.inputs( 'input[type=checkbox]' ).slice( 0, 3 ).map( e => e.checked ) );
		assert.deepEqual( await checked(), [ true, ! gl, ! gl ] );
		if ( ! gl ) {

			// Wait for measured focus changes so slow starts cannot skip the test.
			for ( const [ min, max ] of [ [ 5, 5.9 ], [ 7, 7.5 ], [ 8.6, 9.4 ] ] ) {

				await page.waitForFunction( ( min, max ) => {

					const focus = Number( window.inputs( 'input[type=range]' )[ 0 ].value );
					return focus > min && focus < max;

				}, { timeout: 20000 }, min, max );

			}

		}
		const initial = await dimensions();
		await select( 'auto', 'low' );
		const low = await dimensions();
		assert.ok( low[ 0 ] <= initial[ 0 ] && low[ 0 ] * low[ 1 ] <= 600000 );
		await page.mouse.click( 470, 380 );
		// Inspector.listen() reflects model changes on the next animation frame.
		await page.waitForFunction( () => {

			const [ , focusPull, orbit ] = window.inputs( 'input[type=checkbox]' );
			return ! focusPull.checked && ! orbit.checked;

		}, { timeout: 3000 } );
		assert.deepEqual( await checked(), [ true, false, false ] );
		if ( gl ) {

			// With reduced motion the two visible bearings stay at fixed coordinates.
			for ( const [ x, y, distance ] of [ [ 951, 646, 5.4 ], [ 838, 242, 8.9 ], [ 610, 365, 7.1 ] ] ) {

				await page.mouse.click( x, y );
				await page.waitForFunction( expected => {

					const actual = Number( window.inputs( 'input[type=range]' )[ 0 ].value );
					return Math.abs( actual - expected ) < 0.5;

				}, { timeout: 3000 }, distance );

			}

		}
		const blades = await page.evaluate( () => {

			const r = window.inputs( 'input[type=range]' )[ 3 ].getBoundingClientRect();
			return [ r.x, r.y + r.height / 2, r.width ];

		} );
		for ( const count of [ 3, 9, 5, 6 ] ) {

			await page.mouse.click( blades[ 0 ] + 7 + ( blades[ 2 ] - 14 ) * ( count - 3 ) / 6, blades[ 1 ] );
			assert.equal( await page.evaluate( () => Number( window.inputs( 'input[type=range]' )[ 3 ].value ) ), count );

		}
		for ( const [ index, value ] of [ [ 0, 7 ], [ 1, 2.4 ], [ 2, 70 ], [ 4, 0.42 ], [ 5, 30 ], [ 6, 1.2 ] ] ) {

			const updated = await page.evaluate( ( index, value ) => {

				const control = window.inputs( 'input[type=range]' )[ index ];
				control.value = value;
				control.dispatchEvent( new Event( 'input', { bubbles: true } ) );
				control.dispatchEvent( new Event( 'change', { bubbles: true } ) );
				return Number( window.inputs( 'input[type=number]' )[ index ].value );

			}, index, value );
			assert.equal( updated, value );

		}
		await select( 'blades', 'round' );
		await select( 'blades', 'blades' );
		await select( 'auto', 'medium' );
		const medium = await dimensions();
		await select( 'auto', 'high' );
		const high = await dimensions();
		assert.ok( low[ 0 ] < medium[ 0 ] && medium[ 0 ] < high[ 0 ] && high[ 0 ] * high[ 1 ] <= 2073600 );
		// The pose, lens and manual quality must survive a full device rebuild.
		const settings = () => page.evaluate( () => window.inputs( 'input[type=range], select, input[type=checkbox]' )
			.map( el => el.type === 'checkbox' ? el.checked : el.value ) );
		const before = await settings();
		// Exclude the Inspector edge and its changing status indicators.
		const clip = { x: 280, y: 160, width: 600, height: 390 };
		const snapshot = () => page.screenshot( { clip } );
		const initialPose = await snapshot();
		await page.mouse.move( 540, 370 );
		await page.mouse.wheel( { deltaY: - 180 } );
		await wait( 500 );
		const original = await snapshot();
		assert.ok( ! Buffer.from( initialPose ).equals( original ), 'zoom must move the camera' );
		assert.ok( original.length > 50000 );
		const panel = await page.evaluateHandle( () => window.inputs( 'select' )[ 0 ] );
		const recover = async () => {

			destroyingDevice = ! gl;
			await canvas.evaluate( ( el, gl ) => {

				if ( gl ) {

					const ext = el.getContext( 'webgl2' ).getExtension( 'WEBGL_lose_context' );
					ext.loseContext();
					setTimeout( () => ext.restoreContext(), 500 );

				} else {

					window.testDevice.destroy();

				}

			}, gl );
			await page.waitForFunction( old => ! old.isConnected && ! document.querySelector( '#status' ), {}, canvas );
			destroyingDevice = false;
			await canvas.dispose();
			canvas = await page.waitForSelector( 'body > canvas' );
			await wait( 650 );
			assert.equal( await page.$$eval( 'body > canvas', els => els.length ), 1 );
			assert.equal( await canvas.evaluate( el => el.dataset.backend ), gl ? 'WebGL2' : 'WebGPU' );
			assert.deepEqual( await dimensions(), high );
			assert.deepEqual( await settings(), before );
			assert.ok( await panel.evaluate( el => el === window.inputs( 'select' )[ 0 ] ), 'preserve the settings panel' );

		};

		for ( let cycle = 0; cycle < 2; cycle ++ ) {

			await recover();
			assert.ok( Buffer.from( original ).equals( await snapshot() ), 'paused scene changed after device loss' );

		}
		console.log( gl ? 'WebGL2' : 'WebGPU', 'two loss cycles restored the paused scene' );

		const other = await browser.newPage();
		await other.bringToFront();
		await page.waitForFunction( () => document.hidden, { polling: 100 } );
		await wait( 1300 );
		await page.bringToFront();
		await page.waitForFunction( () => ! document.hidden );
		await other.close();
		await wait( 500 );
		assert.deepEqual( await settings(), before );
		assert.ok( Buffer.from( original ).equals( await snapshot() ), 'paused scene changed after tab switch' );

		// A uniform background is valid when the subject is outside the view.
		const pan = async ( from, to ) => {

			for ( let i = 0; i < 7; i ++ ) {

				await page.mouse.move( from, 352 );
				await page.mouse.down( { button: 'right' } );
				await page.mouse.move( to, 352, { steps: 3 } );
				await page.mouse.up( { button: 'right' } );

			}
			// OrbitControls damps each frame. Give the pan the same settling time
			// as two seconds at 60 Hz even when GPU load lowers the frame rate.
			await page.evaluate( async () => {

				for ( let i = 0; i < 120; i ++ ) await new Promise( requestAnimationFrame );

			} );

		};
		await pan( 70, 760 );
		const empty = await snapshot();
		assert.ok( empty.length < 20000, 'pan away from the subject' );
		await recover();
		assert.ok( Buffer.from( empty ).equals( await snapshot() ), 'restore the empty view' );
		await pan( 760, 70 );
		assert.ok( ( await snapshot() ).length > 50000, 'pan back after recovery' );
		await panel.dispose();

		for ( const [ width, height ] of [ [ 411, 791 ], [ 1280, 740 ], [ 483, 872 ], [ 1280, 740 ] ] ) {

			await page.setViewport( { width, height, deviceScaleFactor: 2 } );
			await page.waitForFunction( portrait => {

				const c = document.querySelector( 'body > canvas' );
				return ( c.width < c.height ) === portrait && c.width * c.height <= 2073600;

			}, {}, width < height );

		}
		assert.deepEqual( await dimensions(), high );
		await select( 'auto', 'auto' );
		await page.setViewport( { width: 390, height: 844, deviceScaleFactor: 3 } );
		await wait( 1800 );
		const [ w, h ] = await dimensions();
		assert.ok( w < h && w * h <= 1150000 );
		const image = await page.screenshot();
		assert.ok( image.length > 80000, 'portrait image must include rendered content' );
		console.log( gl ? 'WebGL2' : 'WebGPU', { initial, low, medium, high, portrait: [ w, h ] } );
		// The interactive reel uses the same package and quality controller.
		await page.setViewport( { width: 640, height: 360, deviceScaleFactor: 2 } );
		await page.emulateMediaFeatures( [ { name: 'prefers-reduced-motion', value: 'reduce' } ] );
		for ( const name of [ 'tidal', 'meridian', 'orbital', 'afterglow' ] ) {

			await page.goto( name === 'tidal' ? base : base + '/?scene=' + name );
			await page.waitForSelector( 'canvas[data-scene="' + name + '"]' );
			const backend = await page.$eval( 'canvas', node => node.dataset.backend );
			assert.equal( backend, gl ? 'WebGL2' : 'WebGPU' );
			assert.equal( await page.$eval( '#motion', node => node.textContent ), 'Play' );
			await page.evaluate( () => new Promise( resolve => requestAnimationFrame( () => requestAnimationFrame( () => resolve() ) ) ) );
			const center = await page.screenshot( { clip: { x: 152, y: 110, width: 336, height: 140 } } );
			assert.ok( center.length > 2000, name + ' must present a picture before pressing Play' );
			const distance = () => page.$eval( '#focus', slider => slider.valueAsNumber );
			const automatic = await distance();
			await page.focus( '#focus' );
			await page.keyboard.press( 'Home' );
			await page.waitForSelector( '#autofocus[aria-pressed="false"]' );
			assert.ok( await distance() < automatic );
			await page.evaluate( () => new Promise( resolve => requestAnimationFrame( () => requestAnimationFrame( () => resolve() ) ) ) );
			const manual = await page.screenshot( { clip: { x: 152, y: 110, width: 336, height: 140 } } );
			assert.ok( ! Buffer.from( center ).equals( manual ), name + ' must refocus while paused' );
			await page.click( '#autofocus' );
			await page.waitForFunction( value => document.querySelector( '#focus' ).valueAsNumber === value, {}, automatic );
			const orbital = name === 'orbital';
			assert.equal( await page.$eval( '#credits', el => ! el.hidden ), orbital );
			const files = await page.evaluate( () => performance.getEntriesByType( 'resource' )
				.map( entry => entry.name ).filter( url => url.includes( '/demo/assets/' ) ) );
			assert.equal( files.some( file => file.endsWith( '/DamagedHelmet.gltf' ) ), orbital );
			assert.equal( files.some( file => file.endsWith( '/moonless_golf_1k.hdr' ) ), orbital );
			// Locked levels render fixed heights and say so in the menu.
			assert.deepEqual( await page.$$eval( '#quality option', nodes => nodes.slice( 1 ).map( node => node.textContent ) ),
				[ 'Low · 360p', 'Medium · 720p', 'High · 720p' ] );
			await page.select( '#quality', 'low' );
			await page.waitForFunction( () => document.querySelector( 'canvas' ).height === 360 );
			await page.click( '#effect' );
			await page.waitForSelector( '#effect[aria-pressed="false"]' );
			await page.select( '#quality', 'auto' );
			await page.waitForFunction( () => document.querySelector( 'canvas' ).width === 1280 );
			assert.equal( await page.$eval( '#quality', node => node.selectedOptions[ 0 ].textContent ), 'Auto · 720p' );
			console.log( backend, name, 'reduced motion, quality and aperture controls' );

		}
		if ( ! gl ) {

			// Fail just the direct copy, then both WebGPU presentation paths.
			await page.evaluateOnNewDocument( () => {

				const read = CanvasRenderingContext2D.prototype.getImageData;
				let failures = location.hash === '#both' ? 2 : 1;
				CanvasRenderingContext2D.prototype.getImageData = function ( ...args ) {

					if ( this.canvas.width === 1 && this.canvas.height === 1 && failures -- > 0 ) return new ImageData( 1, 1 );
					return read.apply( this, args );

				};

			} );
			for ( const [ hash, expected ] of [ [ '#direct', 'WebGPU' ], [ '#both', 'WebGL2' ] ] ) {

				// Navigate a fresh document so each check starts with a new renderer.
				await page.goto( base + '?scene=tidal&test=' + expected + hash );
				const output = await page.waitForSelector( 'canvas[data-scene="tidal"]' );
				assert.equal( await output.evaluate( c => c.dataset.backend ), expected );
				if ( expected === 'WebGPU' ) {

					assert.ok( await output.evaluate( c => !! c.getContext( 'bitmaprenderer' ) ) );
					await page.select( '#quality', 'high' );
					await page.setViewport( { width: 720, height: 420 } );
					await page.waitForFunction( () => document.querySelector( 'canvas' ).width === 720 );

				}
				await page.evaluate( () => new Promise( resolve => requestAnimationFrame( () => requestAnimationFrame( () => resolve() ) ) ) );
				const picture = await page.screenshot( { clip: { x: 152, y: 110, width: 336, height: 140 } } );
				assert.ok( picture.length > 2000, 'expected visible content after changing presentation' );
				console.log( 'Blank canvas recovery', hash, expected );

			}

		} else {

			// The public reel offers a reload instead of recreating the lost device.
			await page.evaluate( () => document.querySelector( 'canvas' ).getContext( 'webgl2' )
				.getExtension( 'WEBGL_lose_context' ).loseContext() );
			await page.waitForSelector( '#status button' );
			await page.setViewport( { width: 680, height: 380 } );
			await page.evaluate( () => {

				document.dispatchEvent( new Event( 'visibilitychange' ) );
				return new Promise( resolve => requestAnimationFrame( () => requestAnimationFrame( () => resolve() ) ) );

			} );
			assert.equal( await page.$( 'canvas' ), null );
			assert.equal( await page.$$eval( 'footer section > :disabled, .focus > :disabled', nodes => nodes.length ), 5 );
			await Promise.all( [ page.waitForNavigation(), page.click( '#status button' ) ] );
			await page.waitForSelector( 'canvas[data-scene="afterglow"]' );
			assert.equal( await page.$( 'footer section > :disabled, .focus > :disabled' ), null );
			console.log( 'WebGL2 reel reload survived resize and tab changes' );

		}
		await page.close();

	}
	assert.deepEqual( errors, [] );

} finally {

	await browser.close();
	server.close();

}

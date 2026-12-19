import * as T from 'three/webgpu';
import { texture, uniform } from 'three/tsl';
import { lensBlur } from 'three-cinematic-dof';

// Translate a small HDR highlight across cell boundaries on a constant background.
// Work in linear light. Measure the image relative to its translated center.
export async function probe( gl, kernel = 5, halfResolution = false ) {

	const renderer = new T.WebGPURenderer( { forceWebGL: gl } );
	await renderer.init();
	const camera = new T.PerspectiveCamera( 45, 1, 0.01, 100 );
	camera.setFocalLength( 100 );
	const width = 192, mid = width / 2;
	const data = new Float32Array( width ** 2 * 4 );
	const input = new T.DataTexture( data, width, width, T.RGBAFormat, T.FloatType );
	const depth = uniform( - 2 );
	const node = lensBlur( texture( input ), depth, camera, {
		halfResolution,
		kernelRadius: kernel, focusDistance: 2, fStop: 1, worldScale: 0.1, bladeCount: 6, bladeCurvature: 0.15,
		maxBlur: 0.35, maxNearBlur: 0.35
	} );
	const result = { backend: renderer.backend.constructor.name, motion: [] };
	try {

		// An undersampled gather can pass the six-blade check and still
		// shimmer on round highlights or rotated, squeezed apertures.
		const apertures = [ [ 6, 0, 1 ] ];
		if ( halfResolution && kernel === 5 ) apertures.push( [ 0, 0, 1 ], [ 6, 0.35, 1.6 ], [ 9, 0, 1 ] );

		for ( const [ blades, rotation, squeeze ] of apertures ) {

			node.bladeCount = blades;
			node.bladeRotation = rotation;
			node.anamorphicSqueeze.value = squeeze;

			for ( const side of [ 1, - 1 ] ) {

				const samples = [], sweep = [];
				const primary = blades === 6 && squeeze === 1;
				for ( let frame = 0; frame <= ( primary ? 80 : 48 ); frame ++ ) {

					const x0 = frame <= 48 ? mid - 12 + frame / 2 : mid + 2, y0 = mid + 7;
					// Sweep through a change of band at 32 or 48 pixels.
					const boundary = kernel === 7 ? 48 : 32;
					const radius = frame <= 48 ? 45 : boundary * ( 0.84 + ( frame - 49 ) / 155 );
					data.fill( 0.04 );
					for ( let y = y0 - 6; y <= y0 + 6; y ++ ) {

						for ( let x = Math.floor( x0 ) - 6; x <= x0 + 6; x ++ ) {

							const d2 = ( x - x0 ) ** 2 + ( y - y0 ) ** 2;
							const i = 4 * ( x + width * y );
							data.fill( 0.04 + 60 * Math.exp( - d2 / 4 ), i, i + 3 );

						}

					}

					input.needsUpdate = true;
					node.updateLens( width );
					depth.value = - 1 / ( 0.5 - side * radius / ( node._aperture.value * node._projScale.value ) );
					node.updateBefore( { renderer } );
					const image = await renderer.readRenderTargetPixelsAsync( node._targets.composite, 0, 0, width, width );
					let energy = 0, mx = 0, sharpness = 0;
					for ( let i = 0; i < image.length; i += 4 ) {

						const light = T.DataUtils.fromHalfFloat( image[ i ] ) - 0.04;
						energy += light;
						mx += light * ( i / 4 % width - x0 );
						sharpness += light * light;

					}

					if ( frame <= 48 ) samples.push( [ energy, mx / energy, sharpness / energy ] );
					else sweep.push( [ energy, mx / energy ] );

				}

				if ( ! primary ) {

					result.motion.push( { blades, side, samples } );
					continue;

				}

				result[ side === 1 ? 'far' : 'near' ] = samples;
				result[ side === 1 ? 'farSweep' : 'nearSweep' ] = sweep;

			}

		}

	} finally {

		node.dispose();
		input.dispose();
		renderer.dispose();

	}
	return result;

}

// A sharp light sits in front of a defocused, uniformly lit surface.
// No pixel around its silhouette should be darker than that surface.
export async function measureRim( gl ) {

	const renderer = new T.WebGPURenderer( { forceWebGL: gl } );
	await renderer.init();
	const camera = new T.PerspectiveCamera( 45, 1, 0.01, 100 );
	camera.setFocalLength( 100 );
	const size = 128;
	const data = new Float32Array( size * size * 4 );
	const input = new T.DataTexture( data, size, size, T.RGBAFormat, T.FloatType );
	const source = texture( input );
	const node = lensBlur( source, source.a, camera, {
		halfResolution: true, kernelRadius: 5, focusDistance: 2, fStop: 1, worldScale: 0.1
	} );
	const results = [];
	try {

		for ( const scale of [ 1, 0.5 ] ) {

			node.resolutionScale = scale;
			let minimum = Infinity, maximum = - Infinity;
			for ( const dx of [ 0, 1 ] ) {

				for ( let y = 0; y < size; y ++ ) {

					for ( let x = 0; x < size; x ++ ) {

						const i = ( y * size + x ) * 4;
						const lit = Math.hypot( x - 64 - dx, y - 64 ) < 5;
						data.fill( lit ? 20 : 0.5, i, i + 3 );
						data[ i + 3 ] = lit ? - 2 : - 4;

					}

				}
				input.needsUpdate = true;
				node.updateBefore( { renderer } );
				const image = await renderer.readRenderTargetPixelsAsync( node._targets.composite, 48, 48, 32, 32 );
				for ( let i = 0; i < image.length; i += 4 ) {

					const value = T.DataUtils.fromHalfFloat( image[ i ] );
					minimum = Math.min( minimum, value );
					maximum = Math.max( maximum, value );

				}

			}
			results.push( { minimum, maximum } );

		}

	} finally {

		node.dispose();
		input.dispose();
		renderer.dispose();

	}
	return results;

}

// A striped foreground fills the frame. Even at the boundary a defocused
// surface should average adjacent stripes instead of exposing sharp texels.
export async function measureNearEdge( gl ) {

	const renderer = new T.WebGPURenderer( { forceWebGL: gl } );
	await renderer.init();
	const width = 960, height = 540;
	const camera = new T.PerspectiveCamera( 30, width / height, 0.1, 12 );
	camera.setFocalLength( 94 );
	const data = new Float32Array( width * height * 4 );
	const input = new T.DataTexture( data, width, height, T.RGBAFormat, T.FloatType );
	const source = texture( input );
	const node = lensBlur( source, source.a, camera, {
		halfResolution: true, kernelRadius: 5, focusDistance: 3.29, fStop: 1, worldScale: 0.43,
		bladeCount: 6, bladeCurvature: 0
	} );
	try {

		for ( let y = 0; y < height; y ++ ) {

			const depth = 2.86 / ( 1 + Math.abs( 2 * y / height - 1 ) * 0.45 );
			for ( let x = 0; x < width; x ++ ) {

				const i = ( y * width + x ) * 4;
				data.fill( ( x >> 2 ) & 1, i, i + 3 );
				data[ i + 3 ] = - depth;

			}

		}
		input.needsUpdate = true;
		node.updateBefore( { renderer } );
		const image = await renderer.readRenderTargetPixelsAsync( node._targets.composite, width / 2 - 64, 0, 128, 16 );
		let peak = 0;
		for ( let i = 0; i < image.length; i += 4 ) {

			peak = Math.max( peak, Math.abs( T.DataUtils.fromHalfFloat( image[ i ] ) - 0.5 ) );

		}
		return peak;

	} finally {

		node.dispose();
		input.dispose();
		renderer.dispose();

	}

}

import assert from 'node:assert/strict';
import test from 'node:test';
import { DataTexture, PerspectiveCamera } from 'three/webgpu';
import { texture, float } from 'three/tsl';
import { lensBlur } from 'three-cinematic-dof';
import { LensQuality } from 'three-cinematic-dof/quality';

function run( q, rate, seconds ) {

	for ( let i = 0; i < rate * seconds; i ++ ) q.sample( 1000 / rate );

}

test( 'manual settings stay ordered and respect both pixel and device limits', () => {

	for ( const viewport of [ [ 390, 844, 3 ], [ 1280, 740, 2 ], [ 1920, 1080, 1 ], [ 5120, 2880, 2 ], [ 320, 504, 1 ] ] ) {

		const q = new LensQuality();
		let previous = 0;
		for ( const [ mode, limit ] of [ [ 'low', 600000 ], [ 'medium', 1150000 ], [ 'high', 2073600 ] ] ) {

			q.reset( mode, ...viewport );
			const ratio = q.pixelRatio;
			assert.ok( ratio > previous && ratio <= viewport[ 2 ] );
			assert.ok( ratio ** 2 * viewport[ 0 ] * viewport[ 1 ] <= limit + 0.001 );
			run( q, 8, 10 );
			run( q, 120, 30 );
			assert.equal( q.pixelRatio, ratio );
			previous = ratio;

		}

	}

} );

test( 'Auto measures a full window, responds by two seconds and ignores stale timing', () => {

	const q = new LensQuality();
	q.reset( 'auto', 1280, 740, 2 );
	assert.equal( q.level, 'medium' );
	run( q, 29.97, 15 );
	assert.equal( q.level, 'medium' );
	q.restart();
	run( q, 20, 1 );
	assert.equal( q.level, 'medium' );
	q.restart();
	for ( const dt of [ NaN, Infinity, 0, - 1, 8000 ] ) q.sample( dt );
	run( q, 20, 1 );
	assert.equal( q.level, 'medium' );
	run( q, 20, 1 );
	assert.equal( q.level, 'low' );
	run( q, 10, 6 );
	assert.equal( q.index, 0 );
	const previous = q.pixelRatio;
	q.reset( 'low', 1280, 740, 2 );
	assert.equal( q.pixelRatio, previous );

} );

test( 'recovery needs headroom, a failed upgrade increases the retry delay', () => {

	const q = new LensQuality();
	q.reset( 'auto', 1280, 740, 2 );
	run( q, 40, 15 );
	assert.equal( q.level, 'medium' );
	run( q, 60, 9 );
	assert.equal( q.level, 'high' );
	run( q, 20, 2 );
	assert.equal( q.level, 'medium' );
	run( q, 60, 10 );
	assert.equal( q.level, 'medium' );
	run( q, 60, 8 );
	assert.equal( q.level, 'high' );

} );

test( 'invalid quality input fails early', () => {

	const q = new LensQuality();
	assert.throws( () => new LensQuality( NaN ), RangeError );
	assert.throws( () => q.reset( 'auto', 0, 500, 1 ), RangeError );
	assert.throws( () => q.reset( 'unknown', 800, 500, 1 ), RangeError );

} );

test( 'adaptive buffers and aperture switches reuse shaders and keep targets in bounds', () => {

	const input = new DataTexture( null, 1410, 815 );
	const node = lensBlur( texture( input ), float( - 2 ), new PerspectiveCamera(), { bladeCount: 6 } );
	const renderer = {
		backend: { device: { limits: { maxTextureDimension2D: 8192 } } },
		getRenderTarget() { throw new Error( 'sized' ); }
	};
	const prepare = () => node.updateBefore( { renderer } );
	node.layoutHeight = 1095;
	assert.throws( prepare, /sized/ );
	const materials = node._materials;
	for ( const blades of [ 3, 9, 0, 5, 6 ] ) {

		node.bladeCount = blades;
		input.image.height = 360 + blades * 72;
		assert.throws( prepare, /sized/ );
		assert.equal( node._materials, materials );
		assert.equal( node._blades, blades );

	}
	for ( const size of [ 8192, 5121, 1, 1080 ] ) {

		input.image.width = input.image.height = size;
		assert.throws( prepare, /sized/ );
		for ( const t of Object.values( node._targets ) ) assert.ok( t.width <= 8192 && t.height <= 8192 );

	}
	for ( const key of [ 'bladeCount', 'kernelRadius', 'resolutionScale', 'worldScale', 'maxBlur', 'layoutHeight' ] ) {

		const value = node[ key ];
		node[ key ] = Infinity;
		assert.throws( prepare, RangeError );
		node[ key ] = value;

	}
	node.dispose();
	input.dispose();

} );

test( 'half-resolution blur keeps sharp output and handles an odd last row and column', () => {

	const input = new DataTexture( null, 1281, 721 );
	const node = lensBlur( texture( input ), float( - 2 ), new PerspectiveCamera(), {
		halfResolution: true, resolutionScale: 0.5, kernelRadius: 5
	} );
	const renderer = {
		backend: { device: { limits: { maxTextureDimension2D: 8192 } } },
		getRenderTarget() { throw new Error( 'sized' ); }
	};
	for ( const [ width, height ] of [ [ 1281, 721 ], [ 1282, 722 ], [ 257, 144 ], [ 1, 1 ] ] ) {

		Object.assign( input.image, { width, height } );
		assert.throws( () => node.updateBefore( { renderer } ), /sized/ );
		for ( const [ name, scale ] of [ [ 'original', 1 ], [ 'composite', 1 ], [ 'radius', 2 ], [ 'nearGather', 4 ], [ 'farGather', 4 ] ] ) {

			const target = node._targets[ name ];
			assert.deepEqual( [ target.width, target.height ], [ Math.ceil( width / scale ), Math.ceil( height / scale ) ] );

		}

	}
	node.dispose();
	input.dispose();

} );

test( 'the gather bound encloses blade tips and resets for a round aperture', () => {

	const input = new DataTexture( null, 512, 512 );
	const node = lensBlur( texture( input ), float( - 2 ), new PerspectiveCamera() );
	const renderer = {
		backend: { device: { limits: { maxTextureDimension2D: 8192 } } },
		getRenderTarget() { throw new Error( 'sized' ); }
	};

	for ( const blades of [ 3, 6, 9, 64, 0 ] ) {

		node.bladeCount = blades;
		for ( const curvature of [ 0.02, 0.15, 0.99 ] ) {

			node.bladeCurvature = curvature;
			assert.throws( () => node.updateBefore( { renderer } ), /sized/ );
			const { x: bound, z: arc, w: d } = node._outline.value;
			const angle = blades ? Math.PI / blades : 0;
			const tip = Math.sqrt( arc ** 2 - ( d * Math.sin( angle ) ) ** 2 ) - d * Math.cos( angle );
			assert.ok( bound >= tip && bound < tip + 0.002 );
			if ( ! blades ) assert.equal( bound, 1 );

		}

	}
	node.dispose();
	input.dispose();

} );

test( 'a refresh-limited target recovers from overload one step at a time', () => {

	for ( const rate of [ 59, 60 ] ) {

		const q = new LensQuality( 60 );
		q.reset( 'auto', 1920, 1080, 1 );
		run( q, 15, 6 );
		assert.equal( q.index, 0 );
		run( q, rate, 120 );
		assert.equal( q.pixelRatio, 1 );

	}

} );

test( 'a failed refresh-limited trial backs off, and sleep clears partial measurements', () => {

	const q = new LensQuality( 60 );
	q.reset( 'auto', 1920, 1080, 1 );
	run( q, 60, 17 );
	q.sample( 8000 );
	run( q, 60, 5 );
	assert.equal( q.level, 'medium' );
	run( q, 60, 16 );
	assert.equal( q.level, 'high' );
	for ( let frame = 0; frame < 90 && q.level === 'high'; frame ++ ) q.sample( 1000 / 45 );
	assert.equal( q.level, 'medium' );
	run( q, 60, 30 );
	assert.equal( q.level, 'medium' );
	run( q, 60, 10 );
	assert.equal( q.level, 'high' );

} );

test( 'Auto preserves one physical pixel in collapsed views and restores normal sizes', () => {

	const q = new LensQuality();
	const renderer = {

		setDrawingBufferSize( w, h, ratio ) {

			this.size = [ Math.floor( w * ratio ), Math.floor( h * ratio ) ];

		}

	};
	for ( const [ w, h ] of [ [ 960, 1 ], [ 1, 960 ] ] ) {

		q.reset( 'auto', w, h, 1 );
		run( q, 10, 2 );
		q.applyTo( renderer );
		assert.deepEqual( renderer.size, w === 1 ? [ 1, 768 ] : [ 768, 1 ] );

	}
	q.reset( 'auto', 960, 620, 1 );
	q.applyTo( renderer );
	assert.deepEqual( renderer.size, [ 960, 620 ] );

} );

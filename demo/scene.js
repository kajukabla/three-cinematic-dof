import * as T from 'three/webgpu';
import { normalView, positionViewDirection, vec3 } from 'three/tsl';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

// One stamped wheel with open spokes. Reuse its geometry at several depths.
function wheelGeometry() {

	const shape = new T.Shape();
	const tooth = Math.PI * 2 / 42;
	for ( let i = 0; i < 42; i ++ ) {

		for ( const [ fraction, radius ] of [ [ 0, 0.94 ], [ 0.22, 1 ], [ 0.54, 1 ], [ 0.76, 0.94 ] ] ) {

			const angle = tooth * ( i + fraction );
			const x = Math.cos( angle ) * radius, y = Math.sin( angle ) * radius;
			if ( i === 0 && fraction === 0 ) shape.moveTo( x, y );
			else shape.lineTo( x, y );

		}

	}
	shape.closePath();
	for ( let i = 0; i < 6; i ++ ) {

		const a = i * Math.PI / 3, b = a + Math.PI / 3;
		const hole = new T.Path();
		hole.absarc( 0, 0, 0.78, a + 0.08, b - 0.08 );
		hole.absarc( 0, 0, 0.26, b - 0.23, a + 0.23, true );
		hole.closePath();
		shape.holes.push( hole );

	}
	return new T.ExtrudeGeometry( shape, { depth: 0.085, bevelThickness: 0.012, bevelSize: 0.009, bevelSegments: 2, curveSegments: 6 } );

}

function clockwork( scene, brass, edge, enamel, target, eye ) {

	const frame = new T.Group();
	frame.position.copy( target );
	frame.lookAt( eye );
	scene.add( frame );

	const copper = new T.MeshStandardMaterial( { color: 0xb8704b, metalness: 0.85, roughness: 0.37 } );
	const pewter = new T.MeshStandardMaterial( { color: 0x537983, metalness: 0.84, roughness: 0.32 } );
	const ruby = new T.MeshStandardMaterial( { color: 0x9d0c25, emissive: 0x310217, roughness: 0.17 } );
	const wheel = wheelGeometry();
	const ring = new T.TorusGeometry( 0.853, 0.015, 8, 128 );
	const bearing = new T.TorusGeometry( 0.183, 0.035, 12, 48 );
	const axle = new T.CylinderGeometry( 0.15, 0.15, 0.5, 40 ).rotateX( Math.PI / 2 );
	const gem = new T.SphereGeometry( 0.101, 20, 12 ).scale( 1, 1, 0.55 );
	const pins = new T.CylinderGeometry( 0.035, 0.035, 0.027, 16 ).rotateX( Math.PI / 2 );

	function gear( x, y, z, radius, tilt, turn, metal ) {

		const group = new T.Group();
		group.position.set( x, y, z );
		group.rotation.set( 0.11, tilt, turn );
		group.scale.setScalar( radius );
		frame.add( group );

		function part( geometry, material, height ) {

			const mesh = new T.Mesh( geometry, material );
			mesh.position.z = height;
			group.add( mesh );

		}
		part( wheel, metal, 0 );
		part( ring, edge, 0.088 );
		part( bearing, brass, 0.12 );
		part( axle, edge, - 0.09 );
		part( gem, ruby, 0.16 );
		const rivets = new T.InstancedMesh( pins, brass, 6 );
		for ( let i = 0; i < 6; i ++ ) {

			const angle = i * Math.PI / 3;
			rivets.setMatrixAt( i, new T.Matrix4().makeTranslation( 0.85 * Math.cos( angle ), 0.85 * Math.sin( angle ), 0.1 ) );

		}
		group.add( rivets );
		return group.localToWorld( new T.Vector3( 0, 0, 0.16 ) );

	}

	// Keep the nearer bearing just below the face so the hands stay legible.
	const near = gear( 1.05, - 0.86, 1.8, 0.83, - 0.48, 0.39, brass );
	const far = gear( 1.05, 0.66, - 1.7, 1.04, - 0.26, - 0.3, copper );
	gear( - 2.05, 0.51, - 0.78, 0.95, 0.32, 0.25, pewter );
	gear( - 1.64, - 0.75, - 0.86, 0.44, 0.32, 0.15, brass );
	gear( 2.51, 0.58, - 1.36, 0.52, - 0.26, 0.6, pewter );
	gear( - 1.89, - 1.37, 1.22, 0.82, 0.46, 0.15, copper );

	// Recessed chapter rings and ribs behind the open spokes.
	const arc = new T.TorusGeometry( 1, 0.017, 8, 192 );
	for ( const size of [ 2.14, 2.26, 3.4 ] ) {

		const rail = new T.Mesh( arc, size === 2.14 ? brass : enamel );
		rail.scale.setScalar( size );
		rail.position.z = - 3;
		frame.add( rail );

	}
	const ribs = new T.InstancedMesh( new T.BoxGeometry( 0.045, 1, 0.09 ), pewter, 144 );
	for ( let i = 0; i < ribs.count; i ++ ) {

		const a = i * 2 * Math.PI / ribs.count;
		const matrix = new T.Matrix4().makeRotationZ( a ).setPosition( - Math.sin( a ) * 2.73, Math.cos( a ) * 2.73, - 3.05 );
		ribs.setMatrixAt( i, matrix.scale( new T.Vector3( 1, i % 6 === 0 ? 1.25 : 0.63, 1 ) ) );

	}
	frame.add( ribs );
	return [ near, far ];

}

// Printed enamel with recessed rings and fine guilloché lines. The canvas
// becomes a regular mipmapped surface, so its detail follows the lens.
function dialTexture() {

	const canvas = document.createElement( 'canvas' );
	canvas.width = canvas.height = 1024;
	const ctx = canvas.getContext( '2d' );
	ctx.translate( 512, 512 );
	const wash = ctx.createRadialGradient( - 145, - 165, 60, 0, 0, 510 );
	wash.addColorStop( 0, '#367282' );
	wash.addColorStop( 0.76, '#123946' );
	wash.addColorStop( 0.94, '#0a2635' );
	wash.addColorStop( 1, '#020918' );
	ctx.fillStyle = wash;
	ctx.fillRect( - 512, - 512, 1024, 1024 );
	ctx.strokeStyle = 'rgba(134, 225, 220, 0.31)';
	for ( let i = 0; i < 120; i ++ ) {

		ctx.rotate( Math.PI / 60 );
		ctx.beginPath();
		ctx.ellipse( 118, 0, 144, 50, 0, 0, Math.PI * 2 );
		ctx.stroke();

	}
	ctx.fillStyle = '#fff1c9';
	ctx.textAlign = 'center';
	ctx.textBaseline = 'middle';
	ctx.font = 'bold 78px serif';
	ctx.fillText( '12', 0, - 218 );
	ctx.fillText( '3', 216, 0 );
	ctx.fillText( '9', - 216, 0 );
	const map = new T.CanvasTexture( canvas );
	map.colorSpace = T.SRGBColorSpace;
	return map;

}

// A machined brass dial. All geometry and lighting are generated locally.
export function buildScene( scene, renderer, target, eye ) {

	const room = new RoomEnvironment();
	const pmrem = new T.PMREMGenerator( renderer );
	scene.environment = pmrem.fromScene( room ).texture;
	scene.environmentIntensity = 0.49;
	room.dispose();
	pmrem.dispose();
	scene.background = new T.Color( 0x101623 );

	const dial = new T.Group();
	dial.rotation.set( - 0.17, 0.18, 0.20 );
	scene.add( dial );
	const brass = new T.MeshStandardMaterial( { color: 0xe6b473, metalness: 0.82, roughness: 0.31 } );
	const enamel = new T.MeshStandardMaterial( { color: 0x164250, metalness: 0.36, roughness: 0.35 } );
	const edge = new T.MeshStandardMaterial( { color: 0x343c42, metalness: 0.9, roughness: 0.21 } );
	const glow = new T.MeshBasicMaterial( { color: new T.Color( 0.48, 1.1, 0.94 ) } );
	function add( geometry, material, z ) {

		const mesh = new T.Mesh( geometry, material );
		mesh.position.z = z;
		dial.add( mesh );
		return mesh;

	}

	function disc( radius, z, depth, material ) {

		add( new T.CylinderGeometry( radius, radius, depth, 128 ), material, z ).rotation.x = Math.PI / 2;

	}

	disc( 1.13, - 0.2, 0.62, edge );
	disc( 1.1, 0.12, 0.05, brass );
	disc( 1.04, 0.16, 0.04, enamel );
	const face = new T.MeshStandardMaterial( { map: dialTexture(), roughness: 0.47, metalness: 0.23 } );
	add( new T.CircleGeometry( 1.032, 128 ), face, 0.182 );
	for ( const r of [ 0.3, 0.69, 0.73, 1.02, 1.065, 1.12 ] ) {

		add( new T.TorusGeometry( r, r > 1 ? 0.022 : 0.008, 12, 144 ), brass, 0.19 );

	}

	for ( const [ count, r, length, width, material ] of [
		[ 120, 0.94, 0.08, 0.012, brass ], [ 12, 0.87, 0.19, 0.044, glow ],
		[ 60, 0.62, 0.052, 0.009, brass ], [ 144, 1.13, 0.026, 0.018, edge ]
	] ) {

		const ticks = new T.InstancedMesh( new T.BoxGeometry( width, length, r > 1 ? 0.5 : 0.02 ), material, count );
		for ( let i = 0; i < count; i ++ ) {

			const a = i * Math.PI * 2 / count;
			ticks.setMatrixAt( i, new T.Matrix4().makeRotationZ( a ).setPosition( - Math.sin( a ) * r, Math.cos( a ) * r, r > 1 ? - 0.2 : 0.21 ) );

		}
		dial.add( ticks );

	}

	for ( const [ a, length, z ] of [ [ 1.03, 0.58, 0.26 ], [ - 0.98, 0.82, 0.32 ] ] ) {

		const hand = add( new T.BoxGeometry( 0.06, length, 0.04 ).translate( 0, length / 2, 0 ), brass, z );
		hand.rotation.z = a;
		const inlay = new T.BoxGeometry( 0.018, length - 0.22, 0.006 ).translate( 0, length / 2 + 0.05, 0 );
		add( inlay, glow, z + 0.022 ).rotation.z = a;

	}
	disc( 0.115, 0.34, 0.13, brass );
	disc( 0.07, 0.41, 0.02, enamel );
	// A recessed seconds register gives the focus pull a finer scale to resolve.
	const red = new T.MeshStandardMaterial( { color: 0xff4933, roughness: 0.31 } );
	const seconds = new T.Group();
	seconds.position.set( 0, - 0.39, 0.23 );
	dial.add( seconds );
	seconds.add( new T.Mesh( new T.CircleGeometry( 0.23, 64 ), edge ) );
	seconds.add( new T.Mesh( new T.TorusGeometry( 0.23, 0.014, 8, 64 ), brass ) );
	const marks = new T.InstancedMesh( new T.BoxGeometry( 0.006, 0.022, 0.008 ), glow, 60 );
	for ( let i = 0; i < marks.count; i ++ ) {

		const a = Math.PI * 2 * i / marks.count;
		const matrix = new T.Matrix4().makeRotationZ( a ).setPosition( - Math.sin( a ) * 0.19, Math.cos( a ) * 0.19, 0.005 );
		marks.setMatrixAt( i, matrix.scale( new T.Vector3( 1, i % 5 ? 1 : 2, 1 ) ) );

	}
	seconds.add( marks );
	const needle = new T.Mesh( new T.BoxGeometry( 0.014, 0.24, 0.01 ).translate( 0, 0.068, 0.02 ), red );
	needle.rotation.z = - 2.2;
	seconds.add( needle );
	seconds.add( new T.Mesh( new T.SphereGeometry( 0.027, 16, 8 ).translate( 0, 0, 0.022 ), brass ) );

	const [ near, far ] = clockwork( scene, brass, edge, enamel, target, eye );
	const key = new T.DirectionalLight( 0xffebd2, 1.65 );
	key.position.set( - 2, 4, 5 );
	scene.add( key );
	const rim = new T.DirectionalLight( 0x70d8ff, 2.4 );
	rim.position.set( 2, 2, - 3 );
	scene.add( rim );
	const fill = new T.PointLight( 0xffbe78, 6, 5 );
	fill.position.set( - 1.7, 1.6, 1.9 );
	scene.add( fill );

	const lamp = new T.MeshBasicNodeMaterial();
	lamp.colorNode = vec3( normalView.dot( positionViewDirection ).smoothstep( 0, 0.97 ) );
	const lights = new T.InstancedMesh( new T.SphereGeometry( 0.045, 24, 16 ), lamp, 120 );
	const palette = [ 0xff9955, 0xffc484, 0x56ddec, 0x6588fe ];
	let seed = 7;
	const random = () => ( seed = seed * 16807 % 2147483647 ) / 2147483647;
	for ( let i = 0; i < lights.count; i ++ ) {

		const angle = random() * Math.PI * 2, r = 1.8 + 6 * random();
		const z = - 2 - random() * 10;
		lights.setMatrixAt( i, new T.Matrix4().makeTranslation( Math.cos( angle ) * r, Math.sin( angle ) * r * 0.55, z ) );
		lights.setColorAt( i, new T.Color( palette[ i % 4 ] ).multiplyScalar( 15 + 48 * random() ) );

	}
	scene.add( lights );
	const center = dial.localToWorld( new T.Vector3( 0, 0, 0.26 ) );
	return [ center, near, center, far ];

}

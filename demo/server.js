import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath( new URL( '../', import.meta.url ) );
const types = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' };

// Use a local asset copy when available. Fresh checkouts load only the
// files requested by Orbital from their original distributors.
const model = 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/6927e3f720516e33929f0361d564a2c075f4b3d2/Models/DamagedHelmet/glTF/';
const hdri = 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/moonless_golf_1k.hdr';

export function serve( port = 0 ) {

	const server = createServer( async ( request, response ) => {

		try {

			const url = new URL( request.url, 'http://localhost' );
			const name = url.pathname;
			const file = resolve( root, name === '/' ? 'demo/index.html' : '.' + name );
			if ( /^\/demo\/assets\/(DamagedHelmet\.(gltf|bin)|Default_(AO|albedo|emissive|metalRoughness|normal)\.jpg|moonless_golf_1k\.hdr)$/.test( name ) ) {

				const data = await readFile( file ).catch( () => null );
				if ( data ) {

					const type = { '.gltf': 'model/gltf+json', '.jpg': 'image/jpeg' };
					response.writeHead( 200, { 'Content-Type': type[ extname( file ) ] || 'application/octet-stream' } );
					response.end( data );

				} else {

					const source = name.endsWith( '.hdr' ) ? hdri : model + name.split( '/' ).pop();
					response.writeHead( 302, { Location: source } ).end();

				}
				return;

			}
			const mime = types[ extname( file ) ];
			if ( ! file.startsWith( root ) || ! mime ) throw new Error();
			const data = await readFile( file );
			response.writeHead( 200, { 'Content-Type': mime, 'Cache-Control': 'no-store' } );
			response.end( data );

		} catch {

			response.writeHead( 404 ).end();

		}

	} );
	return server.listen( port, '127.0.0.1' );

}

if ( process.argv[ 1 ] === fileURLToPath( import.meta.url ) ) {

	const server = serve( 8080 );
	server.once( 'listening', () => console.log( 'http://127.0.0.1:8080/' ) );

}

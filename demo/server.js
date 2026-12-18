import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath( new URL( '../', import.meta.url ) );
const types = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' };

export function serve( port = 0 ) {

	const server = createServer( async ( request, response ) => {

		try {

			const url = new URL( request.url, 'http://localhost' );
			const name = url.pathname;
			const file = resolve( root, name === '/' ? 'demo/index.html' : '.' + name );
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

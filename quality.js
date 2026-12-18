// The first two steps let Auto reduce resolution further under sustained load.
// Keep the same budgets for explicit choices so Low cannot restore native DPR.
const steps = [
	[ 'low', 0.4, 200000 ],
	[ 'low', 0.5, 360000 ],
	[ 'low', 0.64, 600000 ],
	[ 'medium', 0.8, 1150000 ],
	[ 'high', 1, 2073600 ]
];

export class LensQuality {

	constructor( targetFPS = 30 ) {

		if ( ! Number.isFinite( targetFPS ) || targetFPS <= 0 ) throw new RangeError( 'Expected a positive frame rate.' );
		this.targetFPS = targetFPS;
		this.reset( 'auto', 1, 1, 1 );

	}

	reset( mode, width, height, dpr ) {

		if ( ! [ width, height, dpr ].every( v => Number.isFinite( v ) && v > 0 ) ) throw new RangeError( 'Invalid viewport.' );
		const pixels = width * height * dpr ** 2;
		let index = mode === 'auto' ? ( pixels > steps[ 3 ][ 2 ] ? 3 : 4 ) : steps.findLastIndex( s => s[ 0 ] === mode );
		if ( index < 0 ) throw new RangeError( 'Unknown quality.' );

		// Keep an emergency reduction if a user locks Auto Low at the same size.
		if ( mode === 'low' && this.pixels === pixels && this.index < index ) index = this.index;
		this.mode = mode;
		this.pixels = pixels;
		this.width = width;
		this.height = height;
		this.dpr = dpr;
		this.ratios = steps.map( ( [ , scale, budget ] ) => Math.min(
			dpr * scale, Math.sqrt( budget / ( width * height ) ), 4096 * scale / Math.max( width, height )
		) );
		this.layoutHeight = Math.ceil( height * this.ratios.at( - 1 ) );
		this.upgradeDelay = 7500;
		this.sinceUpgrade = Infinity;
		this.select( index );

	}

	// Three floors each scaled dimension. A collapsed panel still needs one
	// physical pixel on each axis. Leave CSS sizing to the application.
	applyTo( renderer ) {

		const minimum = Math.ceil( 1 / this.pixelRatio );
		renderer.setDrawingBufferSize( Math.max( this.width, minimum ), Math.max( this.height, minimum ), this.pixelRatio );

	}

	select( index ) {

		this.index = index;
		this.level = steps[ index ][ 0 ];
		this.pixelRatio = this.ratios[ index ];
		this.restart();

	}

	restart() {

		this.elapsed = - 250;
		this.frames = this.fastTime = this.stableTime = 0;

	}

	// Pass elapsed milliseconds from rendered frames. Returns true on a change.
	sample( dt ) {

		if ( this.mode !== 'auto' || ! Number.isFinite( dt ) || dt <= 0 ) return false;
		// A suspended tab or a sleeping machine is not a slow GPU.
		if ( dt > 1000 ) {

			this.restart();
			return false;

		}

		dt = Math.min( dt, 250 );
		this.sinceUpgrade += dt;
		if ( this.elapsed < 0 ) {

			this.elapsed = Math.min( 0, this.elapsed + dt );
			return false;

		}

		this.elapsed += dt;
		this.frames ++;
		if ( this.elapsed < 1250 ) return false;

		const duration = this.elapsed;
		const fps = Math.round( 1000 * this.frames / this.elapsed );
		this.elapsed = this.frames = 0;
		// Allow a missed refresh in a measurement window at high targets.
		const meetsTarget = fps >= Math.ceil( this.targetFPS * 0.98 );
		if ( ! meetsTarget && this.index > 0 ) {

			if ( this.sinceUpgrade < 8000 ) this.upgradeDelay = Math.min( 120000, this.upgradeDelay * 2 );
			this.sinceUpgrade = Infinity;
			this.select( this.index - 1 );
			return true;

		}

		if ( this.index === steps.length - 1 ) return false;
		const ratio = ( this.ratios[ this.index + 1 ] / this.pixelRatio ) ** 2;
		const threshold = Math.ceil( this.targetFPS * Math.max( 1.3, ratio ) );
		this.fastTime = fps >= threshold ? this.fastTime + duration : 0;
		// Vsync can hide all headroom. After a longer stable interval, try
		// just one step. A slow first window rolls it back and doubles the wait.
		this.stableTime = meetsTarget ? this.stableTime + duration : 0;
		if ( this.fastTime < this.upgradeDelay && this.stableTime < this.upgradeDelay * 2.5 ) return false;

		this.sinceUpgrade = 0;
		this.select( this.index + 1 );
		return true;

	}

}

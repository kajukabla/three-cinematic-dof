import { Node, NodeMaterial, NodeUpdateType, RenderTarget, Vector2, Vector4, HalfFloatType, LinearMipmapLinearFilter, QuadMesh, RendererUtils, warnOnce } from 'three/webgpu';
import { convertToTexture, nodeObject, Fn, uniform, ceil, texture, passTexture, outputStruct, property, bool, float, int, ivec2, vec2, vec3, vec4, uv, Loop, If, min, max, abs, clamp, sqrt, exp, floor, smoothstep, mix, step, luminance, log2, dot, PI } from 'three/tsl';

const _quadMesh = /*@__PURE__*/ new QuadMesh();

// The constants below that are lengths are in pixels of the output on purpose: they describe what a pixel can show
// (where blur becomes visible, how wide an anti-aliased edge is) or they cap the work per pixel.

// Blur radius where a pixel starts / finishes to leave the sharp picture and become a disc.
const FOCUS_START = 1;
const FOCUS_END = 2;

// Crossfade adjacent cell sizes over the last eighth of each band. The
// single-pixel band retains its own focus transition and exact coverage.
const BAND_START = 0.875;

// Size of a cell of the occupancy mask. Smaller cells cost more in the mask passes, larger ones skip less.
const MASK_CELL = 16;

// Cells above this size are put together from parts of this size (the cells of the occupancy mask), see `_partsMaterial()`.
const PART = MASK_CELL;
const PART_LEVEL = Math.log2( PART ) + 1; // the first level with cells above `PART`

// The levels with cells up to this size have a finer occupancy mask, with cells of this size, see `_fineMaterial()`.
const FINE_CELL = 4;
const FINE_LEVELS = Math.log2( FINE_CELL ) + 1;

// Levels from this one on are gathered on a grid of half the resolution: their sources are cells of eight pixels and
// more, and what they add to the picture is smooth at the scale of two pixels.
const COARSE_LEVEL = 3;
const COARSE_SCALE = 0.5;

// The masks keep one bit per level in a half float, which holds whole numbers up to 2048.
const MAX_LEVELS = 11;
const _levelsFor = ( radius, kernel ) => Math.min( Math.max( 0, Math.ceil( Math.log2( radius / ( kernel - 1 ) ) ) ) + 1, MAX_LEVELS );

// How far the picture behind a blurred near object is looked for on either side of it, and how far pixel by pixel.
// A cap on the work per pixel: a wider object hides its middle from the lens as well.
const BEHIND_REACH = 96;
const BEHIND_FINE = 16;

// Blur radius at which a pixel in front of the focus plane counts 1/e as what is behind a nearer object.
const BEHIND_RADIUS = 8;

// Number of levels of the pyramid that fills in what near objects hide.
const FILL_LEVELS = 7;

// A sum of coverage above `FULL` counts as closed: the discs of a closed surface add up to one only within a few percent.
// In front of the focus plane up to a tenth is missing where the blur radius changes fast across a surface.
const FULL = 0.95;
const FULL_NEAR = 0.87;

// When less than this share of the surroundings of a pixel is in sight of a level, the place is filled in instead.
const VISIBLE_MIN = 0.1;

// A source counts for the range of blur radii of a level from this coverage on.
const RADII_MIN = 0.002;

// The eight pixels around a pixel.
const _AROUND = [[ 1, 0 ], [ - 1, 0 ], [ 0, 1 ], [ 0, - 1 ], [ 1, 1 ], [ - 1, - 1 ], [ 1, - 1 ], [ - 1, 1 ]];

// The render targets (all half float), in the order their passes run: number of textures, and the textures with mipmaps.
const TARGETS = {
	original: [ 1 ], // full color and signed radius before optional reduction
	radius: [ 1 ], // color and signed blur radius per pixel
	behind: [ 1 ], // the same without the thin blurred objects in front of the focus plane
	sources: [ 2 ], // fine mask, near and far: reach of the sources in a cell per level, and the levels present
	sourcesRows: [ 2 ], // the same for all cells within reach along the row
	presence: [ 1 ], // occupancy mask: the levels that have sources in a mask cell, near and far
	nearParts: [ 4 ], // sums over squares of `PART` pixels for the large cells in front, the levels side by side
	cells: [ 4 ], // shared by the near and far gathers, in that order
	reachRows: [ 1 ], // the levels with sources within reach along the row
	reach: [ 1 ], // the levels with sources within reach
	coarseNear: [ 4 ], // the coarse levels in front, on top of each other on the coarse grid, their surface left open
	nearGather: [ 2 ], // with `resolutionScale` below 1: the light in front on the smaller grid
	near: [ 2, [ 1 ]], // the blurred light in front of the focus plane; its blur radius and coverage, and where its sources are
	coarseFar: [ 3 ], // what each coarse level behind gives, in a grid of tiles
	farGather: [ 1 ], // with `resolutionScale` below 1: the light behind on the smaller grid
	far: [ 1 ], // the blurred light behind the focus plane
	fill: [ 2, [ 0, 1 ]], // at half the resolution: what is in sight behind the near objects, and what of it is sharp
	composite: [ 1 ] // the result
};

// Weight of a color when positions and radii are averaged: what is bright is what shows.
const _importance = ( color ) => {

	const l = luminance( max( color, vec3( 0 ) ) );

	// Keep HDR peaks proportional as they move between cells. Compressing bright
	// samples here shifts the disc center toward the dim pixels in the cell.
	// The sum of PART² weights must fit in the half-float near-parts texture.
	return min( l, 255 ).add( 1e-3 );

};

// Coverage of a pixel by the discs of one level.
const _coverage = ( sum, full = FULL ) => min( sum.div( mix( 1, full, smoothstep( full === FULL ? 0.7 : full - 0.1, full, sum ) ) ), 1 );

// Colors are averaged in a compressed range where a guess is wanted, not a sum of light.
const _compress = ( color ) => color.div( luminance( max( color, vec3( 0 ) ) ).add( 1 ) );

const _expand = ( color ) => color.div( max( float( 1 ).sub( luminance( max( color, vec3( 0 ) ) ) ), 1e-3 ) );

// The material of one pass. A pass that writes several textures gives them as `outputs`: its node only assigns them.
const _passMaterial = ( name, node, outputs = null ) => {

	const material = new NodeMaterial();
	material.name = name;

	if ( outputs === null ) {

		material.fragmentNode = node;

	} else {

		material.colorNode = node;
		material.outputNode = outputStruct( ...outputs );

	}

	return material;

};

/**
 * @typedef {Object} LensBlurNodeOptions
 * @property {number} [focusDistance=camera.focus] - Focus distance along the view axis in world units.
 * @property {number} [fStop=2.8] - The f-stop of the lens (focal length divided by the diameter of the aperture).
 * @property {?number} [focalLength=null] - Focal length in millimeters. `null` takes it from the camera.
 * @property {number} [worldScale=1] - Size of one world unit in meters.
 * @property {number} [bladeCount=0] - Number of aperture blades. Fewer than three gives a round aperture.
 * @property {number} [bladeRotation=0] - Rotation of the aperture blades in radians.
 * @property {number} [bladeCurvature=0.5] - Curvature of the blade edges: `0` gives straight edges, `1` a circle.
 * @property {number} [anamorphicSqueeze=1] - The aperture is this many times narrower horizontally.
 * @property {number} [maxBlur=0.12] - Largest blur radius behind the focus plane as a fraction of the picture height.
 * @property {number} [maxNearBlur=0.2] - Largest blur radius in front of the focus plane as a fraction of the picture height.
 * @property {number} [kernelRadius=7] - Reach of the gather in cells, from 3 to 16: larger is finer and slower.
 * @property {boolean} [halfResolution=false] - Halve each working dimension at construction. Keep full-sized input and output.
 * @property {number} [resolutionScale=1] - Resolution of the two gather passes relative to the working grid, from `0.25` to `1`.
 */

/**
 * Post processing node for a thin lens blur: depth of field with bokeh.
 *
 * Gather sources by blur radius in one-octave bands, then composite front to back around the
 * focus plane. Hidden detail is estimated from neighboring pixels. For a cheaper effect use `DepthOfFieldNode`.
 *
 * Supply opaque, anti-aliased linear color and negative view-space Z from the same perspective camera. The output
 * is opaque. Composite transparent layers separately. Focus is clamped to at least 1.01 focal lengths.
 *
 * References:
 * - Kraus, Strengert 2007, {@link https://doi.org/10.1111/j.1467-8659.2007.01088.x} (levels by powers of two of the
 * blur radius, compositing, filling of what near objects hide).
 * - Jimenez 2014, {@link https://www.iryoku.com/next-generation-post-processing-in-call-of-duty-advanced-warfare}
 * (scatter-as-gather, energy of a disc, adding the sources of one layer).
 * - Abadie 2018, "A Life of a Bokeh", {@link https://advances.realtimerendering.com/s2018/index.htm} (coverage of a
 * disc edge).
 * - McGuire et al. 2012, {@link https://casual-effects.com/research/McGuire2012Blur/index.html} (low resolution
 * summary to skip work).
 * - Gortler et al. 1996, "The Lumigraph", {@link https://doi.org/10.1145/237170.237200} (filling from a pyramid).
 * - Cook, Porter, Carpenter 1984, {@link https://doi.org/10.1145/800031.808590} (what hides a point is decided per
 * point of the aperture).
 * - Porter, Duff 1984, {@link https://doi.org/10.1145/800031.808606} (a layer over the layers behind it).
 * - Chuang, Curless, Salesin, Szeliski 2001, {@link https://grail.cs.washington.edu/projects/digital-matting/image-matting/}
 * (equation 10: the share of a foreground color in a pixel).
 * - Karis 2013, {@link http://graphicrants.blogspot.com/2013/12/tone-mapping.html} (weighting bright samples by
 * `1 / ( 1 + luma )`; squared here where a light must not be continued behind an object).
 *
 * @augments Node
 * @example import { lensBlur } from 'three-cinematic-dof';
 */
class LensBlurNode extends Node {

	static get type() {

		return 'LensBlurNode';

	}

	/**
	 * Constructs a new lens blur node.
	 *
	 * @param {TextureNode} textureNode - The texture node that represents the input of the effect (linear HDR).
	 * @param {Node<float>} viewZNode - Represents the viewZ depth values of the scene.
	 * @param {PerspectiveCamera} camera - The camera the scene is rendered with.
	 * @param {LensBlurNodeOptions} [options] - Lens and quality settings.
	 */
	constructor( textureNode, viewZNode, camera, options = {} ) {

		super( 'vec4' );

		const {
			focusDistance = camera.focus,
			fStop = 2.8,
			focalLength = null,
			worldScale = 1,
			bladeCount = 0,
			bladeRotation = 0,
			bladeCurvature = 0.5,
			anamorphicSqueeze = 1,
			maxBlur = 0.12,
			maxNearBlur = 0.2,
			kernelRadius = 7,
			resolutionScale = 1,
			halfResolution = false
		} = options;

		/**
		 * The texture node that represents the input of the effect.
		 *
		 * @type {TextureNode}
		 */
		this.textureNode = textureNode;

		/**
		 * Represents the viewZ depth values of the scene.
		 *
		 * @type {Node<float>}
		 */
		this.viewZNode = viewZNode;

		/**
		 * The camera the scene is rendered with.
		 *
		 * @type {PerspectiveCamera}
		 */
		this.camera = camera;

		/**
		 * Focus distance along the view axis in world units.
		 *
		 * @type {UniformNode<float>}
		 */
		this.focusDistance = uniform( focusDistance );

		/**
		 * The f-stop of the lens (focal length divided by the diameter of the aperture).
		 *
		 * @type {UniformNode<float>}
		 * @default 2.8
		 */
		this.fStop = uniform( fStop );

		/**
		 * Anamorphic squeeze: the aperture is this many times narrower horizontally.
		 *
		 * @type {UniformNode<float>}
		 * @default 1
		 */
		this.anamorphicSqueeze = uniform( anamorphicSqueeze );

		this._squeeze = max( this.anamorphicSqueeze, 1 );

		/**
		 * Focal length in millimeters. `null` takes it from the camera (`camera.getFocalLength()`).
		 *
		 * @type {?number}
		 * @default null
		 */
		this.focalLength = focalLength;

		/**
		 * Size of one world unit in meters.
		 *
		 * @type {number}
		 * @default 1
		 */
		this.worldScale = worldScale;

		/**
		 * Blade count. Values below three give a circle.
		 *
		 * @type {number}
		 * @default 0
		 */
		this.bladeCount = bladeCount;

		/**
		 * Rotation of the aperture blades in radians.
		 *
		 * @type {number}
		 * @default 0
		 */
		this.bladeRotation = bladeRotation;

		/**
		 * Curvature of the blade edges: `0` gives a polygon with straight edges, `1` a circle. The outline is solved
		 * for on the CPU, so that the aperture keeps the area the f-stop gives it.
		 *
		 * @type {number}
		 * @default 0.5
		 */
		this.bladeCurvature = bladeCurvature;

		/**
		 * Far radius limit as a fraction of image height.
		 *
		 * @type {number}
		 * @default 0.12
		 */
		this.maxBlur = maxBlur;

		/**
		 * Near radius limit as a fraction of image height, at least `maxBlur`.
		 *
		 * @type {number}
		 * @default 0.2
		 */
		this.maxNearBlur = maxNearBlur;

		/**
		 * Gather radius in cells, clamped to 3–16. Higher values resolve finer detail inside discs.
		 *
		 * @type {number}
		 * @default 7
		 */
		this.kernelRadius = kernelRadius;

		/**
		 * Gather resolution from 0.25 to 1. Lower values soften disc edges while preserving sharp detail.
		 *
		 * @type {number}
		 * @default 1
		 */
		this.resolutionScale = resolutionScale;

		// Keep the focus transition in output pixels even on a reduced grid.
		this._halfResolution = halfResolution;
		this._pixelScale = halfResolution ? 0.5 : 1;
		this._focusStart = FOCUS_START * this._pixelScale;
		this._focusEnd = FOCUS_END * this._pixelScale;
		this._blurWeight = radius => smoothstep( this._focusStart, this._focusEnd, radius );

		this._levels = 0;
		this._farLevels = 0;
		this._kernel = 0;

		/** Reserve bands for this maximum adaptive render height in pixels. */
		this.layoutHeight = 0;
		this._blades = 0;
		this._scale = 1;
		this._coarseFar = 0;
		this._backend = null;
		this._textureLimit = Infinity;
		this._rendererState = {};

		// Uniform sizes and offsets allow resizing without recompiling.
		this._fullSize = uniform( new Vector2() );
		this._size = uniform( new Vector2() );
		this._gatherSize = uniform( new Vector2( 1, 1 ) );
		this._coarseSize = uniform( new Vector2( 1, 1 ) );
		this._farGrid = uniform( new Vector2( 1, 1 ) );
		this._farSize = uniform( new Vector2( 1, 1 ) );
		this._farEdge = uniform( new Vector2() );
		this._maskSize = uniform( new Vector2() );
		this._fineSize = uniform( new Vector2( 1, 1 ) );
		this._cellsSize = uniform( new Vector2( 1, 1 ) );
		this._partsSize = uniform( new Vector2( 1, 1 ) );
		this._levelSizes = [];
		this._levelOffsets = [];

		this._projScale = uniform( 1 );
		// Lens distances are in world units. Blur limits are in pixels.
		this._focus = uniform( 1 );
		this._aperture = uniform( 0 );
		this._maxBlurPx = uniform( 1 );
		this._maxNearPx = uniform( 1 );

		// Maximum radius, rotation, arc radius and offset of the arc center.
		this._lastCurvature = null;
		this._outline = uniform( new Vector4( 1, 0, 1, 0 ) );
		this._bladeEdges = [];
		this._edgeCos = uniform( 1 );

		this._targets = {};

		for ( const name in TARGETS ) {

			const [ count, mipmaps = [] ] = TARGETS[ name ];
			const target = this._targets[ name ] = new RenderTarget( 1, 1, { depthBuffer: false, type: HalfFloatType, count } );

			for ( let i = 0; i < count; i ++ ) {

				target.textures[ i ].name = 'LensBlur.' + name[ 0 ].toUpperCase() + name.slice( 1 ) + ( count > 1 ? '.' + i : '' );
				target.textures[ i ].generateMipmaps = mipmaps.includes( i );

				if ( mipmaps.includes( i ) ) target.textures[ i ].minFilter = LinearMipmapLinearFilter;

			}

		}

		this._materials = null;

		this._textureNode = passTexture( this, this._targets.composite.texture );

		this._originalTex = texture( this._targets.original.texture );
		this._radiusTex = texture( this._targets.radius.texture );
		this._behindTex = texture( this._targets.behind.texture );

		/**
		 * Run the passes once per frame.
		 *
		 * @type {string}
		 * @default 'frame'
		 */
		this.updateBeforeType = NodeUpdateType.FRAME;

	}

	/**
	 * Returns the result of the effect as a texture node.
	 *
	 * @return {PassTextureNode} A texture node that represents the result of the effect.
	 */
	getTextureNode() {

		return this._textureNode;

	}

	/**
	 * Sets the size of the effect.
	 *
	 * @param {number} width - The width of the effect.
	 * @param {number} height - The height of the effect.
	 */
	setSize( width, height ) {

		const targets = this._targets;
		const resize = ( names, w, h, size = null ) => {

			for ( const name of names ) targets[ name ].setSize( w, h );

			if ( size !== null ) size.value.set( w, h );

		};

		resize( [ 'composite' ], width, height, this._fullSize );

		if ( this._halfResolution ) {

			resize( [ 'original' ], width, height );
			width = Math.ceil( width / 2 );
			height = Math.ceil( height / 2 );

		}

		resize( [ 'radius', 'behind', 'near', 'far' ], width, height, this._size );
		resize( [ 'fill' ], Math.ceil( width / 2 ), Math.ceil( height / 2 ) );

		// the grid of the gather passes, which have targets of their own only at a lower resolution
		const gw = Math.ceil( width * this._scale ), gh = Math.ceil( height * this._scale );

		this._gatherSize.value.set( gw, gh );
		resize( [ 'nearGather', 'farGather' ], this._scale < 1 ? gw : 1, this._scale < 1 ? gh : 1 );

		// the coarse grid: one picture in front of the focus plane, one per coarse level behind
		const kw = Math.ceil( gw * COARSE_SCALE ), kh = Math.ceil( gh * COARSE_SCALE );
		const coarseNear = this._levels > COARSE_LEVEL;

		this._coarseSize.value.set( kw, kh );
		resize( [ 'coarseNear' ], coarseNear ? kw : 1, coarseNear ? kh : 1 );
		// Pack whole levels with as few unused tiles as possible. Only shrink a tile if no layout fits.
		const grid = this._farGrid.value, count = Math.max( this._coarseFar, 1 );
		let best = 0, slots = Infinity;

		for ( let x = 1; x <= count; x ++ ) {

			const y = Math.ceil( count / x );
			const scale = Math.min( 1, this._textureLimit / ( x * kw ), this._textureLimit / ( y * kh ) );

			if ( scale > best || ( scale === best && x * y <= slots ) ) {

				grid.set( x, y );
				best = scale;
				slots = x * y;

			}

		}

		const w = this._coarseFar ? Math.min( kw, Math.floor( this._textureLimit / grid.x ) ) : 1;
		const h = this._coarseFar ? Math.min( kh, Math.floor( this._textureLimit / grid.y ) ) : 1;

		this._farSize.value.set( w, h );
		// Clamp a half texel plus two float32 ulps inside shared edges.
		const inset = ( size, tiles ) => tiles === 1 ? 0 : Math.min( 0.5, 0.5 / size + tiles * 2 ** - 22 );
		this._farEdge.value.set( inset( w, grid.x ), inset( h, grid.y ) );
		resize( [ 'coarseFar' ], w * grid.x, h * grid.y );

		// the masks
		const mw = Math.ceil( width / MASK_CELL ), mh = Math.ceil( height / MASK_CELL );

		resize( [ 'presence', 'reachRows', 'reach' ], mw, mh, this._maskSize );
		resize( [ 'sources', 'sourcesRows' ], Math.ceil( width / FINE_CELL ), Math.ceil( height / FINE_CELL ), this._fineSize );
		resize( [ 'nearParts' ], Math.max( mw * this._partLevels(), 1 ), this._partLevels() > 0 ? mh : 1, this._partsSize );

		// the cells: the levels above the first side by side
		let offset = 0;

		for ( let i = 0; i < this._levels; i ++ ) {

			const w = Math.ceil( width / ( 1 << i ) );

			this._levelSizes[ i ].value.set( w, Math.ceil( height / ( 1 << i ) ) );
			this._levelOffsets[ i ].value = offset;

			if ( i > 0 ) offset += w;

		}

		resize( [ 'cells' ], Math.max( offset, 1 ), Math.ceil( height / 2 ), this._cellsSize );

	}

	/**
	 * The number of levels whose cells are larger than `PART` pixels.
	 *
	 * @private
	 * @return {number}
	 */
	_partLevels() {

		return Math.max( this._levels - PART_LEVEL, 0 );

	}

	/**
	 * The number of blades that shape the aperture. 0: the aperture is a circle.
	 *
	 * @private
	 * @return {number}
	 */
	_bladeCount() {

		const n = Math.round( this.bladeCount );
		if ( ! Number.isFinite( n ) || n > 64 ) throw new RangeError( 'LensBlurNode: Expected a finite blade count up to 64.' );

		return n < 3 || this.bladeCurvature > 0.999 ? 0 : n;

	}

	/**
	 * Updates the outline of the aperture from the blade settings.
	 *
	 * @private
	 * @param {number} n - Active blade count, zero for a circle.
	 */
	_updateOutline( n ) {

		const curvature = Math.min( Math.max( this.bladeCurvature, 0.02 ), 1 ); // an edge that is all but straight is drawn as a very flat arc

		if ( n === this._blades && this._lastCurvature === curvature && this._outline.value.y === this.bladeRotation ) return;

		this._blades = n;
		this._lastCurvature = curvature;

		if ( n === 0 ) {

			this._outline.value.set( 1, this.bladeRotation, 1, 0 );
			return;

		}

		const sector = 2 * Math.PI / n;

		// Every blade edge is an arc of a circle of radius `arc` whose center is pushed `d` away from the axis. In the
		// direction `a` from the middle of an edge the outline is at -d cos( a ) + sqrt( arc^2 - d^2 sin^2( a ) ). The
		// f-stop fixes the area of the aperture, whatever its shape: `d` is chosen so that the area is that of the unit circle.
		const arc = 1 / curvature;

		const area = ( d ) => {

			let sum = 0;

			for ( let i = 0; i < 64; i ++ ) {

				const a = ( ( i + 0.5 ) / 64 - 0.5 ) * sector;
				const r = - d * Math.cos( a ) + Math.sqrt( arc * arc - d * d * Math.sin( a ) * Math.sin( a ) );
				sum += r * r;

			}

			return sum * Math.PI / 64;

		};

		// the area falls as the centers move out: bisect
		let lo = 0, hi = arc;

		for ( let i = 0; i < 40; i ++ ) {

			const mid = ( lo + hi ) / 2;
			if ( area( mid ) > Math.PI ) lo = mid; else hi = mid;

		}

		// The arc reaches its maximum halfway between adjacent blade normals.
		// Evaluate the same radius as _outlineAt() there, with room for float32
		// rounding at the flattest allowed curvature (arc radius 50).
		const d = ( lo + hi ) / 2, c = Math.cos( sector / 2 );
		const tip = Math.sqrt( arc * arc - d * d * ( 1 - c * c ) ) - d * c;
		this._outline.value.set( tip + 0.001, this.bladeRotation, arc, d );
		this._edgeCos.value = c;

		for ( let i = 0; i < n; i ++ ) {

			const angle = this.bladeRotation + ( i + 0.5 ) * sector;

			this._bladeEdges[ i ].value.set( Math.cos( angle ), Math.sin( angle ) );

		}

		// Repeating an edge leaves the maximum dot product unchanged.
		for ( let i = n; i < this._bladeEdges.length; i ++ ) this._bladeEdges[ i ].value.copy( this._bladeEdges[ 0 ].value );

	}

	/**
	 * Synchronizes the lens before a pass that needs the current blur radius.
	 *
	 * @param {number} [height] - Physical input height in pixels.
	 */
	updateLens( height = this.textureNode.value.image.height ) {

		const focal = ( this.focalLength !== null ? this.focalLength : this.camera.getFocalLength() ) / 1000 / this.worldScale;
		const focus = Math.max( this.focusDistance.value, focal * 1.01 );
		const stop = this.fStop.value;

		if ( ! Number.isFinite( focal ) || focal <= 0 || ! Number.isFinite( this.focusDistance.value ) || ! Number.isFinite( stop ) || stop <= 0 || this.worldScale <= 0 ) {

			throw new RangeError( 'LensBlurNode: Expected a finite focus distance and positive finite world scale, focal length and f-stop.' );

		}

		this._focus.value = focus;
		this._aperture.value = focal / ( 2 * stop ) * focus / ( focus - focal );
		this._projScale.value = this.camera.projectionMatrix.elements[ 5 ] * height / 2;

	}

	/**
	 * Updates the lens and renders the passes.
	 *
	 * @param {NodeFrame} frame - The current node frame.
	 */
	updateBefore( frame ) {

		const { renderer } = frame;
		const { width, height } = this.textureNode.value.image;

		const workingHeight = height * this._pixelScale;
		this.updateLens( workingHeight );

		if ( ! Number.isFinite( this.layoutHeight ) || ! Number.isFinite( this.kernelRadius ) || ! Number.isFinite( this.resolutionScale ) ||
			! Number.isFinite( this.maxBlur ) || ! Number.isFinite( this.maxNearBlur ) ||
			! Number.isFinite( this.bladeCurvature ) || ! Number.isFinite( this.bladeRotation ) ||
			! Number.isFinite( this.anamorphicSqueeze.value ) ) {

			throw new RangeError( 'LensBlurNode: Expected finite blur and aperture settings.' );

		}

		const changed = this._backend !== renderer.backend;

		if ( changed ) {

			const gl = renderer.backend.gl;

			this._textureLimit = gl ? gl.getParameter( gl.MAX_TEXTURE_SIZE ) : renderer.backend.device.limits.maxTextureDimension2D;
			this._backend = renderer.backend;

		}

		if ( width > this._textureLimit || height > this._textureLimit ) throw new RangeError( 'LensBlurNode: Input exceeds the texture size limit.' );

		this._maxBlurPx.value = Math.max( this.maxBlur * workingHeight, this._focusEnd );
		this._maxNearPx.value = Math.max( this.maxNearBlur * workingHeight, this._maxBlurPx.value );

		// What shapes the passes. Level 0 holds the blur radii below `kernelRadius - 1` pixels, every further level twice as much.
		// Keep the entire focus transition in the single-pixel level.
		const kernel = Math.min( Math.max( Math.round( this.kernelRadius ), FOCUS_END + 1 ), 16 );
		// Reserve the largest band layout once when adapting the drawing buffer.
		// Smaller buffers still use the actual height for optics and blur caps.
		const layout = Math.max( height, this.layoutHeight ) * this._pixelScale;
		const farLimit = Math.max( this.maxBlur * layout, this._focusEnd );
		const levels = _levelsFor( Math.max( this.maxNearBlur * layout, farLimit ), kernel );
		const farLevels = _levelsFor( farLimit, kernel );
		const scale = Math.min( Math.max( this.resolutionScale, 0.25 ), 1 );
		const blades = this._bladeCount();
		const rebuild = levels !== this._levels || farLevels !== this._farLevels || kernel !== this._kernel ||
			blades > this._bladeEdges.length || ( scale < 1 ) !== ( this._scale < 1 );
		const resized = scale !== this._scale;

		this._scale = scale;

		if ( rebuild ) this._build( levels, farLevels, kernel, blades );
		if ( rebuild || changed || resized || width !== this._fullSize.value.x || height !== this._fullSize.value.y ) this.setSize( width, height );

		this._updateOutline( blades );

		const state = RendererUtils.resetRendererState( renderer, this._rendererState );

		try {

			this._renderPasses( renderer );

		} finally {

			RendererUtils.restoreRendererState( renderer, state );

		}

	}

	/**
	 * @private
	 * @param {Renderer} renderer - The active renderer.
	 */
	_renderPasses( renderer ) {

		const m = this._materials, targets = this._targets;
		const render = ( material, target, name ) => {

			const previous = _quadMesh.material, vertexNode = material.vertexNode;
			_quadMesh.material = material;
			_quadMesh.name = 'LensBlur [ ' + name + ' ]';

			try {

				renderer.setRenderTarget( target );
				_quadMesh.render( renderer );

			} finally {

				// QuadMesh temporarily replaces the vertex node during a draw.
				material.vertexNode = vertexNode;
				_quadMesh.material = previous;

			}

		};

		// Behind reconstructs the background. Presence and Reach bound each gather.
		// Sources is reused after its row pass. Fill estimates missing background for Composite.
		if ( this._halfResolution ) {

			render( m.radius, targets.original, 'Radius' );
			render( m.reduce, targets.radius, 'Reduce' );

		} else {

			render( m.radius, targets.radius, 'Radius' );

		}

		render( m.behind, targets.behind, 'Behind' );
		render( m.fine[ 0 ], targets.sources, 'Sources' );
		render( m.presence, targets.presence, 'Presence' );
		render( m.fine[ 1 ], targets.sourcesRows, 'Sources' );
		render( m.fine[ 2 ], targets.sources, 'Sources' );

		if ( m.parts !== null ) render( m.parts, targets.nearParts, 'Near Parts' );
		if ( this._levels > 1 ) render( m.cells[ 0 ], targets.cells, 'Near Cells' );

		render( m.reach[ 0 ], targets.reachRows, 'Reach Rows' );
		render( m.reach[ 1 ], targets.reach, 'Reach' );

		if ( m.nearCoarse !== null ) render( m.nearCoarse, targets.coarseNear, 'Near Coarse' );
		if ( this._scale < 1 ) render( m.nearGather, targets.nearGather, 'Near Gather' );

		render( m.near, targets.near, 'Near' );

		// Near has consumed the cells. Reuse their four attachments for Far.
		if ( this._farLevels > 1 ) render( m.cells[ 1 ], targets.cells, 'Far Cells' );
		if ( m.farCoarse !== null ) render( m.farCoarse, targets.coarseFar, 'Far Coarse' );
		if ( this._scale < 1 ) render( m.farGather, targets.farGather, 'Far Gather' );

		render( m.far, targets.far, 'Far' );
		render( m.fill, targets.fill, 'Fill' );
		render( m.composite, targets.composite, 'Composite' );

	}

	/**
	 * Sets up the output texture.
	 *
	 * @param {NodeBuilder} builder - The current node builder.
	 * @return {TextureNode} The blurred picture, or the input when the camera is not a perspective camera.
	 */
	setup( /* builder */ ) {

		if ( this.camera.isPerspectiveCamera !== true ) {

			warnOnce( 'LensBlurNode: The thin lens needs a perspective camera. The input is passed through.' );

			this.updateBeforeType = NodeUpdateType.NONE;

			return this.textureNode;

		}

		return this._textureNode;

	}

	/**
	 * The range of blur radii of a level in pixels.
	 *
	 * @private
	 * @param {number} level - The level.
	 * @param {boolean} far - The side.
	 * @return {Array<number>} Lower bound (inclusive) and upper bound (exclusive).
	 */
	_range( level, far ) {

		// one cell less than the reach of the gather: the center of the light of a cell can be anywhere in the cell, and
		// the edge of its disc is up to a cell wide
		const top = this._kernel - 1;

		const count = far ? this._farLevels : this._levels;

		if ( level >= count ) return [ Infinity, Infinity ]; // the side has no such level

		return [ level === 0 ? 0 : top * ( 1 << ( level - 1 ) ), level === count - 1 ? Infinity : top * ( 1 << level ) ];

	}

	/**
	 * Rebuilds shaders only when the level count, kernel, blade capacity or pass structure changes.
	 *
	 * @private
	 * @param {number} levels - Number of near levels.
	 * @param {number} farLevels - Number of far levels.
	 * @param {number} kernel - Gather radius in cells.
	 * @param {number} blades - Blade count, zero for a circle.
	 */
	_build( levels, farLevels, kernel, blades ) {

		this._levels = levels;
		this._farLevels = farLevels;
		this._kernel = kernel;
		this._coarseFar = Math.max( this._farLevels - COARSE_LEVEL, 0 );

		while ( this._levelSizes.length < this._levels ) {

			this._levelSizes.push( uniform( new Vector2() ) );
			this._levelOffsets.push( uniform( 0 ) );

		}

		// Keep the round-only shader small. Once blades are in use, changing the usual
		// blade counts only updates edge uniforms, including when returning to a circle.
		if ( blades > this._bladeEdges.length ) {

			const capacity = Math.max( blades, 9 );
			while ( this._bladeEdges.length < capacity ) this._bladeEdges.push( uniform( new Vector2( 1, 0 ) ) );

		}

		this._disposeMaterials();

		const m = this._materials = {};

		// radius: color and signed blur radius in pixels (negative in front of the focus plane)
		m.radius = _passMaterial( 'LensBlur.Radius', Fn( () => vec4( this.textureNode.sample( uv() ).rgb, this._radiusOf( this.viewZNode ) ) )() );

		if ( this._halfResolution ) m.reduce = this._reduceMaterial();
		m.behind = this._behindMaterial();
		m.parts = this._partLevels() > 0 ? this._partsMaterial() : null;
		m.cells = [ this._cellsMaterial( false ), this._cellsMaterial( true ) ];

		m.presence = this._presenceMaterial();
		m.fine = [ this._fineMaterial( 0 ), this._fineMaterial( 1 ), this._fineMaterial( 2 ) ];
		m.reach = [ this._reachMaterial( false ), this._reachMaterial( true ) ];

		m.nearCoarse = this._levels > COARSE_LEVEL ? this._nearCoarseMaterial() : null;
		m.farCoarse = this._coarseFar > 0 ? this._farCoarseMaterial() : null;

		// A reduced gather samples the center of each footprint in the full image.
		if ( this._scale < 1 ) {

			const place = () => this._coarsePlace( uv(), this._gatherSize );
			const outLight = property( 'vec4' ), outFront = property( 'vec4' );

			m.nearGather = _passMaterial( 'LensBlur.NearGather', Fn( () => {

				const [ light, front ] = this._nearLight( place() );

				outLight.assign( light );
				outFront.assign( front );

				return vec4( 0 );

			} )(), [ outLight, outFront ] );

			m.farGather = _passMaterial( 'LensBlur.FarGather', Fn( () => this._farLight( place() ) )() );

		}

		m.near = this._nearMaterial();
		m.far = this._farMaterial();
		m.fill = this._fillMaterial();
		m.composite = this._compositeMaterial();

	}

	/**
	 * Frees the materials of all passes.
	 *
	 * @private
	 */
	_disposeMaterials() {

		if ( this._materials === null ) return;

		for ( const material of Object.values( this._materials ).flat() ) {

			if ( material !== null ) material.dispose();

		}

		this._materials = null;

	}

	/**
	 * Thin-lens radius in pixels. Negative radii lie in front of the focus plane.
	 *
	 * @private
	 * @param {Node<float>} viewZ - The view depth.
	 * @return {Node<float>}
	 */
	_radiusOf( viewZ ) {

		const distance = max( viewZ.negate(), 1e-6 );
		const blurRadius = float( 1 ).div( this._focus ).sub( float( 1 ).div( distance ) ).mul( this._aperture ).mul( this._projScale );

		return clamp( blurRadius, - 30000, 30000 );

	}

	// Average four colors in linear light. At depth discontinuities, keep the
	// extreme closest to the brightness-weighted radius. Averaging opposite
	// signs would turn two defocused surfaces into a sharp seam.
	_reduceMaterial() {

		return _passMaterial( 'LensBlur.Reduce', Fn( () => {

			const corner = ivec2( floor( uv().mul( this._size ) ) ).mul( 2 );
			const last = ivec2( this._fullSize ).sub( 1 );
			const avg = vec4( 0 ).toVar();
			const lo = float( 30000 ).toVar(), hi = float( - 30000 ).toVar();
			const weight = float( 0 ).toVar(), sum = float( 0 ).toVar();

			for ( const [ x, y ] of [ [ 0, 0 ], [ 1, 0 ], [ 0, 1 ], [ 1, 1 ] ] ) {

				const t = this._originalTex.load( min( corner.add( ivec2( x, y ) ), last ) );
				const w = _importance( t.rgb );
				avg.addAssign( t.mul( 0.25 ) );
				sum.addAssign( t.a.mul( w ) );
				weight.addAssign( w );
				lo.assign( min( lo, t.a ) );
				hi.assign( max( hi, t.a ) );

			}

			const radius = sum.div( weight );
			const extreme = radius.sub( lo ).lessThan( hi.sub( radius ) ).select( lo, hi );
			return vec4( avg.rgb, hi.sub( lo ).greaterThan( 1 ).select( extreme, avg.a ) );

		} )() );

	}

	/**
	 * Interpolate behind thin objects along their narrow axis and remove their color from mixed edges.
	 *
	 * @private
	 * @return {NodeMaterial}
	 */
	_behindMaterial() {

		const reachLimit = this._halfResolution ? 6 : BEHIND_REACH;
		const fine = this._halfResolution ? 2 : BEHIND_FINE;

		const picture = this._radiusTex;

		return _passMaterial( 'LensBlur.Behind', Fn( () => {

			const corner = ivec2( floor( uv().mul( this._size ) ) ), last = ivec2( this._size ).sub( 1 );
			const s = picture.load( corner );
			const result = vec4( s ).toVar();

			// a pixel is behind another when its blur radius is larger by this much
			const gapOf = ( radius ) => max( abs( radius ).mul( 0.3 ), 2 );

			// the nearest of the pixels around
			const nearest = vec4( s ).toVar(), toward = ivec2( 0 ).toVar();

			for ( const [ dx, dy ] of _AROUND ) {

				const n = picture.load( clamp( corner.add( ivec2( dx, dy ) ), ivec2( 0 ), last ) );

				If( n.a.lessThan( nearest.a ), () => {

					nearest.assign( n );
					toward.assign( ivec2( dx, dy ) );

				} );

			}

			// The pixel is part of a blurred near object, or it is beside one and may hold some of its color. Only a pixel
			// that is all disc is taken out: one that is partly in the sharp picture stays what it is.
			const inside = step( s.a, - this._focusEnd );
			const beside = float( 1 ).sub( inside ).mul( step( nearest.a, - this._focusEnd ) ).mul( step( gapOf( nearest.a ), s.a.sub( nearest.a ) ) );

			If( inside.add( beside ).greaterThan( 0.5 ), () => {

				const front = mix( nearest.a, s.a, inside ); // the blur radius of the object
				const gap = gapOf( front );
				const best = float( 1e3 ).toVar(), bestValue = vec4( 0 ).toVar(), bestWeight = float( 0 ).toVar(), bestCount = float( 0 ).toVar();

				// The picture behind shows through an object as far as the discs of its pixels do not cover it: an object wider
				// than twice its blur radius hides its middle altogether, and no further than that the two sides are looked for,
				// pixel by pixel for the first `fine` pixels and every second pixel from there.
				const reach = clamp( abs( front ).mul( 2 ).add( 2 ), 4, reachLimit );
				const steps = int( min( reach, reach.add( fine ).mul( 0.5 ) ).add( 0.5 ) );
				const ways = [], shortest = float( 1e3 ).toVar();

				for ( const [ dx, dy ] of [[ 1, 0 ], [ 0, 1 ], [ 1, 1 ], [ 1, - 1 ]] ) {

					const ends = [];
					const way = { value: vec4( 0 ).toVar(), length: float( 1 ).toVar(), unlike: float( 1 ).toVar(), narrow: float( 0 ).toVar(), counts: float( 0 ).toVar() };
					ways.push( way );

					for ( const sign of [ 1, - 1 ] ) {

						// the second of two pixels in a row that are behind the object: the first one may hold some of its color
						const found = float( 0 ).toVar(), before = float( 0 ).toVar(), across = float( 0 ).toVar();
						const direction = ivec2( dx * sign, dy * sign );

						Loop( { start: int( 1 ), end: steps, condition: '<=' }, ( { i } ) => {

							If( found.lessThan( 0.5 ), () => {

								const distance = i.add( max( i.sub( fine ), 0 ) );
								const n = picture.load( clamp( corner.add( direction.mul( distance ) ), ivec2( 0 ), last ) );
								const behind = step( gap, n.a.sub( front ) );

								If( behind.mul( before ).greaterThan( 0.5 ), () => {

									found.assign( float( distance ) );

									// between two pixels that were looked at there is one that was not: the same pixel is found from wherever the search started
									If( i.greaterThan( fine + 1 ), () => {

										const at = ( back ) => clamp( corner.add( direction.mul( distance.sub( back ) ) ), ivec2( 0 ), last );
										const isBehind = ( back ) => step( gap, picture.load( at( back ) ).a.sub( front ) );

										found.subAssign( mix( isBehind( 1 ), float( 2 ), isBehind( 3 ) ) );

									} );

								} );

								across.assign( max( across, float( 1 ).sub( behind ) ) );
								before.assign( behind );

							} );

						} );

						ends.push( { found, across, direction } );

					}

					const span = ends[ 0 ].found.add( ends[ 1 ].found );

					// Across a wide object nothing can be said about the detail of what it hides, and detail that is carried
					// across shows as streaks: there the sides are averaged over a longer row, every pixel of it alike.
					const coarse = smoothstep( 8, 32, span.mul( Math.hypot( dx, dy ) ) );

					// The further away a side, the less a single pixel of it says about what is behind this one: the color of a
					// side is taken from a row of pixels along the object, a quarter of the distance to either side, as far as
					// they look like the one in the middle (a line that goes behind the object stays a line).
					for ( const end of ends ) {

						const at = corner.add( end.direction.mul( int( end.found ) ) );
						const middle = picture.load( clamp( at, ivec2( 0 ), last ) );
						const value = vec4( middle ).toVar(), weight = float( 1 ).toVar();

						for ( const j of [ - 2, - 1, 1, 2 ] ) {

							const along = int( floor( end.found.mul( j / 8 ).mul( coarse.add( 1 ) ).add( 0.5 ) ) );
							const n = picture.load( clamp( at.add( ivec2( - dy, dx ).mul( along ) ), ivec2( 0 ), last ) );
							const d = abs( n.rgb.sub( middle.rgb ) ), t = n.rgb.add( middle.rgb );
							const unlike = d.x.add( d.y ).add( d.z ).div( t.x.add( t.y ).add( t.z ).add( 1e-3 ) ).mul( 4 );
							const w = step( gap, n.a.sub( front ) ).mul( mix( float( 1 ).div( unlike.mul( unlike ).add( 1 ) ), 1, coarse ) );

							value.addAssign( n.mul( w ) );
							weight.addAssign( w );

						}

						end.value = value.div( weight ).toVar();

					}

					const crosses = max( inside, max( ends[ 0 ].across, ends[ 1 ].across ) ); // a pixel beside the object: the line has to cross the object

					// The direction in which the object is narrowest, and in which both sides look alike: a line between two
					// different colors says little about the pixels on it.
					const difference = abs( ends[ 0 ].value.rgb.sub( ends[ 1 ].value.rgb ) ), total = ends[ 0 ].value.rgb.add( ends[ 1 ].value.rgb );
					const unlike = difference.x.add( difference.y ).add( difference.z ).div( total.x.add( total.y ).add( total.z ).add( 1e-3 ) );
					const cost = span.mul( Math.hypot( dx, dy ) ).mul( unlike.mul( 4 ).add( 1 ) );

					If( ends[ 0 ].found.greaterThan( 0.5 ).and( ends[ 1 ].found.greaterThan( 0.5 ) ).and( crosses.greaterThan( 0.5 ) ), () => {

						best.assign( min( best, cost ) );

						const length = span.mul( Math.hypot( dx, dy ) ), wide = smoothstep( 8, 32, length );

						// The two sides of a wide object are one surface only when they are at one distance: between two things at
						// different distances there is an edge somewhere behind the object, and nothing says where.
						const apart = abs( ends[ 0 ].value.a.sub( ends[ 1 ].value.a ) ).div( max( abs( ends[ 0 ].value.a ), abs( ends[ 1 ].value.a ) ).add( 4 ) );

						// An object as wide as the discs of its pixels covers its middle: what is behind does not show there, and a
						// guess across such a width is worth little. Beyond 1.2 blur radii the direction counts less, up to none at 2.
						const narrow = float( 1 ).sub( wide.mul( smoothstep( 1.2, 2, length.div( abs( front ) ) ) ) );

						// Half way between a light and the dark beside it is not half a light: the brighter a side, the less
						// it counts ( 1 / ( 1 + luminance )^2 ), so that a light is not continued behind the object.
						const part = ends[ 0 ].found.div( span );
						const dim = ( color ) => float( 1 ).div( luminance( max( color, vec3( 0 ) ) ).add( 1 ) ).pow2();
						const w0 = float( 1 ).sub( part ).mul( dim( ends[ 0 ].value.rgb ) ), w1 = part.mul( dim( ends[ 1 ].value.rgb ) );

						const [ a, b ] = [ ends[ 0 ].value, ends[ 1 ].value ];

						way.value.assign( vec4( a.rgb.mul( w0 ).add( b.rgb.mul( w1 ) ).div( w0.add( w1 ) ), mix( a.a, b.a, part ) ) );
						way.length.assign( length );
						way.unlike.assign( cost.div( length ) );
						way.narrow.assign( narrow );
						way.counts.assign( float( 1 ).sub( wide.mul( smoothstep( 0.3, 0.5, apart ) ) ).mul( narrow ) );
						shortest.assign( min( shortest, length ) );

					} );

				}

				// The directions are averaged, the better ones counting far more: where one direction is taken for each
				// pixel alone, neighbors that take different ones show as a pattern. Across a thin object the direction
				// whose two sides look alike all but decides, or a light beside the object would be continued behind it.
				// Across a wide one two pixels that look alike are a coincidence, and the shortest way counts. Thin or wide
				// is one answer for the pixel, given by its shortest direction: along a thin object the way is long.
				const wide = smoothstep( 8, 32, shortest );

				for ( const way of ways ) {

					const weight = way.length.pow( mix( 16, 2, wide ).negate() ).mul( way.unlike.pow( mix( 16, 0.5, wide ).negate() ) ).mul( way.counts );

					bestValue.addAssign( way.value.mul( weight ) );
					bestWeight.addAssign( weight );
					bestCount.addAssign( step( 1e-30, weight ).mul( way.narrow ) );

				}

				bestValue.divAssign( max( bestWeight, 1e-30 ) );

				// Something that has two sides in one direction only is not a thin thing but the corner of a wide one, and the
				// two sides are the two different things that meet behind that corner: nothing is said about what is between.
				bestWeight.mulAssign( step( 1.5, bestCount ) );

				If( inside.greaterThan( 0.5 ), () => {

					If( bestWeight.greaterThan( 0 ), () => {

						result.assign( bestValue );

					} );

				} ).Else( () => {

					// color = share * color of the object + ( 1 - share ) * what is behind: solved for the share.
					// The share is solved twice, with the pixel on the other side and with the interpolated color as what is
					// behind, and the smaller one counts: a pixel that looks like its neighbor holds nothing of the object.
					const deeper = picture.load( clamp( corner.add( toward.mul( 2 ) ), ivec2( 0 ), last ) );
					const object = mix( nearest.rgb, deeper.rgb, step( deeper.a.sub( nearest.a ), gap.mul( 0.5 ) ) );
					const solve = ( behind ) => {

						const span = object.sub( behind ), offset = s.rgb.sub( behind );
						const share = clamp( dot( offset, span ).div( max( dot( span, span ), 1e-6 ) ), 0, 1 );

						// only a color that lies between the two is a mix of them: a light beside the object is not
						return share.mul( step( offset.sub( span.mul( share ) ).length(), span.length().mul( 0.5 ) ) );

					};

					const beyond = picture.load( clamp( corner.sub( toward ), ivec2( 0 ), last ) );
					const back = vec3( beyond.rgb ).toVar(), share = float( 0 ).toVar();

					// The pixel on the other side tells what is behind only when it is the same surface: at another distance it
					// is another thing (a light beside the object would be copied into a pixel with a far larger disc).
					const same = abs( beyond.a.sub( s.a ) ).lessThan( max( abs( beyond.a ), abs( s.a ) ).mul( 0.25 ).add( 1 ) );

					If( beyond.a.sub( front ).greaterThan( gap ).and( same ), () => {

						share.assign( solve( beyond.rgb ) );

					} );

					If( bestWeight.greaterThan( 0 ), () => {

						back.assign( bestValue.rgb );
						share.assign( min( share, solve( bestValue.rgb ) ) );

					} );

					result.rgb.assign( mix( s.rgb, back, clamp( share.mul( 4 ), 0, 1 ) ) );

				} );

			} );

			return result;

		} )() );

	}

	/**
	 * What a cell collects from its pixels, as sums.
	 *
	 * @private
	 * @return {Object<string,Node>}
	 */
	_sums() {

		return {
			light: vec4( 0 ).toVar(), // light, number of pixels
			shape: vec4( 0 ).toVar(), // weighted by brightness: offset from the middle of the cell (x, y), squared offset, radius
			place: vec3( 0 ).toVar(), // every pixel alike: offset (x, y), squared offset
			weight: float( 0 ).toVar(),
			front: float( 0 ).toVar() // number of pixels that are in front of this level
		};

	}

	/**
	 * Adds one pixel to the sums of a cell, if its blur radius belongs to the level of the cell.
	 *
	 * @private
	 * @param {Object<string,Node>} sums - The sums, see `_sums()`.
	 * @param {Node<ivec2>} t - The pixel.
	 * @param {Node<vec2>} offset - The pixel as an offset from the middle of the cell.
	 * @param {Node<float>} low - The smallest blur radius of the level.
	 * @param {Node<float>} high - The blur radius the level ends below.
	 * @param {boolean} far - The side.
	 */
	_collect( sums, t, offset, low, high, far ) {

		const { light, shape, place, weight, front } = sums;
		const cap = far ? this._maxBlurPx : this._maxNearPx;
		const last = ivec2( this._size ).sub( 1 );

		If( t.x.lessThanEqual( last.x ).and( t.y.lessThanEqual( last.y ) ), () => {

			const s = ( far ? this._behindTex : this._radiusTex ).load( t );
			const radius = min( abs( s.a ), cap );
			const entering = low.equal( this._kernel - 1 ).select(
				step( low, radius ), smoothstep( low.mul( BAND_START ), low, radius )
			);
			const leaving = smoothstep( high.mul( BAND_START ), high, radius );
			const inLevel = entering.sub( leaving );
			const side = far ? step( 0, s.a ).mul( float( 1 ).sub( step( s.a, 0 ) ) ) : step( s.a, 0 );
			const n = inLevel.mul( side );

			// behind the focus plane everything with a smaller radius is in front, before it everything with a larger one
			// A source shared by two bands must never occlude itself.
			const start = low.equal( this._kernel - 1 ).select( low, low.mul( BAND_START ) );
			front.addAssign( far ? float( 1 ).sub( side.mul( step( start, radius ) ) ) : side.mul( step( high, radius ) ) );
			const bright = n.mul( _importance( s.rgb ) );

			light.addAssign( vec4( s.rgb, 1 ).mul( n ) );
			// in front of the focus plane the radius is kept up to twice the largest one that is drawn, see `_soft()`
			shape.addAssign( vec4( offset, dot( offset, offset ), far ? radius : min( abs( s.a ), cap.mul( 2 ) ) ).mul( bright ) );
			place.addAssign( vec3( offset, dot( offset, offset ) ).mul( n ) );
			weight.addAssign( bright );

		} );

	}

	/**
	 * Accumulate large near cells in blocks of `PART` pixels, relative to each block center for precision.
	 *
	 * @private
	 * @return {NodeMaterial}
	 */
	_partsMaterial() {

		const outCounts = property( 'vec4' ), outMean = property( 'vec4' ), outCenters = property( 'vec4' ), outSpread = property( 'vec4' );
		const presenceTex = texture( this._targets.presence.texture );

		return _passMaterial( 'LensBlur.Parts', Fn( () => {

			const texel = ivec2( floor( uv().mul( this._partsSize ) ) );
			const columns = int( this._maskSize.x );
			const block = texel.x.div( columns );
			const part = ivec2( texel.x.sub( block.mul( columns ) ), texel.y );
			const cell = float( 0 ).toVar(), low = float( 0 ).toVar(), high = float( 0 ).toVar();

			for ( let l = PART_LEVEL; l < this._levels; l ++ ) {

				const range = this._range( l, false );

				If( block.equal( l - PART_LEVEL ), () => {

					cell.assign( 1 << l );
					low.assign( range[ 0 ] );
					high.assign( range[ 1 ] === Infinity ? 1e9 : range[ 1 ] );

				} );

			}

			const sums = this._sums();
			const { light, shape, place, weight, front } = sums;

			// nothing to collect where the occupancy mask shows neither the level nor one above it
			If( presenceTex.load( part ).x.greaterThan( cell.sub( 0.5 ) ), () => {

				Loop( PART, PART, ( { i, j } ) => {

					this._collect( sums, part.mul( PART ).add( ivec2( i, j ) ), vec2( i, j ).add( 0.5 - PART / 2 ), low, high, false );

				} );

			} );

			const n = max( light.a, 1e-6 ), w = max( weight, 1e-9 );

			outCounts.assign( vec4( light.a, weight, front, shape.w.div( w ) ) );
			outMean.assign( vec4( light.rgb.div( n ), shape.z.div( w ) ) );
			outCenters.assign( vec4( shape.xy.div( w ), place.xy.div( n ) ) );
			outSpread.assign( vec4( place.z.div( n ), 0, 0, 0 ) );

			return vec4( 0 );

		} )(), [ outCounts, outMean, outCenters, outSpread ] );

	}

	/**
	 * Cells of one side: every cell collects the pixels inside it whose blur radius belongs to its level.
	 *
	 * @private
	 * @param {boolean} far - The side.
	 * @return {NodeMaterial}
	 */
	_cellsMaterial( far ) {

		const outKey = property( 'vec4' ), outLight = property( 'vec4' ), outPlace = property( 'vec4' ), outCenter = property( 'vec4' );
		const presenceTex = texture( this._targets.presence.texture );

		return _passMaterial( 'LensBlur.Cells', Fn( () => {

			// which level this texel belongs to
			const texel = ivec2( floor( uv().mul( this._cellsSize ) ) );
			const cell = int( 0 ).toVar(), column = int( 0 ).toVar(), rows = int( 0 ).toVar(), partColumn = int( 0 ).toVar();
			const low = float( 0 ).toVar(), high = float( 0 ).toVar();

			for ( let l = 1; l < ( far ? this._farLevels : this._levels ); l ++ ) {

				const range = this._range( l, far );

				If( texel.x.greaterThanEqual( int( this._levelOffsets[ l ] ) ), () => {

					cell.assign( 1 << l );
					column.assign( int( this._levelOffsets[ l ] ) );
					rows.assign( int( this._levelSizes[ l ].y ) );
					if ( far === false && l >= PART_LEVEL ) partColumn.assign( int( this._maskSize.x ).mul( l - PART_LEVEL ) );
					low.assign( range[ 0 ] );
					high.assign( range[ 1 ] === Infinity ? 1e9 : range[ 1 ] );

				} );

			}

			If( texel.y.greaterThanEqual( rows ), () => {

				cell.assign( 0 );

			} );

			const corner = ivec2( texel.x.sub( column ), texel.y ).mul( cell );

			const sums = this._sums();
			const { light, shape, place, weight, front } = sums;

			// In front of the focus plane most cells are empty: a cell has something to collect only if the occupancy
			// mask shows its level or one above (whose pixels are the ones in front of it) somewhere inside it.
			const size = int( cell ).toVar();

			if ( far === false ) {

				const lastMask = ivec2( this._maskSize ).sub( 1 );

				If( cell.lessThanEqual( MASK_CELL ), () => {

					If( presenceTex.load( min( corner.div( MASK_CELL ), lastMask ) ).x.lessThan( float( cell ).sub( 0.5 ) ), () => {

						size.assign( 0 );

					} );

				} );

				// A cell above `PART` pixels is the sum of its parts: one texel that went through all its pixels would
				// keep a few threads of the GPU busy for long. The offsets of a part are from its own middle.
				if ( this._partLevels() > 0 ) {

					const partsTex = this._targets.nearParts.textures.map( ( t ) => texture( t ) );

					If( cell.greaterThan( PART ), () => {

						size.assign( 0 );

						Loop( cell.div( PART ), cell.div( PART ), ( { i, j } ) => {

							const part = corner.div( PART ).add( ivec2( i, j ) );

							If( part.x.lessThanEqual( lastMask.x ).and( part.y.lessThanEqual( lastMask.y ) ), () => {

								const at = ivec2( part.x.add( partColumn ), part.y );
								const counts = partsTex[ 0 ].load( at ); // number of sources, their weight, number of pixels in front, radius

								If( counts.x.add( counts.z ).greaterThan( 0 ), () => {

									const mean = partsTex[ 1 ].load( at ), centers = partsTex[ 2 ].load( at ), spread = partsTex[ 3 ].load( at );
									const shift = vec2( i, j ).add( 0.5 ).mul( PART ).sub( float( cell ).mul( 0.5 ) ).toVar();
									const square = dot( shift, shift );

									light.addAssign( vec4( mean.rgb, 1 ).mul( counts.x ) );
									shape.addAssign( vec4( centers.xy.add( shift ), mean.a.add( dot( shift, centers.xy ).mul( 2 ) ).add( square ), counts.w ).mul( counts.y ) );
									place.addAssign( vec3( centers.zw.add( shift ), spread.x.add( dot( shift, centers.zw ).mul( 2 ) ).add( square ) ).mul( counts.x ) );
									weight.addAssign( counts.y );
									front.addAssign( counts.z );

								} );

							} );

						} );

					} );

				}

			}

			if ( far ) {

				// Behind the focus plane everything is in front of a level that is not of the level or of one above it. Where the occupancy
				// mask shows neither, all pixels of the cell (those inside the picture) are in front of its level, and there is nothing to
				// collect. A cell above `MASK_CELL` pixels asks every texel of the mask it covers.
				const lastMask = ivec2( this._maskSize ).sub( 1 );

				const largest = float( 0 ).toVar(), masks = max( cell.div( MASK_CELL ), 1 );

				Loop( masks, masks, ( { i, j } ) => {

					largest.assign( max( largest, presenceTex.load( min( corner.div( MASK_CELL ).add( ivec2( i, j ) ), lastMask ) ).y ) );

				} );

				If( largest.lessThan( float( cell ).sub( 0.5 ) ), () => {

					const inside = max( min( corner.add( cell ), ivec2( this._size ) ).sub( corner ), ivec2( 0 ) );

					size.assign( 0 );
					front.assign( float( inside.x.mul( inside.y ) ) );

				} );

			}

			Loop( size, size, ( { i, j } ) => {

				this._collect( sums, corner.add( ivec2( i, j ) ), vec2( i, j ).add( 0.5 ).sub( float( cell ).mul( 0.5 ) ), low, high, far );

			} );

			// The light of a cell is drawn as one disc around the center of the light: a small light inside a cell keeps a
			// sharp outline at the right place. Whether the cell covers a pixel is a matter of where its pixels are, bright
			// or not: for that the cell is drawn around the center of its pixels.
			const n = max( light.a, 1e-6 ), w = max( weight, 1e-9 );
			const center = shape.xy.div( w ), middle = place.xy.div( n );

			// The first texture is all a gather needs to tell that a cell cannot reach a pixel: number of sources, blur radius and
			// reach beyond that radius. A cell without sources keeps the number of pixels in front in place of the radius.
			const lit = step( 1e-5, light.a );
			const radius = shape.w.div( w );
			const spreadLight = max( shape.z.div( w ).sub( dot( center, center ) ), 0 ).toVar();
			const spreadPlace = max( place.z.div( n ).sub( dot( middle, middle ) ), 0 ).toVar();

			// How far beyond the blur radius the discs of the cell can give anything (see `_share()` and `_gather()`), with a
			// little added for the rounding of the numbers in the texture.
			const soft = far ? float( 0 ) : this._soft( radius );
			const across = ( offset ) => vec2( offset.x.mul( this._squeeze ), offset.y ).length();
			const edge = ( spread ) => sqrt( spread.mul( 6 ).add( 1 ).add( soft.mul( soft ) ) ).mul( 0.5 );
			const lightEnd = max( across( center ).add( edge( spreadLight ) ), across( middle ).add( edge( spreadPlace ) ) );
			const beyond = max( lightEnd, step( 1e-5, front ).mul( sqrt( float( cell ).mul( float( cell ) ).add( 1 ) ) ).mul( 0.5 ) );

			outKey.assign( vec4( light.a.mul( lit ), mix( front, radius, lit ), beyond.mul( 1.002 ).add( 0.05 ).mul( lit ), 0 ) );
			outLight.assign( vec4( light.rgb.div( n ), spreadLight ) );
			outPlace.assign( vec4( middle, spreadPlace, front ) );
			outCenter.assign( vec4( center.mul( lit ), 0, 0 ) );

			return vec4( 0 );

		} )(), [ outKey, outLight, outPlace, outCenter ] );

	}

	/**
	 * Pack one occupancy bit per level into separate near and far channels.
	 *
	 * @private
	 * @return {NodeMaterial}
	 */
	_presenceMaterial() {

		return _passMaterial( 'LensBlur.Presence', Fn( () => {

			const corner = ivec2( floor( uv().mul( this._maskSize ) ) ).mul( MASK_CELL / FINE_CELL );
			const last = ivec2( this._fineSize ).sub( 1 );
			const nearTex = texture( this._targets.sources.textures[ 0 ] ), farTex = texture( this._targets.sources.textures[ 1 ] );
			// The fine mask already contains exact integer bit sets. Take their union.
			const bits = ivec2( 0 ).toVar();

			Loop( MASK_CELL / FINE_CELL, MASK_CELL / FINE_CELL, ( { i, j } ) => {

				const t = min( corner.add( ivec2( i, j ) ), last );
				bits.assign( bits.bitOr( ivec2( nearTex.load( t ).a, farTex.load( t ).a ) ) );

			} );

			return vec4( bits, 0, 1 );

		} )() );

	}

	/**
	 * Maximum reach beyond a source radius, in pixels.
	 *
	 * @private
	 * @param {number} level - The level.
	 * @param {boolean} far - The side.
	 * @return {Node<float>}
	 */
	_margin( level, far ) {

		const cell = 1 << level;
		const stretch = this._squeeze;
		const [ , high ] = this._range( level, far );

		// Only near bands that can reach the cap need the extra fade of _soft().
		let fade = float( 0 );

		if ( ! far ) {

			fade = this._maxNearPx.mul( 0.25 );
			if ( high !== Infinity ) fade = fade.mul( step( this._maxNearPx, high ) );

		}

		if ( level === 0 ) return fade.add( 0.51 );

		// For either centroid m and its variance v, |m|² + v is the mean
		// squared distance to the cell center, bounded by the corner pixel.
		// Cauchy-Schwarz bounds stretch * |m| + sqrt(6v + 1) / 2 jointly.
		// Allow for the half-float cell data and the padding in _cellsMaterial().
		const moment = ( cell - 1 ) ** 2 / 2;
		const margin = sqrt( stretch.mul( stretch ).add( 1.5 ) ).mul( Math.sqrt( moment + 1 / 6 ) );

		return margin.mul( 1.004 ).add( 0.08 ).add( fade );

	}

	/**
	 * Bound source reach per level using a separable square dilation. The fourth channel stores occupancy.
	 *
	 * @private
	 * @param {number} pass - The step.
	 * @return {NodeMaterial}
	 */
	_fineMaterial( pass ) {

		const outNear = property( 'vec4' ), outFar = property( 'vec4' );
		const K = this._kernel;

		return _passMaterial( 'LensBlur.Sources', Fn( () => {

			const cell = ivec2( floor( uv().mul( this._fineSize ) ) );
			const near = vec3( 0 ).toVar(), far = vec3( 0 ).toVar();
			const has = vec2( 0 ).toVar(); // step 0: the levels that have sources in the cell, one bit per level, in front and behind

			if ( pass === 0 ) {

				const outlineMax = this._outline.x;
				const last = ivec2( this._size ).sub( 1 );

				const count = [];

				for ( let l = 0; l < this._levels; l ++ ) count.push( vec2( 0 ).toVar() );

				Loop( FINE_CELL, FINE_CELL, ( { i, j } ) => {

					const t = min( cell.mul( FINE_CELL ).add( ivec2( i, j ) ), last );
					const a = vec2( this._radiusTex.load( t ).a, this._behindTex.load( t ).a );
					const radius = min( abs( a ), vec2( this._maxNearPx, this._maxBlurPx ) );
					const side = vec2( step( a.x, 0 ), step( 0, a.y ) ).mul( step( this._focusStart, radius ) );

					for ( let l = 0; l < this._levels; l ++ ) {

						const inLevel = [ false, true ].map( ( behind ) => {

							const [ low, high ] = this._range( l, behind ), r = behind ? radius.y : radius.x;

							if ( low === Infinity ) return float( 0 );

							return step( l > 1 ? low * BAND_START : low, r ).mul( high === Infinity ? float( 1 ) : float( 1 ).sub( step( high, r ) ) );

						} );

						count[ l ].addAssign( side.mul( vec2( inLevel[ 0 ], inLevel[ 1 ] ) ) );

					}

					[ false, true ].forEach( ( behind ) => {

						const r = behind ? radius.y : radius.x, on = behind ? side.y : side.x, to = behind ? far : near;
						const reach = [];

						for ( let l = 0; l < FINE_LEVELS; l ++ ) {

							const [ low, high ] = this._range( l, behind );

							if ( low === Infinity ) {

								reach.push( float( 0 ) );
								continue;

							}

							// a little is added for the rounding of the numbers in the textures
							const inLevel = step( l > 1 ? low * BAND_START : low, r ).mul( high === Infinity ? float( 1 ) : float( 1 ).sub( step( high, r ) ) ).mul( on );

							reach.push( inLevel.mul( r.mul( outlineMax ).add( this._margin( l, behind ).mul( 1.002 ).add( 0.06 ) ) ) );

						}

						to.assign( max( to, vec3( reach[ 0 ], reach[ 1 ], reach[ 2 ] ) ) );

					} );

				} );

				for ( let l = 0; l < this._levels; l ++ ) has.addAssign( step( 0.5, count[ l ] ).mul( 1 << l ) );

			} else {

				// Each fine level divides FINE_CELL, so K source cells span at most K mask cells.
				const n = K;
				const fromNear = texture( this._targets[ pass === 1 ? 'sources' : 'sourcesRows' ].textures[ 0 ] );
				const fromFar = texture( this._targets[ pass === 1 ? 'sources' : 'sourcesRows' ].textures[ 1 ] );
				const last = ivec2( this._fineSize ).sub( 1 );

				Loop( 2 * n + 1, ( { i } ) => {

					const k = i.sub( n );
					const at = cell.add( pass === 1 ? ivec2( k, 0 ) : ivec2( 0, k ) );

					If( at.x.greaterThanEqual( 0 ).and( at.y.greaterThanEqual( 0 ) ).and( at.x.lessThanEqual( last.x ) ).and( at.y.lessThanEqual( last.y ) ), () => {

						// The nearest source center is half a cell inside its tile for
						// each of the 1, 2 and 4 pixel bands. A reduced gather can
						// land right on the receiving tile boundary.
						const border = this._scale < 1 ? 0 : 0.5;
						const span = vec3( FINE_CELL - border ).sub( vec3( 0.5, 1, 2 ) );
						const gap = max( vec3( abs( float( k ) ).mul( FINE_CELL ) ).sub( span ), 0 ).mul( pass === 1 ? this._squeeze : float( 1 ) );
						const a = fromNear.load( at ).xyz, b = fromFar.load( at ).xyz;

						near.assign( max( near, a.mul( step( gap, a ) ) ) );
						far.assign( max( far, b.mul( step( gap, b ) ) ) );

					} );

				} );

			}

			outNear.assign( vec4( near, has.x ) );
			outFar.assign( vec4( far, has.y ) );

			return vec4( 0 );

		} )(), [ outNear, outFar ] );

	}

	/**
	 * The fine occupancy mask at a place: per level, the largest reach of a source whose disc can touch the place, or zero.
	 *
	 * @private
	 * @param {Node<vec2>} pixel - The place in pixels.
	 * @param {boolean} far - The side.
	 * @return {Node<vec3>}
	 */
	_fineReach( pixel, far ) {

		return texture( this._targets.sources.textures[ far ? 1 : 0 ] ).load( ivec2( floor( pixel.div( FINE_CELL ) ) ) ).xyz.toVar();

	}

	/**
	 * The reach mask of a place with the first levels taken from the fine occupancy mask.
	 *
	 * @private
	 * @param {Node<float>} bits - The reach mask of the place.
	 * @param {Node<vec3>} fine - The fine occupancy mask at the place.
	 * @return {Node<float>}
	 */
	_fineBits( bits, fine ) {

		const span = 1 << FINE_LEVELS;

		return floor( bits.div( span ).add( 1 / 1024 ) ).mul( span ).add( dot( step( 1e-6, fine ), vec3( 1, 2, 4 ) ) );

	}

	/**
	 * Whether bit `level` is set in a number.
	 *
	 * @private
	 * @param {Node<float>} bits - The number.
	 * @param {number} level - The bit.
	 * @return {Node<float>} 1 or 0.
	 */
	_bit( bits, level ) {

		const shifted = floor( bits.div( 1 << level ).add( 1 / 1024 ) );

		return shifted.sub( floor( shifted.mul( 0.5 ) ).mul( 2 ) );

	}

	/**
	 * Dilate the occupied levels along rows and columns to bound the gather.
	 *
	 * @private
	 * @param {boolean} columns - Whether this is the second step.
	 * @return {NodeMaterial}
	 */
	_reachMaterial( columns ) {

		const levels = this._levels, K = this._kernel;
		const fromTex = texture( this._targets[ columns ? 'reachRows' : 'presence' ].texture );

		return _passMaterial( 'LensBlur.Reach', Fn( () => {

			const cell = ivec2( floor( uv().mul( this._maskSize ) ) ), last = ivec2( this._maskSize ).sub( 1 );
			const bits = ivec2( 0 ).toVar();
			const n = Math.ceil( ( K + 1 ) * ( 1 << ( levels - 1 ) ) / MASK_CELL );

			Loop( 2 * n + 1, ( { i } ) => {

				const k = i.sub( n );
				const p = fromTex.load( clamp( cell.add( columns ? ivec2( 0, k ) : ivec2( k, 0 ) ), ivec2( 0 ), last ) ).xy;
				const mask = int( 0 ).toVar();

				// _fineBits supplies the first three bands separately. The
				// remaining bands keep the original one-cell overlap.
				for ( let l = COARSE_LEVEL; l < levels; l ++ ) {

					const reach = Math.ceil( ( K + 1 ) * ( 1 << l ) / MASK_CELL );
					mask.addAssign( abs( k ).lessThanEqual( reach ).select( int( 1 << l ), int( 0 ) ) );

				}

				bits.assign( bits.bitOr( ivec2( p ).bitAnd( mask ) ) );

			} );

			return vec4( bits, 0, 1 );

		} )() );

	}

	/**
	 * The outline of the aperture in the direction from a source to a pixel, relative to the blur radius.
	 *
	 * @private
	 * @param {Node<vec2>} offset - From the center of the source to the pixel, in pixels.
	 * @param {boolean} far - Whether the source is behind the focus plane.
	 * @return {Node<float>}
	 */
	_outlineAt( offset, far ) {

		if ( this._bladeEdges.length === 0 ) return float( 1 );

		// The aperture is seen upside down through a point behind the focus plane, upright through a point in front of it.
		const d = vec2( offset.x.mul( this._squeeze ), offset.y );
		const to = ( far ? vec2( d.x, d.y.negate() ) : vec2( d.x.negate(), d.y ) ).div( max( d.length(), 1e-6 ) );

		// The nearest blade edge is the one whose middle lies most in the direction of the pixel. That gives the cosine
		// of the angle `a` between the two.
		let nearest = dot( to, this._bladeEdges[ 0 ] );

		for ( let i = 1; i < this._bladeEdges.length; i ++ ) nearest = max( nearest, dot( to, this._bladeEdges[ i ] ) );

		const o = this._outline;
		const ca = clamp( nearest, this._edgeCos, 1 );

		return sqrt( max( o.z.mul( o.z ).sub( o.w.mul( o.w ).mul( float( 1 ).sub( ca.mul( ca ) ) ) ), 0 ) ).sub( ca.mul( o.w ) );

	}

	/**
	 * Pixel coverage divided by disc area.
	 *
	 * @private
	 * @param {Node<vec2>} offset - From the center of the source to the pixel, in pixels.
	 * @param {Node<float>} radius - Blur radius of the source in pixels.
	 * @param {Node<float>} spread - Variance of the position of the light of the source, in pixels squared.
	 * @param {Node<float>} outline - The outline of the aperture in the direction of the offset.
	 * @param {?Node<float>} soft - Width in pixels over which the edge of the disc fades in addition, inside `radius`.
	 * @return {Node<float>}
	 */
	_share( offset, radius, spread, outline, soft = null ) {

		const distance = vec2( offset.x.mul( this._squeeze ), offset.y ).length();

		if ( soft !== null ) {

			const edge2 = spread.mul( 6 ).add( 1 ).add( soft.mul( soft ) ), edge = sqrt( edge2 );
			const middle = radius.sub( soft.mul( 0.5 ) );
			const cover = clamp( middle.mul( outline ).sub( distance ).div( edge ).add( 0.5 ), 0, 1 );

			return cover.mul( this._squeeze ).div( middle.mul( middle ).add( edge2.div( 12 ) ).mul( PI ) );

		}

		// The edge is one pixel wide for a point of light. Light that is spread inside its cell gives a softer edge:
		// a cell that is evenly lit is a square, whose blurred edge is about as wide as the cell.
		const edge2 = spread.mul( 6 ).add( 1 ), edge = sqrt( edge2 );
		const cover = clamp( radius.mul( outline ).sub( distance ).div( edge ).add( 0.5 ), 0, 1 );

		return cover.mul( this._squeeze ).div( radius.mul( radius ).add( edge2.div( 12 ) ).mul( PI ) );

	}

	/**
	 * Soften capped near discs to avoid drawing false outlines over sharp detail.
	 *
	 * @private
	 * @param {Node<float>} radius - The blur radius of the source in pixels, up to twice the largest radius.
	 * @return {Node<float>} The width of the fade in pixels.
	 */
	_soft( radius ) {

		return clamp( radius.sub( this._maxNearPx ), 0, this._maxNearPx ).mul( 0.5 );

	}

	/**
	 * Gathers the light that the sources of one level and side give to a pixel.
	 *
	 * @private
	 * @param {Node<vec2>} pixel - The middle of the pixel, in pixels.
	 * @param {number} level - The level.
	 * @param {boolean} far - The side.
	 * @param {Node<float>} reachBits - The reach mask of the place.
	 * @param {?Object} inFront - What stands between the sources and the pixel: blur radius and coverage of the blurred
	 * near objects (`nearRadius`, `nearCover`) and the texture that tells where they are (`nearTex`).
	 * @param {?Node<vec3>} fine - The fine occupancy mask at the pixel, see `_fineReach()`.
	 * @return {{sum: Node<vec4>, radiusSum: Node<float>, radii: Node<vec2>, hidden: Node<vec2>, usual: Node<vec3>}} Radiance, coverage, radius moments, occlusion and compressed color.
	 */
	_gather( pixel, level, far, reachBits, inFront = null, fine = null ) {

		const K = this._kernel, cell = 1 << level;
		const sum = vec4( 0 ).toVar(), radiusSum = float( 0 ).toVar(), radii = vec2( 1e6, 0 ).toVar(), hidden = vec2( 0 ).toVar(), usual = vec3( 0 ).toVar();
		const last = ivec2( this._levelSizes[ level ] ).sub( 1 );
		const [ , high ] = this._range( level, far );
		const cap = far ? this._maxBlurPx : this._maxNearPx;

		const cells = this._targets.cells;
		const keyTex = texture( cells.textures[ 0 ] );
		const lightTex = texture( cells.textures[ 1 ] );
		const placeTex = texture( cells.textures[ 2 ] );
		const centerTex = texture( cells.textures[ 3 ] );
		const column = int( this._levelOffsets[ level ] );
		const [ radiusA, radiusB ] = this._hiddenRadii( level, far );

		// Most sources around a pixel are too far away for their disc to reach it, and give nothing. They are left out
		// before anything is worked out for them: the outline of the aperture is nowhere further out than `outlineMax`
		// (the arc of a blade edge at its end, see `_updateOutline()`), the light of a cell is at most half its
		// diagonal from the middle, and the edge of a disc is at most as soft as a fully spread cell makes it.
		const outlineMax = this._outline.x;
		const away = ( offset ) => vec2( offset.x.mul( this._squeeze ), offset.y ).length();
		const largest = max( high === Infinity ? cap : min( float( high ), cap ), radiusB );
		const reach = largest.mul( outlineMax ).add( this._margin( level, far ) ).toVar();

		// The fine occupancy mask knows how far the sources around this pixel really reach. The pixels in front of the
		// level count out to `radiusB`, whatever the sources are.
		if ( fine !== null && level < FINE_LEVELS ) {

			const inFrontReach = radiusB.mul( outlineMax ).add( level === 0 ? 0.51 : 0.5 * Math.sqrt( cell * cell + 1 ) + 0.01 );

			reach.assign( min( reach, max( fine.element( level ), inFrontReach ) ) );

		}

		// A thing in front of a light shows as a shadow inside the disc of the light. The ray from a source through the pixel
		// passes a blurred near object `radius in front / radius of the source` of the way beyond the pixel: one look-up there
		// tells whether the ray is free.
		const seen = vec4( 0 ).toVar(); // light and coverage of the sources whose ray is free
		const hiddenSeen = vec2( 0 ).toVar(); // the same for the sources that are hidden in the picture, per radius like `hidden`
		const free = ( offset, radius, spread = null ) => {

			const open = float( 1 ).toVar();
			const along = offset.div( radius );

			If( inFront.nearCover.greaterThan( 0.02 ), () => {

				// The place moves `magnify` pixels for every pixel between source and pixel, and the light of the sources is
				// `width` pixels wide: the mask is read at the level of detail of their product. Read finer, the outline of the
				// near object shows in the light behind it; read coarser, the shadow of a thin object in a small light fades.
				// A look-up at a level averages over twice its texel, so light in one place is read one level finer.
				const magnify = max( inFront.nearRadius.div( max( radius, 1 ) ), 1 );

				let width = float( Math.max( cell, 2 ) ); // light all over the cell

				if ( spread !== null ) {

					width = clamp( sqrt( spread.mul( 6 ).add( 1 ) ), 1, cell ).toVar();
					width = width.mul( mix( 0.5, 1, width.sub( 1 ).div( Math.max( cell - 1, 1 ) ) ) );

				}

				const place = pixel.add( along.mul( inFront.nearRadius ) ).div( this._size );

				const foot = magnify.mul( width );
				const hit = inFront.nearTex.sample( place ).level( log2( foot ) ).zw;

				// The place is where the ray meets an object with the blur radius in front of this pixel. An object with another
				// radius is met elsewhere, and found here it would show as a small copy of itself inside the disc: what is
				// found counts as far as its own radius puts it within the look-up.
				const apart = abs( hit.y.div( max( hit.x, 1e-4 ) ).sub( inFront.nearRadius ) ).mul( along.length() );
				const within = foot.mul( 0.5 ).add( inFront.nearRadius.mul( along.length() ).mul( 0.125 ) );

				open.mulAssign( float( 1 ).sub( hit.x.mul( float( 1 ).sub( smoothstep( within, within.mul( 2 ), apart ) ) ) ) );

			} );

			return open;

		};

		// Far callers already tested this level before doing any surface work.
		If( far ? bool( true ) : this._bit( reachBits, level ).greaterThan( 0.5 ), () => {

			const base = ivec2( floor( pixel.div( cell ) ) ).sub( K );

			Loop( 2 * K + 1, 2 * K + 1, ( { i, j } ) => {

				const t = base.add( ivec2( i, j ) );

				// An object in front of the focus plane that reaches the border of the picture goes on outside of it, and its
				// discs reach back in: without them it would fade towards the border and show what is behind it. The pixels
				// at the border stand for what is outside. Behind the focus plane nothing is assumed outside the picture.
				const inPicture = t.x.greaterThanEqual( 0 ).and( t.y.greaterThanEqual( 0 ) ).and( t.x.lessThanEqual( last.x ) ).and( t.y.lessThanEqual( last.y ) );
				const from = far ? t : clamp( t, ivec2( 0 ), last );

				const offset = pixel.sub( vec2( t ).add( 0.5 ).mul( cell ) ).toVar();
				const distance = away( offset ).toVar();
				const inReach = distance.lessThan( reach );

				If( far ? inPicture.and( inReach ) : inReach, () => {

					if ( level === 0 ) {

						// the sources of the first level are the pixels themselves
						const s = ( far ? this._behindTex : this._radiusTex ).load( from );
						const radius = min( abs( s.a ), cap );
						const side = far ? step( 0, s.a ).mul( float( 1 ).sub( step( s.a, 0 ) ) ) : step( s.a, 0 );
						const below = high === Infinity ? float( 1 ) : float( 1 ).sub( step( high, radius ) );
						// Composite already applies the receiving pixel's far blur weight.
						const fade = this._blurWeight( radius );
						const weight = far ? min( fade.mul( inFront.gain ), 1 ) : fade;
						const n = weight.mul( side ).mul( below );
						const front = far ? side.oneMinus().add( side.mul( below ).mul( weight.oneMinus() ) ) : side.mul( below.oneMinus() );

						const within = radius.mul( outlineMax ).add( 0.51 ).add( far ? float( 0 ) : this._soft( abs( s.a ) ).mul( 0.5 ) );

						If( n.greaterThan( 0 ).and( distance.lessThan( within ) ), () => {

							const share = this._share( offset, radius, float( 0 ), this._outlineAt( offset, far ), far ? null : this._soft( abs( s.a ) ) ).mul( n );

							sum.addAssign( vec4( s.rgb, 1 ).mul( share ) );
							radiusSum.addAssign( share.mul( radius ) );
							radii.assign( mix( radii, vec2( min( radii.x, radius ), max( radii.y, radius ) ), step( RADII_MIN, share ) ) );

							usual.addAssign( _compress( s.rgb ).mul( share ) );

							if ( inFront !== null ) {

								If( share.greaterThan( 0 ), () => {

									seen.addAssign( vec4( s.rgb, 1 ).mul( share ).mul( free( offset, radius ) ) );

								} );

							}

						} );

						If( front.greaterThan( 0 ).and( distance.lessThan( radiusB.mul( outlineMax ).add( 0.51 ) ) ), () => {

							const outline = this._outlineAt( offset, far ).toVar();

							const more = vec2( this._share( offset, radiusA, float( 0 ), outline ), this._share( offset, radiusB, float( 0 ), outline ) ).mul( front ).toVar();

							hidden.addAssign( more );

							if ( inFront !== null ) {

								If( more.x.add( more.y ).greaterThan( 0 ), () => {

									hiddenSeen.addAssign( more.mul( free( offset, mix( radiusA, radiusB, 0.5 ) ) ) );

								} );

							}

						} );

					} else {

						const at = ivec2( from.x.add( column ), from.y );
						const key = keyTex.load( at ); // number of sources; their blur radius, or the number of pixels in front; how far beyond that radius they reach

						If( key.x.greaterThan( 0 ), () => {

							const soft = far ? null : this._soft( key.y ).toVar();
							const radius = ( far ? key.y : min( key.y, cap ) ).toVar();

							If( distance.lessThan( radius.mul( outlineMax ).add( key.z ) ), () => {

								const light = lightTex.load( at );
								const center = centerTex.load( at ).xy;
								const place = placeTex.load( at );

								const outline = this._outlineAt( offset.sub( center ), far ).toVar();

								const lit = this._share( offset.sub( center ), radius, light.a, outline, soft ).mul( key.x ).toVar();
								const cover = this._share( offset.sub( place.xy ), radius, place.z, outline, soft ).mul( key.x ).toVar();

								sum.addAssign( vec4( light.rgb.mul( lit ), cover ) );
								radiusSum.addAssign( cover.mul( radius ) );
								radii.assign( mix( radii, vec2( min( radii.x, radius ), max( radii.y, radius ) ), step( RADII_MIN, cover ) ) );

								usual.addAssign( _compress( light.rgb ).mul( cover ) );

								if ( inFront !== null ) {

									If( lit.add( cover ).greaterThan( 0 ), () => {

										seen.addAssign( vec4( light.rgb.mul( lit ), cover ).mul( free( offset.sub( center ), radius, light.a ) ) );

									} );

								}

								// the pixels in front of the sources of this cell hide more of the same
								If( place.a.greaterThan( 0 ), () => {

									const more = this._share( offset, radius, float( cell * cell / 6 ), outline ).mul( place.a ).toVar();

									hidden.addAssign( more );

									if ( inFront !== null ) hiddenSeen.addAssign( more.mul( free( offset, radius ) ) );

								} );

							} );

						} ).ElseIf( key.y.greaterThan( 0 ).and( distance.lessThan( radiusB.mul( outlineMax ).add( 0.5 * Math.sqrt( cell * cell + 1 ) + 0.01 ) ) ), () => {

							const outline = this._outlineAt( offset, far ).toVar();
							const spread = float( cell * cell / 6 ); // pixels all over the cell

							const more = vec2( this._share( offset, radiusA, spread, outline ), this._share( offset, radiusB, spread, outline ) ).mul( key.y ).toVar();

							hidden.addAssign( more );

							if ( inFront !== null ) {

								If( more.x.add( more.y ).greaterThan( 0 ), () => {

									hiddenSeen.addAssign( more.mul( free( offset, mix( radiusA, radiusB, 0.5 ) ) ) );

								} );

							}

						} );

					}

				} );

			} );

		} );

		if ( inFront !== null ) {

			// The level keeps its coverage: how much of it is hidden is the matter of the levels in front. The rays say
			// which of its sources are the ones in sight. Sources that are hidden in the picture have rays too, and they
			// are the ones that pass a near object on the other side: they take part with the usual color of the level.
			const at = clamp( radiusSum.div( max( sum.a, 1e-6 ) ).sub( radiusA ).div( radiusB.sub( radiusA ) ), - 0.5, 1.5 );
			const all = sum.a.add( max( mix( hidden.x, hidden.y, at ), 0 ) );
			const others = max( mix( hiddenSeen.x, hiddenSeen.y, at ), 0 );
			const inSight = seen.a.add( others );
			const color = seen.rgb.add( _expand( usual.div( max( sum.a, 1e-6 ) ) ).mul( others ) ).div( max( inSight, 1e-6 ) );

			sum.rgb.assign( mix( sum.rgb, color.mul( sum.a ), smoothstep( 0, 0.05, inSight.div( max( all, 1e-6 ) ) ) ) );

		}

		// During a crossfade every individual contribution can fall below
		// RADII_MIN. Use the weighted mean instead of an inverted interval,
		// or the stack will treat two parts of one surface as occluders.
		If( radii.x.greaterThan( radii.y ).and( sum.a.greaterThan( 1e-6 ) ), () => {

			radii.assign( vec2( radiusSum.div( sum.a ) ) );

		} );

		return { sum, radiusSum, radii, hidden, usual };

	}

	/**
	 * Estimate occlusion at the quartiles of the level until the gather gives the actual radius.
	 *
	 * @private
	 * @param {number} level - The level.
	 * @param {boolean} far - The side.
	 * @return {Array<Node<float>>}
	 */
	_hiddenRadii( level, far ) {

		const [ low, high ] = this._range( level, far ), cap = far ? this._maxBlurPx : this._maxNearPx;
		const from = float( level === 0 ? this._focusStart : low );
		const to = max( high === Infinity ? cap : min( float( high ), cap ), from.add( 0.5 ) );

		return [ mix( from, to, 0.25 ), mix( from, to, 0.75 ) ];

	}

	/**
	 * Accumulate touching radius bands as one surface. Composite disjoint surfaces front to back.
	 *
	 * @private
	 * @param {Node<vec2>} pixel - The middle of the pixel, in pixels.
	 * @param {Array<number>} order - The levels, front to back.
	 * @param {boolean} far - The side.
	 * @param {Node<float>} bits - The reach mask of the place.
	 * @param {Object} [given] Previous surface, precomputed levels, occupancy and near occlusion.
	 * @return {{color: Node<vec3>, room: Node<float>, front: Node<vec2>, surface: Object}} Light, remaining transmittance, weighted radii and open surface.
	 */
	_stack( pixel, order, far, bits, given = {} ) {

		const color = vec3( 0 ).toVar(), room = float( 1 ).toVar(), front = vec2( 0 ).toVar();
		const group = vec4( 0 ).toVar(), groupHidden = float( 0 ).toVar(), groupUsual = vec3( 0 ).toVar(), groupRadii = vec2( 0 ).toVar();

		if ( given.start !== undefined ) {

			// goes on where the levels in front have left off
			color.assign( given.start.color );
			room.assign( given.start.room );
			front.assign( given.start.front );
			group.assign( given.surface.group );
			groupHidden.assign( given.surface.hidden );
			groupUsual.assign( given.surface.usual );
			groupRadii.assign( given.surface.radii );

		}

		const close = ( share ) => {

			const whole = _coverage( group.a.div( max( float( 1 ).sub( groupHidden ), VISIBLE_MIN ) ), far ? FULL : FULL_NEAR );
			const take = room.mul( share );

			// What is hidden of the surface has its usual color: a light on it is not a sample of what is hidden, and
			// keeps its own light, no more.
			const rest = _expand( groupUsual.div( max( group.a, 1e-6 ) ) ).mul( max( whole.sub( group.a ), 0 ) );

			color.addAssign( group.rgb.mul( min( whole.div( max( group.a, 1e-6 ) ), 1 ) ).add( rest ).mul( take ) );
			room.subAssign( take.mul( whole ) );

		};

		// Behind the focus plane a level that can add nothing is not gathered: when nothing is left open, or when the
		// surface in front of it is closed and its blur radii are so far below those of the level that the level cannot
		// belong to it (see the gap below).
		const open = float( 1 ).toVar();

		const level = ( l ) => {

			// gathered before on the coarse grid, or here
			const before = given.levels !== undefined ? given.levels[ l ] : undefined;
			const { sum, radiusSum, radii, hidden, usual } = before !== undefined ? before() : this._gather( pixel, l, far, bits, given.near, given.fine );

			const [ radiusA, radiusB ] = this._hiddenRadii( l, far );

			If( sum.a.greaterThan( 1e-6 ), () => {

				const radius = radiusSum.div( sum.a );
				const gap = max( max( radii.x.sub( groupRadii.y ), groupRadii.x.sub( radii.y ) ), 0 );
				const apart = gap.div( max( max( radii.x, groupRadii.x ), 1e-6 ) );
				const over = smoothstep( 0.1, 0.3, apart ).mul( step( 1e-6, group.a ) ).toVar();

				close( over );

				const hides = clamp( mix( hidden.x, hidden.y, clamp( radius.sub( radiusA ).div( radiusB.sub( radiusA ) ), - 0.5, 1.5 ) ), 0, 1 );

				// a level that joins the surface in front of it is hidden by what hides that surface
				groupHidden.assign( mix( groupHidden, hides, max( over, float( 1 ).sub( step( 1e-6, group.a ) ) ) ) );
				group.assign( sum.add( group.mul( float( 1 ).sub( over ) ) ) );
				groupUsual.assign( usual.add( groupUsual.mul( float( 1 ).sub( over ) ) ) );
				groupRadii.assign( mix( vec2( min( radii.x, groupRadii.x ), max( radii.y, groupRadii.y ) ), radii, max( over, float( 1 ).sub( step( 1e-6, group.a ) ) ) ) );
				// The radius that is kept for the shadows that near objects cast into far lights: the mean of the levels,
				// each counting by its coverage.
				front.addAssign( vec2( radius, 1 ).mul( sum.a ) );

			} );

		};

		for ( const l of order ) {

			if ( far === false ) {

				level( l );
				continue;

			}

			const [ low ] = this._range( l, far );

			// A coarse level is already filtered across neighboring tiles.
			// Never reject that sample based on just the current tile.
			const active = l < COARSE_LEVEL ? this._bit( bits, l ).greaterThan( 0.5 ) : bool( true );
			If( open.greaterThan( 0.5 ).and( active ), () => {

				const whole = _coverage( group.a.div( max( float( 1 ).sub( groupHidden ), VISIBLE_MIN ) ), FULL );
				const apart = group.a.greaterThan( 1e-6 ).and( groupRadii.y.lessThanEqual( 0.69 * low * BAND_START ) );

				If( room.lessThanEqual( 0 ).or( apart.and( whole.greaterThanEqual( 1 ) ) ), () => {

					open.assign( 0 );

				} ).Else( () => {

					level( l );

				} );

			} );

		}

		// with more levels to come behind, the surface stays open
		if ( given.open !== true ) close( float( 1 ) );

		return { color, room, front, surface: { group, hidden: groupHidden, usual: groupUsual, radii: groupRadii } };

	}

	/**
	 * The place in the picture of a texel of the coarse grid: the corner of the pixel that the gather is worked out for.
	 *
	 * @private
	 * @param {Node<vec2>} at - The texture coordinates of the texel.
	 * @param {Node<vec2>} size - The size of one tile.
	 * @return {Node<vec2>}
	 */
	_coarsePlace( at = uv(), size = this._coarseSize ) {

		return floor( at.mul( size ) ).add( 0.5 ).mul( this._size.div( size ) ).sub( 0.5 );

	}

	/**
	 * Leave the last near surface open for finer levels. Weight its attributes by coverage for interpolation.
	 *
	 * @private
	 * @return {NodeMaterial}
	 */
	_nearCoarseMaterial() {

		const reachTex = texture( this._targets.reach.texture );
		const outLight = property( 'vec4' ), outGroup = property( 'vec4' ), outUsual = property( 'vec4' ), outRadii = property( 'vec4' );

		return _passMaterial( 'LensBlur.NearCoarse', Fn( () => {

			const corner = this._coarsePlace();
			const bits = reachTex.load( ivec2( corner.div( MASK_CELL ) ) ).x;

			const order = [];

			for ( let l = this._levels - 1; l >= COARSE_LEVEL; l -- ) order.push( l );

			const { color, room, front, surface: to } = this._stack( corner.add( 0.5 ), order, false, bits, { open: true } );

			// The open surface is kept times the room that it can still take: where a neighbor has closed its surface already (no room
			// left, nothing open), the mean between the two is then the open surface with half the room, and not half a surface.
			const weight = to.group.a.mul( room );

			outLight.assign( vec4( color, room ) );
			outGroup.assign( to.group.mul( room ) );
			outUsual.assign( vec4( to.usual.mul( room ), to.hidden.mul( weight ) ) );
			outRadii.assign( vec4( min( to.radii, this._maxNearPx.mul( 2 ) ).mul( weight ), front ) );

			return vec4( 0 );

		} )(), [ outLight, outGroup, outUsual, outRadii ] );

	}

	/**
	 * Gather each coarse far level into its own tile for the far pass.
	 *
	 * @private
	 * @return {NodeMaterial}
	 */
	_farCoarseMaterial() {

		const reachTex = texture( this._targets.reach.texture );
		const nearTex = texture( this._targets.near.textures[ 1 ] );
		const outSum = property( 'vec4' ), outHidden = property( 'vec4' ), outUsual = property( 'vec4' );
		const count = this._coarseFar;

		return _passMaterial( 'LensBlur.FarCoarse', Fn( () => {

			const tile = uv().mul( this._farGrid );
			const index = int( floor( tile.y ).mul( this._farGrid.x ).add( floor( tile.x ) ) );
			const corner = this._coarsePlace( tile.fract(), this._farSize );
			const bits = reachTex.load( ivec2( corner.div( MASK_CELL ) ) ).y;
			const here = nearTex.load( ivec2( corner ) ).xy;

			outSum.assign( vec4( 0 ) );
			outHidden.assign( vec4( 0 ) );
			outUsual.assign( vec4( 0 ) );

			for ( let i = 0; i < count; i ++ ) {

				If( index.equal( i ).and( this._bit( bits, COARSE_LEVEL + i ).greaterThan( 0.5 ) ), () => {

					const inFront = { nearTex, nearRadius: here.x, nearCover: here.y };
					const { sum, radiusSum, radii, hidden, usual } = this._gather( corner.add( 0.5 ), COARSE_LEVEL + i, true, bits, inFront );

					// the range of the blur radii times the coverage, like the values of a surface in `_nearCoarseMaterial()`
					// (no source that counts for the range: the range starts above every radius, see `_stack()`)
					outSum.assign( sum );
					outHidden.assign( vec4( radiusSum, hidden, min( radii.x, this._maxBlurPx.mul( 2 ) ).mul( sum.a ) ) );
					outUsual.assign( vec4( usual, radii.y.mul( sum.a ) ) );

				} );

			}

			return vec4( 0 );

		} )(), [ outSum, outHidden, outUsual ] );

	}

	/**
	 * The light of the levels behind the focus plane at a pixel, front to back, and how much of the pixel they cover.
	 *
	 * @private
	 * @param {Node<vec2>} corner - The corner of the pixel, in pixels.
	 * @return {Node<vec4>}
	 */
	_farLight( corner ) {

		const reachTex = texture( this._targets.reach.texture );
		const nearTex = texture( this._targets.near.textures[ 1 ] );

		const pixel = corner.add( 0.5 );
		const fine = this._fineReach( pixel, true );
		const bits = this._fineBits( reachTex.load( ivec2( corner.div( MASK_CELL ) ) ).y, fine );

		const order = [];

		for ( let l = 0; l < this._farLevels; l ++ ) order.push( l );

		// Only a one-to-one composite can skip the far layer under a sharp pixel.
		// When upsampling, its neighbors also read this texel. A black, opaque
		// placeholder would put a dark rim around an in-focus highlight.
		const s = this._behindTex.load( ivec2( corner ) );
		const far = vec4( 0, 0, 0, 1 ).toVar();

		// (On a grid of lower resolution a texel stands for the pixels around it too, and is gathered whatever its own pixel is.)
		If( this._halfResolution || this._scale < 1 ? bool( true ) : this._blurWeight( abs( s.a ) ).greaterThan( 0 ), () => {

			// the coarse levels come from their own grid
			const levels = {}, at = pixel.div( this._size );
			const count = this._coarseFar;
			const sumTex = texture( this._targets.coarseFar.textures[ 0 ] );
			const hiddenTex = texture( this._targets.coarseFar.textures[ 1 ] );
			const usualTex = texture( this._targets.coarseFar.textures[ 2 ] );

			for ( let i = 0; i < count; i ++ ) {

				const row = floor( float( i ).div( this._farGrid.x ) );
				const tile = vec2( float( i ).sub( row.mul( this._farGrid.x ) ), row );
				const place = clamp( at, this._farEdge, this._farEdge.oneMinus() ).add( tile ).div( this._farGrid );
				// read where the level is put on the stack, if it is
				levels[ COARSE_LEVEL + i ] = () => {

					const sum = sumTex.sample( place ).level( 0 ).toVar(), more = hiddenTex.sample( place ).level( 0 ).toVar();
					const usual = usualTex.sample( place ).level( 0 ).toVar();

					return { sum, radiusSum: more.x, hidden: more.yz, usual: usual.rgb, radii: vec2( more.w, usual.a ).div( max( sum.a, 1e-6 ) ) };

				};

			}

			const here = nearTex.load( ivec2( corner ) ).xy;
			const gain = float( 1 ).div( max( this._blurWeight( abs( s.a ) ), 1e-5 ) ).toVar();
			const { color, room } = this._stack( pixel, order, true, bits, { near: { nearTex, nearRadius: here.x, nearCover: here.y, gain }, levels, fine } );

			far.assign( vec4( color, float( 1 ).sub( room ) ) );

		} );

		return far;

	}

	/**
	 * Far: the levels behind the focus plane, front to back.
	 *
	 * @private
	 * @return {NodeMaterial}
	 */
	_farMaterial() {

		const gathered = texture( this._targets.farGather.texture );

		return _passMaterial( 'LensBlur.Far', Fn( () => {

			const corner = floor( uv().mul( this._size ) );
			const s = this._behindTex.load( ivec2( corner ) );
			const far = vec4( 0, 0, 0, 1 ).toVar();

			if ( this._scale < 1 ) {

				// Keep the far sample under sharp pixels for the half-resolution composite too.
				If( this._halfResolution ? bool( true ) : this._blurWeight( abs( s.a ) ).greaterThan( 0 ), () => {

					far.assign( gathered.sample( uv() ) );

				} );

			} else {

				far.assign( this._farLight( corner ) );

			}

			return far;

		} )() );

	}

	/**
	 * Build pyramids of visible and sharp background. Compress highlights before averaging to limit color bleed.
	 *
	 * @private
	 * @return {NodeMaterial}
	 */
	_fillMaterial() {

		const outBehind = property( 'vec4' ), outKnown = property( 'vec4' );
		const farTex = texture( this._targets.far.texture );

		return _passMaterial( 'LensBlur.Fill', Fn( () => {

			const corner = ivec2( floor( uv().mul( ceil( this._size.mul( 0.5 ) ) ) ) ).mul( 2 ), last = ivec2( this._size ).sub( 1 );
			const behindSum = vec4( 0 ).toVar(), knownSum = vec4( 0 ).toVar();

			for ( const [ dx, dy ] of [[ 0, 0 ], [ 1, 0 ], [ 0, 1 ], [ 1, 1 ]] ) {

				const at = min( corner.add( ivec2( dx, dy ) ), last );
				const s = this._behindTex.load( at ), far = farTex.load( at );

				// A pixel of a blurred near object tells nothing about what is behind it, but it may be what is behind an
				// object that is nearer still: it counts the less the more it is blurred itself.
				const sharp = float( 1 ).sub( this._blurWeight( abs( s.a ) ) );
				const isNear = step( s.a, 0 );
				const seenBehind = mix( float( 1 ), sharp, isNear );
				const known = max( seenBehind, exp( s.a.mul( s.a ).div( - BEHIND_RADIUS * BEHIND_RADIUS ) ) );
				const light = s.rgb.mul( sharp ).add( far.rgb.mul( seenBehind.sub( sharp ) ) );
				const behind = mix( light.div( max( sharp.add( far.a.mul( seenBehind.sub( sharp ) ) ), 1e-6 ) ), s.rgb, isNear );

				behindSum.addAssign( vec4( _compress( behind ).mul( known ), known ) );
				knownSum.addAssign( vec4( _compress( s.rgb ).mul( sharp ), sharp ) );

			}

			outBehind.assign( behindSum.mul( 0.25 ) );
			outKnown.assign( knownSum.mul( 0.25 ) );

			return vec4( 0 );

		} )(), [ outBehind, outKnown ] );

	}

	/**
	 * Gather near color, coverage and blur radius, keeping the original near mask for occlusion.
	 *
	 * @private
	 * @param {Node<vec2>} corner - The corner of the pixel, in pixels.
	 * @return {Array<Node<vec4>>}
	 */
	_nearLight( corner ) {

		const reachTex = texture( this._targets.reach.texture );

		const pixel = corner.add( 0.5 );
		const fine = this._fineReach( pixel, false );
		const bits = this._fineBits( reachTex.load( ivec2( corner.div( MASK_CELL ) ) ).x, fine );

		const order = [], given = { fine };

		// in front of the focus plane a larger blur radius is closer to the camera
		for ( let l = Math.min( this._levels, COARSE_LEVEL ) - 1; l >= 0; l -- ) order.push( l );

		if ( this._levels > COARSE_LEVEL ) {

			// the coarse levels are in front of the others: they come from their own grid, already on top of each other
			const at = pixel.div( this._size );
			const light = texture( this._targets.coarseNear.textures[ 0 ] ).sample( at ).level( 0 );
			const group = texture( this._targets.coarseNear.textures[ 1 ] ).sample( at ).level( 0 );
			const usual = texture( this._targets.coarseNear.textures[ 2 ] ).sample( at ).level( 0 );
			const radii = texture( this._targets.coarseNear.textures[ 3 ] ).sample( at ).level( 0 );
			const open = max( light.a, 1e-4 ), cover = max( group.a, 1e-6 ); // see `_nearCoarseMaterial()`

			given.start = { color: light.rgb, room: light.a, front: radii.zw };
			given.surface = { group: group.div( open ), hidden: usual.a.div( cover ), usual: usual.rgb.div( open ), radii: radii.xy.div( cover ) };

		}

		const { color, room, front } = this._stack( pixel, order, false, bits, given );

		const s = this._radiusTex.load( ivec2( corner ) );

		const cover = float( 1 ).sub( room );

		// with the pixel as a blurred object in front of the focus plane, and its blur radius (see `free()` in `_gather()`)
		const own = this._blurWeight( abs( s.a ) ).mul( step( s.a, 0 ) );

		return [ vec4( color, cover ), vec4( front.x.div( max( front.y, 1e-6 ) ), cover, own, own.mul( abs( s.a ) ) ) ];

	}

	/**
	 * Near: the levels in front of the focus plane, front to back.
	 *
	 * @private
	 * @return {NodeMaterial}
	 */
	_nearMaterial() {

		const outNear = property( 'vec4' ), outFront = property( 'vec4' );
		const gathered = this._targets.nearGather.textures.map( ( t ) => texture( t ) );

		return _passMaterial( 'LensBlur.Near', Fn( () => {

			const corner = floor( uv().mul( this._size ) );
			let light, front;

			if ( this._scale < 1 ) {

				// from the grid of lower resolution; whether the pixel itself is a blurred near pixel is told by the pixel
				const s = this._radiusTex.load( ivec2( corner ) );

				light = gathered[ 0 ].sample( uv() );
				const own = this._blurWeight( abs( s.a ) ).mul( step( s.a, 0 ) );

				front = vec4( gathered[ 1 ].sample( uv() ).xy, own, own.mul( abs( s.a ) ) );

			} else {

				[ light, front ] = this._nearLight( corner );

			}

			outNear.assign( light );
			outFront.assign( front );

			return vec4( 0 );

		} )(), [ outNear, outFront ] );

	}

	/**
	 * Composite: the levels in front of the focus plane, the sharp picture, the levels behind, and the fill.
	 *
	 * @private
	 * @return {NodeMaterial}
	 */
	_compositeMaterial() {

		const nearTex = texture( this._targets.near.textures[ 0 ] );
		const farTex = texture( this._targets.far.texture );
		const behindTex = texture( this._targets.fill.textures[ 0 ] );
		const knownTex = texture( this._targets.fill.textures[ 1 ] );

		return _passMaterial( 'LensBlur.Composite', Fn( () => {

			const corner = floor( uv().mul( this._size ) );
			// The last cell may be padded by one pixel on odd-sized inputs.
			const at = this._halfResolution ? uv().mul( this._fullSize ).div( this._size.mul( 2 ) ) : uv();
			const near = this._halfResolution ? nearTex.sample( at ) : nearTex.load( ivec2( corner ) );

			const color = vec3( near.rgb ).toVar(), room = float( 1 ).sub( near.a ).toVar();

			const raw = this._originalTex.sample( uv() );
			const s = this._halfResolution ? raw.a.lessThanEqual( - this._focusEnd ).select( this._behindTex.sample( at ), raw ) : this._behindTex.load( ivec2( corner ) );
			const sharp = float( 1 ).sub( this._blurWeight( abs( s.a ) ) );
			const isNear = step( s.a, 0 );

			// Near coverage already includes the focus transition. Applying its fade again dims small highlights.
			const detail = mix( room.mul( sharp ), min( room, sharp ), isNear ).toVar();
			color.addAssign( s.rgb.mul( detail ) );
			room.subAssign( detail );

			const far = this._halfResolution ? farTex.sample( at ) : farTex.load( ivec2( corner ) );

			// The color of the surroundings that are in sight, finest level first, and how much of them is the sharp picture.
			const fill = vec4( 0 ).toVar(), fillSharp = vec4( 0 ).toVar();

			If( room.mul( isNear.add( float( 1 ).sub( far.a ) ) ).greaterThan( 1e-4 ), () => {

				for ( let i = 1; i <= FILL_LEVELS; i ++ ) {

					// a level that knows a quarter of its footprint already tells the color (level 0 is half the resolution)
					const b = behindTex.sample( at ).level( i - 1 ), k = knownTex.sample( at ).level( i - 1 );
					const weight = clamp( b.a.mul( 4 ), 0, 1 ).mul( float( 1 ).sub( fill.a ) );

					fill.addAssign( vec4( b.rgb.div( max( b.a, 1e-6 ) ), 1 ).mul( weight ) );
					fillSharp.addAssign( k.div( max( b.a, 1e-6 ) ).mul( weight ) );

				}

			} );

			// When a blurred foreground fills the view, missing coverage at the frame
			// boundary has no background sample. Use the gathered foreground color
			// there, or sharp source detail leaks through the edge of the disc.
			const nearFallback = mix( s.rgb, near.rgb.div( max( near.a, 0.25 ) ),
				smoothstep( 0.25, 0.5, near.a ).mul( isNear ).mul( sharp.oneMinus() ) );
			const fillColor = mix( nearFallback, _expand( fill.rgb.div( max( fill.a, 1e-6 ) ) ), smoothstep( 0, 1, fill.a ) );

			// The sharp picture. Where a blurred near object hides it, it is there as often as it is in the surroundings.
			// An edge of the sharp picture is sharp behind the near object too: the guess is one or the other.
			const hiddenSharp = isNear.mul( smoothstep( 0.3, 0.7, fillSharp.a.div( max( fill.a, 1e-6 ) ) ) );
			const hiddenColor = _expand( fillSharp.rgb.div( max( fillSharp.a, 1e-6 ) ) );

			color.addAssign( hiddenColor.mul( hiddenSharp ).mul( room ) );
			room.mulAssign( hiddenSharp.oneMinus() );

			// the levels behind the focus plane
			color.addAssign( far.rgb.mul( room ) );
			room.mulAssign( float( 1 ).sub( far.a ) );

			// What is still open has nothing in sight around it that could tell what is there. Where the discs from behind the focus plane
			// cover a good part of the place, more of the same is the best guess. Elsewhere the place takes the color of the surroundings.
			const more = far.rgb.div( max( far.a, 0.25 ) ); // a little light from far discs says little about what is hidden

			color.addAssign( mix( fillColor, more, smoothstep( 0, 0.5, far.a ) ).mul( room ) );

			return vec4( color, 1 );

		} )() );

	}

	/**
	 * Free internal resources.
	 */
	dispose() {

		super.dispose();
		this._backend = null;
		this._levels = 0;
		this._rendererState = {};

		for ( const name in this._targets ) this._targets[ name ].dispose();

		this._disposeMaterials();

	}

}

export default LensBlurNode;

/**
 * TSL function for creating a thin lens blur (depth of field with bokeh) for post processing.
 *
 * @tsl
 * @function
 * @param {Node<vec4>} node - The node that represents the input of the effect.
 * @param {Node<float>} viewZNode - Represents the viewZ depth values of the scene.
 * @param {PerspectiveCamera} camera - The camera the scene is rendered with.
 * @param {LensBlurNodeOptions} [options] - Lens and quality settings.
 * @return {LensBlurNode}
 */
export const lensBlur = ( node, viewZNode, camera, options ) => new LensBlurNode( convertToTexture( node ), nodeObject( viewZNode ), camera, options );

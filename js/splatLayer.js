// Area-correct rendering of a downsampled point tile.
//
// A tile is a lattice of data pixels, spacing s screen px with s in (0.5, 1]
// at most zooms. Drawing each occupied data pixel as a sub-pixel disc
// point-samples that lattice against the screen pixel grid, and the two beat
// (moire). Here, each screen fragment instead gathers the expected coverage
// from nearby data pixels: a disc of the requested radius, smeared over the
// data pixel's own cell (a box one texel wide). Shifted copies of a one-cell
// box sum to a constant, so a fully occupied region renders at the same
// coverage wherever the lattice falls relative to the pixels: no moire, by
// construction. Coverage sums linearly and is clamped to 1. Colour is the
// coverage-weighted mean of the contributing data pixels' colours.
//
// The texture holds the tile plus a MARGIN-texel apron from neighbouring
// tiles, so contributions across tile edges are included and there are no
// seams. The tile draws as soon as its own data is in; each neighbour's strip
// of the apron fills in when that neighbour arrives.

import {BitmapLayer} from '@deck.gl/layers';
import {Texture2D} from '@luma.gl/webgl';
import GL from '@luma.gl/constants';
import {Let} from './underscore_ext.js';

export const MARGIN = 4;
// Largest radius, in texels, whose kernel fits in the MARGIN window: the
// kernel reaches radius + box * sqrt(2) / 2.
const MAX_RADIUS = MARGIN - 0.71;

const vs = `\
#define SHADER_NAME splat-layer-vertex-shader

attribute vec2 texCoords;
attribute vec3 positions;
attribute vec3 positions64Low;

varying vec2 vPos;

void main(void) {
	geometry.worldPosition = positions;
	geometry.uv = texCoords;
	geometry.pickingColor = vec3(0.0);

	gl_Position = project_position_to_clipspace(positions, positions64Low, vec3(0.0), geometry.position);
	DECKGL_FILTER_GL_POSITION(gl_Position, geometry);

	// Tile-local texel coordinates (the model matrix maps these to world).
	vPos = positions.xy;

	vec4 color = vec4(0.0);
	DECKGL_FILTER_COLOR(color, geometry);
}
`;

const fs = `\
#define SHADER_NAME splat-layer-fragment-shader

#ifdef GL_ES
precision highp float;
#endif

uniform sampler2D splatTexture;
uniform vec2 texSize;  // texture size in texels, apron included
uniform float margin;  // apron width in texels
uniform float radius;  // disc radius in texels
uniform float box;     // cell (jitter box) width in texels
uniform float opacity;

varying vec2 vPos;

const int MAXW = ${MARGIN};
const int NS = 4;

// Area of (disc of 'radius' centred at d) intersected with (square of side
// 'box' centred at the origin), divided by box^2. Exact in y; midpoint rule
// over the disc's x span, which keeps lattice sums flat to ~2%.
float coverage(vec2 d) {
	float hb = 0.5 * box;
	float x0 = max(-hb, d.x - radius);
	float x1 = min(hb, d.x + radius);
	if (x1 <= x0 || abs(d.y) >= hb + radius) { return 0.0; }
	float w = (x1 - x0) / float(NS);
	float a = 0.0;
	for (int k = 0; k < NS; k++) {
		float x = x0 + (float(k) + 0.5) * w - d.x;
		float h = sqrt(max(0.0, radius * radius - x * x));
		a += max(0.0, min(hb, d.y + h) - max(-hb, d.y - h));
	}
	return a * w / (box * box);
}

void main(void) {
	float reach = ceil(radius + 0.7072 * box);
	vec2 base = floor(vPos);
	float sumK = 0.0;
	vec3 sumC = vec3(0.0);
	for (int j = -MAXW; j <= MAXW; j++) {
		for (int i = -MAXW; i <= MAXW; i++) {
			vec2 o = vec2(float(i), float(j));
			if (abs(o.x) > reach || abs(o.y) > reach) { continue; }
			vec2 c = base + o + 0.5;
			vec4 t = texture2D(splatTexture, (c + margin) / texSize);
			if (t.a == 0.0) { continue; }
			float k = coverage(vPos - c);
			sumK += k;
			sumC += k * t.rgb;
		}
	}
	if (sumK <= 0.0) { discard; }
	gl_FragColor = vec4(sumC / sumK, min(sumK, 1.0) * opacity);
	DECKGL_FILTER_COLOR(gl_FragColor, geometry);
}
`;

const textureOpts = ({data, width, height}) => ({
	data, width, height,
	format: GL.RGBA,
	type: GL.UNSIGNED_BYTE,
	mipmaps: false,
	parameters: {
		[GL.TEXTURE_MIN_FILTER]: GL.NEAREST,
		[GL.TEXTURE_MAG_FILTER]: GL.NEAREST,
		[GL.TEXTURE_WRAP_S]: GL.CLAMP_TO_EDGE,
		[GL.TEXTURE_WRAP_T]: GL.CLAMP_TO_EDGE
	},
	pixelStore: {[GL.UNPACK_FLIP_Y_WEBGL]: false}
});

// CSS px per texel, for a layer whose model matrix scales texels by tileScale.
export var texelPx = (viewport, tileScale) =>
	Math.abs(viewport.project([1, 0])[0] - viewport.project([0, 0])[0]) * tileScale;

// Texel ranges [start, end) of the apron texture covered by neighbour k of the
// 3x3 neighbourhood (row-major, centre 4).
var regionRange = (t, tileSize) =>
	t < 0 ? [0, MARGIN] : t === 0 ? [MARGIN, MARGIN + tileSize] :
	[MARGIN + tileSize, 2 * MARGIN + tileSize];

var region = (k, tileSize) => {
	var tx = k % 3 - 1, ty = Math.floor(k / 3) - 1;
	return {tx, ty, xs: regionRange(tx, tileSize), ys: regionRange(ty, tileSize)};
};

// Copy neighbour k's color codes ({width, height, values}, as decoded by the
// tile worker) into its region of the apron, a row at a time.
function fillRegion({codes, size}, tileSize, k, img) {
	if (!img) { return; }
	const {tx, ty, xs: [x0, x1], ys: [y0, y1]} = region(k, tileSize),
		{width, height, values} = img,
		px0 = x0 - MARGIN - tx * tileSize,
		px1 = Math.min(width, x1 - MARGIN - tx * tileSize);
	for (let Y = y0; Y < y1; ++Y) {
		const py = Y - MARGIN - ty * tileSize;
		if (py < height && px1 > px0) {
			codes.set(values.subarray(px0 + py * width, px1 + py * width), x0 + Y * size);
		}
	}
}

// Color region k of the apron. Code 0 is "no data".
function colorRegion({codes, rgba, size}, tileSize, k, rgbOf) {
	const {xs: [x0, x1], ys: [y0, y1]} = region(k, tileSize);
	for (let Y = y0; Y < y1; ++Y) {
		for (let X = x0; X < x1; ++X) {
			const i = X + Y * size, c = codes[i];
			if (c) {
				const [r, g, b] = rgbOf(c);
				rgba[4 * i] = r; rgba[4 * i + 1] = g; rgba[4 * i + 2] = b; rgba[4 * i + 3] = 255;
			} else {
				rgba[4 * i + 3] = 0;
			}
		}
	}
}

// Apron state per tile, keyed on the tile's neighbours array, so that a layer
// recreated for the same tile (e.g. after the radius slider crosses to the
// scatterplot and back) reuses the filled and colored data, and only has to
// upload it. Filled in as neighbours arrive (see _updateTexture).
const apronCache = new WeakMap();
var getApron = (neighbours, tileSize, layerManager) =>
	apronCache.get(neighbours) || Let((size = tileSize + 2 * MARGIN,
		apron = {
			size,
			codes: new Uint16Array(size * size),
			rgba: new Uint8Array(size * size * 4),
			filled: neighbours.map(e => !e),
			colorfn: null
		}) => {
		apronCache.set(neighbours, apron);
		// Draw picks up neighbours as they arrive.
		neighbours.forEach(e => e && !e.done &&
			e.promise.then(() => layerManager.setNeedsRedraw('splat apron')));
		return apron;
	});

var memoRgb = colorfn => Let((cache = new Map()) => c =>
	cache.get(c) || Let((rgb = colorfn.rgb(c - 1)) => (cache.set(c, rgb), rgb)));

// Props, beyond BitmapLayer's bounds and modelMatrix:
//   neighbours: 3x3 neighbourhood (row-major, centre 4) of entries
//     {promise, done, img} for decoded color tiles, or null where none exists.
//     Each neighbour's apron strip fills in when it arrives.
//   tileSize: nominal tile size in texels
//   colorfn: color scale; .rgb(code) gives [r, g, b]
//   radius: disc radius in CSS px
//   tileScale: world units per texel
//   maxTexelPx: skip drawing when a texel is larger than this many CSS px
export default class SplatLayer extends BitmapLayer {
	static layerName = 'SplatLayer';
	static defaultProps = {
		neighbours: {type: 'object', value: null, compare: false},
		tileSize: {type: 'number', value: 256},
		colorfn: {type: 'function', value: null, compare: false},
		radius: {type: 'number', value: 0.5},
		tileScale: {type: 'number', value: 1},
		maxTexelPx: {type: 'number', value: Infinity}
	};

	getShaders() {
		return {...super.getShaders(), vs, fs};
	}

	updateState(params) {
		super.updateState(params);
		var {props, oldProps} = params;
		if (props.neighbours !== oldProps.neighbours) {
			this.state.texture?.delete();
			this.setState({texture: null,
				apron: getApron(props.neighbours, props.tileSize, this.context.layerManager)});
		}
	}

	finalizeState(context) {
		super.finalizeState(context);
		this.state.texture?.delete();
	}

	// Fill and color any newly arrived neighbours, recolor everything if the
	// color scale changed, and upload if anything changed or this layer has no
	// texture yet.
	_updateTexture() {
		var {apron, texture} = this.state,
			{neighbours, tileSize, colorfn} = this.props,
			arrived = neighbours.map((e, k) => !apron.filled[k] && e.done ? k : -1)
				.filter(k => k >= 0);
		arrived.forEach(k => { fillRegion(apron, tileSize, k, neighbours[k].img); apron.filled[k] = true; });
		var recolor = colorfn !== apron.colorfn ? [0, 1, 2, 3, 4, 5, 6, 7, 8] : arrived;
		if (recolor.length) {
			var rgbOf = memoRgb(colorfn);
			recolor.forEach(k => colorRegion(apron, tileSize, k, rgbOf));
			apron.colorfn = colorfn;
		}
		if (recolor.length || !texture) {
			var pixels = {data: apron.rgba, width: apron.size, height: apron.size};
			if (texture) {
				texture.setImageData({...pixels,
					parameters: {[GL.UNPACK_FLIP_Y_WEBGL]: false}});
			} else {
				texture = new Texture2D(this.context.gl, textureOpts(pixels));
				this.setState({texture});
			}
		}
		return texture;
	}

	draw({uniforms}) {
		var {model, apron} = this.state,
			{radius, tileScale, maxTexelPx} = this.props,
			s = texelPx(this.context.viewport, tileScale);
		if (!model || !apron || s > maxTexelPx) { return; }
		var texture = this._updateTexture();
		if (!texture) { return; }
		model.setUniforms(uniforms).setUniforms({
			splatTexture: texture,
			texSize: [apron.size, apron.size],
			margin: MARGIN,
			radius: Math.min(MAX_RADIUS, radius / s),
			// Always one cell. A narrower box (tried: one screen px when cells
			// exceed a pixel) no longer tiles the lattice and the moire returns.
			// Cost: in a coarser placeholder tile an isolated point renders as a
			// faint soft square one cell wide.
			box: 1
		}).draw();
	}
}

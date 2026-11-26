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
// The texture holds the tile's pixel values (category codes, 16 bit, split
// over luminance and alpha bytes) plus a MARGIN-texel apron from neighbouring
// tiles, so contributions across tile edges are included and there are no
// seams. Colours are looked up in a palette texture, so recolouring uploads
// only the palette. The tile draws as soon as its own data is in; each
// neighbour's strip of the apron is uploaded when that neighbour arrives.
// Nothing is kept on the CPU beyond the decoded tiles themselves.

import {BitmapLayer} from '@deck.gl/layers';
import {Texture2D} from '@luma.gl/webgl';
import GL from '@luma.gl/constants';
import {Let} from './underscore_ext.js';

export const MARGIN = 4;
// Largest radius, in texels, whose kernel fits in the MARGIN window: the
// kernel reaches radius + box * sqrt(2) / 2.
const MAX_RADIUS = MARGIN - 0.71;
// Palette texture width; values v are at (v % W, floor(v / W)).
const PALETTE_WIDTH = 256;

// GPU bytes of a tile's code texture.
export var splatTextureBytes = tileSize => 2 * (tileSize + 2 * MARGIN) ** 2;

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

uniform sampler2D codeTexture; // pixel values: low byte in L, high byte in A
uniform sampler2D palette;     // rgb by pixel value; value 0 is no data
uniform vec2 paletteSize;
uniform vec2 texSize;  // code texture size in texels, apron included
uniform float margin;  // apron width in texels
uniform float radius;  // disc radius in texels
uniform float box;     // cell (jitter box) width in texels
uniform float opacity;

varying vec2 vPos;

const int MAXW = ${MARGIN};
const int NS = 4;
const float PW = ${PALETTE_WIDTH}.0;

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

float pixelValue(vec2 c) {
	vec4 t = texture2D(codeTexture, (c + margin) / texSize);
	return floor(t.r * 255.0 + 0.5) + 256.0 * floor(t.a * 255.0 + 0.5);
}

vec3 colorOf(float v) {
	vec2 p = vec2(mod(v, PW), floor(v / PW));
	return texture2D(palette, (p + 0.5) / paletteSize).rgb;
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
			float v = pixelValue(c);
			if (v == 0.0) { continue; }
			float k = coverage(vPos - c);
			if (k <= 0.0) { continue; }
			sumK += k;
			sumC += k * colorOf(v);
		}
	}
	if (sumK <= 0.0) { discard; }
	gl_FragColor = vec4(sumC / sumK, min(sumK, 1.0) * opacity);
	DECKGL_FILTER_COLOR(gl_FragColor, geometry);
}
`;

const nearest = {
	[GL.TEXTURE_MIN_FILTER]: GL.NEAREST,
	[GL.TEXTURE_MAG_FILTER]: GL.NEAREST,
	[GL.TEXTURE_WRAP_S]: GL.CLAMP_TO_EDGE,
	[GL.TEXTURE_WRAP_T]: GL.CLAMP_TO_EDGE
};

// Byte rows of any width, unflipped.
const unpack = {[GL.UNPACK_ALIGNMENT]: 1, [GL.UNPACK_FLIP_Y_WEBGL]: false};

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

var bytes = a => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

// The part of neighbour k's pixel values ({width, height, values}, as decoded
// by the tile worker) that falls in its region of the apron, as a sub-image
// {x, y, width, height, data} of the code texture, or null if none does.
// Whole rows are a view on the tile; a strip is copied (it's small).
function regionImage(tileSize, k, img) {
	if (!img) { return null; }
	const {tx, ty, xs: [x0, x1], ys: [y0, y1]} = region(k, tileSize),
		{width, height, values} = img,
		px0 = x0 - MARGIN - tx * tileSize,
		py0 = y0 - MARGIN - ty * tileSize,
		w = Math.min(width, px0 + x1 - x0) - px0,
		h = Math.min(height, py0 + y1 - y0) - py0;
	if (w <= 0 || h <= 0) { return null; }
	if (w === width) {
		return {x: x0, y: y0, width: w, height: h,
			data: bytes(values.subarray(py0 * width, (py0 + h) * width))};
	}
	const strip = new Uint16Array(w * h);
	for (let r = 0; r < h; ++r) {
		strip.set(values.subarray(px0 + (py0 + r) * width, px0 + w + (py0 + r) * width), r * w);
	}
	return {x: x0, y: y0, width: w, height: h, data: bytes(strip)};
}

// RGBA by pixel value, PALETTE_WIDTH wide. Value v is code v - 1; value 0 is
// no data. Cached per color scale, so tiles share it.
const paletteCache = new WeakMap();
var paletteImage = (colorfn, valueCount) =>
	Let((hit = paletteCache.get(colorfn)) => hit && hit.valueCount === valueCount ? hit.image :
		Let((width = PALETTE_WIDTH, height = Math.max(1, Math.ceil(valueCount / width)),
				data = new Uint8Array(4 * width * height)) => {
			for (let v = 1; v < valueCount; ++v) {
				data.set([...colorfn.rgb(v - 1), 255], 4 * v);
			}
			var image = {width, height, data};
			paletteCache.set(colorfn, {valueCount, image});
			return image;
		}));

// Props, beyond BitmapLayer's bounds and modelMatrix:
//   neighbours: 3x3 neighbourhood (row-major, centre 4) of entries
//     {promise, done, img} for decoded color tiles, or null where none exists.
//     Each neighbour's apron strip is uploaded when it arrives.
//   tileSize: nominal tile size in texels
//   colorfn: color scale; .rgb(code) gives [r, g, b]
//   valueCount: number of pixel values (codes + 1, for no data)
//   radius: disc radius in CSS px
//   tileScale: world units per texel
//   maxTexelPx: skip drawing when a texel is larger than this many CSS px
export default class SplatLayer extends BitmapLayer {
	static layerName = 'SplatLayer';
	static defaultProps = {
		neighbours: {type: 'object', value: null, compare: false},
		tileSize: {type: 'number', value: 256},
		colorfn: {type: 'function', value: null, compare: false},
		valueCount: {type: 'number', value: 1},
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
			this.state.codeTexture?.delete();
			this.setState({codeTexture: null, uploaded: props.neighbours.map(e => !e)});
			// Draw uploads neighbours as they arrive.
			var {layerManager} = this.context;
			props.neighbours.forEach(e => e && !e.done &&
				e.promise.then(() => layerManager.setNeedsRedraw('splat apron')));
		}
	}

	finalizeState(context) {
		super.finalizeState(context);
		this.state.codeTexture?.delete();
		this.state.palette?.delete();
	}

	// Upload any newly arrived neighbours, creating the texture (zeroed: no
	// data) on first draw. Textures are made lazily so cached tiles that are
	// never drawn take no GPU memory.
	_updateCodes() {
		var {codeTexture, uploaded} = this.state,
			{neighbours, tileSize} = this.props,
			size = tileSize + 2 * MARGIN,
			texture = codeTexture || new Texture2D(this.context.gl, {
				width: size, height: size, data: null,
				format: GL.LUMINANCE_ALPHA, dataFormat: GL.LUMINANCE_ALPHA,
				type: GL.UNSIGNED_BYTE, mipmaps: false, parameters: nearest}),
			arrived = neighbours.map((e, k) => !uploaded[k] && e.done);
		arrived.forEach((a, k) => Let((sub = a && regionImage(tileSize, k, neighbours[k].img)) =>
			sub && texture.setSubImageData({...sub, parameters: unpack})));
		if (!codeTexture || arrived.some(a => a)) {
			this.setState({codeTexture: texture, uploaded: uploaded.map((u, k) => u || arrived[k])});
		}
		return texture;
	}

	_updatePalette() {
		var {palette, paletteFor} = this.state,
			{colorfn, valueCount} = this.props,
			image = paletteImage(colorfn, valueCount);
		if (paletteFor === image) { return palette; }
		var texture = palette && palette.width === image.width && palette.height === image.height ?
			(palette.setImageData({...image, parameters: unpack}), palette) :
			(palette?.delete(), new Texture2D(this.context.gl, {...image,
				format: GL.RGBA, type: GL.UNSIGNED_BYTE, mipmaps: false, parameters: nearest}));
		this.setState({palette: texture, paletteFor: image});
		return texture;
	}

	draw({uniforms}) {
		var {model} = this.state,
			{radius, tileScale, maxTexelPx, tileSize} = this.props,
			s = texelPx(this.context.viewport, tileScale);
		if (!model || !this.state.uploaded || s > maxTexelPx) { return; }
		var codeTexture = this._updateCodes(),
			palette = this._updatePalette(),
			size = tileSize + 2 * MARGIN;
		model.setUniforms(uniforms).setUniforms({
			codeTexture,
			palette,
			paletteSize: [palette.width, palette.height],
			texSize: [size, size],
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

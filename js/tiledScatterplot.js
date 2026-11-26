import PureComponent from './PureComponent';
import {el} from './react-hyper';
import DeckGL from '@deck.gl/react';
import {OrthographicView} from '@deck.gl/core';
import {ScatterplotLayer} from '@deck.gl/layers';
import {DataFilterExtension} from '@deck.gl/extensions';
import {COORDINATE_SYSTEM} from '@deck.gl/core';
import {TileLayer} from '@deck.gl/geo-layers';
import {debounce} from './rx';
import {get, getIn, Let, memoize1} from './underscore_ext.js';
import '@luma.gl/debug';
import {phenotypeScale, categoryMore, categoryMoreRgb, sampleViridis, matchedRefCodes} from './colorScales';
import {RGBToHex} from './color_helper.js';
import SplatLayer, {texelPx, splatTextureBytes} from './splatLayer';

var deckGL = el(DeckGL);

// Tile decoding and point extraction run in a worker (see tileWorker.js).
const tileWorker = new Worker(new URL('./tileWorker.js', import.meta.url));
const workerRequests = new Map(); // id -> {resolve, reject}
let nextRequestId = 0;
tileWorker.onmessage = ({data: {id, result, error}}) => {
	var {resolve, reject} = workerRequests.get(id);
	workerRequests.delete(id);
	if (error) { reject(new Error(error)); } else { resolve(result); }
};
var callWorker = msg => new Promise((resolve, reject) => {
	var id = nextRequestId++;
	workerRequests.set(id, {resolve, reject});
	tileWorker.postMessage({...msg, id});
});

// The tile server redirects to this origin when it needs a login.
const fetchOptions = {credentials: 'include', headers: {'X-Redirect-To': location.origin}};

// {width, height, values: Uint16Array}, or null if there's no such tile.
var decodeTile = url => callWorker({op: 'decode', url, fetchOptions});

// A decoded tile's points as typed arrays (positions in tile pixels, codes,
// and filter codes, the latter two decremented so 0 is the first category).
// The tile is copied to the worker; filter tiles are fetched there.
var tilePoints = (tile, filterUrls) => callWorker({op: 'points', tile, filterUrls, fetchOptions});

var binaryBytes = ({positions, codes, filters}) =>
	positions.byteLength + codes.byteLength + filters.reduce((n, f) => n + f.byteLength, 0);

// LRU cache of decoded tiles, url -> {promise, done, img}, bounded by the
// bytes of the decoded tiles. done and img are set when the promise settles,
// so a layer can check synchronously what has arrived. Failures (e.g. no tile
// past the edge of the data) settle to null. Evicting an entry only drops the
// cache's reference: tiles that use it keep it.
var imgBytes = ({img}) => img ? img.values.byteLength : 0;
var decodedTileCache = maxBytes => Let((cache = new Map()) => {
	var evict = () => {
		var total = Array.from(cache.values()).reduce((n, e) => n + imgBytes(e), 0);
		for (const [url, e] of cache) {
			if (total <= maxBytes) { break; }
			if (e.done) {
				cache.delete(url);
				total -= imgBytes(e);
			}
		}
	};
	var newEntry = url => Let((entry = {done: false, img: null}) =>
		Object.assign(entry, {
			promise: decodeTile(url).catch(() => null)
				.then(img => (Object.assign(entry, {done: true, img}), evict(), img))
		}));
	return url => Let((hit = cache.get(url)) =>
		hit ? (cache.delete(url), cache.set(url, hit), hit) :
		Let((entry = newEntry(url)) => (cache.set(url, entry), entry)));
});

// One cached value per key object, recomputed when any dep changes (===).
var cacheBy = fn => Let((cache = new WeakMap()) => (key, ...deps) =>
	Let((hit = cache.get(key)) =>
		hit && hit.deps.every((d, i) => d === deps[i]) ? hit.value :
		Let((value = fn(key, ...deps)) => (cache.set(key, {deps, value}), value))));

var pointColors = cacheBy(({length, codes}, colorfn) => {
	const rgba = new Uint8Array(4 * length), rgbs = new Map();
	for (let i = 0; i < length; ++i) {
		const c = codes[i];
		if (!rgbs.has(c)) { rgbs.set(c, colorfn.rgb(c)); }
		const [r, g, b] = rgbs.get(c);
		rgba[4 * i] = r; rgba[4 * i + 1] = g; rgba[4 * i + 2] = b; rgba[4 * i + 3] = 255;
	}
	return rgba;
});

// 0 where a reference filter hides the point, else 1. filterRange is [1, 1].
var pointFilterValues = cacheBy(({length, filters}, referenceFilters) => {
	const hidden = referenceFilters.map(f => new Set(f.filtered)),
		values = new Float32Array(3 * length).fill(1);
	hidden.forEach((h, f) => {
		for (let i = 0; i < length; ++i) {
			if (h.has(filters[f][i])) { values[3 * i + f] = 0; }
		}
	});
	return values;
});

// Highlighted categories ('hidden' in the props, for historical reasons) draw
// 3 px larger.

// The highlighted points of a tile, with indices into the tile's points for
// picking. Drawn over the splat layer.
var highlightSubset = cacheBy(({length, positions, codes}, highlight) => {
	const big = new Set(highlight);
	let n = 0;
	for (let i = 0; i < length; ++i) { if (big.has(codes[i])) { ++n; } }
	const sub = {length: n, positions: new Float32Array(2 * n), codes: new Uint32Array(n),
		indices: new Uint32Array(n), filters: []};
	for (let i = 0, k = 0; i < length; ++i) {
		if (big.has(codes[i])) {
			sub.positions[2 * k] = positions[2 * i];
			sub.positions[2 * k + 1] = positions[2 * i + 1];
			sub.codes[k] = codes[i];
			sub.indices[k] = i;
			++k;
		}
	}
	return sub;
});

var pointRadii = cacheBy(({length, codes}, highlight, radius) => {
	const big = new Set(highlight), radii = new Float32Array(length);
	for (let i = 0; i < length; ++i) { radii[i] = big.has(codes[i]) ? radius + 3 : radius; }
	return radii;
});

// Scatterplot that draws only while a texel is in (minTexelPx, maxTexelPx]
// CSS px. The finest level uses it as a twin of the splat layer, so which one
// draws is decided per frame, with no re-render.
class GatedScatterplotLayer extends ScatterplotLayer {
	static layerName = 'GatedScatterplotLayer';
	static defaultProps = {
		minTexelPx: {type: 'number', value: 0},
		maxTexelPx: {type: 'number', value: Infinity},
		tileScale: {type: 'number', value: 1}
	};
	draw(opts) {
		var s = texelPx(this.context.viewport, this.props.tileScale);
		if (s > this.props.minTexelPx && s <= this.props.maxTexelPx) {
			super.draw(opts);
		}
	}
}

// Binary data for a tile's scatterplot. Cached, because deck re-uploads every
// attribute when the data object changes, e.g. on each tick of the radius
// slider. Radius is only a dep while highlighting (per-point radii).
var scatterData = cacheBy((binary, colorfn, highlight, referenceFilters, highlightRadius) => ({
	length: binary.length,
	indices: binary.indices, // into the tile's points, if this is a subset
	attributes: {
		getPosition: {value: binary.positions, size: 2},
		getFillColor: {value: pointColors(binary, colorfn), size: 4},
		...(highlight.length ?
			{getRadius: {value: pointRadii(binary, highlight, highlightRadius), size: 1}} : {}),
		...(referenceFilters.length ?
			{getFilterValue: {value: pointFilterValues(binary, referenceFilters), size: 3}} : {})
	}
}));

const scatterplotTile = ({binary, id, highlight, modelMatrix, colorfn, referenceFilters,
		radius, tileScale, minTexelPx = 0, maxTexelPx = Infinity}) =>
	new GatedScatterplotLayer({
		id: `scatter-plot-${id}`,
		data: scatterData(binary, colorfn, highlight, referenceFilters,
			highlight.length ? radius : null),
		modelMatrix,
		tileScale,
		minTexelPx,
		maxTexelPx,
		pickable: true,
		antialiasing: false,
		radiusUnits: 'pixels',
		getRadius: radius,
		radiusMinPixels: 0.5,
		...(referenceFilters.length ? {
			filterRange: [[1, 1], [1, 1], [1, 1]],
			extensions: [new DataFilterExtension({filterSize: 3})]
		} : {})
	});

// Index into the tile's points of a picked point. Highlight layers hold a
// subset, with indices back into the tile.
var pointIndex = ({index, sourceLayer}) =>
	Let((indices = sourceLayer?.props.data?.indices) => indices ? indices[index] : index);

// The splat layers aren't pickable, so for them hover and click look up the
// point under the cursor in the displayed tiles' pixel values: the nearest
// occupied cell within the drawn extent of a point (radius plus half a cell,
// from the cell centre). Returns {px, py, code, tileIndex} or null.
function splatHit(tiles, tileSize, radius, {coordinate, viewport}) {
	if (!coordinate) { return null; }
	const [wx, wy] = coordinate;
	let best = null;
	tiles.forEach(({index, content}) => {
		const img = content && content.neighbours[4].img;
		if (!img) { return; }
		const {x, y, z} = index, scale = 1 << z,
			gx = (wx - (x * tileSize >> z)) * scale,
			gy = (wy - (y * tileSize >> z)) * scale,
			reach = radius / texelPx(viewport, 1 / scale) + 0.5,
			{width, height, values} = img;
		for (let py = Math.max(0, Math.floor(gy - reach));
				py <= Math.min(height - 1, Math.floor(gy + reach)); ++py) {
			for (let px = Math.max(0, Math.floor(gx - reach));
					px <= Math.min(width - 1, Math.floor(gx + reach)); ++px) {
				const v = values[px + py * width],
					d2 = (px + 0.5 - gx) ** 2 + (py + 0.5 - gy) ** 2;
				if (v && d2 <= reach * reach && (!best || d2 < best.d2)) {
					best = {d2, px, py, code: v - 1, tileIndex: index};
				}
			}
		}
	});
	return best;
}

// scale and offset
var getM = (s, [x, y, z = 0]) => [
	s, 0, 0, 0,
	0, s, 0, 0,
	0, 0, s, 0,
	x, y, z, 1
];

var filterUrl = ({path, index: {x, y, z}, filterLayer, fileformat}) =>
	`${path}/${filterLayer}-${z}-${y}-${x}.${fileformat}`;

// Render sub-pixel radii with SplatLayer (area-correct, no moire) instead of
// the scatterplot. Highlighted points draw over it as a scatterplot of just
// those points. Reference filters aren't implemented in the splat shader yet,
// so they fall back to the scatterplot.
const SPLAT = true;
const SPLAT_MAX_RADIUS = 1.5;

var useSplat = (radius, referenceFilters) =>
	SPLAT && radius < SPLAT_MAX_RADIUS && !referenceFilters.length;

// Decoded color tiles, shared between a tile and the aprons of its
// neighbours. A viewport of the finest level needs its tiles and their
// neighbours: a few dozen 1024 px tiles at 2 MB.
const colorTiles = decodedTileCache(64 << 20);

// 3x3 neighbourhood, row-major, centre at index 4.
var neighbourOffsets = [-1, 0, 1].flatMap(dy => [-1, 0, 1].map(dx => [dx, dy]));

var splatTile = ({id, neighbours, width, height, tileSize, colorfn, valueCount, radius, z,
		modelMatrix, maxTexelPx}) =>
	new SplatLayer({
		id: `splat-${id}`,
		neighbours,
		tileSize,
		colorfn,
		valueCount,
		bounds: [0, height, width, 0],
		modelMatrix,
		radius,
		tileScale: 1 / (1 << z),
		maxTexelPx,
		pickable: false
	});

var tileLayer = ({fileformat, index, levels, name, referenceFilters, opacity, path,
	highlight, colorfn, valueCount, size, tileSize, visible, radius,
	onTileData, onViewportTiles}) =>
	new TileLayer({
		id: `tile-layer-${index}-${referenceFilters.map(f => f.layer).join('-') || name}`,
		data: `${path}/${name}-{z}-{y}-{x}.${fileformat}`,
		onViewportLoad: tiles => {
			onViewportTiles(tiles);
			onTileData(tiles
				.filter(t => t.content)
				.map(t => ({binary: t.content.binary, index: t.index,
					filterLayers: referenceFilters.map(f => f.layer)})));
		},
		getTileData: ({url, signal, index}) => {
			var {x, y, z} = index,
				// Neighbours supply the splat apron. Cached, and not aborted with
				// this tile, since they're shared with other tiles. Only the
				// centre is awaited here; the splat layer fills in the rest of
				// the apron as they arrive.
				neighbours = neighbourOffsets.map(([dx, dy]) =>
					dx === 0 && dy === 0 ? colorTiles(url) :
					x + dx < 0 || y + dy < 0 ? null :
					colorTiles(filterUrl({filterLayer: name, fileformat, path,
						index: {x: x + dx, y: y + dy, z}}))),
				// S3 returns 403 for tiles the tiler skipped (no data). Treat
				// those as empty rather than failed, so neighbours' points near
				// the edge still render into them.
				filterUrls = referenceFilters.map(f =>
					filterUrl({filterLayer: `p${f.layer}`, index, fileformat, path}));
			return neighbours[4].promise.then(colorImg => signal.aborted ? null :
				tilePoints(colorImg, filterUrls).then(binary => signal.aborted ? null : {
					binary,
					neighbours,
					width: colorImg ? colorImg.width : tileSize,
					height: colorImg ? colorImg.height : tileSize,
					// For deck's tile cache limit. Neighbours are mostly other
					// cached tiles, so only the tile's own image is counted.
					byteLength: binaryBytes(binary) + (colorImg ? colorImg.values.byteLength : 0) +
						splatTextureBytes(tileSize)
				}));
		},
		minZoom: 0,
		maxZoom: levels - 1,
		tileSize,
		// extent appears to be in the dimensions of the lowest-resolution image.
		extent: [0, 0, size[0], size[1]],
		opacity: 1.0,
		zoomOffset: 0,
		refinementStrategy: 'no-overlap',
		// Deck's default keeps 5x the visible tiles, which grows with the
		// window and screen density.
		maxCacheByteSize: 128 << 20,
		visible,
		// Have to include 'opacity' in props to force an update, because the
		// update algorithm doesn't see sublayer props.
		limits: opacity, // XXX does this do anything?
		renderSubLayers: props => {
			if (!props.data) { return null; } // cancelled tile
			var {binary, neighbours, width, height} = props.data;
			var {x, y, z} = props.tile.index;
			var id = `${z}-${y}-${x}`;
			var tileScale = 1 / (1 << z);
			var modelMatrix = getM(tileScale, [x * tileSize >> z, y * tileSize >> z]);
			var scatter = minTexelPx => scatterplotTile({binary, id, modelMatrix, colorfn,
				highlight, referenceFilters, radius, tileScale, minTexelPx});
			var splat = maxTexelPx => splatTile({id, neighbours, width, height, tileSize,
				colorfn, valueCount, radius, z, modelMatrix, maxTexelPx});
			var highlighted = maxTexelPx => highlight.length ? [scatterplotTile({
				binary: highlightSubset(binary, highlight), id: `${id}-highlight`, modelMatrix,
				colorfn, highlight: [], referenceFilters, radius: radius + 3, tileScale,
				maxTexelPx})] : [];
			// At the finest level, zoomed in past one texel per pixel, the splat
			// draws isolated points as faint cell-sized squares; a scatterplot
			// twin (which does its own highlighting) takes over there.
			return !useSplat(radius, referenceFilters) ? scatter() :
				z === levels - 1 ? [splat(1), ...highlighted(1), scatter(1)] :
				[splat(Infinity), ...highlighted(Infinity)];
		},
		updateTriggers: {
			renderSubLayers: [colorfn, valueCount, referenceFilters, radius, highlight]
		}
	});


var initialZoom = props => {
	var {width, height} = props.container.getBoundingClientRect(),
		{imageState: {size: [iwidth, iheight]}} = props;

	return Math.log2(Math.min(0.8 * width / iwidth, 0.8 * height / iheight));
};

var currentScale = (levels, zoom, scale) => Math.pow(2, levels - zoom - 1) / scale;

var overlayLayer = ({data, modelMatrix, overlayRadius, visible, overlayFilters = [], overlayColorVar, imageState}) =>
	new ScatterplotLayer({
		id: 'scatterplot-overlay',
		data: {...data, length: data.x.length},
		visible,
		modelMatrix,
		pickable: true,
		antialiasing: false,
		// XXX switch to buffers
		getPosition: (_, {index, data}) =>  [data.x[index], data.y[index]],
		radiusUnits: 'pixels',
		getRadius: overlayRadius,
		radiusMinPixels: 0.5,
		stroked: true,
		getLineColor: [0, 0, 0, 200],
		lineWidthUnits: 'pixels',
		lineWidthMinPixels: 1,
		getFillColor: overlayColorVar
			? Let((isOrdered = data._ordered?.[overlayColorVar],
				count = data._dicts?.[overlayColorVar]?.length ?? 1,
				refCodes = !isOrdered ? matchedRefCodes(overlayColorVar, data, imageState) : null) =>
				(_, {index, data: d}) => {
					var code = d[overlayColorVar]?.[index];
					if (code == null || code < 0) { return [180, 180, 180]; }
					if (isOrdered) { return sampleViridis(count <= 1 ? 0.5 : code / (count - 1)); }
					var paletteCode = refCodes?.[code] ?? code;
					return categoryMoreRgb[paletteCode % categoryMoreRgb.length];
				})
			: [0, 0, 0],
		updateTriggers: {
			getRadius: [overlayRadius],
			getFilterValue: [overlayFilters],
			getFillColor: [overlayColorVar],
		},
		filterRange: [[1, 1], [1, 1], [1, 1]],
		filterEnabled: overlayFilters.length > 0,
		getFilterValue: Let((hiddenSets = overlayFilters.map(f => new Set([-1, ...f.filtered]))) =>
			(_, {index, data}) => [0, 1, 2].map(i =>
				i < hiddenSets.length && hiddenSets[i].has(data[overlayFilters[i].var][index]) ? 0 : 1)),
		extensions: [new DataFilterExtension({filterSize: 3})],
	});

// Decoded tiles of all phenotypes, for the click tooltip, which reads one
// pixel of each.
const phenotypeTiles = decodedTileCache(32 << 20);

class TiledScatterplot extends PureComponent {
	static displayName = 'TiledScatterplot';
	getScale = memoize1(phenotypeScale);
	_initialViewState = null;
	_views = new OrthographicView({far: -1, near: 1});
	_pendingClickId = 0;

	// Tiles of the current viewport, for splatHit.
	_viewportTiles = [];
	onViewportTiles = tiles => { this._viewportTiles = tiles; };
	// The reference point under the cursor: deck's pick, or for the splat
	// layers a lookup in the tiles. {px, py, code, tileIndex} or null.
	pointHit = ev => {
		var {radius, referenceFilters = [], imageState: {tileSize}} = this.props;
		return ev.index >= 0 && ev.tile ?
			Let((k = pointIndex(ev), {positions, codes} = ev.tile.content.binary) =>
				({px: positions[2 * k], py: positions[2 * k + 1], code: codes[k],
					tileIndex: ev.tile.index})) :
			ev.index < 0 && useSplat(radius, referenceFilters) ?
				splatHit(this._viewportTiles, tileSize, radius, ev) :
			null;
	};
	onHover = debounce(60, ev => {
		var hit = this.pointHit(ev);
		if (hit) {
			this.props.onTooltip(hit.code);
			this.props.onOverlayTooltip(undefined);
		} else if (ev.index >= 0 && ev.layer?.id === 'scatterplot-overlay') {
			const {overlay, overlayFilters} = this.props;
			const activeFilters = overlay ? (overlayFilters || []) : [];
			if (activeFilters.length > 0) {
				const entries = activeFilters.map((f, fi) => {
					const code = overlay[f.var]?.[ev.index];
					const dict = overlay._dicts?.[f.var];
					const value = dict
						? (code < 0 ? '—' : (dict[code] ?? String(code)))
						: String(code ?? '');
					if (fi === 0 && code != null && code >= 0) {
						const isOrdered = overlay._ordered?.[f.var];
						const count = dict?.length ?? 1;
						let color;
						if (isOrdered) {
							color = RGBToHex(...sampleViridis(count <= 1 ? 0.5 : code / (count - 1)));
						} else {
							const rCodes = matchedRefCodes(f.var, overlay, this.props.imageState);
							const paletteCode = rCodes?.[code] ?? code;
							color = categoryMore[paletteCode % categoryMore.length];
						}
						return {varName: f.var, value, color};
					}
					return {varName: f.var, value};
				});
				this.props.onOverlayTooltip(entries);
			} else {
				this.props.onOverlayTooltip(undefined);
			}
			this.props.onTooltip(undefined);
		} else {
			this.props.onTooltip(undefined);
			this.props.onOverlayTooltip(undefined);
		}
	});
	_fetchTile = (phenotypeIndex, {x, y, z}) => {
		var {image, imageState: {fileformat = 'png'}} = this.props;
		return phenotypeTiles(`${image}/p${phenotypeIndex}-${z}-${y}-${x}.${fileformat}`).promise;
	};
	_fetchAllPhenotypes = async (px, py, tileIndex) => {
		var {imageState: {phenotypes = []}} = this.props;
		return Promise.all(phenotypes.map(async (phenotype, i) => {
			var img = await this._fetchTile(i, tileIndex);
			var pixelValue = img ? img.values[px + py * img.width] : 0;
			var cats = phenotype.int_to_category || [];
			var value = pixelValue === 0 ? '—' : (cats[pixelValue] ?? String(pixelValue));
			return {key: phenotype.name, value};
		}));
	};
	onTooltipClick = async ev => {
		var hit = this.pointHit(ev);
		if (hit) {
			var clickId = ++this._pendingClickId;
			let {px, py, code: colorCode, tileIndex} = hit;
			this.props.onTooltipClick(colorCode); // freeze hover tooltip while loading
			var {imageState} = this.props;
			var {image_scalef: scale = 1, offset = [0, 0]} = imageState;
			var adj = 1 << (imageState.levels - 1);
			var s = scale / adj;
			var [wx, wy] = ev.coordinate || [0, 0];
			this.props.onSelectPoint({x: (wx - offset[0] / adj) / s, y: (wy - offset[1] / adj) / s});
			var rows = await this._fetchAllPhenotypes(px, py, tileIndex);
			if (clickId !== this._pendingClickId) { return; } // superseded by newer click
			this.props.onDetailPanel(rows);
		} else if (ev.index >= 0 && ev.layer?.id === 'scatterplot-overlay') {
			++this._pendingClickId;
			var {overlay} = this.props;
			if (overlay) {
				var names = Object.keys(overlay).filter(k => k !== 'x' && k !== 'y' && k !== '_dicts' && k !== '_ordered');
				var overlayRows = names.map(varName => {
					var code = overlay[varName]?.[ev.index];
					var dict = overlay._dicts?.[varName];
					var value = dict
						? (code < 0 ? '—' : (dict[code] ?? String(code)))
						: String(code ?? '');
					return {key: varName, value};
				});
				this.props.onDetailPanel(overlayRows);
				this.props.onSelectPoint({x: overlay.x[ev.index], y: overlay.y[ev.index]});
			}
		} else {
			++this._pendingClickId;
			this.props.onTooltipClick(undefined);
			this.props.onSelectPoint(null);
		}
	};
	onViewState = debounce(400, this.props.onViewState);
	componentDidMount() {
		var zoom = get(this.props.viewState, 'zoom', initialZoom(this.props)),
			{image: {image_scalef: scale}, imageState: {levels}} = this.props;
		this.props.onViewState(null, currentScale(levels, zoom, scale));
	}
	render() {
		var {props} = this,
			{layer, onTileData} = props,
			// XXX color0? Probably should be cut
			{image, imageState, overlay, overlayFilters = [],
				hideOverlay, radius, overlayRadius, hidden = [], referenceFilters = [],
				selectedPoint} = props,
			phenotype = getIn(imageState, ['phenotypes', layer]) || {},
			colorfn = this.getScale(phenotype),
			{image_scalef: scale = 1, offset = [0, 0]} = imageState,
			adj = (1 << imageState.levels - 1),
			modelMatrix = getM(scale / adj, offset.map(c => c / adj));

		var {levels, size: [iwidth, iheight], fileformat = 'png'} = imageState;

		if (!this._initialViewState) {
			var zoom = initialZoom(props);
			this._initialViewState = {
				zoom,
				minZoom: zoom,
				maxZoom: levels,
				target: [iwidth / 2, iheight / 2]
			};
		}

		return deckGL({
			ref: this.props.onDeck,
			useDevicePixels: true,
			onViewStateChange: ({viewState}) => {
				this.onViewState(viewState,
					currentScale(levels, viewState.zoom, scale));
			},
			layers: [ // XXX expand to multiple channels?
				tileLayer({
					name: `p${layer}`, path: image,
					referenceFilters,
					fileformat,
					highlight: hidden,
					index: 'phenotype', // XXX review this
					levels: imageState.levels,
					size: imageState.size,
					tileSize: imageState.tileSize,
					visible: true,
					colorfn,
					// Pixel values index int_to_category; 0 is no data.
					valueCount: (phenotype.int_to_category || []).length,
					radius,
					onTileData,
					onViewportTiles: this.onViewportTiles
				}),
				...(overlay ? [overlayLayer({data: overlay, visible: !hideOverlay,
					overlayRadius, modelMatrix, overlayFilters, imageState,
					overlayColorVar: overlayFilters[0]?.var})] : []),
			...(selectedPoint ? [
				new ScatterplotLayer({
					id: 'selected-ring-outer',
					data: [selectedPoint],
					getPosition: d => [d.x, d.y],
					modelMatrix,
					stroked: true,
					filled: false,
					getRadius: 10,
					radiusUnits: 'pixels',
					getLineColor: [0, 0, 0, 210],
					lineWidthUnits: 'pixels',
					lineWidthMinPixels: 2,
				}),
				new ScatterplotLayer({
					id: 'selected-ring-inner',
					data: [selectedPoint],
					getPosition: d => [d.x, d.y],
					modelMatrix,
					stroked: true,
					filled: false,
					getRadius: 7,
					radiusUnits: 'pixels',
					getLineColor: [255, 255, 255, 255],
					lineWidthUnits: 'pixels',
					lineWidthMinPixels: 2,
				}),
			] : [])
			],
			views: this._views,
			controller: true,
			coordinateSystem: COORDINATE_SYSTEM.CARTESIAN,
			getCursor: () => 'inherit',
			initialViewState: this._initialViewState,
			onHover: this.onHover,
			onClick: this.onTooltipClick,
			style: {backgroundColor: '#FFFFFF'}
		});
	}
}
var comp = el(TiledScatterplot);

export default el(props =>
		(!props.container || !props.imageState) ? null :
		comp(props));


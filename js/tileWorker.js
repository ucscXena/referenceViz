// Tile decoding off the main thread.
//
// Requests are {id, op, ...}; replies are {id, result} or {id, error}.
//   decode {url, fetchOptions}: {width, height, values: Uint16Array} pixel
//     values, row-major, 0 = no data; or null if the tile doesn't exist (S3
//     returns 403 for tiles the tiler skipped).
//   points {tile, filterUrls, fetchOptions}: the points of a decoded tile
//     ({width, height, values} as from decode, or null for none), keeping only
//     points with data in every filter tile:
//     {length, positions: Float32Array [x, y, ...] in tile pixels,
//      codes: Uint32Array (value - 1), filters: [Uint32Array (value - 1)]}
//
// The worker keeps nothing: results are transferred, so the main thread is the
// only holder of decoded tiles, and caches them (see tiledScatterplot.js).

import upng from 'upng-js';

// Pixel values of a grayscale PNG, 8 or 16 bit (big-endian).
var pngValues = ({width, height, depth, data}) => {
	const n = width * height, values = new Uint16Array(n);
	if (depth > 8) {
		for (let i = 0; i < n; ++i) { values[i] = (data[2 * i] << 8) | data[2 * i + 1]; }
	} else {
		values.set(data.subarray(0, n));
	}
	return {width, height, values};
};

var decode = (url, fetchOptions) =>
	fetch(url, fetchOptions)
		.then(r => r.ok ? r.arrayBuffer() : null)
		.then(b => b && pngValues(upng.decode(b)))
		.catch(() => null);

var emptyPoints = nFilters => ({
	length: 0,
	positions: new Float32Array(0),
	codes: new Uint32Array(0),
	filters: Array.from({length: nFilters}, () => new Uint32Array(0))
});

function extractPoints(tile, filterTiles) {
	const {width, values} = tile, n = values.length,
		fvs = filterTiles.map(f => f.values),
		keep = i => values[i] && fvs.every(fv => fv[i]);
	let count = 0;
	for (let i = 0; i < n; ++i) { if (keep(i)) { ++count; } }
	const positions = new Float32Array(2 * count),
		codes = new Uint32Array(count),
		filters = fvs.map(() => new Uint32Array(count));
	for (let i = 0, k = 0; i < n; ++i) {
		if (keep(i)) {
			positions[2 * k] = i % width;
			positions[2 * k + 1] = Math.floor(i / width);
			codes[k] = values[i] - 1;
			for (let f = 0; f < fvs.length; ++f) { filters[f][k] = fvs[f][i] - 1; }
			++k;
		}
	}
	return {length: count, positions, codes, filters};
}

async function points({tile, filterUrls, fetchOptions}) {
	if (!tile) { return emptyPoints(filterUrls.length); }
	const filterTiles = await Promise.all(filterUrls.map(url => decode(url, fetchOptions)));
	if (filterTiles.some(f => !f)) {
		throw new Error('Failed to load filter tile');
	}
	return extractPoints(tile, filterTiles);
}

const ops = {
	decode: ({url, fetchOptions}) => decode(url, fetchOptions)
		.then(result => ({result, transfer: result ? [result.values.buffer] : []})),
	points: msg => points(msg).then(result => ({result,
		transfer: [result.positions.buffer, result.codes.buffer, ...result.filters.map(f => f.buffer)]}))
};

self.onmessage = ({data: {id, op, ...msg}}) => {
	ops[op](msg).then(
		({result, transfer}) => self.postMessage({id, result}, transfer),
		error => self.postMessage({id, error: String(error && error.message || error)}));
};

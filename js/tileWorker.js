// Tile decoding off the main thread.
//
// Requests are {id, op, ...}; replies are {id, result} or {id, error}.
//   decode {url}: {width, height, values: Uint16Array} pixel values, row-major,
//     0 = no data; or null if the tile doesn't exist (S3 returns 403 for tiles
//     the tiler skipped).
//   points {url, filterUrls}: the tile's points as typed arrays, keeping only
//     points with data in every filter tile:
//     {length, positions: Float32Array [x, y, ...] in tile pixels,
//      codes: Uint32Array (value - 1), filters: [Uint32Array (value - 1)]}
//
// Decoded tiles are cached, so a tile's own load, its points, and its
// neighbours' aprons share one fetch and decode.

import upng from 'upng-js';

const CACHE_MAX = 64;
const cache = new Map(); // url -> Promise<{width, height, values} | null>, LRU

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

var fetchDecode = url =>
	fetch(url)
		.then(r => r.ok ? r.arrayBuffer() : null)
		.then(b => b && pngValues(upng.decode(b)))
		.catch(() => null);

function decode(url) {
	var hit = cache.get(url);
	if (hit) {
		cache.delete(url);
		cache.set(url, hit);
		return hit;
	}
	if (cache.size >= CACHE_MAX) {
		cache.delete(cache.keys().next().value);
	}
	var p = fetchDecode(url);
	cache.set(url, p);
	return p;
}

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

async function points({url, filterUrls}) {
	const [tile, ...filterTiles] = await Promise.all([url, ...filterUrls].map(decode));
	if (filterTiles.some(f => !f)) {
		throw new Error(`Failed to load filter tile for ${url}`);
	}
	return tile ? extractPoints(tile, filterTiles) : emptyPoints(filterUrls.length);
}

var transferables = ({positions, codes, filters}) =>
	[positions.buffer, codes.buffer, ...filters.map(f => f.buffer)];

const ops = {
	// Copied, not transferred: the cache keeps its own.
	decode: ({url}) => decode(url).then(result => ({result})),
	points: msg => points(msg).then(result => ({result, transfer: transferables(result)}))
};

self.onmessage = ({data: {id, op, ...msg}}) => {
	ops[op](msg).then(
		({result, transfer = []}) => self.postMessage({id, result}, transfer),
		error => self.postMessage({id, error: String(error && error.message || error)}));
};

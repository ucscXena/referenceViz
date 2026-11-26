// singlecell legend

import legend from './legend.js';
import legendStyles from './legend.module.css';
import styles from './singlecellLegend.module.css';
var {item} = legendStyles;

import {phenotypeScale} from './colorScales';
import {Let, conj, contains, getIn, memoize1, merge, without} from
	'./underscore_ext.js';
import * as gaEvents from './gaEvents';
import cmpCodes from './cmpCodes';
import {div, span} from './react-hyper';

function codedLegend({column: {scale, codes, codesInView, hidden = []}, cmp, onClick}) {
	var colorFn = scale,
		{codes: visibleCodes, counts, total} = codesInView,
		data = visibleCodes.sort(cmp),
		hiddenSet = new Set(hidden),
		highlighted = data.map(d => hiddenSet.has(d)),
		colors = data.map(colorFn),
		labels = data.map(d => codes[d]),
		percentages = total > 0 ?
			data.map(d => Let((pct = ((counts[d] || 0) / total * 100).toFixed(1)) =>
			'(' + (pct === '0.0' ? '<0.1' : pct) + '%)')) :
			data.map(() => '');

	return legend({colors, codes: data, labels, titles: labels, percentages, onClick,
		max: Infinity, inline: true, highlighted});
}

var firstMatch = (el, selector) =>
	el.matches(selector) ? el :
		el.parentElement ? firstMatch(el.parentElement, selector) :
		null;

var onCode = (state, onState, codes) => ev => {
	var iStr = getIn(firstMatch(ev.target, '.' + item), ['dataset', 'code']);

	if (iStr != null) {
		var i = parseInt(iStr, 10),
			hidden = state.hidden || [],
			isHiding = !contains(hidden, i),
			next = (isHiding ? conj : without)(hidden, i);
		gaEvents.categoryVisibility('color', isHiding ? 'hide' : 'show', codes[i] || String(i));
		onState(state => merge(state, {hidden: next}));
	}
};

// Bounds of the view in a tile's pixel coordinates, or the whole tile.
var tileBounds = (viewBounds, tileSize, {x: tx, y: ty, z: tz}) =>
	!viewBounds ? [-Infinity, -Infinity, Infinity, Infinity] :
	Let(([minX, minY, maxX, maxY] = viewBounds, scale = 1 << tz) =>
		[minX * scale - tx * tileSize, minY * scale - ty * tileSize,
			maxX * scale - tx * tileSize, maxY * scale - ty * tileSize]);

// Category counts of the points in view and not hidden by a reference filter.
// tileData is [{binary: {length, positions, codes, filters}, index,
// filterLayers}], typed arrays per tile, so this is one pass over the points.
// filterLayers are the reference filter layers the tile was loaded with, one
// per entry of filters. Tiles from before a filter was added lack it until
// their replacements load, and are counted unfiltered by it meanwhile.
var codesInView = memoize1((data = [], referenceFilters = [], viewBounds, tileSize) => {
	const hiddenByLayer = new Map(referenceFilters.map(f => [f.layer, new Set(f.filtered)])),
		counts = {};
	let total = 0;
	data.forEach(({binary: {length, positions, codes, filters}, index, filterLayers = []}) => {
		const [x0, y0, x1, y1] = tileBounds(viewBounds, tileSize, index),
			active = filterLayers.map((l, f) => [hiddenByLayer.get(l), filters[f]])
				.filter(([hidden]) => hidden);
		for (let i = 0; i < length; ++i) {
			const px = positions[2 * i], py = positions[2 * i + 1];
			if (px >= x0 && px <= x1 && py >= y0 && py <= y1 &&
					active.every(([hidden, fv]) => !hidden.has(fv[i]))) {
				counts[codes[i]] = (counts[codes[i]] || 0) + 1;
				++total;
			}
		}
	});
	return {codes: Object.keys(counts).map(Number), counts, total};
});

var cmpFreq = counts => (a, b) => (counts[a] || 0) - (counts[b] || 0);

var sortToggle = (effectiveSort, onState) =>
	div({className: styles.sortToggle},
		span('Sort: '),
		span({
			className: effectiveSort === 'freq' ? styles.sortActive : styles.sortInactive,
			onClick: () => onState(s => merge(s, {legendSort: 'freq'}))},
			'Abundance'),
		span({
			className: effectiveSort !== 'freq' ? styles.sortActive : styles.sortInactive,
			onClick: () => onState(s => merge(s, {legendSort: 'name'}))},
			'Name'));

export default function(state, onState) {
	if (!state || !state.imageState) {
		return null;
	}
	var {imageState, layer, hidden, tileData, referenceFilters = [],
		legendSort, viewBounds} = state;
	var phenotype = getIn(imageState, ['phenotypes', layer]) || {};
	var codes = (phenotype.int_to_category || []).slice(1);
	var type = phenotype.type || 'category';
	var tileSize = getIn(imageState, ['tileSize']);
	var civ = codesInView(tileData, referenceFilters, viewBounds, tileSize);
	var effectiveSort = legendSort || (type === 'ordinal' ? 'name' : 'freq');
	var cmp = effectiveSort === 'freq' ? cmpFreq(civ.counts) :
		type === 'ordinal' ? (i, j) => j - i : cmpCodes(codes);

	return !codes.length ? null :
		div(sortToggle(effectiveSort, onState),
			codedLegend({
				onClick: onCode(state, onState, codes),
				cmp,
				column: {
					codes,
					codesInView: civ,
					scale: phenotypeScale(phenotype),
					hidden
				}}));
}

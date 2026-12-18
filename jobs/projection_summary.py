import io
import re

import numpy as np
import pyarrow
import pyarrow.compute as pc
import pyarrow.ipc as pa_ipc

from .aws import boto_client

TOP_N = 15

_GENERATED_COLUMN_PREFIXES = ('prediction_by_',)
_GENERATED_COLUMN_NAMES = frozenset({'prediction_mean_euclidean_distance'})


def _is_generated_column(name):
    """Return True if this column was added by the mapping pipeline, not supplied by the user."""
    return (
        any(name.startswith(p) for p in _GENERATED_COLUMN_PREFIXES)
        or name in _GENERATED_COLUMN_NAMES
    )


def _distribution(col, total):
    """Return (unclassified_count, top-N entries list) for a dictionary column."""
    combined = col.combine_chunks()
    labels = combined.dictionary.to_pylist()
    indices = combined.indices.to_numpy(zero_copy_only=False)

    # Treat null indices (NaN/negative) and empty-string label as unclassified
    empty_idx = labels.index('') if '' in labels else None
    classified_mask = indices >= 0
    if empty_idx is not None:
        classified_mask = classified_mask & (indices != empty_idx)
    unclassified = int((~classified_mask).sum())
    valid = indices[classified_mask].astype(np.intp)
    counts = np.bincount(valid, minlength=len(labels))

    order = np.argsort(-counts)[:TOP_N]
    entries = [
        {
            'label': labels[i],
            'count': int(counts[i]),
            'pct': round(100 * int(counts[i]) / total, 1),
        }
        for i in order
        if counts[i] > 0
    ]
    return unclassified, entries


def _numeric_summary(col):
    """Return min/max/mean/null_count for a numeric column, skipping nulls."""
    combined = col.combine_chunks()
    null_count = int(combined.null_count)
    if len(combined) == null_count:
        return {'min': None, 'max': None, 'mean': None, 'null_count': null_count}
    return {
        'min': round(float(pc.min(combined).as_py()), 4),
        'max': round(float(pc.max(combined).as_py()), 4),
        'mean': round(float(pc.mean(combined).as_py()), 4),
        'null_count': null_count,
    }


def summarize_arrow_bytes(body):
    """
    Compute cell type distributions from raw Arrow file bytes.

    Separated from S3 download so it can be tested directly.
    """
    table = pa_ipc.open_file(io.BytesIO(body)).read_all()
    del body

    total = table.num_rows
    schema = table.schema

    pred_top_names = [
        f.name for f in schema
        if re.match(r'prediction_by_.+_top[12]$', f.name)
        and pyarrow.types.is_dictionary(f.type)
    ]
    pred_score_names = [
        f.name for f in schema
        if re.match(r'prediction_by_.+_top[12]_score$', f.name)
        and pyarrow.types.is_dictionary(f.type)
    ]
    user_label_names = [
        f.name for f in schema
        if f.name not in ('x', 'y')
        and not _is_generated_column(f.name)
        and pyarrow.types.is_dictionary(f.type)
    ]
    numeric_names = [
        f.name for f in schema
        if f.name not in ('x', 'y')
        and not _is_generated_column(f.name)
        and (pyarrow.types.is_integer(f.type) or pyarrow.types.is_floating(f.type))
    ]
    boolean_names = [
        f.name for f in schema
        if f.name not in ('x', 'y')
        and not _is_generated_column(f.name)
        and pyarrow.types.is_boolean(f.type)
    ]

    columns = {}

    for name in pred_top_names:
        m = re.match(r'prediction_by_(.+)_top([12])$', name)
        unclassified, entries = _distribution(table.column(name), total)
        columns[name] = {
            'type': 'prediction',
            'rank': int(m.group(2)),
            'reference_column': m.group(1),
            'unclassified': unclassified,
            'entries': entries,
        }

    for name in pred_score_names:
        m = re.match(r'prediction_by_(.+)_top([12])_score$', name)
        unclassified, entries = _distribution(table.column(name), total)
        columns[name] = {
            'type': 'prediction_score',
            'rank': int(m.group(2)),
            'reference_column': m.group(1),
            'unclassified': unclassified,
            'entries': entries,
        }

    for name in user_label_names:
        unclassified, entries = _distribution(table.column(name), total)
        columns[name] = {
            'type': 'user_label',
            'unclassified': unclassified,
            'entries': entries,
        }

    for name in numeric_names:
        columns[name] = {
            'type': 'numeric',
            **_numeric_summary(table.column(name)),
        }

    for name in boolean_names:
        combined = table.column(name).combine_chunks()
        true_count = int(pc.sum(combined).as_py() or 0)
        null_count = int(combined.null_count)
        columns[name] = {
            'type': 'boolean',
            'true_count': true_count,
            'false_count': combined.length() - true_count - null_count,
            'null_count': null_count,
        }

    return {'total_cells': total, 'columns': columns}


_FILTER_NUM_OPS = {
    'lt': pc.less, 'le': pc.less_equal,
    'gt': pc.greater, 'ge': pc.greater_equal,
    'eq': pc.equal, 'ne': pc.not_equal,
}


def _compute_filter_mask(table, filters):
    """Return a combined boolean PyArrow mask for all filters, or None if no filters."""
    if not filters:
        return None
    mask = None
    for f in filters:
        col = table.column(f['column'])
        op = f['op']
        combined = col.combine_chunks()

        if op in ('is_null', 'is_not_null'):
            if pyarrow.types.is_dictionary(combined.type):
                labels = combined.dictionary.to_pylist()
                raw = combined.indices.to_numpy(zero_copy_only=False)
                unclassified_mask = raw < 0
                if '' in labels:
                    unclassified_mask = unclassified_mask | (raw == labels.index(''))
                bool_arr = unclassified_mask if op == 'is_null' else ~unclassified_mask
                cond = pyarrow.array(bool_arr.tolist(), type=pyarrow.bool_())
            else:
                cond = pc.is_null(col) if op == 'is_null' else pc.is_valid(col)
        elif pyarrow.types.is_dictionary(combined.type):
            labels = combined.dictionary.to_pylist()
            if op not in ('eq', 'ne'):
                raise ValueError(
                    f"Column '{f['column']}' is categorical with labels {labels}. "
                    f"Use op='eq' or op='ne' with one of those string values, "
                    f"or op='is_null'/'is_not_null' to filter unclassified cells."
                )
            val = f['value']
            raw = combined.indices.to_numpy(zero_copy_only=False)
            # Accept 'Unclassified' as a synonym for is_null/is_not_null
            if val == 'Unclassified' and val not in labels:
                unclassified_mask = raw < 0
                if '' in labels:
                    unclassified_mask = unclassified_mask | (raw == labels.index(''))
                bool_arr = unclassified_mask if op == 'eq' else ~unclassified_mask
            elif val not in labels:
                raise ValueError(
                    f"Value {val!r} not in column '{f['column']}'. "
                    f"Available values: {labels}. "
                    f"To filter for unclassified cells use op='is_null' (no value needed)."
                )
            else:
                idx = labels.index(val)
                bool_arr = (raw == idx) if op == 'eq' else (raw != idx)
            cond = pyarrow.array(bool_arr.tolist(), type=pyarrow.bool_())
        else:
            val = f['value']
            op_fn = _FILTER_NUM_OPS.get(op)
            if op_fn is None:
                raise ValueError(f"Unknown operator {op!r}")
            cond = op_fn(col, val)
        mask = cond if mask is None else pc.and_(mask, cond)
    return mask


def _apply_filters(table, filters):
    """Apply a list of {column, op, value} filter dicts to a PyArrow table."""
    mask = _compute_filter_mask(table, filters)
    return table.filter(mask) if mask is not None else table


def _download_bytes(s3_uri):
    bucket, key = s3_uri.removeprefix('s3://').split('/', 1)
    return boto_client('s3').get_object(Bucket=bucket, Key=key)['Body'].read()


_S3_READ_AHEAD = 256 * 1024  # 256 KB read-ahead buffer (benchmarked optimal across file sizes)


class _S3RangeFile:
    """Minimal seekable file-like object over S3, enabling h5py to read HDF5
    via byte-range requests instead of downloading the full file.

    Uses a 2 MB read-ahead buffer so h5py's many small metadata reads
    (superblock, B-tree nodes, etc.) collapse into a handful of S3 requests.
    """

    def __init__(self, bucket, key):
        self._s3 = boto_client('s3')
        self._bucket = bucket
        self._key = key
        self._size = self._s3.head_object(Bucket=bucket, Key=key)['ContentLength']
        self._pos = 0
        self._buf_start = 0
        self._buf = b''

    def _fill_buffer(self, offset):
        end = min(offset + _S3_READ_AHEAD - 1, self._size - 1)
        self._buf = self._s3.get_object(
            Bucket=self._bucket, Key=self._key,
            Range=f'bytes={offset}-{end}',
        )['Body'].read()
        self._buf_start = offset

    def read(self, size=-1):
        if size == 0 or self._pos >= self._size:
            return b''
        if size < 0:
            # Unbuffered full read (rare for h5py; just fetch directly)
            end = self._size - 1
            data = self._s3.get_object(
                Bucket=self._bucket, Key=self._key,
                Range=f'bytes={self._pos}-{end}',
            )['Body'].read()
            self._pos += len(data)
            return data
        # Serve from buffer where possible, refilling as needed
        chunks = []
        remaining = size
        while remaining > 0 and self._pos < self._size:
            buf_end = self._buf_start + len(self._buf)
            if not self._buf or self._pos < self._buf_start or self._pos >= buf_end:
                self._fill_buffer(self._pos)
                buf_end = self._buf_start + len(self._buf)
            local_start = self._pos - self._buf_start
            local_end = min(local_start + remaining, len(self._buf))
            chunk = self._buf[local_start:local_end]
            chunks.append(chunk)
            self._pos += len(chunk)
            remaining -= len(chunk)
        return b''.join(chunks)

    def seek(self, offset, whence=0):
        if whence == 0:
            self._pos = offset
        elif whence == 1:
            self._pos += offset
        elif whence == 2:
            self._pos = self._size + offset
        self._pos = max(0, min(self._pos, self._size))
        return self._pos

    def tell(self):
        return self._pos

    def write(self, data):
        raise OSError('_S3RangeFile is read-only')

    def flush(self):
        pass


def _load_arrow(s3_uri):
    body = _download_bytes(s3_uri)
    table = pa_ipc.open_file(io.BytesIO(body)).read_all()
    del body
    return table


def compare_columns_stat(s3_uri, col_a, col_b, filters=None, s3_uri_b=None):
    """
    Download Arrow file(s), apply optional filters, and compute chi-squared + Cramér's V
    for two categorical columns. When s3_uri_b is provided, col_b is taken from that
    file instead (cross-reference comparison); cells are aligned by row position.
    Filters are computed from col_a's file and the same row mask applied to both.
    """
    from scipy.stats import chi2_contingency

    table_a = _load_arrow(s3_uri)
    n_total = table_a.num_rows
    table_b = _load_arrow(s3_uri_b) if s3_uri_b else table_a

    mask = _compute_filter_mask(table_a, filters)
    if mask is not None:
        table_a = table_a.filter(mask)
        table_b = table_b.filter(mask)
    n_filtered = table_a.num_rows

    def to_label_indices(col):
        """Return (labels, indices) with 'Unclassified' appended as the last label.
        Null/negative indices are remapped to that last position."""
        combined = col.combine_chunks()
        if pyarrow.types.is_dictionary(combined.type):
            base_labels = combined.dictionary.to_pylist()
            indices = combined.indices.to_numpy(zero_copy_only=False).copy()
            unclassified_idx = len(base_labels)
            indices[indices < 0] = unclassified_idx
            if '' in base_labels:
                indices[indices == base_labels.index('')] = unclassified_idx
            return base_labels + ['Unclassified'], indices.astype(np.intp)
        elif pyarrow.types.is_boolean(combined.type):
            arr = combined.to_pylist()
            indices = np.array([1 if v is True else 0 if v is False else 2 for v in arr], dtype=np.intp)
            return ['False', 'True', 'Unclassified'], indices
        else:
            raise ValueError(
                f"Column has type {combined.type}; only categorical and boolean columns are supported"
            )

    a_labels, a_idx = to_label_indices(table_a.column(col_a))
    b_labels, b_idx = to_label_indices(table_b.column(col_b))

    n_compared = len(a_idx)
    if n_compared == 0:
        return {'error': 'No cells remain after filtering'}

    contingency = np.zeros((len(a_labels), len(b_labels)), dtype=np.int64)
    np.add.at(contingency, (a_idx, b_idx), 1)

    # chi2_contingency requires no all-zero rows/cols
    row_mask = contingency.sum(axis=1) > 0
    col_mask = contingency.sum(axis=0) > 0
    trimmed = contingency[np.ix_(row_mask, col_mask)]

    chi2, p_value, dof, _ = chi2_contingency(trimmed)

    n = int(trimmed.sum())
    k = min(trimmed.shape) - 1
    cramers_v = float(np.sqrt(chi2 / (n * k))) if k > 0 else 0.0

    if cramers_v >= 0.5:
        strength = 'strong'
    elif cramers_v >= 0.3:
        strength = 'moderate'
    elif cramers_v >= 0.1:
        strength = 'weak'
    else:
        strength = 'negligible'

    # For each col_a value, report its most common col_b value
    top_pairings = []
    for i, a_label in enumerate(a_labels):
        row = contingency[i]
        total_a = int(row.sum())
        if total_a == 0:
            continue
        j = int(np.argmax(row))
        top_pairings.append({
            'col_a_value': a_label,
            'col_b_value': b_labels[j],
            'count': int(row[j]),
            'total_a': total_a,
            'pct_of_a': round(100 * int(row[j]) / total_a, 1),
        })
    top_pairings.sort(key=lambda x: -x['total_a'])

    active_a = [a_labels[i] for i in np.where(row_mask)[0]]
    active_b = [b_labels[j] for j in np.where(col_mask)[0]]

    return {
        'n_total': n_total,
        'n_after_filter': n_filtered,
        'n_compared': n_compared,
        'col_a': col_a,
        'col_b': col_b,
        'chi2': round(chi2, 2),
        'p_value': float(p_value),
        'degrees_of_freedom': dof,
        'cramers_v': round(cramers_v, 3),
        'association_strength': strength,
        'top_pairings': top_pairings[:12],
        'dot_plot': {
            'rows': active_a,
            'cols': active_b,
            'matrix': trimmed.tolist(),
            'row_totals': trimmed.sum(axis=1).tolist(),
        },
    }


def compute_projection_summary(s3_uri):
    """Download the projection Arrow file from S3 and compute cell type distributions."""
    return summarize_arrow_bytes(_download_bytes(s3_uri))


def _read_obs_column_h5ad_uri(uce_s3_uri, column, aligned=False):
    """Read one numeric obs column from an h5ad file using S3 range requests.

    If aligned=False (default): returns float64 array of non-null values only.
    If aligned=True: returns float64 array aligned with file rows, NaN for nulls.
    Raises ValueError for missing or non-numeric columns.
    """
    import h5py

    bucket, key = uce_s3_uri.removeprefix('s3://').split('/', 1)
    with h5py.File(_S3RangeFile(bucket, key), 'r') as f:
        if 'obs' not in f:
            raise ValueError("File has no 'obs' group")
        obs = f['obs']
        if column not in obs:
            avail = sorted(k for k in obs.keys() if not k.startswith('_'))
            raise ValueError(
                f"Column '{column}' not found in h5ad obs. Available: {avail}"
            )
        item = obs[column]
        if isinstance(item, h5py.Group):
            cats = item['categories'][:]
            codes = item['codes'][:]
            if cats.dtype.kind in ('S', 'O'):
                cats = np.array([
                    v.decode() if isinstance(v, bytes) else str(v) for v in cats
                ])
            if aligned:
                vals = np.full(len(codes), np.nan)
                valid = codes >= 0
                try:
                    vals[valid] = np.array([float(cats[c]) for c in codes[valid]])
                except (ValueError, TypeError):
                    raise ValueError(
                        f"Column '{column}' is categorical with non-numeric values. "
                        f"Use compare_columns to see its distribution."
                    )
            else:
                valid = codes >= 0
                try:
                    vals = np.array([float(cats[c]) for c in codes[valid]])
                except (ValueError, TypeError):
                    raise ValueError(
                        f"Column '{column}' is categorical with non-numeric values. "
                        f"Use compare_columns to see its distribution."
                    )
        elif isinstance(item, h5py.Dataset):
            if not (np.issubdtype(item.dtype, np.floating)
                    or np.issubdtype(item.dtype, np.integer)):
                raise ValueError(
                    f"Column '{column}' has type {item.dtype} and cannot be histogrammed."
                )
            raw = item[:].astype(float)
            vals = raw if aligned else raw[~np.isnan(raw)]
        else:
            raise ValueError(f"Column '{column}' has an unrecognised structure in h5ad")
    return vals


def _parse_bin_label(label):
    """Parse a pipeline range label like '0.10–0.20' (en-dash) into (start, end).
    Returns None if the label cannot be parsed as a numeric range."""
    # Pipeline uses en-dash (U+2013) as separator in _bin_series
    for sep in ('–', '—'):
        if sep in label:
            parts = label.split(sep, 1)
            if len(parts) == 2:
                try:
                    return float(parts[0].strip()), float(parts[1].strip())
                except ValueError:
                    pass
    return None


def _histogram_from_vals(vals, column, n_total, n_filtered, n_bins=60):
    """Build the histogram result dict from a raw float array."""
    from scipy.stats import gaussian_kde as _gaussian_kde

    if len(vals) == 0:
        raise ValueError(f"No non-null values in '{column}' after filtering")
    min_val, max_val = float(vals.min()), float(vals.max())
    if min_val == max_val:
        raise ValueError(f"Column '{column}' has a single unique value ({min_val}); cannot plot histogram")
    log_scale = min_val > 0 and max_val / min_val > 20
    if log_scale:
        edges = np.geomspace(min_val, max_val, n_bins + 1)
        log_min, log_max = float(np.log10(min_val)), float(np.log10(max_val))
        kde = _gaussian_kde(np.log10(vals))
        grid = np.linspace(log_min, log_max, 300)
        kde_y = (kde(grid) * len(vals) * (log_max - log_min) / n_bins).tolist()
        kde_x = (10 ** grid).tolist()
    else:
        edges = np.linspace(min_val, max_val, n_bins + 1)
        kde = _gaussian_kde(vals)
        grid = np.linspace(min_val, max_val, 300)
        kde_y = (kde(grid) * len(vals) * (max_val - min_val) / n_bins).tolist()
        kde_x = grid.tolist()
    counts, _ = np.histogram(vals, bins=edges)
    return {
        'column': column,
        'n_cells': len(vals),
        'n_total': n_total,
        'n_filtered': n_filtered,
        'bin_edges': edges.tolist(),
        'counts': counts.tolist(),
        'kde_x': kde_x,
        'kde_y': kde_y,
        'median': float(np.median(vals)),
        'log_scale': log_scale,
    }


def _apply_arrow_filter_mask(s3_uri, filters):
    """Return (n_total, n_filtered, mask_np) where mask_np is a bool array or None."""
    table = _load_arrow(s3_uri)
    n_total = table.num_rows
    mask = _compute_filter_mask(table, filters)
    if mask is None:
        return n_total, n_total, None
    mask_np = mask.to_numpy(zero_copy_only=False)
    return n_total, int(mask_np.sum()), mask_np


def compute_bar_chart(s3_uri, column, filters=None):
    """Count values for a categorical or boolean column in the Arrow file."""
    from collections import Counter
    table = _load_arrow(s3_uri)
    n_total = table.num_rows

    schema = table.schema
    field_names = {f.name for f in schema}
    if column not in field_names:
        cats = [f.name for f in schema
                if pyarrow.types.is_dictionary(f.type) or pyarrow.types.is_boolean(f.type)]
        raise ValueError(
            f"Column '{column}' not found. Available categorical columns: {cats}"
        )
    col_type = schema.field(column).type
    if not (pyarrow.types.is_dictionary(col_type) or pyarrow.types.is_boolean(col_type)):
        raise ValueError(
            f"Column '{column}' is numeric, not categorical. "
            f"Use numeric_histogram to plot its distribution."
        )

    mask = _compute_filter_mask(table, filters) if filters else None
    n_filtered = n_total
    if mask is not None:
        mask_np = mask.to_numpy(zero_copy_only=False)
        n_filtered = int(mask_np.sum())
        table = table.filter(mask)

    col = table.column(column).combine_chunks()
    counts = Counter(v for v in col.to_pylist() if v is not None)
    n_cells = sum(counts.values())
    bars = sorted(
        [{'label': str(k), 'count': v} for k, v in counts.items()],
        key=lambda x: -x['count'],
    )
    return {
        'column': column,
        'n_cells': n_cells,
        'n_total': n_total,
        'n_filtered': n_filtered,
        'bars': bars,
    }


def compute_histogram(s3_uri, column, filters=None, parquet_s3_uri=None, uce_s3_uri=None):
    """
    Compute histogram bins and KDE curve for one numeric column.

    Routing:
    - Generated prediction columns → parquet_s3_uri (raw floats, 60 bins).
      Old jobs without a parquet raise an error asking the user to re-run.
    - User obs columns → uce_s3_uri h5ad obs (raw floats, 60 bins).
      Old jobs without a UCE h5ad URI fall back to the arrow file (coarse ~10 bins).
    """
    from collections import Counter

    is_generated = _is_generated_column(column)

    # --- Generated prediction columns: use parquet ---
    if is_generated:
        if not parquet_s3_uri:
            raise ValueError(
                f"Column '{column}' requires high-resolution prediction data not available "
                f"for this job. Re-run the mapping to enable histograms of prediction columns."
            )
        import pyarrow.parquet as pq
        body = _download_bytes(parquet_s3_uri)
        pq_table = pq.read_table(io.BytesIO(body), columns=[column])
        if column not in pq_table.schema.names:
            full = pq.read_metadata(io.BytesIO(body)).schema.names
            raise ValueError(
                f"Column '{column}' not found in prediction data. "
                f"Available: {full}"
            )
        if filters:
            n_total, n_filtered, mask_np = _apply_arrow_filter_mask(s3_uri, filters)
            if mask_np is not None:
                pq_table = pq_table.filter(pyarrow.array(mask_np))
        else:
            n_total = n_filtered = pq_table.num_rows
        vals = pq_table.column(column).combine_chunks().drop_null().to_numpy(
            zero_copy_only=False
        ).astype(float)
        return _histogram_from_vals(vals, column, n_total, n_filtered)

    # --- User obs columns: use UCE h5ad via range requests ---
    if uce_s3_uri:
        if filters:
            n_total, n_filtered, mask_np = _apply_arrow_filter_mask(s3_uri, filters)
            vals = _read_obs_column_h5ad_uri(uce_s3_uri, column, aligned=True)
            if mask_np is not None:
                vals = vals[mask_np]
            vals = vals[~np.isnan(vals)]
        else:
            vals = _read_obs_column_h5ad_uri(uce_s3_uri, column)
            n_total = n_filtered = len(vals)
        return _histogram_from_vals(vals, column, n_total, n_filtered)

    # --- Fallback: arrow file (coarsely binned, old jobs) ---
    table = _load_arrow(s3_uri)
    n_total = table.num_rows

    if column not in table.schema.names:
        avail = [
            f.name for f in table.schema
            if f.name not in ('x', 'y')
            and (pyarrow.types.is_integer(f.type)
                 or pyarrow.types.is_floating(f.type)
                 or pyarrow.types.is_dictionary(f.type))
        ]
        raise ValueError(
            f"Column '{column}' not found. Available numeric/score columns: {avail}"
        )

    field = table.schema.field(column)
    is_native = pyarrow.types.is_integer(field.type) or pyarrow.types.is_floating(field.type)
    is_dict = pyarrow.types.is_dictionary(field.type)
    if not (is_native or is_dict):
        raise ValueError(
            f"Column '{column}' (type: {field.type}) is not numeric and cannot be histogrammed. "
            f"Use compare_columns to see its categorical distribution."
        )

    if filters:
        table = _apply_filters(table, filters)
    n_filtered = table.num_rows

    col = table.column(column).combine_chunks()

    if is_native:
        vals = col.drop_null().to_numpy(zero_copy_only=False).astype(float)
        return _histogram_from_vals(vals, column, n_total, n_filtered)

    else:
        # Pipeline-binned ordered categorical: labels are range strings like '0.10–0.20'
        from scipy.stats import gaussian_kde as _gaussian_kde
        label_counts = Counter(v for v in col.to_pylist() if v is not None and v != 'nan')
        if not label_counts:
            raise ValueError(f"No non-null values in '{column}' after filtering")

        parsed = {}
        for lbl, cnt in label_counts.items():
            p = _parse_bin_label(str(lbl))
            if p is None:
                raise ValueError(
                    f"Column '{column}' is categorical with non-numeric values and cannot be "
                    f"histogrammed. Use compare_columns to see its distribution."
                )
            parsed[lbl] = (p[0], p[1], cnt)

        sorted_bins = sorted(parsed.values(), key=lambda x: x[0])
        edges = np.array([b[0] for b in sorted_bins] + [sorted_bins[-1][1]])
        counts = np.array([b[2] for b in sorted_bins], dtype=np.int64)
        midpoints = np.array([(b[0] + b[1]) / 2 for b in sorted_bins])
        n_cells = int(counts.sum())

        min_val, max_val = float(edges[0]), float(edges[-1])
        if min_val == max_val:
            raise ValueError(f"Column '{column}' has a single unique value; cannot plot histogram")
        log_scale = min_val > 0 and max_val / min_val > 20

        weights = counts / counts.sum()
        n_bins = len(sorted_bins)

        if log_scale:
            log_min, log_max = float(np.log10(min_val)), float(np.log10(max_val))
            kde = _gaussian_kde(np.log10(midpoints), weights=weights)
            grid = np.linspace(log_min, log_max, 300)
            kde_y = (kde(grid) * n_cells * (log_max - log_min) / n_bins).tolist()
            kde_x = (10 ** grid).tolist()
        else:
            kde = _gaussian_kde(midpoints, weights=weights)
            grid = np.linspace(min_val, max_val, 300)
            kde_y = (kde(grid) * n_cells * (max_val - min_val) / n_bins).tolist()
            kde_x = grid.tolist()

        # Approximate median from cumulative bin counts
        cumulative = np.cumsum(counts)
        half = n_cells / 2
        idx = int(np.searchsorted(cumulative, half))
        median = float(midpoints[min(idx, len(midpoints) - 1)])

    return {
        'column': column,
        'n_cells': n_cells,
        'n_total': n_total,
        'n_filtered': n_filtered,
        'bin_edges': edges.tolist(),
        'counts': counts.tolist(),
        'kde_x': kde_x,
        'kde_y': kde_y,
        'median': median,
        'log_scale': log_scale,
    }


_MAX_RIDGE_GROUPS = 50
_MIN_RIDGE_CELLS = 10
_RIDGE_KDE_POINTS = 60


def compute_ridge_plot(s3_uri, col_numeric, col_category, filters=None,
                       parquet_s3_uri=None, uce_s3_uri=None):
    """
    Compute ridge plot data: distribution of col_numeric grouped by col_category.

    Returns up to _MAX_RIDGE_GROUPS groups (most populated), sorted by median ascending.
    Routing for col_numeric: generated columns → parquet, user columns → UCE h5ad.
    col_category is always read from the Arrow file.
    """
    from collections import defaultdict
    from scipy.stats import gaussian_kde

    # --- Categorical column from arrow ---
    table = _load_arrow(s3_uri)
    n_total = table.num_rows

    schema = table.schema
    if col_category not in schema.names:
        cats = [f.name for f in schema
                if pyarrow.types.is_dictionary(f.type) or pyarrow.types.is_boolean(f.type)]
        raise ValueError(
            f"Category column '{col_category}' not found. "
            f"Available categorical columns: {cats}"
        )
    col_type = schema.field(col_category).type
    if not (pyarrow.types.is_dictionary(col_type) or pyarrow.types.is_boolean(col_type)):
        raise ValueError(
            f"Column '{col_category}' is not categorical. "
            f"Use numeric_histogram to plot its distribution alone."
        )

    mask_np = None
    n_filtered = n_total
    if filters:
        mask = _compute_filter_mask(table, filters)
        if mask is not None:
            mask_np = mask.to_numpy(zero_copy_only=False)
            n_filtered = int(mask_np.sum())
            table = table.filter(mask)

    cat_vals = table.column(col_category).combine_chunks().to_pylist()

    # --- Numeric column ---
    is_generated = _is_generated_column(col_numeric)

    if is_generated:
        if not parquet_s3_uri:
            raise ValueError(
                f"Column '{col_numeric}' requires high-resolution data not available for "
                f"this job. Re-run the mapping to enable ridge plots with this column."
            )
        import pyarrow.parquet as pq
        body = _download_bytes(parquet_s3_uri)
        pq_table = pq.read_table(io.BytesIO(body), columns=[col_numeric])
        del body
        num_arr = pq_table.column(col_numeric).combine_chunks().to_numpy(
            zero_copy_only=False
        ).astype(float)
        if mask_np is not None:
            num_arr = num_arr[mask_np]
    elif uce_s3_uri:
        num_arr = _read_obs_column_h5ad_uri(uce_s3_uri, col_numeric, aligned=True)
        if mask_np is not None:
            num_arr = num_arr[mask_np]
    else:
        raise ValueError(
            f"Column '{col_numeric}' requires UCE data not available for this job. "
            f"Re-run the analysis to enable ridge plots with user columns."
        )

    if len(cat_vals) != len(num_arr):
        raise ValueError(
            f"Row count mismatch: '{col_category}' has {len(cat_vals)} rows "
            f"but '{col_numeric}' has {len(num_arr)} rows."
        )

    # --- Group and filter ---
    groups_raw = defaultdict(list)
    for label, val in zip(cat_vals, num_arr):
        if label is not None and not np.isnan(val):
            groups_raw[label].append(val)

    groups_raw = {k: np.array(v) for k, v in groups_raw.items()
                  if len(v) >= _MIN_RIDGE_CELLS}
    if not groups_raw:
        raise ValueError(
            f"No groups in '{col_category}' have >= {_MIN_RIDGE_CELLS} non-null values "
            f"in '{col_numeric}' after filtering."
        )

    if len(groups_raw) > _MAX_RIDGE_GROUPS:
        groups_raw = dict(
            sorted(groups_raw.items(), key=lambda kv: -len(kv[1]))[:_MAX_RIDGE_GROUPS]
        )

    # --- Shared x-range and KDE grid ---
    all_vals = np.concatenate(list(groups_raw.values()))
    x_min = float(np.nanmin(all_vals))
    x_max = float(np.nanmax(all_vals))
    if x_min == x_max:
        raise ValueError(f"All values in '{col_numeric}' are identical; cannot plot ridge.")

    log_scale = x_min > 0 and x_max / x_min > 20
    if log_scale:
        kde_x = np.geomspace(x_min, x_max, _RIDGE_KDE_POINTS).tolist()
        kde_x_eval = np.log10(np.array(kde_x))
    else:
        kde_x = np.linspace(x_min, x_max, _RIDGE_KDE_POINTS).tolist()
        kde_x_eval = np.array(kde_x)

    # --- Per-group KDE ---
    result_groups = []
    for label, vals in groups_raw.items():
        try:
            src = np.log10(vals[vals > 0]) if log_scale else vals
            if len(np.unique(src)) < 2:
                continue
            kde = gaussian_kde(src)
            kde_y = kde(kde_x_eval)
            peak = kde_y.max()
            if peak <= 0:
                continue
            kde_y = kde_y / peak
        except Exception:
            continue
        result_groups.append({
            'label': label,
            'n_cells': len(vals),
            'median': float(np.median(vals)),
            'kde_y': kde_y.tolist(),
        })

    if not result_groups:
        raise ValueError(f"Could not compute KDE for any group in '{col_category}'.")

    result_groups.sort(key=lambda g: g['median'])

    return {
        'col_numeric': col_numeric,
        'col_category': col_category,
        'n_cells': n_filtered,
        'n_total': n_total,
        'n_filtered': n_filtered,
        'log_scale': log_scale,
        'x_min': x_min,
        'x_max': x_max,
        'kde_x': kde_x,
        'groups': result_groups,
    }

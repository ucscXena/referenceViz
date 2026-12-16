"""
Backfill predictions.parquet for completed projections that pre-date the
histogram feature.  Reads the existing predictions.tsv from S3, keeps only
prediction columns, and writes a parquet file to the same S3 prefix.
"""
import io

import pyarrow.csv as pa_csv
import pyarrow.parquet as pq
from django.core.management.base import BaseCommand

from jobs.aws import boto_client
from jobs.models import Projection
from jobs.projection_summary import _is_generated_column


def _tsv_to_parquet_bytes(body):
    """
    Parse a predictions TSV (bytes) and return (parquet_bytes, n_rows, col_names).
    Keeps only prediction columns plus cell_id.
    Uses pyarrow.csv for columnar reading — much more memory-efficient than
    building a list of Python dicts row by row.
    Returns (None, 0, []) if no prediction columns are found.
    """
    # Strip leading # comment lines before the header (pipeline writes 4 comment lines)
    lines = body.splitlines()
    data_lines = [l for l in lines if not l.startswith(b'#')]
    del lines  # free before building table

    # Deduplicate header before pyarrow sees it — older pipeline wrote cell_id as both
    # the dataframe index and a data column, producing two identically-named columns.
    # Rename duplicates to __dup_<name> so they fall through the keep filter below.
    header_cols = data_lines[0].decode('utf-8').split('\t')
    seen_cols = set()
    new_header = []
    for col in header_cols:
        if col in seen_cols:
            new_header.append(f'__dup_{col}')
        else:
            seen_cols.add(col)
            new_header.append(col)
    if len(seen_cols) < len(header_cols):
        data_lines[0] = '\t'.join(new_header).encode('utf-8')

    table = pa_csv.read_csv(
        io.BytesIO(b'\n'.join(data_lines)),
        parse_options=pa_csv.ParseOptions(delimiter='\t'),
    )
    del data_lines  # free before selecting/writing

    keep = [c for c in table.schema.names if c == 'cell_id' or _is_generated_column(c)]
    if not any(_is_generated_column(c) for c in keep):
        return None, 0, []

    table = table.select(keep)
    n_rows = table.num_rows
    buf = io.BytesIO()
    pq.write_table(table, buf)
    del table  # free before returning parquet bytes
    return buf.getvalue(), n_rows, keep


class Command(BaseCommand):
    help = (
        'Backfill predictions.parquet for completed projections that were run '
        'before the histogram feature was added.  Reads predictions.tsv from '
        'S3 and writes predictions.parquet to the same prefix.'
    )

    def add_arguments(self, parser):
        parser.add_argument(
            '--dry-run',
            action='store_true',
            help='Print what would be done without writing anything to S3.',
        )
        parser.add_argument(
            '--projection',
            metavar='UUID',
            help='Backfill a single projection by ID.',
        )
        parser.add_argument(
            '--job',
            metavar='UUID',
            help='Backfill all projections for a single job.',
        )
        parser.add_argument(
            '--start-from',
            type=int,
            default=0,
            metavar='N',
            help='Skip the first N candidates (resume after a previous partial run).',
        )

    def handle(self, *args, **options):
        dry_run = options['dry_run']
        s3 = boto_client('s3')

        qs = Projection.objects.filter(status='complete').select_related('reference')

        if options['projection']:
            qs = qs.filter(pk=options['projection'])
        elif options['job']:
            qs = qs.filter(job_id=options['job'])

        candidates = [
            p for p in qs
            if (p.result or {}).get('predictions_s3_uri')
            and not (p.result or {}).get('parquet_s3_uri')
        ]

        if not candidates:
            self.stdout.write('No projections need backfilling.')
            return

        start_from = options['start_from']
        if start_from:
            candidates = candidates[start_from:]
            self.stdout.write(
                f'Found {len(candidates) + start_from} projection(s) total; '
                f'resuming from #{start_from + 1}.'
            )
        else:
            self.stdout.write(f'Found {len(candidates)} projection(s) to backfill.')
        ok = skipped = 0

        for proj in candidates:
            result = proj.result or {}
            tsv_uri = result['predictions_s3_uri']
            parquet_uri = tsv_uri.replace('/predictions.tsv', '/predictions.parquet')
            if not parquet_uri.endswith('/predictions.parquet'):
                self.stdout.write(self.style.WARNING(
                    f'  Skip {str(proj.id)[:8]}: unexpected TSV path {tsv_uri}'
                ))
                skipped += 1
                continue

            self.stdout.write(
                f'  {"Would backfill" if dry_run else "Backfilling"} '
                f'{str(proj.id)[:8]} '
                f'(job {str(proj.job_id)[:8]}, ref {proj.reference.name})'
            )
            if dry_run:
                ok += 1
                continue

            try:
                bucket, key = tsv_uri.removeprefix('s3://').split('/', 1)
                body = s3.get_object(Bucket=bucket, Key=key)['Body'].read()
                parquet_bytes, n_rows, cols = _tsv_to_parquet_bytes(body)
                del body  # free TSV bytes before uploading parquet

                if parquet_bytes is None:
                    self.stdout.write(self.style.WARNING(
                        f'    No prediction columns found in TSV — skipping.'
                    ))
                    skipped += 1
                    continue

                p_bucket, p_key = parquet_uri.removeprefix('s3://').split('/', 1)
                s3.put_object(Bucket=p_bucket, Key=p_key, Body=parquet_bytes)

                proj.result = {**result, 'parquet_s3_uri': parquet_uri}
                proj.save(update_fields=['result'])

                self.stdout.write(self.style.SUCCESS(
                    f'    Written {n_rows:,} rows, {len(cols)} columns → {parquet_uri}'
                ))
                ok += 1

            except Exception as exc:
                self.stdout.write(self.style.ERROR(f'    Error: {exc}'))
                skipped += 1

        noun = 'Would backfill' if dry_run else 'Backfilled'
        self.stdout.write(
            self.style.SUCCESS(f'{noun} {ok} projection(s).') +
            (f'  Skipped {skipped}.' if skipped else '')
        )

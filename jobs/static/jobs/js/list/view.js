// Pure state → vdom. No side effects here.
import { h } from './superfine.js'

const QUEUED_BATCH = new Set(['SUBMITTED', 'PENDING', 'RUNNABLE'])

const MI = (name) => h('span', { class: 'material-icons' }, name)

function formatDate(iso) {
  return new Date(iso).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  })
}

function wordBreak(name) {
  // Insert <wbr> around _-. for long filenames
  const parts = name.split(/([_\-.])/)
  return parts.flatMap((p, i) =>
    i % 2 === 1 ? [h('wbr', null), p, h('wbr', null)] : (p ? [p] : [])
  )
}

function ucePhaseLabel(emb) {
  if (emb.sharded) {
    if (emb.n_shards == null) return 'Preprocessing'
    const done = emb.shards_complete || 0
    const total = emb.n_shards
    if (done >= total) return 'Merging'
    return `Processing · ${done} / ${total} shards`
  }
  const waiting = !emb.batch_status || QUEUED_BATCH.has(emb.batch_status)
  if (waiting) return 'Waiting for GPU'
  if (emb.uce_progress != null) return `Processing · ${emb.uce_progress}%`
  if (emb.cell_count) return 'Processing'
  return 'Starting'
}

function errorContent(label, job) {
  return h('span', { class: 'status-error' },
    `${label} `,
    h('a', { href: `/jobs/${job.id}/`, class: 'status-error-info', title: 'View error details' },
      MI('help_outline')))
}

function retryUceButton(job, dispatch) {
  if (!job.has_upload) return null
  return h('button', {
    class: 'btn-retry-uce',
    title: 'Retry UCE pipeline',
    onClick: (e) => { e.stopPropagation(); dispatch('RETRY_UCE', { jobId: job.id }) },
  }, 'Retry')
}

// Status of the upload itself, shown across the job's rows until it is ready.
function jobStatusContent(job, dispatch) {
  if (job.status === 'error') {
    return [errorContent(job.cloned ? 'Copy failed' : 'Upload failed', job)]
  }
  if (job.status === 'copying') {
    return [h('span', { class: 'status-running' }, 'Copying')]
  }
  const pct = job.upload_pct != null ? ` ${job.upload_pct}%` : ''
  return [
    h('span', { class: 'status-uploading' }, `Uploading${pct}`),
    h('button', {
      class: 'btn-cancel-upload',
      title: 'Cancel upload',
      onClick: (e) => { e.stopPropagation(); dispatch('CANCEL_UPLOAD', { jobId: job.id }) },
    }, 'Cancel'),
  ]
}

function embeddingStatusContent(emb, job, dispatch) {
  if (emb.status === 'error') {
    return [errorContent('UCE error', job), retryUceButton(job, dispatch)]
  }
  if (emb.status === 'complete') {
    return [h('span', { class: 'status-complete' }, 'Complete')]
  }
  if (emb.status === 'running') {
    return [h('span', { class: 'status-running' }, ucePhaseLabel(emb))]
  }
  return [h('span', { class: 'status-pending' }, 'Pending')]
}

function projStatusContent(proj, job, dispatch) {
  if (proj.status === 'error') {
    if (proj.uce_failed) return [errorContent('UCE error', job), retryUceButton(job, dispatch)]
    return [errorContent('Error', job)]
  }
  if (proj.status === 'complete') {
    return [h('span', { class: 'status-complete' }, 'Complete')]
  }
  if (proj.status === 'running') {
    const label = proj.batch_status && QUEUED_BATCH.has(proj.batch_status) ? 'Waiting' : 'Mapping'
    return [h('span', { class: 'status-running' }, label)]
  }
  // Pending: waiting on its UCE embedding, if that hasn't finished.
  const emb = proj.embedding_id && job.embeddings.get(proj.embedding_id)
  if (emb && emb.status !== 'complete') return embeddingStatusContent(emb, job, dispatch)
  return [h('span', { class: 'status-pending' }, 'Pending')]
}

function downloadCellContent(proj, job, dispatch) {
  if (proj.status === 'complete' && proj.s3_uri) {
    const vizUrl = `/visualization/${proj.reference_id}/?overlay=${encodeURIComponent(proj.s3_uri)}`
    return [
      h('div', { class: 'action-btns' },
        h('button', {
          type: 'button',
          class: 'action-btn explore-btn',
          'data-viz-url': vizUrl,
          'data-job-id': job.id,
          title: 'Explore results',
          onClick: (e) => {
            e.stopPropagation()
            const rect = e.currentTarget.getBoundingClientRect()
            dispatch('OPEN_EXPLORE', { projId: proj.id, jobId: job.id, vizUrl, rect })
          },
        },
          MI('explore'), 'Explore'),
        h('a', {
          href: `/jobs/projections/${proj.id}/download/`,
          class: 'action-btn',
          title: 'Download results',
        },
          MI('download'), 'Download'),
        h('button', {
          type: 'button',
          class: 'action-btn kebab-btn',
          title: 'More options',
          onClick: (e) => {
            e.stopPropagation()
            const rect = e.currentTarget.getBoundingClientRect()
            dispatch('OPEN_KEBAB', { projId: proj.id, jobId: job.id, vizUrl, isPublic: proj.public, isComplete: true, canRerun: true, rect })
          },
        },
          'More'),
      ),
    ]
  }
  if (proj.status === 'error') {
    return [
      h('button', {
        type: 'button',
        class: 'action-btn kebab-btn',
        title: 'More options',
        onClick: (e) => {
          e.stopPropagation()
          const rect = e.currentTarget.getBoundingClientRect()
          dispatch('OPEN_KEBAB', { projId: proj.id, jobId: job.id, vizUrl: null, isPublic: false, isComplete: false, canRerun: !!proj.can_rerun, rect })
        },
      }, 'More'),
    ]
  }
  return ['—']
}

function referenceCell(proj) {
  const versionLabel = proj.reference_version && proj.embedding_id
    ? h('span', {
        class: 'ref-version-label',
        onclick: e => { if ((e.ctrlKey || e.metaKey) && proj.embedding_id) { e.preventDefault(); window.location.href = `/jobs/embeddings/${proj.embedding_id}/download/`; } }
      }, proj.reference_version)
    : proj.reference_version
      ? h('span', { class: 'ref-version-label' }, proj.reference_version)
      : null
  return h('td', null,
    proj.reference_name,
    versionLabel ? [h('br', null), versionLabel] : null)
}

function renderJobRows(job, isAlt, selected, dispatch) {
  const rows = []
  const projs = [...job.projections.values()]
  const rowClass = isAlt ? 'job-row-alt' : null
  const ready = job.status === 'ready'

  // Cells spanning all of the job's rows.
  const jobCells = (rowspan) => [
    h('td', { rowspan, class: 'col-check' },
      h('input', { type: 'checkbox', name: 'job_ids', value: job.id, class: 'job-checkbox', checked: selected.has(job.id) })),
    h('td', { rowspan, class: 'job-file-cell' },
      h('span', { class: 'job-filename' }, ...wordBreak(job.filename)),
      job.cell_count ? [h('br', null), h('span', { class: 'cell-count' }, `${job.cell_count} cells`)] : null),
    h('td', { rowspan, class: 'col-date' },
      h('time', { datetime: job.created_at }, formatDate(job.created_at))),
  ]

  if (projs.length === 0) {
    // No mappings requested: show the UCE run(s) themselves.
    const status = ready
      ? [...job.embeddings.values()].flatMap(emb => embeddingStatusContent(emb, job, dispatch))
      : jobStatusContent(job, dispatch)
    rows.push(h('tr', { key: `j-${job.id}`, 'data-job-id': job.id, 'data-job-status': job.status, class: rowClass },
      ...jobCells(1),
      h('td', { class: 'no-projections' }, '—'),
      h('td', { class: 'uce-status-cell' }, ...status),
      h('td', { class: 'no-projections' }, '—'),
    ))
    return rows
  }

  const pcount = projs.length
  projs.forEach((proj, i) => {
    const first = i === 0
    const cells = [referenceCell(proj)]
    if (ready) {
      cells.push(
        h('td', { class: 'proj-status-cell', 'data-proj-id': proj.id }, ...projStatusContent(proj, job, dispatch)),
        h('td', { class: 'proj-download-cell', 'data-proj-id': proj.id }, ...downloadCellContent(proj, job, dispatch)),
      )
    } else if (first) {
      cells.push(
        h('td', { rowspan: pcount, class: 'uce-status-cell' }, ...jobStatusContent(job, dispatch)),
        h('td', { rowspan: pcount, class: 'no-projections' }, '—'),
      )
    }
    rows.push(first
      ? h('tr', { key: `j-${job.id}`, 'data-job-id': job.id, 'data-job-status': job.status, class: rowClass },
          ...jobCells(pcount), ...cells)
      : h('tr', { key: `p-${proj.id}`, 'data-proj-row': proj.id, class: rowClass }, ...cells))
  })

  return rows
}

export function renderJobs(state, dispatch) {
  const rows = []
  let alt = false
  for (const job of state.jobs.values()) {
    alt = !alt
    rows.push(...renderJobRows(job, alt, state.ui.selected, dispatch))
  }
  if (!rows.length) {
    rows.push(h('tr', null,
      h('td', { colspan: '6', class: 'empty-row' }, 'No mappings yet.')))
  }
  return rows
}

// ── Popovers ─────────────────────────────────────────────────────────────────

function popoverStyle(rect, alignRight = false) {
  const top = rect.bottom + window.scrollY + 4
  if (alignRight) {
    const right = document.documentElement.clientWidth - rect.right
    return { position: 'absolute', top: `${top}px`, right: `${right}px`, display: 'flex' }
  }
  return { position: 'absolute', top: `${top}px`, left: `${rect.left + window.scrollX}px`, display: 'flex' }
}

function kebabPopover(ui, dispatch) {
  const kb = ui.openKebab
  if (!kb) return null
  return h('div', {
    class: 'popover share-popover',
    style: popoverStyle(kb.rect, true),
  },
    kb.isComplete
      ? h('button', {
          type: 'button', class: 'popover-btn kebab-share',
          onClick: (e) => { e.stopPropagation(); dispatch('OPEN_SHARE', { ...kb }) },
        }, MI('share'), 'Share')
      : null,
    kb.isComplete
      ? h('div', { class: 'popover-divider' })
      : null,
    (kb.isComplete || kb.canRerun)
      ? h('button', {
          type: 'button', class: 'popover-btn kebab-rerun',
          onClick: (e) => {
            e.stopPropagation()
            dispatch('CLOSE_POPOVERS')
            if (!confirm('Re-run this mapping with the current pipeline version? The existing results will be replaced.')) return
            dispatch('SET_PROJ_RUNNING', { projId: kb.projId, jobId: kb.jobId })
            dispatch('RERUN_PROJ', { projId: kb.projId })
          },
        }, MI('refresh'), 'Re-run mapping')
      : null,
    h('button', {
      type: 'button', class: 'popover-btn popover-stop kebab-delete',
      onClick: (e) => {
        e.stopPropagation()
        dispatch('CLOSE_POPOVERS')
        if (!confirm('Delete this mapping? This cannot be undone.')) return
        dispatch('DELETE_PROJ', { projId: kb.projId, jobId: kb.jobId })
      },
    }, MI('delete_outline'), 'Delete'),
  )
}

function sharePopover(ui, dispatch) {
  const sh = ui.openShare
  if (!sh) return null
  return h('div', {
    class: 'popover share-popover',
    style: popoverStyle(sh.rect, true),
    onClick: (e) => e.stopPropagation(),
  },
    sh.copiedLink
      ? h('div', { class: 'popover-copied' }, '✓ Copied!')
      : h('button', {
          type: 'button', class: 'popover-btn popover-share',
          title: 'Copy a link to this visualization',
          onClick: (e) => {
            e.stopPropagation()
            dispatch('COPY_VIZ_LINK', { projId: sh.projId, jobId: sh.jobId, vizUrl: sh.vizUrl, isPublic: sh.isPublic })
          },
        }, 'Link to visualization'),
    h('button', {
      type: 'button', class: 'popover-btn popover-disable',
      title: 'Remove access to this visualization',
      disabled: !sh.isPublic,
      onClick: (e) => {
        e.stopPropagation()
        dispatch('CLOSE_POPOVERS')
        dispatch('DISABLE_SHARE', { projId: sh.projId, jobId: sh.jobId })
      },
    }, 'Disable visualization link'),
    h('div', { class: 'popover-divider' }),
    h('button', {
      type: 'button', class: 'popover-btn popover-send',
      title: 'Copy a link that lets another user import a copy of these results',
      onClick: (e) => {
        e.stopPropagation()
        dispatch('CLOSE_POPOVERS')
        dispatch('GET_SHARE_TOKEN', { jobId: sh.jobId })
      },
    }, 'Share mapping results'),
  )
}

function explorePopover(ui, dispatch) {
  const ex = ui.openExplore
  if (!ex) return null
  return h('div', {
    class: 'popover share-popover',
    style: popoverStyle(ex.rect, false),
    onClick: (e) => e.stopPropagation(),
  },
    h('button', {
      type: 'button', class: 'popover-btn explore-umap',
      title: 'View mapping of cells onto the reference',
      onClick: (e) => {
        e.stopPropagation()
        dispatch('CLOSE_POPOVERS')
        window.location.href = ex.vizUrl
      },
    }, 'UMAP'),
    h('button', {
      type: 'button', class: 'popover-btn explore-summary',
      title: 'Analyze results with AI assistant',
      onClick: (e) => {
        e.stopPropagation()
        dispatch('CLOSE_POPOVERS')
        window.location.href = `/jobs/${ex.jobId}/`
      },
    }, 'Analyze'),
  )
}

function shareModal(ui, dispatch) {
  const sm = ui.shareModal
  if (!sm) return null
  return h('div', {
    class: 'overlay share-mapping-overlay',
    style: 'display: flex',
    onClick: (e) => { if (e.target === e.currentTarget) dispatch('CLOSE_SHARE_MODAL') },
  },
    h('div', { class: 'share-mapping-modal' },
      h('div', { class: 'share-mapping-header' },
        h('h3', { class: 'share-mapping-title' }, 'Share mapping results'),
        h('button', {
          type: 'button', class: 'share-mapping-close', title: 'Close',
          onClick: () => dispatch('CLOSE_SHARE_MODAL'),
        }, MI('close')),
      ),
      h('p', { class: 'share-mapping-desc' },
        'This link allows another user to import a copy of these results into their own account. The recipient will need a UCSC Brain Explorer account.'),
      h('div', { class: 'share-mapping-link-row' },
        h('input', { type: 'text', class: 'share-mapping-input', readonly: true, value: sm.url }),
        h('button', {
          type: 'button', class: 'share-mapping-copy', title: 'Copy link',
          onClick: (e) => {
            const input = e.currentTarget.closest('.share-mapping-modal').querySelector('.share-mapping-input')
            navigator.clipboard.writeText(input.value).catch(() => {
              const inp = document.createElement('input')
              inp.value = input.value; document.body.appendChild(inp); inp.select()
              document.execCommand('copy'); inp.remove()
            })
            const icon = e.currentTarget.querySelector('.material-icons')
            icon.textContent = 'check'
            setTimeout(() => { icon.textContent = 'content_copy' }, 2000)
          },
        }, MI('content_copy')),
      ),
    ),
  )
}

export function renderPopovers(state, dispatch) {
  return [
    kebabPopover(state.ui, dispatch),
    sharePopover(state.ui, dispatch),
    explorePopover(state.ui, dispatch),
    shareModal(state.ui, dispatch),
  ].filter(Boolean)
}

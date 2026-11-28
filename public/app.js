const $ = (id) => document.getElementById(id);
const streams = {};
async function api(p, opts) {
  const r = await fetch(p, opts);
  let body = null;
  try { body = await r.json(); } catch { body = {}; }
  return body;
}
// Names, error messages and probe results come from servers and file names,
// so they are always inserted as text, never as HTML.
function text(el, s) { el.textContent = s == null ? '' : String(s); return el; }
function el(tag, cls, s) { const e = document.createElement(tag); if (cls) e.className = cls; if (s != null) e.textContent = s; return e; }

$('probeBtn').onclick = async () => {
  const url = $('url').value.trim();
  if (!url) return;
  $('err').style.display = 'none';
  $('probeBtn').textContent = 'checking';
  const { info, error } = await api('/api/probe', { method: 'POST', body: JSON.stringify({ url, segments: Number($('segments').value) || 8 }) });
  $('probeBtn').textContent = 'Check';
  const box = $('probe');
  box.replaceChildren();
  if (error || !info) { text($('err'), error || 'Could not read that link.'); $('err').style.display = 'block'; box.style.display = 'none'; return; }
  box.append(el('b', null, info.name), document.createTextNode(' - ' + (info.size != null ? info.sizeHuman : 'size unknown') + ' - ' +
    (info.ranges && info.size ? `will use ${info.segments} connections` : 'server has no range support: single connection') +
    (info.type ? ` - ${info.type}` : '') +
    (info.digest ? ` - server sent a ${info.digest.algo} checksum, it will be verified` : '')));
  box.style.display = 'block';
};

$('addBtn').onclick = async () => {
  const url = $('url').value.trim();
  if (!url) return;
  $('err').style.display = 'none';
  const sha256 = $('sha256').value.trim();
  const maxRate = $('maxRate').value.trim();
  const { job, error } = await api('/api/download', { method: 'POST', body: JSON.stringify({ url, segments: Number($('segments').value) || 8, sha256: sha256 || undefined, maxRate: maxRate || undefined }) });
  if (error || !job) { text($('err'), error || 'Could not start that download.'); $('err').style.display = 'block'; return; }
  $('url').value = '';
  $('probe').style.display = 'none';
  addJob(job);
};

$('clearBtn').onclick = async () => {
  await api('/api/jobs/clear-finished', { method: 'POST' });
  for (const id of Object.keys(streams)) { streams[id].close(); delete streams[id]; }
  document.querySelectorAll('#jobs .job').forEach((n) => {
    if (n.querySelector('.badge').textContent === 'done' || n.querySelector('.badge').textContent === 'error') n.remove();
  });
  if (!document.querySelector('#jobs .job')) { const d = el('div', 'tag', 'Nothing yet. Add a link above.'); d.id = 'emptyJobs'; $('jobs').append(d); }
};

function addJob(job) {
  const empty = $('emptyJobs');
  if (empty) empty.remove();
  let node = document.querySelector(`[data-job="${job.id}"]`);
  if (!node) {
    node = document.createElement('div');
    node.className = 'job'; node.dataset.job = job.id;
    const top = el('div', 'top');
    top.append(el('span', 'name'), el('span', 'badge'));
    const del = el('button', 'x', '×');
    del.title = 'Remove from queue';
    del.onclick = async () => {
      await api(`/api/jobs/${job.id}`, { method: 'DELETE' });
      if (streams[job.id]) { streams[job.id].close(); delete streams[job.id]; }
      node.remove();
      if (!document.querySelector('#jobs .job')) { const d = el('div', 'tag', 'Nothing yet. Add a link above.'); d.id = 'emptyJobs'; $('jobs').append(d); }
    };
    top.append(del);
    const bar = el('div', 'bar'); bar.append(el('i'));
    const stats = el('div', 'stats');
    for (const c of ['pct', 'spd', 'sz', 'eta', 'meta']) stats.append(el('span', c));
    stats.append(el('span', 'spacer'), el('span', 'act'));
    node.append(top, bar, stats);
    $('jobs').prepend(node);
  }
  render(node, job);
  if ((job.status === 'queued' || job.status === 'running') && !streams[job.id]) {
    const es = new EventSource(`/api/jobs/${job.id}/events`);
    streams[job.id] = es;
    es.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.type === 'progress') Object.assign(job, d);
      if (d.type === 'status') { Object.assign(job, d); es.close(); delete streams[job.id]; refreshFiles(); }
      render(node, job);
    };
  }
}

function render(node, job) {
  text(node.querySelector('.name'), job.title || job.url);
  const b = node.querySelector('.badge');
  text(b, job.status); b.className = 'badge b-' + job.status;
  node.querySelector('.bar i').style.width = (job.percent || 0) + '%';
  text(node.querySelector('.pct'), job.percent != null ? job.percent.toFixed(1) + '%' : '');
  text(node.querySelector('.spd'), job.speed || '');
  text(node.querySelector('.sz'), job.size || '');
  text(node.querySelector('.eta'), job.eta ? 'ETA ' + job.eta : '');
  const meta = [];
  if (job.segmentsUsed) meta.push(job.segmentsUsed + ' conn');
  if (job.resumed) meta.push('resumed');
  if (job.skipped) meta.push('already downloaded');
  if (job.checksum && job.checksum.ok) meta.push(job.checksum.algo + ' verified');
  text(node.querySelector('.meta'), meta.join(' · '));
  const act = node.querySelector('.act');
  act.replaceChildren();
  if (job.status === 'done' && job.file) {
    const a = el('a', null, 'save file');
    a.href = '/files/' + encodeURIComponent(job.file);
    act.append(a);
  } else if (job.status === 'error') {
    const err = el('span', null, (job.error || 'failed').slice(0, 70));
    err.style.color = 'var(--err)';
    const btn = el('button', 'ghost', 'retry');
    btn.onclick = () => api(`/api/jobs/${job.id}/resume`, { method: 'POST' }).then((r) => { Object.assign(job, r.job); render(node, job); if (r.job.status === 'queued' || r.job.status === 'running') addJob(r.job); });
    act.append(err, document.createTextNode(' '), btn);
  } else if (job.status === 'running' || job.status === 'queued') {
    const btn = el('button', 'ghost', 'pause');
    btn.onclick = () => api(`/api/jobs/${job.id}/pause`, { method: 'POST' }).then((r) => { Object.assign(job, r.job); render(node, job); });
    act.append(btn);
  } else if (job.status === 'paused') {
    const btn = el('button', 'ghost', 'resume');
    btn.onclick = () => api(`/api/jobs/${job.id}/resume`, { method: 'POST' }).then((r) => { Object.assign(job, r.job); render(node, job); if (r.job.status === 'queued' || r.job.status === 'running') addJob(r.job); });
    act.append(btn);
  }
}

async function refreshFiles() {
  const { files } = await api('/api/files');
  const box = $('files');
  box.replaceChildren();
  if (!files || !files.length) { box.append(el('div', 'tag', 'Downloads land here.')); return; }
  for (const f of files.slice(0, 30)) {
    const d = document.createElement('div');
    const a = el('a', null, f.name);
    a.href = '/files/' + encodeURIComponent(f.name);
    d.append(a, document.createTextNode(` (${(f.size / 1048576).toFixed(1)} MB)`));
    if (f.partial) d.append(document.createTextNode(' '), el('span', 'partial', 'partial - resumes automatically'));
    box.append(d);
  }
}
(async () => {
  const { jobs, outDir, version } = await api('/api/jobs');
  if (version) text($('ver'), 'v' + version);
  if (outDir) text($('outDir'), outDir);
  for (const j of (jobs || []).reverse()) addJob(j);
  refreshFiles();
})();

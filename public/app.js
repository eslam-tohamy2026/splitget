const $ = (id) => document.getElementById(id);
const streams = {};
async function api(p, opts) { const r = await fetch(p, opts); return r.json(); }

$('probeBtn').onclick = async () => {
  const url = $('url').value.trim();
  if (!url) return;
  $('err').style.display = 'none';
  $('probeBtn').textContent = 'checking';
  const { info, error } = await api('/api/probe', { method: 'POST', body: JSON.stringify({ url, segments: Number($('segments').value) || 8 }) });
  $('probeBtn').textContent = 'Check';
  const el = $('probe');
  if (error || !info) { $('err').textContent = error || 'Could not read that link.'; $('err').style.display = 'block'; el.style.display = 'none'; return; }
  el.innerHTML = `<b>${info.name}</b> - ${info.size ? (info.size / 1048576).toFixed(1) + ' MB' : 'size unknown'} - ` +
    (info.ranges && info.size ? `will use <b>${info.segments} connections</b>` : 'server has no range support: single connection') +
    (info.type ? ` - ${info.type}` : '');
  el.style.display = 'block';
};

$('addBtn').onclick = async () => {
  const url = $('url').value.trim();
  if (!url) return;
  const { job } = await api('/api/download', { method: 'POST', body: JSON.stringify({ url, segments: Number($('segments').value) || 8 }) });
  $('url').value = '';
  $('probe').style.display = 'none';
  addJob(job);
};

function addJob(job) {
  $('emptyJobs') && $('emptyJobs').remove();
  let el = document.querySelector(`[data-job="${job.id}"]`);
  if (!el) {
    el = document.createElement('div');
    el.className = 'job'; el.dataset.job = job.id;
    el.innerHTML = `<div class="top"><span class="name"></span><span class="badge"></span></div>
      <div class="bar"><i></i></div>
      <div class="stats"><span class="pct"></span><span class="spd"></span><span class="sz"></span><span class="eta"></span><span class="meta"></span><span class="spacer"></span><span class="act"></span></div>`;
    $('jobs').prepend(el);
  }
  render(el, job);
  if ((job.status === 'queued' || job.status === 'running') && !streams[job.id]) {
    const es = new EventSource(`/api/jobs/${job.id}/events`);
    streams[job.id] = es;
    es.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.type === 'progress') Object.assign(job, d);
      if (d.type === 'status') { Object.assign(job, d); es.close(); delete streams[job.id]; refreshFiles(); }
      render(el, job);
    };
  }
}

function render(el, job) {
  el.querySelector('.name').textContent = job.title || job.url;
  const b = el.querySelector('.badge');
  b.textContent = job.status; b.className = 'badge b-' + job.status;
  el.querySelector('.bar i').style.width = (job.percent || 0) + '%';
  el.querySelector('.pct').textContent = job.percent != null ? job.percent.toFixed(1) + '%' : '';
  el.querySelector('.spd').textContent = job.speed || '';
  el.querySelector('.sz').textContent = job.size || '';
  el.querySelector('.eta').textContent = job.eta ? 'ETA ' + job.eta : '';
  const meta = [];
  if (job.segmentsUsed) meta.push(job.segmentsUsed + ' conn');
  if (job.resumed) meta.push('resumed');
  el.querySelector('.meta').textContent = meta.join(' · ');
  const act = el.querySelector('.act');
  if (job.status === 'done' && job.file) act.innerHTML = `<a href="/files/${encodeURIComponent(job.file)}">save file</a>`;
  else if (job.status === 'error') act.innerHTML = `<span style="color:var(--err)">${(job.error || 'failed').slice(0, 70)}</span> <button class="ghost" data-a="resume">retry</button>`;
  else if (job.status === 'running' || job.status === 'queued') act.innerHTML = '<button class="ghost" data-a="pause">pause</button>';
  else if (job.status === 'paused') act.innerHTML = '<button class="ghost" data-a="resume">resume</button>';
  const btn = act.querySelector('button');
  if (btn) btn.onclick = () => api(`/api/jobs/${job.id}/${btn.dataset.a}`, { method: 'POST' }).then((r) => { Object.assign(job, r.job); render(el, job); if (r.job.status === 'queued' || r.job.status === 'running') addJob(r.job); });
}

async function refreshFiles() {
  const { files } = await api('/api/files');
  const box = $('files');
  box.innerHTML = files.length ? '' : '<div class="tag">Downloads land here.</div>';
  for (const f of files.slice(0, 30)) {
    const d = document.createElement('div');
    d.innerHTML = `<a href="/files/${encodeURIComponent(f.name)}">${f.name}</a> <span class="tag">(${(f.size / 1048576).toFixed(1)} MB)</span>` + (f.partial ? ' <span class="partial">partial - resumes automatically</span>' : '');
    box.append(d);
  }
}
(async () => { const { jobs } = await api('/api/jobs'); for (const j of jobs.reverse()) addJob(j); refreshFiles(); })();

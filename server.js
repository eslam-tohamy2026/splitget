'use strict';
// splitget server: local download-manager web UI. Zero dependencies.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { probe, download, fmtSpeed, fmtBytes, validateUrl, validateChecksum, parseRate, planSegments, VERSION } = require('./lib');

const PORT = Number(process.env.PORT || 8741);
const OUT_DIR = process.env.SPLITGET_OUT || path.join(process.env.HOME || '/tmp', 'splitget-downloads');
const MAX_PARALLEL = Math.max(1, Number(process.env.SPLITGET_PARALLEL || 3));
let DEFAULT_MAX_RATE = null;
try { DEFAULT_MAX_RATE = parseRate(process.env.SPLITGET_LIMIT || ''); } catch { DEFAULT_MAX_RATE = null; }
fs.mkdirSync(OUT_DIR, { recursive: true });

const JOBS_FILE = path.join(OUT_DIR, '.splitget-jobs.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

const jobs = new Map();
const queue = [];

function saveJobs() {
  try {
    const data = [...jobs.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 200)
      .map((j) => ({
        id: j.id, url: j.url, title: j.title, status: j.status, percent: j.percent,
        speed: null, size: j.size, eta: null, file: j.file, error: j.error,
        segments: j.segments, segmentsUsed: j.segmentsUsed, resumed: j.resumed,
        skipped: j.skipped, checksum: j.checksum || null, maxRate: j.maxRate || null,
        sha256: j.sha256 || null, createdAt: j.createdAt, finishedAt: j.finishedAt || null,
      }));
    const tmp = JOBS_FILE + `.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, JOBS_FILE);
  } catch { /* the queue is a convenience; a failed save must not break downloads */ }
}

function loadJobs() {
  let saved = [];
  try { saved = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8')); } catch { saved = []; }
  if (!Array.isArray(saved)) saved = [];
  for (const s of saved) {
    if (!s || !s.id || !s.url) continue;
    jobs.set(s.id, {
      ...s, status: ['running', 'queued'].includes(s.status) ? 'paused' : (s.status || 'paused'),
      speed: null, eta: null, listeners: [], handle: null,
    });
  }
  // Partials left by the CLI (or a previous run) show up as paused jobs
  // you can resume from the UI, instead of sitting invisible on disk.
  try {
    for (const f of fs.readdirSync(OUT_DIR).filter((x) => x.endsWith('.splitget.json'))) {
      const file = f.slice(0, -'.splitget.json'.length);
      if ([...jobs.values()].some((j) => j.file === file)) continue;
      let state = null;
      try { state = JSON.parse(fs.readFileSync(path.join(OUT_DIR, f), 'utf8')); } catch { continue; }
      if (!state || !state.url || !Array.isArray(state.segments)) continue;
      const have = state.segments.reduce((a, s) => a + (s.have || 0), 0);
      const id = randomUUID();
      jobs.set(id, {
        id, url: state.url, title: file, status: 'paused',
        percent: state.size ? (have / state.size) * 100 : 0, speed: null,
        size: state.size ? fmtBytes(state.size) : null, eta: null, file, error: null,
        segments: state.segments.length, segmentsUsed: null, resumed: have > 0,
        skipped: false, checksum: null, maxRate: null, sha256: null,
        listeners: [], handle: null, createdAt: Date.now(),
      });
    }
  } catch { /* ignore scan errors */ }
}
loadJobs();

function emit(job, data) {
  for (const res of job.listeners) {
    try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch { /* listener gone */ }
  }
}
function pump() {
  while (queue.length && [...jobs.values()].filter((j) => j.status === 'running').length < MAX_PARALLEL) {
    const job = jobs.get(queue.shift());
    if (job && job.status === 'queued') start(job);
  }
}
function start(job) {
  job.status = 'running';
  job.startedAt = Date.now();
  emit(job, { type: 'status', status: 'running' });
  saveJobs();
  const dl = download(job.url, {
    outDir: OUT_DIR, segments: job.segments, sha256: job.sha256 || undefined,
    maxRate: job.maxRate || undefined,
    onProgress: (p) => {
      job.percent = p.percent; job.speed = fmtSpeed(p.speed);
      job.size = p.total ? fmtBytes(p.total) : null;
      job.eta = p.eta ? Math.ceil(p.eta) + 's' : null;
      emit(job, { type: 'progress', percent: job.percent, speed: job.speed, size: job.size, eta: job.eta });
    },
  });
  job.handle = dl;
  dl.promise.then((r) => {
    job.file = r.name; job.percent = 100; job.segmentsUsed = r.segments;
    job.resumed = r.resumed; job.skipped = !!r.skipped; job.checksum = r.checksum || null;
    finish(job, 'done');
  }).catch((e) => {
    if (e.aborted) return finish(job, 'paused');
    finish(job, 'error', e.message);
  });
}
function finish(job, status, error) {
  job.status = status;
  job.handle = null;
  if (error) job.error = error;
  job.finishedAt = Date.now();
  emit(job, { type: 'status', status, error: job.error, file: job.file, resumed: job.resumed, segmentsUsed: job.segmentsUsed, skipped: job.skipped, checksum: job.checksum });
  for (const res of job.listeners) { try { res.end(); } catch {} }
  job.listeners = [];
  saveJobs();
  pump();
}
function view(j) {
  return { id: j.id, url: j.url, title: j.title, status: j.status, percent: j.percent, speed: j.speed,
    size: j.size, eta: j.eta, file: j.file, error: j.error, segments: j.segments, segmentsUsed: j.segmentsUsed,
    resumed: j.resumed, skipped: j.skipped, checksum: j.checksum || null, maxRate: j.maxRate || null,
    createdAt: j.createdAt };
}
function readBody(req, cb) {
  let b = '';
  req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
  req.on('end', () => { try { cb(JSON.parse(b || '{}')); } catch { cb(null); } });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.png': 'image/png', '.css': 'text/css' };

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

  if (u.pathname === '/api/probe' && req.method === 'POST') {
    return readBody(req, async (body) => {
      if (!body || !body.url) return send(400, { error: 'url required' });
      try {
        validateUrl(body.url);
        const i = await probe(body.url);
        send(200, { info: { name: i.name, size: i.size, sizeHuman: i.size != null ? fmtBytes(i.size) : null, ranges: i.ranges, type: i.type, digest: i.digest || null, segments: planSegments(i.ranges && i.size ? i.size : 0, body.segments || 8).length } });
      } catch (e) { send(502, { error: e.message }); }
    });
  }
  if (u.pathname === '/api/download' && req.method === 'POST') {
    return readBody(req, (body) => {
      if (!body || !body.url) return send(400, { error: 'url required' });
      try { validateUrl(body.url); } catch (e) { return send(400, { error: e.message }); }
      if (body.sha256) {
        try { validateChecksum('sha256', body.sha256); } catch (e) { return send(400, { error: e.message }); }
      }
      let maxRate = DEFAULT_MAX_RATE;
      if (body.maxRate != null && body.maxRate !== '') {
        try { maxRate = parseRate(body.maxRate); } catch (e) { return send(400, { error: e.message }); }
      }
      const job = { id: randomUUID(), url: body.url, title: body.title || body.url,
        segments: Math.min(32, Math.max(1, Number(body.segments) || 8)), sha256: body.sha256 || null,
        maxRate, status: 'queued', percent: 0, speed: null, size: null, eta: null, file: null, error: null,
        listeners: [], createdAt: Date.now(), skipped: false, checksum: null };
      jobs.set(job.id, job);
      queue.push(job.id);
      saveJobs();
      pump();
      send(200, { job: view(job) });
    });
  }
  if (u.pathname === '/api/jobs' && req.method === 'GET') {
    return send(200, { jobs: [...jobs.values()].map(view).sort((a, b) => b.createdAt - a.createdAt), outDir: OUT_DIR, version: VERSION });
  }
  if (u.pathname === '/api/jobs/clear-finished' && req.method === 'POST') {
    let n = 0;
    for (const [id, j] of jobs) {
      if (j.status === 'done' || j.status === 'error') { jobs.delete(id); n++; }
    }
    saveJobs();
    return send(200, { removed: n });
  }
  let m = u.pathname.match(/^\/api\/jobs\/([\w-]+)\/events$/);
  if (m && req.method === 'GET') {
    const job = jobs.get(m[1]);
    if (!job) return send(404, { error: 'not found' });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify({ type: 'snapshot', job: view(job) })}\n\n`);
    if (['done', 'error', 'paused'].includes(job.status)) return res.end();
    job.listeners.push(res);
    req.on('close', () => { job.listeners = job.listeners.filter((r) => r !== res); });
    return;
  }
  m = u.pathname.match(/^\/api\/jobs\/([\w-]+)\/(pause|resume)$/);
  if (m && req.method === 'POST') {
    const job = jobs.get(m[1]);
    if (!job) return send(404, { error: 'not found' });
    if (m[2] === 'pause') {
      if (job.status === 'running' && job.handle) job.handle.abort();
      else if (job.status === 'queued') {
        job.status = 'paused';
        const qi = queue.indexOf(job.id);
        if (qi >= 0) queue.splice(qi, 1);
        saveJobs();
      } else return send(200, { job: view(job) });
      if (job.status !== 'paused') job.status = 'paused';
      saveJobs();
      return send(200, { job: view(job) });
    }
    // resume
    if (job.status === 'paused' || job.status === 'error') {
      job.status = 'queued'; job.error = null; job.percent = job.percent || 0;
      queue.push(job.id); saveJobs(); pump();
    }
    return send(200, { job: view(job) });
  }
  m = u.pathname.match(/^\/api\/jobs\/([\w-]+)$/);
  if (m && req.method === 'DELETE') {
    const job = jobs.get(m[1]);
    if (!job) return send(404, { error: 'not found' });
    return readBody(req, (body) => {
      if (job.status === 'running' && job.handle) job.handle.abort();
      const qi = queue.indexOf(job.id);
      if (qi >= 0) queue.splice(qi, 1);
      jobs.delete(job.id);
      if (body && body.deleteFile && job.file) {
        try { fs.unlinkSync(path.join(OUT_DIR, job.file)); } catch {}
        try { fs.unlinkSync(path.join(OUT_DIR, job.file + '.splitget.json')); } catch {}
      }
      for (const r of job.listeners) { try { r.end(); } catch {} }
      saveJobs();
      send(200, { ok: true });
    });
  }
  if (u.pathname === '/api/files' && req.method === 'GET') {
    let files = [];
    try {
      files = fs.readdirSync(OUT_DIR).filter((f) => !f.startsWith('.') && !f.endsWith('.splitget.json')).map((f) => {
        try {
          const st = fs.statSync(path.join(OUT_DIR, f));
          return { name: f, size: st.size, mtime: st.mtimeMs, partial: fs.existsSync(path.join(OUT_DIR, f + '.splitget.json')) };
        } catch { return null; }
      }).filter(Boolean).sort((a, b) => b.mtime - a.mtime);
    } catch { files = []; }
    return send(200, { files });
  }
  if (u.pathname.startsWith('/files/') && req.method === 'GET') {
    const name = path.basename(decodeURIComponent(u.pathname.slice(7)));
    const fp = path.join(OUT_DIR, name);
    if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) return send(404, { error: 'not found' });
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, 'content-length': fs.statSync(fp).size });
    return fs.createReadStream(fp).pipe(res);
  }
  let p = u.pathname === '/' ? '/index.html' : u.pathname;
  const fp = path.resolve(PUBLIC_DIR, '.' + path.normalize(p).replace(/^(\.\.[\/\\])+/, ''));
  if ((fp === PUBLIC_DIR || fp.startsWith(PUBLIC_DIR + path.sep)) && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
    res.writeHead(200, { 'content-type': MIME[path.extname(fp)] || 'application/octet-stream' });
    return fs.createReadStream(fp).pipe(res);
  }
  send(404, { error: 'not found' });
});

function shutdown(signal) {
  for (const job of jobs.values()) {
    if (job.status === 'running' && job.handle) {
      try { job.handle.abort(); } catch {}
      job.status = 'paused';
    }
  }
  saveJobs();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(PORT, '127.0.0.1', () => console.log(`splitget ${VERSION} UI: http://127.0.0.1:${PORT}\ndownloads -> ${OUT_DIR}`));

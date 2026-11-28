'use strict';
// splitget server: local download-manager web UI. Zero dependencies.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { probe, download, fmtSpeed } = require('./lib');

const PORT = Number(process.env.PORT || 8741);
const OUT_DIR = process.env.SPLITGET_OUT || path.join(process.env.HOME || '/tmp', 'splitget-downloads');
const MAX_PARALLEL = Math.max(1, Number(process.env.SPLITGET_PARALLEL || 3));
fs.mkdirSync(OUT_DIR, { recursive: true });

const jobs = new Map();
const queue = [];

function emit(job, data) {
  for (const res of job.listeners) res.write(`data: ${JSON.stringify(data)}\n\n`);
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
  const dl = download(job.url, {
    outDir: OUT_DIR, segments: job.segments, sha256: job.sha256 || undefined,
    onProgress: (p) => {
      job.percent = p.percent; job.speed = fmtSpeed(p.speed);
      job.size = p.total ? (p.total / 1048576).toFixed(1) + ' MB' : null;
      job.eta = p.eta ? Math.ceil(p.eta) + 's' : null;
      emit(job, { type: 'progress', percent: job.percent, speed: job.speed, size: job.size, eta: job.eta });
    },
  });
  job.handle = dl;
  dl.promise.then((r) => { job.file = r.name; job.percent = 100; job.segmentsUsed = r.segments; job.resumed = r.resumed; finish(job, 'done'); })
    .catch((e) => {
      if (e.aborted) return finish(job, 'paused');
      finish(job, 'error', e.message);
    });
}
function finish(job, status, error) {
  job.status = status;
  if (error) job.error = error;
  job.finishedAt = Date.now();
  emit(job, { type: 'status', status, error: job.error, file: job.file, resumed: job.resumed, segmentsUsed: job.segmentsUsed });
  for (const res of job.listeners) res.end();
  job.listeners = [];
  pump();
}
function view(j) {
  return { id: j.id, url: j.url, title: j.title, status: j.status, percent: j.percent, speed: j.speed,
    size: j.size, eta: j.eta, file: j.file, error: j.error, segments: j.segments, segmentsUsed: j.segmentsUsed,
    resumed: j.resumed, createdAt: j.createdAt };
}
function readBody(req, cb) {
  let b = '';
  req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
  req.on('end', () => { try { cb(JSON.parse(b || '{}')); } catch { cb(null); } });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.png': 'image/png', '.css': 'text/css' };

http.createServer((req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

  if (u.pathname === '/api/probe' && req.method === 'POST') {
    return readBody(req, async (body) => {
      if (!body || !body.url) return send(400, { error: 'url required' });
      try {
        const i = await probe(body.url);
        const { planSegments } = require('./lib');
        send(200, { info: { name: i.name, size: i.size, ranges: i.ranges, type: i.type, segments: planSegments(i.ranges && i.size ? i.size : 0, body.segments || 8).length } });
      } catch (e) { send(200, { error: e.message }); }
    });
  }
  if (u.pathname === '/api/download' && req.method === 'POST') {
    return readBody(req, (body) => {
      if (!body || !body.url) return send(400, { error: 'url required' });
      const job = { id: randomUUID(), url: body.url, title: body.title || body.url,
        segments: Math.min(32, Math.max(1, Number(body.segments) || 8)), sha256: body.sha256 || null,
        status: 'queued', percent: 0, speed: null, size: null, eta: null, file: null, error: null,
        listeners: [], createdAt: Date.now() };
      jobs.set(job.id, job);
      queue.push(job.id);
      pump();
      send(200, { job: view(job) });
    });
  }
  if (u.pathname === '/api/jobs' && req.method === 'GET') {
    return send(200, { jobs: [...jobs.values()].map(view).sort((a, b) => b.createdAt - a.createdAt), outDir: OUT_DIR });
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
      else if (job.status === 'queued') { job.status = 'paused'; }
      else return send(200, { job: view(job) });
      if (job.status !== 'paused') job.status = 'paused';
      return send(200, { job: view(job) });
    }
    // resume
    if (job.status === 'paused' || job.status === 'error') { job.status = 'queued'; job.error = null; queue.push(job.id); pump(); }
    return send(200, { job: view(job) });
  }
  if (u.pathname === '/api/files' && req.method === 'GET') {
    const files = fs.readdirSync(OUT_DIR).filter((f) => !f.startsWith('.') && !f.endsWith('.splitget.json')).map((f) => {
      const st = fs.statSync(path.join(OUT_DIR, f));
      return { name: f, size: st.size, mtime: st.mtimeMs, partial: fs.existsSync(path.join(OUT_DIR, f + '.splitget.json')) };
    }).sort((a, b) => b.mtime - a.mtime);
    return send(200, { files });
  }
  if (u.pathname.startsWith('/files/') && req.method === 'GET') {
    const name = path.basename(decodeURIComponent(u.pathname.slice(7)));
    const fp = path.join(OUT_DIR, name);
    if (!fs.existsSync(fp)) return send(404, { error: 'not found' });
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, 'content-length': fs.statSync(fp).size });
    return fs.createReadStream(fp).pipe(res);
  }
  let p = u.pathname === '/' ? '/index.html' : u.pathname;
  const fp = path.join(__dirname, 'public', path.normalize(p).replace(/^(\.\.[\/\\])+/, ''));
  if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
    res.writeHead(200, { 'content-type': MIME[path.extname(fp)] || 'application/octet-stream' });
    return fs.createReadStream(fp).pipe(res);
  }
  send(404, { error: 'not found' });
}).listen(PORT, '127.0.0.1', () => console.log(`splitget UI: http://127.0.0.1:${PORT}\ndownloads -> ${OUT_DIR}`));

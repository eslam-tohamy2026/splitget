'use strict';
// splitget core: segmented multi-connection HTTP downloads. Zero dependencies.
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const DEFAULT_SEGMENTS = 8;
const MAX_SEGMENTS = 32;
const MIN_SEGMENT_SIZE = 256 * 1024; // don't fragment tiny files
const RETRIES = 4;

function request(url, options = {}, redirects = 5) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.request(url, { method: options.method || 'GET', headers: options.headers || {}, timeout: options.timeout || 30000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return resolve(request(next, options, redirects - 1));
      }
      resolve({ res, finalUrl: url });
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end();
  });
}

async function probe(url) {
  const { res, finalUrl } = await request(url, { method: 'HEAD' });
  res.resume();
  if (res.statusCode >= 400) {
    // some servers reject HEAD; fall back to a 1-byte GET
    const g = await request(url, { headers: { Range: 'bytes=0-0' } });
    g.res.resume();
    return describe(url, g.finalUrl, g.res);
  }
  return describe(url, finalUrl, res);
}

function describe(originalUrl, finalUrl, res) {
  const size = res.headers['content-range']
    ? Number(res.headers['content-range'].split('/')[1])
    : Number(res.headers['content-length']) || null;
  const ranges = res.headers['accept-ranges'] === 'bytes' || !!res.headers['content-range'];
  let name = null;
  const cd = res.headers['content-disposition'];
  if (cd) {
    const m = cd.match(/filename\*=UTF-8''([^;]+)/) || cd.match(/filename="?([^";]+)"?/);
    if (m) name = decodeURIComponent(m[1]);
  }
  if (!name) name = path.basename(new URL(finalUrl).pathname) || 'download';
  return {
    url: originalUrl, finalUrl, name, size,
    ranges, status: res.statusCode,
    etag: res.headers.etag || null,
    type: res.headers['content-type'] || null,
    digest: res.headers.digest || res.headers['content-md5'] || null,
  };
}

// Split a size into n roughly equal [start, end] ranges (inclusive).
function planSegments(size, wanted) {
  if (!size || size < MIN_SEGMENT_SIZE * 2) return [{ start: 0, end: size ? size - 1 : null }];
  const n = Math.max(1, Math.min(wanted || DEFAULT_SEGMENTS, MAX_SEGMENTS, Math.floor(size / MIN_SEGMENT_SIZE) || 1));
  const seg = Math.ceil(size / n);
  const out = [];
  for (let i = 0; i < n; i++) {
    const start = i * seg;
    const end = Math.min(size - 1, start + seg - 1);
    if (start <= end) out.push({ start, end });
  }
  return out;
}

function statePath(outFile) { return outFile + '.splitget.json'; }

function loadState(outFile) {
  try { return JSON.parse(fs.readFileSync(statePath(outFile), 'utf8')); } catch { return null; }
}

function saveState(outFile, state) {
  fs.writeFileSync(statePath(outFile), JSON.stringify(state));
}

async function downloadSegment(finalUrl, seg, fd, onBytes, signal) {
  let attempt = 0, done = seg.have || 0;
  const total = seg.end == null ? null : seg.end - seg.start + 1;
  while (true) {
    attempt++;
    try {
      const from = seg.start + done;
      if (total != null && from > seg.end) return done;
      const headers = {};
      if (seg.end != null) headers.Range = `bytes=${from}-${seg.end}`;
      const { res } = await request(finalUrl, { headers, timeout: 60000 });
      if (res.statusCode >= 400) throw new Error(`HTTP ${res.statusCode}`);
      await new Promise((resolve, reject) => {
        if (signal) signal.addEventListener('abort', () => { res.destroy(); reject(new Error('aborted')); }, { once: true });
        res.on('data', (chunk) => {
          fs.writeSync(fd, chunk, 0, chunk.length, seg.start + done);
          done += chunk.length;
          onBytes(chunk.length);
        });
        res.on('end', resolve);
        res.on('error', reject);
      });
      return done;
    } catch (e) {
      if (e.message === 'aborted') { const err = new Error('aborted'); err.aborted = true; err.have = done; throw err; }
      if (attempt > RETRIES) { const err = new Error(`segment ${seg.start} failed after ${RETRIES} tries: ${e.message}`); err.have = done; throw err; }
      await new Promise((r) => setTimeout(r, 500 * Math.pow(2, attempt)));
    }
  }
}

// Download a URL to outDir with segmented parallel connections, resume and retries.
// Returns synchronously: { promise, abort }. onProgress({bytes, total, speed, percent}) fires ~4x/sec.
function download(url, opts = {}) {
  const controller = opts.signal ? null : new AbortController();
  const signal = opts.signal || (controller && controller.signal);

  const promise = (async () => {
    const outDir = opts.outDir || process.cwd();
    fs.mkdirSync(outDir, { recursive: true });
    const info = await probe(url);
    const outFile = path.join(outDir, opts.name || info.name);
    const canSegment = info.ranges && info.size;

    let segments = planSegments(canSegment ? info.size : 0, opts.segments);
    let state = loadState(outFile);
    let resumed = false;
    if (state && state.url === info.finalUrl && state.etag === info.etag && state.size === info.size && Array.isArray(state.segments)) {
      segments = state.segments;
      resumed = segments.some((s) => s.have > 0);
    }

    const fd = fs.openSync(outFile, fs.existsSync(outFile) ? 'r+' : 'w+');
    if (info.size && !resumed) fs.ftruncateSync(fd, info.size);

    const total = info.size;
    let bytes = segments.reduce((a, s) => a + (s.have || 0), 0);
    const started = Date.now();
    const baseBytes = bytes;
    let lastEmit = 0;
    const emit = (force) => {
      const now = Date.now();
      if (!force && now - lastEmit < 250) return;
      lastEmit = now;
      const secs = (now - started) / 1000;
      const speed = secs > 0 ? (bytes - baseBytes) / secs : 0;
      opts.onProgress && opts.onProgress({
        bytes, total, speed,
        percent: total ? (bytes / total) * 100 : null,
        eta: total && speed > 0 ? (total - bytes) / speed : null,
      });
    };

    let lastPersist = 0;
    const persist = () => { lastPersist = Date.now(); saveState(outFile, { url: info.finalUrl, etag: info.etag, size: info.size, segments }); };
    const onBytes = (seg) => (n) => {
      seg.have = (seg.have || 0) + n; bytes += n; emit(false);
      if (Date.now() - lastPersist > 1000) persist();
    };

    if (!canSegment) {
      fs.ftruncateSync(fd, 0);
      const { res } = await request(info.finalUrl, { timeout: 60000 });
      if (res.statusCode >= 400) throw new Error(`HTTP ${res.statusCode}`);
      await new Promise((resolve, reject) => {
        if (signal) signal.addEventListener('abort', () => { res.destroy(); reject(Object.assign(new Error('aborted'), { aborted: true })); }, { once: true });
        res.on('data', (c) => { fs.writeSync(fd, c, 0, c.length); bytes += c.length; emit(false); });
        res.on('end', resolve);
        res.on('error', reject);
      });
    } else {
      const pending = segments.filter((s) => s.end == null || s.start + (s.have || 0) <= s.end);
      const errors = [];
      await Promise.all(pending.map((seg) =>
        downloadSegment(info.finalUrl, seg, fd, onBytes(seg), signal).catch((e) => {
          if (e.aborted) { persist(); throw e; }
          seg.have = e.have || seg.have || 0;
          persist();
          errors.push(e);
        })
      ));
      if (errors.length) throw errors[0];
    }
    emit(true);
    fs.fsyncSync(fd);
    fs.closeSync(fd);

    const got = fs.statSync(outFile).size;
    if (total != null && got !== total) throw new Error(`size mismatch: expected ${total}, got ${got}`);
    let checksum = null;
    if (opts.sha256) {
      const h = crypto.createHash('sha256');
      h.update(fs.readFileSync(outFile));
      const hex = h.digest('hex');
      checksum = { algo: 'sha256', expected: opts.sha256, actual: hex, ok: hex === opts.sha256.toLowerCase() };
      if (!checksum.ok) throw new Error(`sha256 mismatch: expected ${opts.sha256}, got ${hex}`);
    }
    try { fs.unlinkSync(statePath(outFile)); } catch {}
    return { file: outFile, name: path.basename(outFile), bytes: got, resumed, segments: segments.length, checksum };
  })();

  return { promise, abort: () => controller && controller.abort() };
}

function fmtSpeed(bps) {
  if (bps == null) return '';
  const u = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let i = 0;
  while (bps >= 1024 && i < u.length - 1) { bps /= 1024; i++; }
  return `${bps.toFixed(i ? 1 : 0)} ${u[i]}`;
}

module.exports = { probe, planSegments, download, fmtSpeed, DEFAULT_SEGMENTS, MAX_SEGMENTS };

'use strict';
// splitget core: segmented multi-connection HTTP downloads. Zero dependencies.
// Version 2: filename sanitising, strict Range validation, atomic resume state,
// streaming checksums (user-supplied or server Digest), speed limiting,
// verified skip of finished files, conflict-safe renaming, probe retries.
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

let VERSION = '2.0.0';
try { VERSION = require('./package.json').version || VERSION; } catch { /* standalone use */ }

const DEFAULT_SEGMENTS = 8;
const MAX_SEGMENTS = 32;
const MIN_SEGMENT_SIZE = 256 * 1024; // don't fragment tiny files
const RETRIES = 4;
const HASH_ALGOS = { md5: 32, sha1: 40, sha256: 64, sha512: 128 };
const WINDOWS_RESERVED = new Set(['CON', 'PRN', 'AUX', 'NUL', 'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9', 'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Only http(s) downloads are supported. Anything else (ftp:, file:, data: ...)
// is rejected with a plain message instead of failing deep inside Node's
// HTTP stack.
function validateUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error(`invalid URL: ${raw}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`unsupported URL scheme "${u.protocol}" (only http: and https:)`);
  }
  if (!u.hostname) throw new Error(`invalid URL (no host): ${raw}`);
  return u.toString();
}

// Strip anything that could make a server-chosen filename escape the output
// directory: path separators, parent references, control characters, Windows
// reserved names. A Content-Disposition filename of "../../pwned.txt" must
// land inside the download folder, never above it.
function sanitizeFilename(name) {
  let n = String(name || '').replace(/\\/g, '/');
  n = n.split('/').pop() || '';
  n = n.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '').trim();
  n = n.replace(/^\.+/, '').trim();
  if (!n) return 'download';
  const base = n.split('.').shift().toUpperCase();
  if (WINDOWS_RESERVED.has(base)) n = '_' + n;
  if (n.length > 200) {
    const ext = path.extname(n);
    n = n.slice(0, 200 - ext.length) + ext;
  }
  return n;
}

function validateChecksum(algo, hex) {
  const a = String(algo || '').toLowerCase();
  if (!HASH_ALGOS[a]) throw new Error(`unsupported checksum algorithm "${algo}" (use md5, sha1, sha256 or sha512)`);
  const h = String(hex || '').toLowerCase();
  if (!/^[0-9a-f]+$/.test(h) || h.length !== HASH_ALGOS[a]) {
    throw new Error(`invalid ${a} checksum: expected ${HASH_ALGOS[a]} hex characters`);
  }
  return { algo: a, hex: h };
}

// "500K", "2M", "1.5 MB/s", "1048576" -> bytes per second.
function parseRate(input) {
  if (input == null || input === '') return null;
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input <= 0) throw new Error(`invalid rate limit: ${input}`);
    return Math.floor(input);
  }
  const m = String(input).trim().match(/^([\d.]+)\s*([kmgt]?i?b?)?(\/s)?$/i);
  if (!m) throw new Error(`invalid rate limit: ${input} (try 500K, 2M or 1048576)`);
  const mult = { '': 1, k: 1024, kb: 1024, m: 1024 ** 2, mb: 1024 ** 2, g: 1024 ** 3, gb: 1024 ** 3, t: 1024 ** 4, tb: 1024 ** 4 };
  const unit = (m[2] || '').toLowerCase();
  const rate = Math.floor(Number(m[1]) * (mult[unit] == null ? 1 : mult[unit]));
  if (!rate || rate <= 0) throw new Error(`invalid rate limit: ${input}`);
  return rate;
}

// Token-bucket limiter shared by all segments of one download.
function createLimiter(bytesPerSec) {
  if (!bytesPerSec || bytesPerSec <= 0) return null;
  const rate = bytesPerSec;
  let available = rate; // start with a one-second burst
  let updated = Date.now();
  let tail = Promise.resolve();
  function take(n) {
    const run = tail.then(async () => {
      const now = Date.now();
      available = Math.min(rate, available + ((now - updated) * rate) / 1000);
      updated = now;
      if (available >= n) { available -= n; return; }
      const wait = ((n - available) * 1000) / rate;
      available = 0;
      updated = Date.now() + wait;
      await sleep(wait);
      updated = Date.now();
    });
    tail = run.catch(() => {});
    return run;
  }
  return { take };
}

function userAgent(custom) {
  return custom || `splitget/${VERSION} (Node.js)`;
}

function request(url, options = {}, redirects = 5) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http;
    const headers = { ...(options.headers || {}) };
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')) {
      headers['User-Agent'] = userAgent(options.userAgent);
    }
    const req = mod.request(url, { method: options.method || 'GET', headers, timeout: options.timeout || 30000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        // Never leak credentials to another host via a redirect.
        const nextHeaders = { ...headers };
        if (new URL(next).host !== new URL(url).host) {
          for (const k of Object.keys(nextHeaders)) {
            if (['authorization', 'cookie'].includes(k.toLowerCase())) delete nextHeaders[k];
          }
        }
        return resolve(request(next, { ...options, headers: nextHeaders }, redirects - 1));
      }
      resolve({ res, finalUrl: url });
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end();
  });
}

function httpError(status, url) {
  const err = new Error(`HTTP ${status} from ${url}`);
  err.status = status;
  return err;
}

function retryableProbeError(e) {
  if (e.status) return e.status >= 500 || e.status === 429;
  return ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN'].includes(e.code) ||
    /timed out|socket disconnected|tunnel/i.test(e.message || '');
}

async function probe(url, opts = {}) {
  validateUrl(url);
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const { res, finalUrl } = await request(url, { method: 'HEAD', headers: opts.headers, userAgent: opts.userAgent });
      res.resume();
      if (res.statusCode >= 400) {
        // Some servers reject HEAD; fall back to a 1-byte GET.
        const g = await request(url, { headers: { ...(opts.headers || {}), Range: 'bytes=0-0' }, userAgent: opts.userAgent });
        g.res.resume();
        if (g.res.statusCode >= 400) throw httpError(g.res.statusCode, g.finalUrl);
        return describe(url, g.finalUrl, g.res);
      }
      return describe(url, finalUrl, res);
    } catch (e) {
      lastErr = e;
      if (attempt < 3 && retryableProbeError(e)) { await sleep(500 * Math.pow(2, attempt - 1)); continue; }
      throw e;
    }
  }
  throw lastErr;
}

function parseDigestHeader(value) {
  // Digest: sha-256=<base64>, sha-512=<base64>  (RFC 3230 / RFC 9530)
  if (!value) return null;
  for (const part of String(value).split(',')) {
    const m = part.trim().match(/^(sha-256|sha-512|sha-1|md5)=([A-Za-z0-9+/=]+)$/i);
    if (!m) continue;
    const algo = m[1].toLowerCase().replace('sha-256', 'sha256').replace('sha-512', 'sha512').replace('sha-1', 'sha1');
    try {
      const hex = Buffer.from(m[2], 'base64').toString('hex');
      if (hex.length === HASH_ALGOS[algo]) return { algo, hex, source: 'server' };
    } catch { /* ignore malformed digest */ }
  }
  return null;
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
    if (m) { try { name = decodeURIComponent(m[1]); } catch { name = m[1]; } }
  }
  if (!name) name = path.basename(new URL(finalUrl).pathname) || 'download';
  let digest = parseDigestHeader(res.headers.digest);
  if (!digest && res.headers['content-md5']) {
    try {
      const hex = Buffer.from(res.headers['content-md5'], 'base64').toString('hex');
      if (hex.length === 32) digest = { algo: 'md5', hex, source: 'server' };
    } catch { /* ignore */ }
  }
  return {
    url: originalUrl, finalUrl, name: sanitizeFilename(name), size,
    ranges, status: res.statusCode,
    etag: res.headers.etag || null,
    lastModified: res.headers['last-modified'] || null,
    type: res.headers['content-type'] || null,
    digest,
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

// Atomic write (tmp + rename): a crash mid-write can no longer leave a
// half-written state file behind.
function saveState(outFile, state) {
  const tmp = statePath(outFile) + `.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, statePath(outFile));
}

// A saved state is only trusted if it describes exactly this file: same URL,
// size, ETag/Last-Modified, and segments that tile the file contiguously with
// no segment claiming more bytes than it owns. Anything else is discarded
// and the download starts over (the partial file is kept, not deleted).
function validateState(state, info) {
  if (!state || typeof state !== 'object') return { ok: false, reason: 'no state file' };
  if (!Array.isArray(state.segments) || !state.segments.length) return { ok: false, reason: 'state has no segments' };
  if (state.url !== info.finalUrl) return { ok: false, reason: 'URL changed since the partial download' };
  if (state.size !== info.size) return { ok: false, reason: 'file size changed on the server' };
  if (info.etag != null && state.etag !== info.etag) return { ok: false, reason: 'file changed on the server (ETag)' };
  if (info.etag == null && info.lastModified != null && state.lastModified !== info.lastModified) {
    return { ok: false, reason: 'file changed on the server (Last-Modified)' };
  }
  let expect = 0;
  for (const s of state.segments) {
    if (!Number.isInteger(s.start) || (s.end != null && !Number.isInteger(s.end))) return { ok: false, reason: 'corrupt segment range' };
    if (s.start !== expect) return { ok: false, reason: 'segments do not tile the file' };
    const len = s.end == null ? null : s.end - s.start + 1;
    const have = s.have || 0;
    if (!Number.isInteger(have) || have < 0 || (len != null && have > len)) return { ok: false, reason: 'segment progress out of range' };
    expect = s.end == null ? null : s.end + 1;
    if (expect == null) break;
  }
  if (info.size != null && expect !== info.size) return { ok: false, reason: 'segments do not cover the file' };
  return { ok: true };
}

async function downloadSegment(finalUrl, seg, fd, onBytes, signal, limiter, headers) {
  let attempt = 0, have = seg.have || 0;
  const total = seg.end == null ? null : seg.end - seg.start + 1;
  while (true) {
    attempt++;
    try {
      const from = seg.start + have;
      if (total != null && from > seg.end) return have;
      const reqHeaders = { ...(headers || {}) };
      if (seg.end != null) reqHeaders.Range = `bytes=${from}-${seg.end}`;
      const { res } = await request(finalUrl, { headers: reqHeaders, timeout: 60000 });
      if (seg.end != null && res.statusCode !== 206) {
        res.resume();
        throw new Error(`server ignored the Range request (HTTP ${res.statusCode}, expected 206)`);
      }
      if (res.statusCode >= 400) { res.resume(); throw httpError(res.statusCode, finalUrl); }
      let aborted = false;
      const onAbort = () => { aborted = true; res.destroy(); };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        for await (const chunk of res) {
          if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { aborted: true });
          if (limiter) await limiter.take(chunk.length);
          fs.writeSync(fd, chunk, 0, chunk.length, seg.start + have);
          have += chunk.length;
          onBytes(chunk.length);
        }
      } finally {
        if (signal) signal.removeEventListener('abort', onAbort);
      }
      if (aborted || (signal && signal.aborted)) throw Object.assign(new Error('aborted'), { aborted: true });
      if (total != null && have < total) throw new Error(`short read on segment ${seg.start}: got ${have} of ${total} bytes`);
      return have;
    } catch (e) {
      if (e.aborted || e.message === 'aborted' || (signal && signal.aborted)) {
        const err = new Error('aborted'); err.aborted = true; err.have = have; throw err;
      }
      if (attempt > RETRIES) { const err = new Error(`segment ${seg.start} failed after ${RETRIES} tries: ${e.message}`); err.have = have; throw err; }
      await sleep(500 * Math.pow(2, attempt));
    }
  }
}

// Stream a file through a hash instead of reading it whole into memory:
// the v1 code did readFileSync, which exhausts RAM on multi-gigabyte files.
function hashFile(file, algo) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash(algo);
    const stream = fs.createReadStream(file);
    stream.on('data', (c) => h.update(c));
    stream.on('end', () => resolve(h.digest('hex')));
    stream.on('error', reject);
  });
}

async function verifyChecksum(file, wanted) {
  const actual = await hashFile(file, wanted.algo);
  return { algo: wanted.algo, expected: wanted.hex, actual, ok: actual === wanted.hex, source: wanted.source || 'user' };
}

// Download a URL to outDir with segmented parallel connections, resume and retries.
// Returns synchronously: { promise, abort }. onProgress({name, bytes, total, speed, percent, eta}) fires ~4x/sec.
function download(url, opts = {}) {
  const controller = opts.signal ? null : new AbortController();
  const signal = opts.signal || (controller && controller.signal);

  const promise = (async () => {
    validateUrl(url);
    const outDir = opts.outDir || process.cwd();
    fs.mkdirSync(outDir, { recursive: true });
    const headers = opts.headers || {};
    const info = await probe(url, { headers, userAgent: opts.userAgent });
    // Credentials are scoped to the host the user gave. If the probe was
    // redirected to another host, the segment requests must not carry the
    // Authorization/Cookie headers there (curl and wget do the same).
    let fetchHeaders = headers;
    try {
      if (new URL(info.finalUrl).host !== new URL(url).host) {
        fetchHeaders = { ...headers };
        for (const k of Object.keys(fetchHeaders)) {
          if (['authorization', 'cookie'].includes(k.toLowerCase())) delete fetchHeaders[k];
        }
      }
    } catch { /* keep original headers */ }
    const wantedChecksum = opts.checksum
      ? (typeof opts.checksum === 'string'
        ? validateChecksum(...opts.checksum.split(':'))
        : validateChecksum(opts.checksum.algo, opts.checksum.hex))
      : opts.sha256
        ? validateChecksum('sha256', opts.sha256)
        : null;
    const limiter = createLimiter(opts.maxRate != null ? parseRate(opts.maxRate) : null);
    const name = sanitizeFilename(opts.name || info.name);
    let outFile = path.join(outDir, name);
    const canSegment = info.ranges && info.size;

    let segments = planSegments(canSegment ? info.size : 0, opts.segments);
    let state = loadState(outFile);
    let stateDiscarded = null;
    let resumed = false;
    if (state) {
      const check = validateState(state, info);
      if (check.ok) {
        segments = state.segments;
        resumed = segments.some((s) => (s.have || 0) > 0);
      } else {
        stateDiscarded = check.reason;
        state = null;
      }
    } else if (fs.existsSync(statePath(outFile))) {
      // A state file exists but cannot even be parsed: say so instead of
      // silently restarting from zero.
      stateDiscarded = 'saved progress is corrupt or unreadable, restarting';
    }

    // A finished file is not downloaded again. The check is the size the
    // server reports; a checksum (given by you, or sent by the server as a
    // Digest header) turns the skip into a verified one. --force re-downloads.
    if (!state && !opts.force && info.size != null && fs.existsSync(outFile)) {
      const existing = fs.statSync(outFile).size;
      if (existing === info.size) {
        const check = wantedChecksum || info.digest;
        let checksum = null;
        if (check) {
          checksum = await verifyChecksum(outFile, check);
          if (!checksum.ok) {
            // Same size, different bytes: fall through and re-download.
            stateDiscarded = 'existing file failed its checksum, re-downloading';
          } else {
            return { file: outFile, name: path.basename(outFile), bytes: existing, resumed: false, segments: segments.length, checksum, skipped: true, stateDiscarded };
          }
        } else {
          return { file: outFile, name: path.basename(outFile), bytes: existing, resumed: false, segments: segments.length, checksum: null, skipped: true, stateDiscarded };
        }
      } else if (!opts.force) {
        // Never silently overwrite an unrelated file of a different size.
        const ext = path.extname(name);
        const stem = path.basename(name, ext);
        let n = 1;
        while (fs.existsSync(outFile)) { outFile = path.join(outDir, `${stem} (${n})${ext}`); n++; }
        state = null;
      }
    }

    let fd = null;
    try {
      fd = fs.openSync(outFile, fs.existsSync(outFile) ? 'r+' : 'w+');
      if (resumed) {
        // The state file says bytes exist; make sure the partial file agrees.
        // If the file was deleted or shortened behind our back, start over
        // instead of trusting phantom progress.
        const claimed = segments.reduce((a, s) => a + (s.have || 0), 0);
        if (fs.fstatSync(fd).size < claimed) {
          stateDiscarded = 'partial file is smaller than the saved progress, restarting';
          segments = planSegments(canSegment ? info.size : 0, opts.segments);
          resumed = false;
        }
      }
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
          name: path.basename(outFile), bytes, total, speed,
          percent: total ? (bytes / total) * 100 : null,
          eta: total && speed > 0 ? (total - bytes) / speed : null,
        });
      };

      let lastPersist = 0;
      const persist = () => {
        lastPersist = Date.now();
        saveState(outFile, { version: 2, url: info.finalUrl, etag: info.etag, lastModified: info.lastModified, size: info.size, segments });
      };
      const onBytes = (seg) => (n) => {
        seg.have = (seg.have || 0) + n; bytes += n; emit(false);
        if (Date.now() - lastPersist > 500) persist();
      };

      if (!canSegment) {
        // No range support: the whole file restarts, but a dropped
        // connection now retries instead of failing the download outright.
        let attempt = 0;
        while (true) {
          attempt++;
          try {
            fs.ftruncateSync(fd, 0);
            bytes = 0;
            const { res } = await request(info.finalUrl, { headers: fetchHeaders, timeout: 60000 });
            if (res.statusCode >= 400) { res.resume(); throw httpError(res.statusCode, info.finalUrl); }
            let aborted = false;
            const onAbort = () => { aborted = true; res.destroy(); };
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            try {
              for await (const chunk of res) {
                if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { aborted: true });
                if (limiter) await limiter.take(chunk.length);
                fs.writeSync(fd, chunk, 0, chunk.length);
                bytes += chunk.length; emit(false);
              }
            } finally {
              if (signal) signal.removeEventListener('abort', onAbort);
            }
            if (aborted || (signal && signal.aborted)) throw Object.assign(new Error('aborted'), { aborted: true });
            break;
          } catch (e) {
            if (e.aborted || e.message === 'aborted' || (signal && signal.aborted)) {
              persist();
              throw Object.assign(new Error('aborted'), { aborted: true });
            }
            if (attempt > RETRIES) throw new Error(`download failed after ${RETRIES} tries: ${e.message}`);
            await sleep(500 * Math.pow(2, attempt));
          }
        }
      } else {
        const pending = segments.filter((s) => s.end == null || s.start + (s.have || 0) <= s.end);
        const errors = [];
        await Promise.all(pending.map((seg) =>
          downloadSegment(info.finalUrl, seg, fd, onBytes(seg), signal, limiter, fetchHeaders).catch((e) => {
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
      fd = null;

      const got = fs.statSync(outFile).size;
      if (total != null && got !== total) throw new Error(`size mismatch: expected ${total}, got ${got}`);
      let checksum = null;
      const check = wantedChecksum || info.digest;
      if (check) {
        checksum = await verifyChecksum(outFile, check);
        if (!checksum.ok) throw new Error(`${checksum.algo} mismatch: expected ${checksum.expected}, got ${checksum.actual}`);
      }
      try { fs.unlinkSync(statePath(outFile)); } catch {}
      return { file: outFile, name: path.basename(outFile), bytes: got, resumed, segments: segments.length, checksum, skipped: false, stateDiscarded };
    } finally {
      if (fd != null) { try { fs.closeSync(fd); } catch {} }
    }
  })();

  return { promise, abort: () => controller && controller.abort() };
}

function fmtBytes(n) {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

function fmtSpeed(bps) {
  if (bps == null) return '';
  return `${fmtBytes(bps)}/s`;
}

module.exports = {
  VERSION, probe, planSegments, download, fmtSpeed, fmtBytes,
  parseRate, sanitizeFilename, validateUrl, validateChecksum,
  hashFile, createLimiter, DEFAULT_SEGMENTS, MAX_SEGMENTS,
};

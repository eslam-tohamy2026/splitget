'use strict';
// splitget tests: unit + live round-trips against a local HTTP server.
// Covers segmentation, resume (incl. kill/abort), retries, checksums,
// filename safety, rate limiting, skip/rename and the CLI.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFile } = require('child_process');
const {
  probe, planSegments, download, fmtSpeed, fmtBytes, parseRate,
  sanitizeFilename, validateUrl, validateChecksum, hashFile, createLimiter,
} = require('./lib');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('planSegments splits evenly', () => {
  const s = planSegments(10 * 1024 * 1024, 8);
  assert.strictEqual(s.length, 8);
  assert.strictEqual(s[0].start, 0);
  assert.strictEqual(s[s.length - 1].end, 10 * 1024 * 1024 - 1);
  for (let i = 1; i < s.length; i++) assert.strictEqual(s[i].start, s[i - 1].end + 1);
});

test('planSegments small file single segment', () => {
  assert.strictEqual(planSegments(1000, 8).length, 1);
});

test('planSegments caps at MAX_SEGMENTS', () => {
  assert.ok(planSegments(1024 * 1024 * 1024, 100).length <= 32);
});

test('planSegments unknown size', () => {
  assert.deepStrictEqual(planSegments(0, 8), [{ start: 0, end: null }]);
});

test('fmtSpeed and fmtBytes', () => {
  assert.strictEqual(fmtSpeed(500), '500 B/s');
  assert.strictEqual(fmtSpeed(2048), '2.0 KB/s');
  assert.strictEqual(fmtSpeed(5242880), '5.0 MB/s');
  assert.strictEqual(fmtBytes(0), '0 B');
  assert.strictEqual(fmtBytes(1536), '1.5 KB');
  assert.strictEqual(fmtBytes(32026916), '30.5 MB');
});

test('sanitizeFilename blocks traversal and bad names', () => {
  assert.strictEqual(sanitizeFilename('../../pwned.txt'), 'pwned.txt');
  assert.strictEqual(sanitizeFilename('/abs/path/evil.sh'), 'evil.sh');
  assert.strictEqual(sanitizeFilename('..\\..\\win.txt'), 'win.txt');
  assert.strictEqual(sanitizeFilename('a<b>c:d"e|f?g*.txt'), 'abcdefg.txt');
  assert.strictEqual(sanitizeFilename('...'), 'download');
  assert.strictEqual(sanitizeFilename(''), 'download');
  assert.strictEqual(sanitizeFilename('CON.txt'), '_CON.txt');
  assert.strictEqual(sanitizeFilename('NUL'), '_NUL');
});

test('validateUrl rejects non-http schemes', () => {
  assert.throws(() => validateUrl('ftp://example.com/f.zip'), /only http/);
  assert.throws(() => validateUrl('file:///etc/passwd'), /only http/);
  assert.throws(() => validateUrl('not a url'), /invalid URL/);
  assert.strictEqual(validateUrl('https://example.com/f.zip'), 'https://example.com/f.zip');
});

test('parseRate understands suffixes and rejects junk', () => {
  assert.strictEqual(parseRate('500K'), 500 * 1024);
  assert.strictEqual(parseRate('2M'), 2 * 1024 * 1024);
  assert.strictEqual(parseRate('1.5 MB/s'), Math.floor(1.5 * 1024 * 1024));
  assert.strictEqual(parseRate(1024), 1024);
  assert.strictEqual(parseRate(''), null);
  assert.throws(() => parseRate('fast'), /invalid rate/);
  assert.throws(() => parseRate('0'), /invalid rate/);
  assert.throws(() => parseRate('-5K'), /invalid rate/);
});

test('validateChecksum rejects bad hex', () => {
  assert.throws(() => validateChecksum('sha256', 'not-hex'), /invalid sha256/);
  assert.throws(() => validateChecksum('sha256', 'ab'.repeat(31)), /invalid sha256/);
  assert.throws(() => validateChecksum('crc32', 'abcd'), /unsupported/);
  assert.deepStrictEqual(validateChecksum('SHA256', 'A'.repeat(64)), { algo: 'sha256', hex: 'a'.repeat(64) });
});

test('createLimiter actually throttles', async () => {
  const lim = createLimiter(1000); // 1 KB/s
  const t0 = Date.now();
  await lim.take(1500); // first 1000 free (burst), 500 more = ~0.5s
  const took = Date.now() - t0;
  assert.ok(took >= 350 && took < 2500, `limiter took ${took}ms, expected ~500ms`);
});

// live local server with range support
const PAYLOAD = crypto.randomBytes(3 * 1024 * 1024 + 12345);
const SHA = crypto.createHash('sha256').update(PAYLOAD).digest('hex');
const SHA1 = crypto.createHash('sha1').update(PAYLOAD).digest('hex');
const MD5 = crypto.createHash('md5').update(PAYLOAD).digest('hex');

const servers = [];
function serve(port, opts = {}) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (opts.handler) return opts.handler(req, res);
      if (opts.noRanges) {
        if (req.method === 'HEAD') { res.writeHead(200, { 'content-length': PAYLOAD.length }); return res.end(); }
        res.writeHead(200, { 'content-length': PAYLOAD.length });
        return res.end(PAYLOAD);
      }
      const m = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
      if (req.method === 'HEAD') {
        const headers = { 'content-length': PAYLOAD.length, 'accept-ranges': 'bytes', 'content-disposition': 'attachment; filename="blob.bin"', etag: '"v1"' };
        if (opts.digest) headers.digest = opts.digest;
        res.writeHead(200, headers);
        return res.end();
      }
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), PAYLOAD.length - 1) : PAYLOAD.length - 1;
        res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${PAYLOAD.length}`, 'content-length': end - start + 1, 'accept-ranges': 'bytes' });
        if (!opts.throttle) return res.end(PAYLOAD.subarray(start, end + 1));
        let pos = start;
        const tick = () => {
          if (pos > end) return res.end();
          const next = Math.min(pos + 64 * 1024, end + 1);
          res.write(PAYLOAD.subarray(pos, next));
          pos = next;
          setTimeout(tick, 30);
        };
        return tick();
      }
      res.writeHead(200, { 'content-length': PAYLOAD.length, 'accept-ranges': 'bytes' });
      res.end(PAYLOAD);
    });
    srv.listen(port, '127.0.0.1', () => resolve(srv));
    servers.push(srv);
  });
}

function shaOf(file, algo = 'sha256') {
  return crypto.createHash(algo).update(fs.readFileSync(file)).digest('hex');
}

(async () => {
  const out = process.env.SPLITGET_TEST_DIR || '/tmp/splitget-test';
  fs.rmSync(out, { recursive: true, force: true });

  let srv = await serve(18901);
  test('probe reads size, name, range support', async () => {
    const i = await probe('http://127.0.0.1:18901/file.bin');
    assert.strictEqual(i.size, PAYLOAD.length);
    assert.strictEqual(i.name, 'blob.bin');
    assert.strictEqual(i.ranges, true);
  });

  test('segmented download is byte-identical', async () => {
    const r = await download('http://127.0.0.1:18901/file.bin', { outDir: out, segments: 8 }).promise;
    assert.strictEqual(r.segments, 8);
    assert.strictEqual(shaOf(r.file), SHA);
    assert.ok(!fs.existsSync(r.file + '.splitget.json'), 'state file cleaned up');
  });

  test('sha256 verification passes and catches bad sums', async () => {
    const r = await download('http://127.0.0.1:18901/file.bin', { outDir: out, segments: 4, sha256: SHA }).promise;
    assert.strictEqual(r.checksum.ok, true);
    assert.strictEqual(r.checksum.source, 'user');
    await assert.rejects(
      download('http://127.0.0.1:18901/file.bin', { outDir: out, name: 'bad.bin', segments: 2, sha256: '0'.repeat(64) }).promise,
      /sha256 mismatch/
    );
  });

  test('sha1/md5 and generic checksum option work', async () => {
    const r1 = await download('http://127.0.0.1:18901/file.bin', { outDir: out, name: 's1.bin', checksum: { algo: 'sha1', hex: SHA1 } }).promise;
    assert.strictEqual(r1.checksum.ok, true);
    assert.strictEqual(r1.checksum.algo, 'sha1');
    const r2 = await download('http://127.0.0.1:18901/file.bin', { outDir: out, name: 'm1.bin', checksum: 'md5:' + MD5 }).promise;
    assert.strictEqual(r2.checksum.ok, true);
    await assert.rejects(
      download('http://127.0.0.1:18901/file.bin', { outDir: out, name: 'm2.bin', checksum: 'md5:' + '0'.repeat(32) }).promise,
      /md5 mismatch/
    );
  });

  test('hashFile streams instead of loading the file', async () => {
    const file = path.join(out, 'blob.bin');
    assert.strictEqual(await hashFile(file, 'sha256'), SHA);
  });

  test('resume finishes from partial state', async () => {
    const dir = path.join(out, 'resume');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'blob.bin');
    const segs = planSegments(PAYLOAD.length, 4);
    // fake: first segment fully downloaded
    fs.writeFileSync(file, PAYLOAD.subarray(0, segs[0].end + 1));
    segs[0].have = segs[0].end - segs[0].start + 1;
    fs.writeFileSync(file + '.splitget.json', JSON.stringify({ url: 'http://127.0.0.1:18901/file.bin', etag: '"v1"', size: PAYLOAD.length, segments: segs }));
    const r = await download('http://127.0.0.1:18901/file.bin', { outDir: dir, segments: 4 }).promise;
    assert.strictEqual(r.resumed, true);
    assert.strictEqual(shaOf(r.file), SHA);
  });

  test('corrupt state file is discarded, download still completes', async () => {
    const dir = path.join(out, 'badstate');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'blob.bin'), PAYLOAD.subarray(0, 1000));
    fs.writeFileSync(path.join(dir, 'blob.bin.splitget.json'), '{corrupt json');
    const r = await download('http://127.0.0.1:18901/file.bin', { outDir: dir, segments: 2 }).promise;
    assert.strictEqual(r.resumed, false);
    assert.ok(r.stateDiscarded, 'discard reason recorded');
    assert.strictEqual(shaOf(r.file), SHA);
  });

  test('tampered state (progress beyond segment) is discarded', async () => {
    const dir = path.join(out, 'tampered');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'blob.bin');
    const segs = planSegments(PAYLOAD.length, 4);
    segs[0].have = segs[0].end - segs[0].start + 999; // impossible
    fs.writeFileSync(file, PAYLOAD.subarray(0, 1000));
    fs.writeFileSync(file + '.splitget.json', JSON.stringify({ url: 'http://127.0.0.1:18901/file.bin', etag: '"v1"', size: PAYLOAD.length, segments: segs }));
    const r = await download('http://127.0.0.1:18901/file.bin', { outDir: dir, segments: 4 }).promise;
    assert.strictEqual(r.resumed, false);
    assert.strictEqual(shaOf(r.file), SHA);
  });

  test('resume restarts when the partial file was deleted', async () => {
    const dir = path.join(out, 'gone');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'blob.bin');
    const segs = planSegments(PAYLOAD.length, 4);
    segs[0].have = segs[0].end - segs[0].start + 1; // claims bytes that are not on disk
    fs.writeFileSync(file + '.splitget.json', JSON.stringify({ url: 'http://127.0.0.1:18901/file.bin', etag: '"v1"', size: PAYLOAD.length, segments: segs }));
    const r = await download('http://127.0.0.1:18901/file.bin', { outDir: dir, segments: 4 }).promise;
    assert.strictEqual(r.resumed, false);
    assert.strictEqual(shaOf(r.file), SHA);
  });

  test('finished file is skipped, --force re-downloads', async () => {
    const dir = path.join(out, 'skip');
    const r1 = await download('http://127.0.0.1:18901/file.bin', { outDir: dir, segments: 2 }).promise;
    assert.strictEqual(r1.skipped, false);
    const mtime = fs.statSync(r1.file).mtimeMs;
    await new Promise((r) => setTimeout(r, 10));
    const r2 = await download('http://127.0.0.1:18901/file.bin', { outDir: dir, segments: 2 }).promise;
    assert.strictEqual(r2.skipped, true);
    assert.strictEqual(r2.bytes, PAYLOAD.length);
    assert.strictEqual(fs.statSync(r2.file).mtimeMs, mtime, 'file untouched by the skip');
    const r3 = await download('http://127.0.0.1:18901/file.bin', { outDir: dir, segments: 2, force: true }).promise;
    assert.strictEqual(r3.skipped, false);
  });

  test('conflicting filename is renamed, never overwritten', async () => {
    const dir = path.join(out, 'conflict');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.alloc(123, 7)); // unrelated file, wrong size
    const r = await download('http://127.0.0.1:18901/file.bin', { outDir: dir, segments: 2 }).promise;
    assert.strictEqual(r.name, 'blob (1).bin');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'blob.bin')).length, 123, 'original file untouched');
    assert.strictEqual(shaOf(r.file), SHA);
  });

  test('traversal filename stays inside the output dir', async () => {
    const srvT = await serve(18904, {
      handler: (req, res) => {
        if (req.method === 'HEAD') { res.writeHead(200, { 'content-length': PAYLOAD.length, 'accept-ranges': 'bytes', 'content-disposition': 'attachment; filename="../../pwned.txt"', etag: '"v1"' }); return res.end(); }
        const m = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
        if (m) {
          const start = Number(m[1]), end = m[2] ? Number(m[2]) : PAYLOAD.length - 1;
          res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${PAYLOAD.length}`, 'content-length': end - start + 1 });
          return res.end(PAYLOAD.subarray(start, end + 1));
        }
        res.writeHead(200, { 'content-length': PAYLOAD.length });
        res.end(PAYLOAD);
      },
    });
    const dir = path.join(out, 'traversal');
    const r = await download('http://127.0.0.1:18904/x.bin', { outDir: dir, segments: 2 }).promise;
    assert.ok(r.file.startsWith(path.resolve(dir) + path.sep), 'file inside outDir: ' + r.file);
    assert.strictEqual(r.name, 'pwned.txt');
    assert.ok(!fs.existsSync(path.join(out, 'pwned.txt')), 'nothing escaped to the parent');
    srvT.close();
  });

  test('speed limit is honoured on a live download', async () => {
    const dir = path.join(out, 'limited');
    const t0 = Date.now();
    const r = await download('http://127.0.0.1:18901/file.bin', { outDir: dir, segments: 2, maxRate: 256 * 1024 }).promise;
    const took = Date.now() - t0;
    assert.strictEqual(shaOf(r.file), SHA);
    assert.ok(took >= 8000, `3 MB at 256 KB/s should take ~12s, took ${took}ms`);
  });
  test('server ignoring Range fails loudly (expects 206)', async () => {
    const srv2 = await serve(18905, {
      handler: (req, res) => {
        if (req.method === 'HEAD') { res.writeHead(200, { 'content-length': PAYLOAD.length, 'accept-ranges': 'bytes', etag: '"v1"' }); return res.end(); }
        res.writeHead(200, { 'content-length': PAYLOAD.length, 'accept-ranges': 'bytes' });
        res.end(PAYLOAD);
      },
    });
    await assert.rejects(
      download('http://127.0.0.1:18905/x.bin', { outDir: path.join(out, 'range200'), segments: 4 }).promise,
      /expected 206/
    );
    srv2.close();
  });

  test('server Digest header is verified automatically', async () => {
    const good = 'sha-256=' + Buffer.from(SHA, 'hex').toString('base64');
    const srv3 = await serve(18906, { digest: good });
    const r = await download('http://127.0.0.1:18906/file.bin', { outDir: path.join(out, 'digest-ok'), segments: 2 }).promise;
    assert.strictEqual(r.checksum.ok, true);
    assert.strictEqual(r.checksum.source, 'server');
    assert.strictEqual(r.checksum.algo, 'sha256');
    srv3.close();
    const bad = 'sha-256=' + Buffer.from('00'.repeat(32), 'hex').toString('base64');
    const srv4 = await serve(18907, { digest: bad });
    await assert.rejects(
      download('http://127.0.0.1:18907/file.bin', { outDir: path.join(out, 'digest-bad'), segments: 2 }).promise,
      /sha256 mismatch/
    );
    srv4.close();
  });

  test('probe retries a flaky server', async () => {
    let tries = 0;
    const srv5 = await serve(18908, {
      handler: (req, res) => {
        tries++;
        if (tries <= 2) { res.writeHead(503); return res.end(); }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-length': PAYLOAD.length, 'accept-ranges': 'bytes', etag: '"v1"' });
          return res.end();
        }
        res.writeHead(200, { 'content-length': PAYLOAD.length });
        res.end(PAYLOAD);
      },
    });
    const i = await probe('http://127.0.0.1:18908/file.bin');
    assert.strictEqual(tries, 3);
    assert.strictEqual(i.size, PAYLOAD.length);
    srv5.close();
  });

  test('probe rejects a 404 instead of downloading the error page', async () => {
    const srv6 = await serve(18909, {
      handler: (req, res) => { res.writeHead(404, { 'content-length': 18 }); res.end('not here, sorry!'); },
    });
    await assert.rejects(probe('http://127.0.0.1:18909/nope.bin'), /HTTP 404/);
    srv6.close();
  });

  test('Authorization header is stripped on a cross-host redirect', async () => {
    let sawAuth = false;
    const srvB = await serve(18921, {
      handler: (req, res) => {
        if (req.headers.authorization) sawAuth = true;
        if (req.method === 'HEAD') { res.writeHead(200, { 'content-length': PAYLOAD.length, 'accept-ranges': 'bytes', etag: '"v1"' }); return res.end(); }
        const m = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
        if (m) {
          const start = Number(m[1]), end = m[2] ? Number(m[2]) : PAYLOAD.length - 1;
          res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${PAYLOAD.length}`, 'content-length': end - start + 1 });
          return res.end(PAYLOAD.subarray(start, end + 1));
        }
        res.writeHead(200, { 'content-length': PAYLOAD.length });
        res.end(PAYLOAD);
      },
    });
    const srvA = await serve(18920, {
      handler: (req, res) => { res.writeHead(302, { location: 'http://127.0.0.1:18921/real.bin' }); res.end(); },
    });
    const r = await download('http://127.0.0.1:18920/file.bin', {
      outDir: path.join(out, 'redir'), segments: 2, headers: { Authorization: 'Bearer secret' },
    }).promise;
    assert.strictEqual(shaOf(r.file), SHA);
    assert.strictEqual(sawAuth, false, 'target server must not receive the Authorization header');
    srvA.close(); srvB.close();
  });

  test('single-stream fallback when no ranges', async () => {
    const srv2 = await serve(18902, { noRanges: true });
    const r = await download('http://127.0.0.1:18902/file.bin', { outDir: path.join(out, 'noranges') }).promise;
    assert.strictEqual(r.segments, 1);
    assert.strictEqual(shaOf(r.file), SHA);
    srv2.close();
  });

  test('single-stream download retries a dropped connection', async () => {
    let gets = 0;
    const srv7 = await serve(18910, {
      handler: (req, res) => {
        if (req.method === 'HEAD') { res.writeHead(200, { 'content-length': PAYLOAD.length }); return res.end(); }
        gets++;
        if (gets === 1) return res.destroy(); // hang up mid-download
        res.writeHead(200, { 'content-length': PAYLOAD.length });
        res.end(PAYLOAD);
      },
    });
    const r = await download('http://127.0.0.1:18910/file.bin', { outDir: path.join(out, 'retry1') }).promise;
    assert.strictEqual(gets, 2);
    assert.strictEqual(shaOf(r.file), SHA);
    srv7.close();
  });

  test('abort mid-download leaves resumable state, re-run finishes it', async () => {
    const srv3 = await serve(18903, { throttle: true });
    const dir = path.join(out, 'abort');
    const dl = download('http://127.0.0.1:18903/file.bin', { outDir: dir, segments: 8 });
    setTimeout(() => dl.abort(), 50);
    await assert.rejects(dl.promise, /aborted/);
    assert.ok(fs.existsSync(path.join(dir, 'blob.bin.splitget.json')), 'state file survives');
    const r = await download('http://127.0.0.1:18903/file.bin', { outDir: dir, segments: 8 }).promise;
    assert.strictEqual(r.resumed, true);
    assert.strictEqual(shaOf(r.file), SHA);
    srv3.close();
  });

  test('CLI: --version, bad checksum rejected, --input file works', async () => {
    const run = (args) => new Promise((resolve) => {
      execFile(process.execPath, args, { cwd: __dirname, timeout: 30000 }, (err, stdout, stderr) => {
        resolve({ code: err ? err.code : 0, stdout, stderr });
      });
    });
    const v = await run(['cli.js', '--version']);
    assert.strictEqual(v.code, 0);
    assert.match(v.stdout, /splitget 2\.0\.0/);
    const bad = await run(['cli.js', '--sha256', 'zz', 'http://127.0.0.1:18901/file.bin']);
    assert.notStrictEqual(bad.code, 0);
    assert.match(bad.stderr, /invalid sha256/);
    const noval = await run(['cli.js', '--limit-rate']);
    assert.notStrictEqual(noval.code, 0);
    assert.match(noval.stderr, /needs a value/);
    const srv8 = await serve(18911);
    const listFile = path.join(out, 'urls.txt');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(listFile, '# comment line\n\nhttp://127.0.0.1:18911/file.bin\n');
    const dl = await run(['cli.js', '--input', listFile, '--out', path.join(out, 'cli-in'), '--json']);
    assert.strictEqual(dl.code, 0, dl.stdout + dl.stderr);
    const summary = JSON.parse(dl.stdout.trim().split('\n').pop());
    assert.strictEqual(summary.ok, true);
    assert.strictEqual(shaOf(path.join(out, 'cli-in', 'blob.bin')), SHA);
    srv8.close();
  });

  let passed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('ok -', name); }
    catch (e) { console.log('FAIL -', name, '::', e.message); }
  }
  console.log(`\n${passed}/${tests.length} tests passed`);
  for (const s of servers) { try { s.close(); } catch {} }
  process.exit(passed === tests.length ? 0 : 1);
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });

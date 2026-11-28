'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { probe, planSegments, download, fmtSpeed } = require('./lib');

let n = 0;
const t = (name, fn) => Promise.resolve().then(fn).then(() => { n++; console.log('ok -', name); });

t('planSegments splits evenly', async () => {
  const s = planSegments(10 * 1024 * 1024, 8);
  assert.strictEqual(s.length, 8);
  assert.strictEqual(s[0].start, 0);
  assert.strictEqual(s[s.length - 1].end, 10 * 1024 * 1024 - 1);
  for (let i = 1; i < s.length; i++) assert.strictEqual(s[i].start, s[i - 1].end + 1);
});

t('planSegments small file single segment', async () => {
  assert.strictEqual(planSegments(1000, 8).length, 1);
});

t('planSegments caps at MAX_SEGMENTS', async () => {
  assert.ok(planSegments(1024 * 1024 * 1024, 100).length <= 32);
});

t('planSegments unknown size', async () => {
  assert.deepStrictEqual(planSegments(0, 8), [{ start: 0, end: null }]);
});

t('fmtSpeed', async () => {
  assert.strictEqual(fmtSpeed(500), '500 B/s');
  assert.strictEqual(fmtSpeed(2048), '2.0 KB/s');
  assert.strictEqual(fmtSpeed(5242880), '5.0 MB/s');
});

// live local server with range support
const PAYLOAD = crypto.randomBytes(3 * 1024 * 1024 + 12345);
const SHA = crypto.createHash('sha256').update(PAYLOAD).digest('hex');

function serve(port, opts = {}) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (opts.noRanges) {
        if (req.method === 'HEAD') { res.writeHead(200, { 'content-length': PAYLOAD.length }); return res.end(); }
        res.writeHead(200, { 'content-length': PAYLOAD.length });
        return res.end(PAYLOAD);
      }
      const m = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-length': PAYLOAD.length, 'accept-ranges': 'bytes', 'content-disposition': 'attachment; filename="blob.bin"', etag: '"v1"' });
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
  });
}

(async () => {
  const out = '/tmp/splitget-test';
  fs.rmSync(out, { recursive: true, force: true });

  let srv = await serve(18901);
  await t('probe reads size, name, range support', async () => {
    const i = await probe('http://127.0.0.1:18901/file.bin');
    assert.strictEqual(i.size, PAYLOAD.length);
    assert.strictEqual(i.name, 'blob.bin');
    assert.strictEqual(i.ranges, true);
  });

  await t('segmented download is byte-identical', async () => {
    const r = await download('http://127.0.0.1:18901/file.bin', { outDir: out, segments: 8 }).promise;
    assert.strictEqual(r.segments, 8);
    const got = crypto.createHash('sha256').update(fs.readFileSync(r.file)).digest('hex');
    assert.strictEqual(got, SHA);
    assert.ok(!fs.existsSync(r.file + '.splitget.json'), 'state file cleaned up');
  });

  await t('sha256 verification passes and catches bad sums', async () => {
    const r = await download('http://127.0.0.1:18901/file.bin', { outDir: out, segments: 4, sha256: SHA }).promise;
    assert.strictEqual(r.checksum.ok, true);
    await assert.rejects(
      download('http://127.0.0.1:18901/file.bin', { outDir: out, name: 'bad.bin', segments: 2, sha256: '0'.repeat(64) }).promise,
      /sha256 mismatch/
    );
  });

  await t('resume finishes from partial state', async () => {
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
    const got = crypto.createHash('sha256').update(fs.readFileSync(r.file)).digest('hex');
    assert.strictEqual(got, SHA);
  });
  srv.close();

  await t('single-stream fallback when no ranges', async () => {
    const srv2 = await serve(18902, { noRanges: true });
    const r = await download('http://127.0.0.1:18902/file.bin', { outDir: path.join(out, 'noranges') }).promise;
    assert.strictEqual(r.segments, 1);
    const got = crypto.createHash('sha256').update(fs.readFileSync(r.file)).digest('hex');
    assert.strictEqual(got, SHA);
    srv2.close();
  });

  await t('abort mid-download leaves resumable state', async () => {
    const srv3 = await serve(18903, { throttle: true });
    const dir = path.join(out, 'abort');
    const dl = download('http://127.0.0.1:18903/file.bin', { outDir: dir, segments: 8 });
    setTimeout(() => dl.abort(), 50);
    await assert.rejects(dl.promise, /aborted/);
    assert.ok(fs.existsSync(path.join(dir, 'blob.bin.splitget.json')), 'state file survives');
    srv3.close();
  });

  console.log(`\n${n}/11 tests passed`);
  process.exit(0);
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });

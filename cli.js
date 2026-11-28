#!/usr/bin/env node
'use strict';
// splitget CLI: IDM-style segmented downloads with resume, retries and integrity checks.
const fs = require('fs');
const path = require('path');
const { probe, planSegments, download, fmtSpeed, fmtBytes, parseRate, validateChecksum, VERSION } = require('./lib');

function usage(code) {
  console.log(`splitget ${VERSION} - download files like a download manager: segmented, resumable, verified

Usage:
  node cli.js <url...> [options]
  node cli.js --info <url>
  node cli.js --input urls.txt

Options:
  --segments <n>     Connections per file (1-32, default 8)
  --parallel <n>     Files at once (default 3)
  --out <dir>        Output directory (default: ./splitget-downloads)
  --name <file>      Save as (single URL only)
  --sha256 <hex>     Verify the file against this SHA-256 checksum
  --sha1 <hex>       Verify against a SHA-1 checksum
  --md5 <hex>        Verify against an MD5 checksum
  --checksum <a:h>   Verify against any checksum, e.g. sha512:ab12...
  --limit-rate <r>   Cap download speed, e.g. 500K, 2M (per file)
  --header <h>       Extra request header, e.g. "Authorization: Bearer x" (repeatable)
  --input <file>     Read URLs from a file, one per line ("#" comments allowed)
  --force            Re-download even if the finished file is already there
  --info             Probe a URL: size, range support, name
  --json             One JSON summary per finished file
  --quiet, -q        Only print errors and the final summary
  -v, --version      Print the version
  -h, --help         Show this help

Interrupted downloads resume automatically from the .splitget.json state file
next to the file. A finished file is not downloaded again (use --force to
re-download). A file that already exists under the same name but with a
different size is saved as "name (1).ext" instead of being overwritten.`);
  process.exit(code);
}

const argv = process.argv.slice(2);
if (argv.includes('-v') || argv.includes('--version')) { console.log(`splitget ${VERSION}`); process.exit(0); }
if (!argv.length || argv.includes('-h') || argv.includes('--help')) usage(argv.length ? 0 : 1);

const opts = { segments: 8, parallel: 3, out: path.join(process.cwd(), 'splitget-downloads'), json: false, info: false, quiet: false, force: false, headers: {} };
const urls = [];
const fail = (msg) => { console.error('splitget: ' + msg); process.exit(2); };
let i = 0;
const nextVal = (flag) => {
  const v = argv[++i];
  if (v == null || v.startsWith('--')) fail(`${flag} needs a value`);
  return v;
};

for (; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--segments') {
    opts.segments = Number(nextVal('--segments'));
    if (!Number.isInteger(opts.segments) || opts.segments < 1) fail('--segments needs a whole number of 1 or more');
    if (opts.segments > 32) { console.error('splitget: --segments capped at 32'); opts.segments = 32; }
  } else if (a === '--parallel') {
    opts.parallel = Number(nextVal('--parallel'));
    if (!Number.isInteger(opts.parallel) || opts.parallel < 1) fail('--parallel needs a whole number of 1 or more');
  } else if (a === '--out') opts.out = nextVal('--out');
  else if (a === '--name') opts.name = nextVal('--name');
  else if (a === '--sha256') opts.sha256 = nextVal('--sha256');
  else if (a === '--sha1') opts.checksum = validateChecksum('sha1', nextVal('--sha1'));
  else if (a === '--md5') opts.checksum = validateChecksum('md5', nextVal('--md5'));
  else if (a === '--checksum') {
    const v = nextVal('--checksum');
    const sep = v.indexOf(':');
    if (sep < 0) fail('--checksum needs the form algo:hex, e.g. sha256:ab12...');
    opts.checksum = validateChecksum(v.slice(0, sep), v.slice(sep + 1));
  } else if (a === '--limit-rate') {
    try { opts.maxRate = parseRate(nextVal('--limit-rate')); } catch (e) { fail(e.message); }
  } else if (a === '--header' || a === '-H') {
    const h = nextVal('--header');
    const sep = h.indexOf(':');
    if (sep < 1) fail(`--header needs the form "Name: value", got ${JSON.stringify(h)}`);
    opts.headers[h.slice(0, sep).trim()] = h.slice(sep + 1).trim();
  } else if (a === '--input' || a === '-i') {
    const file = nextVal('--input');
    if (!fs.existsSync(file)) fail(`input file not found: ${file}`);
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const u = line.trim();
      if (u && !u.startsWith('#')) urls.push(u);
    }
  } else if (a === '--info') opts.info = true;
  else if (a === '--json') opts.json = true;
  else if (a === '--quiet' || a === '-q') opts.quiet = true;
  else if (a === '--force') opts.force = true;
  else if (a.startsWith('--')) fail('unknown option: ' + a);
  else urls.push(a);
}
if (opts.sha256) {
  try { validateChecksum('sha256', opts.sha256); } catch (e) { fail(e.message); }
}
if (opts.name && urls.length !== 1) fail('--name only works with a single URL');
if (!urls.length) usage(1);

(async () => {
  if (opts.info) {
    const i = await probe(urls[0], { headers: opts.headers });
    console.log(JSON.stringify({
      name: i.name, size: i.size, sizeHuman: i.size != null ? fmtBytes(i.size) : null,
      ranges: i.ranges, type: i.type, etag: i.etag,
      digest: i.digest || null,
      segments: planSegments(i.ranges ? i.size : 0, opts.segments).length,
    }, null, 2));
    return;
  }
  const results = [];
  let idx = 0, active = 0;
  await new Promise((doneAll) => {
    const next = () => {
      while (active < opts.parallel && idx < urls.length) {
        const url = urls[idx++];
        active++;
        if (!opts.json && !opts.quiet) console.log('>> ' + url);
        download(url, {
          outDir: opts.out, sha256: opts.sha256, checksum: opts.checksum,
          headers: opts.headers, maxRate: opts.maxRate, force: opts.force,
          name: urls.length === 1 ? opts.name : undefined,
          segments: opts.segments,
          onProgress: (opts.json || opts.quiet) ? null : (p) => {
            const pct = p.percent != null ? p.percent.toFixed(1) + '%' : fmtBytes(p.bytes);
            process.stdout.write(`\r   ${p.name}  ${pct}  ${fmtSpeed(p.speed)}  ${p.eta ? 'ETA ' + Math.ceil(p.eta) + 's' : ''}      `);
          },
        }).promise.then((r) => {
          results.push({ url, ok: true, ...r, file: r.name });
          if (opts.json) console.log(JSON.stringify({ url, ok: true, file: r.name, bytes: r.bytes, segments: r.segments, resumed: r.resumed, skipped: !!r.skipped, checksum: r.checksum || null }));
          else if (!opts.quiet) console.log(`\rOK  ${r.name}  ${fmtBytes(r.bytes)}, ${r.segments} connections${r.resumed ? ', resumed' : ''}${r.skipped ? ', already downloaded' : ''}${r.checksum ? `, ${r.checksum.algo} verified` : ''}   `);
        }).catch((e) => {
          results.push({ url, ok: false, error: e.message });
          if (opts.json) console.log(JSON.stringify({ url, ok: false, error: e.message }));
          else console.log(`\rFAIL ${url}: ${e.message}`);
        }).finally(() => {
          active--;
          if (!active && idx >= urls.length) doneAll();
          else next();
        });
      }
    };
    next();
  });
  const failed = results.filter((r) => !r.ok).length;
  if (!opts.json && !opts.quiet) console.log(`\n${results.length - failed}/${results.length} downloaded -> ${opts.out}`);
  if (opts.quiet) console.log(`${results.length - failed}/${results.length} downloaded`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e.message); process.exit(1); });

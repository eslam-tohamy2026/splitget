#!/usr/bin/env node
'use strict';
// splitget CLI: IDM-style segmented downloads with resume, retries and integrity checks.
const { probe, planSegments, download, fmtSpeed } = require('./lib');

function usage(code) {
  console.log(`splitget - download files like a download manager: segmented, resumable, verified

Usage:
  node cli.js <url...> [options]
  node cli.js --info <url>

Options:
  --segments <n>     Connections per file (1-32, default 8)
  --parallel <n>     Files at once (default 3)
  --out <dir>        Output directory (default: ./splitget-downloads)
  --name <file>      Save as (single URL only)
  --sha256 <hex>     Verify the file against this checksum
  --info             Probe a URL: size, range support, name
  --json             One JSON summary per finished file
  -h, --help         Show this help

Interrupted downloads resume automatically from the .splitget.json state file next to the file.`);
  process.exit(code);
}

const argv = process.argv.slice(2);
if (!argv.length || argv.includes('-h') || argv.includes('--help')) usage(argv.length ? 0 : 1);

const opts = { segments: 8, parallel: 3, out: require('path').join(process.cwd(), 'splitget-downloads'), json: false, info: false };
const urls = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--segments') opts.segments = Number(argv[++i]) || 8;
  else if (a === '--parallel') opts.parallel = Math.max(1, Number(argv[++i]) || 1);
  else if (a === '--out') opts.out = argv[++i];
  else if (a === '--name') opts.name = argv[++i];
  else if (a === '--sha256') opts.sha256 = argv[++i];
  else if (a === '--info') opts.info = true;
  else if (a === '--json') opts.json = true;
  else if (a.startsWith('--')) { console.error('unknown option: ' + a); usage(1); }
  else urls.push(a);
}
if (!urls.length) usage(1);

(async () => {
  if (opts.info) {
    const i = await probe(urls[0]);
    console.log(JSON.stringify({ name: i.name, size: i.size, ranges: i.ranges, type: i.type, segments: planSegments(i.ranges ? i.size : 0, opts.segments).length }, null, 2));
    return;
  }
  const results = [];
  let idx = 0, active = 0;
  await new Promise((doneAll) => {
    const next = () => {
      while (active < opts.parallel && idx < urls.length) {
        const url = urls[idx++];
        active++;
        if (!opts.json) console.log('>> ' + url);
        download(url, {
          outDir: opts.out, sha256: opts.sha256,
          name: urls.length === 1 ? opts.name : undefined,
          segments: opts.segments,
          onProgress: opts.json ? null : (p) => {
            const pct = p.percent != null ? p.percent.toFixed(1) + '%' : (p.bytes / 1048576).toFixed(1) + 'MB';
            process.stdout.write(`\r   ${pct}  ${fmtSpeed(p.speed)}  ${p.eta ? 'ETA ' + Math.ceil(p.eta) + 's' : ''}      `);
          },
        }).promise.then((r) => {
          results.push({ url, ok: true, ...r, file: r.name });
          if (opts.json) console.log(JSON.stringify({ url, ok: true, file: r.name, bytes: r.bytes, segments: r.segments, resumed: r.resumed }));
          else console.log(`\rOK  ${r.name}  ${(r.bytes / 1048576).toFixed(1)} MB, ${r.segments} connections${r.resumed ? ', resumed' : ''}   `);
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
  if (!opts.json) console.log(`\n${results.length - failed}/${results.length} downloaded -> ${opts.out}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e.message); process.exit(1); });

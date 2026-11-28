# splitget

A download manager in the spirit of IDM: every file downloads over many connections at once, failed pieces retry themselves, interrupted downloads pick up where they stopped (even after a reboot), and every byte is verified before you see "done". Local web UI plus a scriptable CLI, zero dependencies, plain Node.js.

![splitget queue with live speeds](docs/screenshot.png)

## What you get

- **Segmented downloads** - up to 32 connections per file over HTTP Range requests. A 5 MB sample pulls at 47 MB/s on a decent link; big files saturate your pipe instead of one socket's share of it.
- **Pause and resume that actually works** - progress is written to disk every second. Close the app, kill it with `kill -9`, lose power: run it again and it continues from the last saved position, per segment.
- **Retries with backoff** - a dropped connection or a 503 costs you nothing; each segment retries up to 4 times before the job is marked failed.
- **Integrity checks** - final size is always compared to what the server promised, and you can pass `--sha256` for a cryptographic check. A mismatch fails the download instead of handing you a corrupt file.
- **Queue with parallelism** - up to 3 files at once by default, the rest wait in line.
- **Honest fallback** - when a server does not support ranges, splitget says so and downloads in a single stream instead of pretending.
- **Zero npm dependencies** - Node.js standard library only. No install step.

## Install and run

```bash
git clone https://github.com/eslam-tohamy2026/splitget.git
cd splitget
node server.js          # web UI at http://127.0.0.1:8741
```

Needs Node.js 18+. That is all.

Environment variables: `PORT` (8741), `SPLITGET_OUT` (`~/splitget-downloads`), `SPLITGET_PARALLEL` (3).

## CLI

```bash
node cli.js "https://example.com/bigfile.zip"
node cli.js --segments 16 --parallel 5 url1 url2 url3
node cli.js --sha256 d2d2...bf "https://example.com/release.tar.gz"
node cli.js --info "https://example.com/bigfile.zip"   # size, range support, segment plan
```

| Option | Meaning |
| --- | --- |
| `--segments <n>` | Connections per file, 1-32 (default 8) |
| `--parallel <n>` | Files at once (default 3) |
| `--out <dir>` | Output directory |
| `--name <file>` | Save as (single URL) |
| `--sha256 <hex>` | Verify against this checksum, fail on mismatch |
| `--info` | Probe a URL and print its download plan as JSON |
| `--json` | One JSON summary per finished file |

Interrupted? Just run the same command again. The `.splitget.json` state file next to the download tells it where every segment stopped.

## How it works

A `HEAD` (or one-byte `GET`) asks the server for the file's size, name and whether it accepts ranges. The file is preallocated, split into even ranges, and each range downloads on its own connection with writes at exact offsets. Segment progress is persisted roughly every second, so resume survives any kind of exit. At the end the size must match exactly, then any checksum you supplied is verified, then the state file is removed.

## Tests

```bash
node test.js    # 11 tests, including a live segmented round-trip against a local server, kill-resume and checksum verification
```

## License

MIT - see [LICENSE](LICENSE).

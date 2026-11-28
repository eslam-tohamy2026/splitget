# splitget

A download manager in the spirit of IDM: every file downloads over many connections at once, failed pieces retry themselves, interrupted downloads pick up where they stopped (even after a reboot), and every byte is verified before you see "done". Local web UI plus a scriptable CLI, zero dependencies, plain Node.js.

![splitget queue with finished downloads](docs/screenshot.png)

## What you get

- **Segmented downloads** - up to 32 connections per file over HTTP Range requests. Servers that throttle each connection stop being the bottleneck; big files saturate your pipe instead of one socket's share of it.
- **Pause and resume that actually works** - progress is written to disk every 500 ms, atomically. Close the app, kill it with `kill -9`, lose power: run it again and it continues from the last saved position, per segment. A saved state that no longer matches the server (changed size, ETag or Last-Modified, corrupt or tampered state) is discarded with a reason instead of silently resuming from wrong bytes.
- **Retries with backoff** - a dropped connection, a 503 or a hanging probe costs you nothing; each segment retries up to 4 times, the probe itself retries, and even a server without range support gets its whole download retried.
- **Integrity checks** - final size is always compared to what the server promised, and checksums are verified by streaming the file (no loading multi-gigabyte files into RAM). Pass `--sha256` / `--sha1` / `--md5` / `--checksum sha512:…`, or let splitget verify the checksum the server itself sends (`Digest` / `Content-MD5` headers) automatically. A mismatch fails the download instead of handing you a corrupt file.
- **Speed limit** - `--limit-rate 2M` (or a per-download limit in the UI) caps a download so it stops hogging the connection. A token bucket shared by all of a file's segments keeps the cap honest.
- **No re-downloads, no clobbering** - a finished file is not downloaded again (use `--force` to re-download). A file that already exists under the same name with a different size is saved as `name (1).ext` instead of being overwritten.
- **Queue with parallelism** - up to 3 files at once by default, the rest wait in line. The queue survives a server restart, and partial downloads left by the CLI show up in the UI as paused jobs you can resume.
- **Custom headers** - `--header "Authorization: Bearer …"` for links that need auth. A sensible `User-Agent` is sent by default.
- **Honest fallback** - when a server does not support ranges, splitget says so and downloads in a single stream instead of pretending. When a server ignores a Range request (answers 200 instead of 206), the download fails loudly instead of writing a corrupt file.
- **Zero npm dependencies** - Node.js standard library only. No install step, no accounts, nothing leaves your machine.

## Install and run

```bash
git clone https://github.com/eslam-tohamy2026/splitget.git
cd splitget
node server.js          # web UI at http://127.0.0.1:8741
```

Needs Node.js 18+. That is all. On Node.js 24+, proxy settings from the `http_proxy` / `https_proxy` environment variables are honoured automatically.

Environment variables: `PORT` (8741), `SPLITGET_OUT` (`~/splitget-downloads`), `SPLITGET_PARALLEL` (3), `SPLITGET_LIMIT` (e.g. `2M`).

## CLI

```bash
node cli.js "https://example.com/bigfile.zip"
node cli.js --segments 16 --parallel 5 url1 url2 url3
node cli.js --sha256 d2d2...bf "https://example.com/release.tar.gz"
node cli.js --info "https://example.com/bigfile.zip"   # size, range support, segment plan
node cli.js --input urls.txt --limit-rate 2M           # one URL per line, "#" comments
node cli.js --header "Authorization: Bearer xyz" "https://example.com/private.zip"
```

| Option | Meaning |
| --- | --- |
| `--segments <n>` | Connections per file, 1-32 (default 8) |
| `--parallel <n>` | Files at once (default 3) |
| `--out <dir>` | Output directory |
| `--name <file>` | Save as (single URL only) |
| `--sha256 <hex>` | Verify the file against this SHA-256 checksum |
| `--sha1 <hex>` | Verify against a SHA-1 checksum |
| `--md5 <hex>` | Verify against an MD5 checksum |
| `--checksum <algo:hex>` | Verify against any checksum, e.g. `sha512:ab12...` |
| `--limit-rate <rate>` | Cap speed per file, e.g. `500K`, `2M` |
| `--header <"Name: value">` | Extra request header (repeatable) |
| `--input <file>` | Read URLs from a file, one per line |
| `--force` | Re-download even if the finished file is already there |
| `--info` | Probe a URL and print its download plan as JSON |
| `--json` | One JSON summary per finished file |
| `--quiet, -q` | Only errors and the final summary |
| `-v, --version` | Print the version |

Interrupted? Just run the same command again. The `.splitget.json` state file next to the download tells it where every segment stopped.

## Web UI

`node server.js` serves the UI on `http://127.0.0.1:8741` (loopback only). Paste a link, check it first if you like (size, range support, planned connections, server checksum), set segments, an optional SHA-256 and a speed limit, and watch the queue. Jobs can be paused, resumed, retried and removed; finished jobs can be cleared in one click. Downloads land in `SPLITGET_OUT` and can be saved from the Files list.

The queue is stored in `.splitget-jobs.json` inside the downloads folder, so it survives a restart (running jobs come back paused). Partials left behind by the CLI appear as paused jobs too.

### API

| Endpoint | What it does |
| --- | --- |
| `POST /api/probe` | `{url, segments?}` → size, name, range support, server checksum |
| `POST /api/download` | `{url, segments?, sha256?, maxRate?}` → creates a job |
| `GET /api/jobs` | All jobs, downloads folder, version |
| `GET /api/jobs/:id/events` | Server-sent events: progress + status for one job |
| `POST /api/jobs/:id/pause` | Pause a running or queued job |
| `POST /api/jobs/:id/resume` | Resume a paused or failed job |
| `DELETE /api/jobs/:id` | Remove a job (`{"deleteFile": true}` also deletes the file) |
| `POST /api/jobs/clear-finished` | Remove all done/failed jobs |
| `GET /api/files` | Files in the downloads folder, with partial flags |
| `GET /files/:name` | Download a finished file |

## How it works

A `HEAD` (or one-byte `GET`) asks the server for the file's size, name, range support, ETag and any checksum it advertises. The file is preallocated, split into even ranges, and each range downloads on its own connection with writes at exact offsets; a range answer that is not `206` is treated as an error. Segment progress is persisted atomically roughly twice a second, so resume survives any kind of exit. At the end the size must match exactly, then any checksum (yours, or the server's) is verified by streaming the file, then the state file is removed.

## How splitget compares

|  | splitget | IDM | aria2 | Motrix / FDM |
| --- | --- | --- | --- | --- |
| Price / licence | Free, MIT | Paid after 30-day trial | Free, GPL-2.0 | Free |
| Platforms | Anywhere Node.js runs | Windows only | Windows, macOS, Linux, Android | Windows, macOS, Linux (+Android for FDM) |
| Segmented HTTP downloads | Yes, up to 32/file | Yes, dynamic segmentation | Yes, up to 16/server | Yes (Motrix up to 64/task) |
| Pause / resume | Yes, survives kill -9 | Yes | Yes (`.aria2` control file) | Yes |
| Speed limit | Yes | Yes | Yes | Yes |
| Checksums | sha256/sha1/md5/sha512 + server `Digest` | Yes | Yes (Metalink chunk checksums) | Yes |
| Queue + scheduler | Queue yes, scheduler no | Queue + scheduler | Queue via RPC | Queue + scheduler |
| BitTorrent / magnet | No | No | Yes | Yes |
| Browser integration / video grabbing | No | Yes, video panel | No | Yes (FDM) |
| Interface | Local web UI + CLI | Desktop GUI | CLI + JSON-RPC (GUIs plug in) | Desktop GUI |
| Dependencies | None (Node.js stdlib only) | — | C++ build | — |

In short: if you need torrents or a browser video button, use aria2, Motrix or FDM. If you want a small, free, no-install download manager with a web UI and a scriptable CLI that is honest about what the server supports, splitget is the lighter choice.

## What it does not do

- No BitTorrent, magnet links or Metalink.
- No browser extension and no video grabbing from streaming pages.
- HTTP and HTTPS only (FTP and other schemes are rejected with a clear error).
- No download scheduler (queue only) and no automatic virus scanning.

## Tests

```bash
npm test     # or: node test.js
# 31 tests, including live segmented round-trips against a local server,
# kill -9 resume, checksum verification (user + server Digest), traversal
# safety, speed limiting, skip/rename behaviour and CLI smoke tests
```

## Changelog

See [CHANGELOG.md](CHANGELOG.md). Current version: **2.0.0**.

## License

MIT - see [LICENSE](LICENSE).

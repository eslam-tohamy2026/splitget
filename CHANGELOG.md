# Changelog

## 2.0.0 — 2026-11-28

A significant release: new features, several real bugs fixed, and a much larger test suite. The `download()` API is backward compatible; the CLI gains new flags and stricter validation.

### Added

- Speed limiting: `--limit-rate 500K` / `2M` in the CLI, per-download limit in the web UI, `SPLITGET_LIMIT` environment variable. One token bucket per file, shared by all its segments.
- Checksums: `--sha1`, `--md5`, `--checksum <algo:hex>` (md5/sha1/sha256/sha512) alongside `--sha256`. Verification streams the file instead of loading it into memory.
- Automatic verification of server-sent checksums: `Digest` and `Content-MD5` response headers are verified when present, and reported as `checksum.source: "server"`.
- Custom request headers: `--header "Name: value"` (repeatable) for authenticated links; a `splitget/2.0.0` User-Agent is sent by default.
- URL list input: `--input urls.txt` (one URL per line, `#` comments).
- Finished files are not downloaded again (use `--force` to re-download); a conflicting filename is renamed to `name (1).ext` instead of overwriting an unrelated file.
- Web UI: optional SHA-256 and speed-limit fields, remove-job buttons, "Clear finished", downloads folder and version in the footer.
- Server: the queue is persisted to `.splitget-jobs.json` and restored on restart (running jobs come back paused); partial downloads left by the CLI appear as resumable paused jobs; `DELETE /api/jobs/:id` and `POST /api/jobs/clear-finished` endpoints; graceful shutdown on SIGINT/SIGTERM; `npm test` / `npm start` via a new `package.json`.
- Probe retries (up to 3 attempts with backoff) and single-stream retry of a dropped connection.
- `--version`, `--quiet`, and a `SPLITGET_TEST_DIR` override for the test suite.

### Fixed

- **Path traversal (security):** a server-supplied `Content-Disposition` filename such as `../../pwned.txt` could write outside the output directory. Filenames are now sanitised (no directories, control characters or reserved names).
- **Silent corruption:** a server that ignores a Range request and answers `200` with the full file used to corrupt multi-segment downloads. Segment responses must now be `206`, and a short read is retried instead of accepted.
- **404s downloaded as files:** probing a URL that returns an error status used to report the error page's size as the file's size. Probing now fails with the HTTP status.
- **Checksum of large files:** verification read the whole file into memory (`readFileSync`), exhausting RAM on multi-gigabyte downloads. Checksums are now streamed.
- **Resume state:** state is now written atomically (tmp file + rename) so a crash mid-write cannot leave a half-written state file; progress is saved every 500 ms instead of every second; loaded state is validated (URL, size, ETag/Last-Modified, segment tiling, progress within bounds) and discarded with a recorded reason when it does not match; resuming when the partial file was deleted or shortened restarts instead of trusting phantom bytes.
- **Stale resume:** a resume was accepted when the ETag was absent on both sides even if the file had changed. Last-Modified is now checked as well.
- **File descriptor leak:** the output file descriptor was never closed when a download failed. It is now closed on every path.
- **Unvalidated input:** bad `--sha256` values were only discovered after a full download; non-HTTP(S) URLs failed deep inside Node's HTTP stack. Both are validated up front with plain messages. `--segments` is clamped to 1–32 and `--name` with several URLs is an error.
- **UI cross-site scripting:** file names and error messages from servers were inserted into the page as HTML. They are now inserted as text.
- **Credential scope:** an `Authorization`/`Cookie` header given for one host used to be sent to wherever a redirect pointed. Credentials are now scoped to the host the user gave (like curl and wget); a cross-host redirect drops them.
- **Static file serving:** paths are now resolved and checked to stay inside the `public/` directory.
- `/api/files` no longer crashes if a file disappears between listing and stat; `/api/probe` returns 502 (was 200) on failure.
- Pausing a queued job no longer leaves a stale entry in the internal queue.
- Removed the README's unverified "47 MB/s" speed claim.

### Tests

- 11 tests → 32 tests: traversal safety, cross-host redirect auth scoping, 206 enforcement, Digest auto-verification, corrupt/tampered state, deleted partials, skip/force/rename, probe retries, 404 handling, single-stream retry, abort-then-resume, rate limiting (unit + live), filename/URL/rate/checksum validation, and CLI smoke tests (`--version`, bad checksum, `--input`).

## 1.0.0 — 2026-11-28

- Initial release: segmented multi-connection downloads (up to 32/file), pause/resume via on-disk state, retries with backoff, size + optional SHA-256 verification, queue with parallelism, single-stream fallback, local web UI + CLI, zero dependencies.

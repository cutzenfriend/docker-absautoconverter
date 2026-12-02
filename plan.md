# Hardening plan

This fork no longer tracks upstream (cutzenfriend/docker-absautoconverter). The
goal is a smaller, safer, testable service with the same feature set.

## Bug fixes

| # | Problem | Fix |
|---|---------|-----|
| 1 | API token sent as `?token=` on encode requests (leaks into ABS / proxy logs) | All requests go through one axios client with `Authorization: Bearer`; query strings built with `URLSearchParams` |
| 2 | No HTTP timeout; cycles can overlap and start duplicate encodes | `HTTP_TIMEOUT_MS` (default 30s) on the shared client; single-flight guard around every cycle (cron + `RUN_ON_START`) and `noOverlap` on the cron task |
| 3 | Failed `encode-m4b` POST still consumed a slot, counted as "started", never recorded as a failure | Slots/counters only move on success; 4xx rejections count toward `MAX_CONVERSION_FAILURES` (network/5xx don't, so an ABS outage can't block books) |
| 4 | Multi-file loop ignored `pendingConversions` and could re-encode an item whose outcome check is pending | Shared `isBusy()` check (active task, queued embed, or pending outcome) for both scans |
| 5 | Persisted failures never reset, despite the log saying "fix metadata and restart" | Each failure entry stores a key of the item's metadata; editing the book in ABS changes the key and resets the count. Success clears the entry |
| 6 | Failure file written non-atomically; corrupt file silently reset to zero | Write to temp file + `rename`; a corrupt file is moved aside to `*.corrupt-<ts>` and logged |
| 7 | Config: exit code 0 on missing vars, NaN ints, unvalidated cron/bitrate/URL, trailing-slash DOMAIN | Pure `loadConfig()` validates everything, reports all errors at once, exits 1 |
| 8 | Task list fetch failure fell back to the full slot count (could overload ABS) | Skip the cycle when the task list can't be read |
| 9 | Multi-file scan used a fragile `limit=` window sized from blocked/skipped counts | Proper pagination (100/page) until slots are filled |
| 10 | Errors logged as bare `error.message` | `describeError()` adds HTTP status and a trimmed response body |

## Structure

```
index.js            entry: config, scheduling, signals, heartbeat
healthcheck.js      container HEALTHCHECK
src/config.js       env parsing/validation (pure)
src/log.js          timestamped logger, error formatting
src/abs-client.js   Audiobookshelf API wrapper
src/failures.js     FailureTracker (persisted, atomic, auto-reset)
src/media.js        pure helpers: bitrate choice, tag diff, outcome evaluation
src/converter.js    Converter: one cycle = outcomes, multi-file, single-file
test/*.test.js      node:test unit tests
```

## Packaging

- `node:24-alpine`, non-root `node` user, `npm ci --omit=dev` from a committed lockfile
- SIGTERM/SIGINT handling, HEALTHCHECK via heartbeat file in `/tmp`
- `.dockerignore`, OCI labels
- GitHub Actions: manual (`workflow_dispatch`) or `vX.Y.Z` tag push (skipped when that version already exists in GHCR), `linux/amd64` only, lint + test then push to GHCR
- Dependabot for npm, Actions and the Docker base image
- `docker-compose.yml` and a Podman Quadlet example pointing at the GHCR image
- `TOKEN_FILE` for Podman/Docker secrets

## New / changed env vars

- `TOKEN_FILE`, `HTTP_TIMEOUT_MS`, `SINGLE_FILE_CHECK_BUDGET`, `MAX_PENDING_EMBEDS`, `HEALTH_MAX_CYCLE_MINUTES`
- `TZ` no longer defaults to Europe/Berlin (container default UTC)
- Booleans are strict: `true/1/yes/on` or `false/0/no/off`; anything else is a config error

## Persistent scan cache

**Problem.** `checkedSingleFile` (single-file books found to need nothing) and
`skippedM4b` (multi-file books skipped by `DO_NOT_MERGE_M4B`) are in-memory
`Map`s. Every container restart, including every `AutoUpdate=registry` pull,
empties them, so the next cycles re-inspect the library from the first page,
`SINGLE_FILE_CHECK_BUDGET` books at a time. On a large library with a sparse
cron schedule (e.g. 346 books, every 6 h), a full pass takes most of a day and
a restart partway through means the tail of the library is rarely checked.

**Fix.**

| Piece | Change |
|-------|--------|
| `src/persist.js` (new) | `loadJson(path, log, label)` / `saveJsonAtomic(path, data, log, label)` extracted from `FailureTracker`: temp file + `rename`, corrupt file moved to `*.corrupt-<ts>`. `FailureTracker` switches to these (DRY, no behaviour change) |
| `src/scan-cache.js` (new) | `ScanCache`: `get/set/delete` of `itemId → updatedAt` in two namespaces (`singleFile`, `skippedM4b`), a dirty flag, and `flush()` that saves once if anything changed |
| Config fingerprint | The file stores a fingerprint of the settings that decide "nothing to do" (`BITRATE`, `BITRATE_CAP`, `CODEC`, `CONVERT_SINGLE_FILES`, `CONVERT_NON_M4B`, `EMBED_METADATA`, `DO_NOT_MERGE_M4B`). On load, a different fingerprint discards the cache with a log line, so changing e.g. `BITRATE_CAP` re-checks everything as it does today |
| `src/config.js` | New `SCAN_CACHE_PATH` (default unset = in-memory only, same opt-in model as `FAILURE_PERSIST_PATH`). `SINGLE_FILE_CHECK_BUDGET` default raised 100 → 500 so typical libraries are fully checked in one cycle |
| `src/converter.js` | Replace both `Map`s with the injected `ScanCache`; call `flush()` at the end of every cycle (one write per cycle, not one per book) |
| `index.js` | Construct + `load()` the cache; `flush()` on SIGTERM/SIGINT after the running cycle finishes |
| Pruning | Entries are only an `updatedAt` per item (~60 bytes); deleted books are left in place. A changed `updatedAt` already invalidates an entry, so a stale entry can never cause a wrong skip |
| Docs | README env table + behaviour note; quadlet + compose examples set `SCAN_CACHE_PATH=/data/scan-cache.json` |

**Correctness.** ABS bumps `updatedAt` on any metadata edit, rescan or file
change, and every skip compares against it, so a persisted entry is exactly as
safe as the in-memory one. The only new staleness source is a config change
across restarts, which the fingerprint covers.

## Re-encode loop on stale Audiobookshelf bitrates

**Problem.** The single-file scan decides "above target" from Audiobookshelf's
stored `audioFiles[].bitRate`. On pihole1 ABS reported 126k for books this
converter had already encoded to 64k on 2026-11-14 (verified with ffprobe:
64.8k audio stream, file size matching the 64k restic copy). After every
successful encode the converter deletes the book's scan-cache entry so it is
re-checked; the stale 126k then triggers another 64k→64k encode. With a
6-hourly cron those books were re-encoded every cycle, losing a generation of
AAC quality each time, and never reached the cache because they always
looked like they needed work.

**Fix (two independent layers).**

| Piece | Change |
|-------|--------|
| `src/abs-client.js` | New `fileBitrateKbps()`: effective bitrate = lower of ABS's `bitRate` and the file's average rate from `metadata.size × 8 / duration`. The average includes cover art and container overhead, so it is never below the real audio rate and can only correct an over-report. `reportedKbps` is kept for logging |
| `src/scan-cache.js` | New `encoded` namespace: `itemId → kbps` this converter encoded the book at. Survives settings-fingerprint changes (each entry carries its own kbps, so it stays valid) |
| `src/media.js` | `singleFileDecision(config, file, encodedKbps)`: a book already encoded at or below target (+10%) is never converted again, whatever ABS reports |
| `src/converter.js` | Record `encoded` when an encode starts (so a restart that drops the in-memory pending outcome still can't loop); remove it when the outcome check says the encode failed, so failures stay retryable. Logs show `66k (ABS reports 126k)` when the two disagree |
| Tests | abs-client effective bitrate, media decision, scan-cache persistence across fingerprint change, converter loop regression + failed-encode retry |

**Known limit.** If the container stops while an encode is running and that
encode then fails, the `encoded` entry remains and the book is not retried.
Remove its id from `encoded` in the scan cache file to retry it.

## Encode progress, library labels, dependency refresh

Builds on the persistent scan cache branch.

### 1. Live encode/embed progress

Audiobookshelf (checked against v2.38.0 source) does **not** put progress in
`GET /api/tasks`. `AbMergeManager` (encode-m4b) and `AudioMetadataManager`
(embed-metadata) emit `task_progress` `{ libraryItemId, progress: 0-100 }`
over Socket.IO, to admin sockets only. Sockets authenticate by emitting
`auth` with the same API key/JWT used for REST (`SocketAuthority.authenticateSocket`),
answered by `init` or `auth_failed`.

| Piece | Change |
|-------|--------|
| `src/progress-feed.js` (new) | `ProgressFeed`: socket.io-client connection to `DOMAIN` (path `<base path>/socket.io`, so a reverse-proxy sub-path works), sends `auth`, forwards `task_progress` to a callback. Logs connect / auth failure once (no reconnect spam); stops reconnecting after `auth_failed` (bad key or non-admin). `io` is injectable for tests |
| `Converter.reportProgress(itemId, pct)` | Only for items in `pending` (books this converter started). Logs a line each time the book crosses a 10% step: `[Audiobooks ed02e785] Encoding: Dracula ███████░░░ 70%`. Step state lives on the pending entry, so it is dropped with it |
| Config | `LOG_PROGRESS` (default `true`). Off = no socket connection at all |
| `index.js` | Start the feed after config load; close it on shutdown |
| Dependency | `socket.io-client` (same major as ABS's `socket.io` 4.x) |

Container logs are not a TTY (journald), so the "bar" is a printed line per
10% step rather than a redrawn bar.

### 2. Library labels in logs

`LIBRARY_ID` already accepts a comma-separated list; libraries are processed
in order and the API resolves each library's folders itself, so where the
libraries live on disk doesn't matter. Only the log lines lacked context.

| Piece | Change |
|-------|--------|
| `AbsClient.listLibraries()` | `GET /api/libraries` → `[{ id, name }]` |
| `Converter.resolveLibraryLabels()` | Once per process (retried next cycle if the call fails). Label = `Name xxxxxxxx` (first 8 of the ID); fallback = first 8 of the ID. Logs the resolved list, and warns for a configured ID the token can't see (typo or no access) |
| Logging | Every per-library line (scan, skip, start, outcome, progress, per-library summary) is prefixed `[label]`. `pending` records `libraryId` so outcome lines carry it too. Cycle-wide lines (slots, cycle complete) stay unprefixed |

### 3. Dependency refresh

| Piece | Change |
|-------|--------|
| Base image | `node:24-alpine` → `node:26-alpine` (Node 26 is the current LTS line) |
| CI | `setup-node` 24 → 26 |
| npm | axios 1.21.1, node-cron 4.6.0, eslint 10.16.0, @eslint/js 10.0.1, globals 17.15.0 are already the latest; add socket.io-client 4.8.4 |

The encoder itself is the ffmpeg inside the Audiobookshelf image, not part of
this repo; keeping it current means keeping the ABS image current.

## Rescan before judging an encode

Audiobookshelf's `AbMergeManager` copies the new m4b over the original track
in place (`copyToExisting`) and never rescans the item, so `audioFiles[]`
can still describe the old file when the converter checks the outcome. A good
encode then looks failed: the `encoded` record is dropped, a failure is
counted and the book is re-encoded (up to `MAX_CONVERSION_FAILURES`).
`checkEncodeOutcome` now calls `POST /api/items/:id/scan` first; ABS
re-probes audio files whose mtime/size changed (`BookScanner` →
`AudioFileScanner.executeMediaFileScans`). A rescan error is ignored.

## Four log lines per book

**Request.** One line when a book starts, one at 33%, one at 66%, one when it
is done, instead of a line every 10% and a completion line one cron cycle
(6 h) later.

| Piece | Change |
|-------|--------|
| `src/converter.js` | `PROGRESS_MILESTONES = [33, 66]` replaces the 10% step; one update that jumps past both logs once |
| `src/progress-feed.js` | Forwards ABS's `task_finished` (sent after the m4b is in place) via a new `onFinished` callback |
| `Converter.handleTaskFinished()` | Resolves the encode outcome immediately (rescan, judge, "Conversion completed", conversion log, cache flush). Logs ABS's error text when the task failed. Embeds and unknown items are left to the cycle |
| Race | `pending.resolving` is set before the first await of `checkEncodeOutcome`; `processPending` skips items that are resolving or were resolved since its snapshot, so a completion is logged exactly once |
| `index.js` | Wires `onFinished`, ignored during shutdown |

## Embed completion, file sizes, batch summary

**Problem.** Embeds logged 33% and 66% but never finished: `handleTaskFinished`
returned early for embeds, so "Metadata embedded" waited for the next cron
cycle (6 h), and a restart before then lost it. There was also no summary
when a batch of work ended and no hint of when the next cycle runs.

| Piece | Change |
|-------|--------|
| `Converter.handleTaskFinished` | Resolves embeds as well as encodes (`checkEmbedOutcome`: rescan, compare tags, log, conversion log). ABS's failure reason is logged for both |
| `checkEmbedOutcome` | Wrapped with the `pending.resolving` guard like `checkEncodeOutcome`; `processPending` now skips any resolving item, embeds included, so a completion is logged once |
| `AbsClient.getItemDetails` | Keeps `metadata.size` as `sizeBytes` |
| `media` | `totalSizeBytes` (null unless every size is known), `formatBytes` (1024-based), `describeSizeChange`; `summarizeAudioFiles` gains `sizeBytes` (also lands in the conversion log) |
| Completion line | `…, 548.2 MB -> 182.0 MB, 67% smaller`; omitted when a size is unknown |
| Batch summary | `recordOutcome` replaces the bare `pending.delete` calls and tallies converted / embedded / failed / unknown plus sizes. `maybeFinishBatch` logs `All work finished: …` once `pending` is empty, deferred to the end of a running cycle so work the cycle starts joins the same batch |
| `index.js` | `Next run: <local time>` (node-cron `getNextRun()`) after every cycle and after a summary triggered by `task_finished` |
| `describeConfig` | `MAX_PARALLEL_CONVERSIONS` says it counts encodes only; `MAX_PENDING_EMBEDS` is printed |
| ETA | `describeEta`: elapsed since `startedAt` × (100 − p) / p, using the actual progress value. Checked against a real run (5 parallel encodes): within ~1–2 min at 33% and ~30 s at 66%. Encodes only |
| Duration | Completion line ends with `took 4m 29s` (`startedAt` → outcome check); the conversion log already has both timestamps |
| Clock | `Converter` takes an optional `now()` so ETA and duration are testable |

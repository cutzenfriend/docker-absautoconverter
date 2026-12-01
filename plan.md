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
- GitHub Actions: manual (`workflow_dispatch`) only, `linux/amd64` only, lint + test then push to GHCR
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

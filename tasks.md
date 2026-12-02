# Tasks

- [x] `src/config.js` + tests
- [x] `src/log.js`
- [x] `src/abs-client.js` (Bearer auth, timeout, URLSearchParams)
- [x] `src/failures.js` + tests (atomic save, corrupt-file handling, metadata-key reset)
- [x] `src/media.js` + tests (bitrate choice, tag diff, outcome evaluation)
- [x] `src/converter.js` (busy checks, slot accounting, pagination, 4xx failure recording) + tests with a fake client
- [x] `index.js` (single-flight cycles, signals, heartbeat) and `healthcheck.js`
- [x] Dockerfile, `.dockerignore`, lockfile
- [x] `.github/workflows/docker.yml` (manual + `vX.Y.Z` tag push if not already in GHCR, amd64), Dependabot
- [x] Pin `ws` to `^8.23.1` via npm `overrides` (GHSA-37g9-w4hg-h9qr; `engine.io-client` still pins `~8.21.0`)
- [x] `docker-compose.yml`, `quadlet/abs-autoconverter.container`
- [x] ESLint config
- [x] README rewrite
- [x] Verify: lint, tests, production-install smoke test against a mock ABS (docker build runs in CI; Docker Hub is unreachable from the dev sandbox)
- [x] Commit, push, open PR

## Persistent scan cache

- [x] `src/persist.js` (atomic JSON save, corrupt-file handling) + tests
- [x] Refactor `FailureTracker` onto `persist.js`; existing failure tests stay green
- [x] `src/scan-cache.js` (namespaces, dirty flag, flush, config fingerprint) + tests
- [x] `SCAN_CACHE_PATH` in `src/config.js` + `describeConfig` line + config test
- [x] Wire into `Converter` (replace both Maps, flush per cycle) + converter tests (restart keeps skips; fingerprint change re-checks)
- [x] Wire into `index.js` (load at startup, flush on shutdown)
- [x] `SINGLE_FILE_CHECK_BUDGET` default 100 → 500 (+ config test)
- [x] README, quadlet, compose
- [x] Verify: `npm run lint`, `npm test`
- [x] Branch, push, open PR

## Re-encode loop fix

- [x] `fileBitrateKbps()` in `src/abs-client.js` + test
- [x] `encoded` namespace in `src/scan-cache.js` (kept across fingerprint changes) + test
- [x] `singleFileDecision` honours `encodedKbps` + test
- [x] converter records/clears `encoded`, logs reported vs effective bitrate + regression tests
- [x] README: document the guard and the size-based check
- [x] lint + full test run

## Encode progress, library labels, dependency refresh

- [x] `AbsClient.listLibraries()` + test
- [x] Library labels in `Converter` (resolve once, prefix per-library lines, `libraryId` on pending) + tests
- [x] `Converter.reportProgress()` (10% steps, text bar) + tests
- [x] `src/progress-feed.js` (socket.io auth, base path, auth_failed handling) + tests with a fake io
- [x] `LOG_PROGRESS` config + describeConfig + test
- [x] Wire feed into `index.js` (start, close on shutdown)
- [x] Node 26 base image + CI; add socket.io-client
- [x] README, quadlet/compose comments
- [x] Verify: lint, tests, end-to-end against a mock ABS with Socket.IO
- [x] Branch, push, open PR (stacked on #2)

## Rescan before judging an encode

- [x] Land PR #3 (merged into `persistent-scan-cache` by mistake) on `main`
- [x] `checkEncodeOutcome` rescans the item first; rescan errors ignored + test
- [x] README note

## Four log lines per book

- [x] 33/66 milestones in `reportProgress` + test
- [x] `task_finished` forwarding in `ProgressFeed` + test
- [x] `Converter.handleTaskFinished` with single-resolution guard + tests (immediate completion, overlap, failed task)
- [x] `index.js` wiring, README, `LOG_PROGRESS` description
- [x] lint + full test run

## Embed completion, file sizes, batch summary

- [x] `Converter.handleTaskFinished` resolves embeds too (was encode-only), with the same `resolving` guard + tests
- [x] `sizeBytes` per file in `AbsClient.getItemDetails`, total in `summarizeAudioFiles` + tests
- [x] Completion line shows before → after size and % change + tests
- [x] Batch tally (`recordOutcome`) and "All work finished" summary when nothing is pending + tests
- [x] "Next run" after every cycle and after a socket-triggered summary (`index.js`)
- [x] `describeConfig`: say slots are encode-only, show `MAX_PENDING_EMBEDS` + test
- [x] README
- [x] lint + full test run + startup smoke test
- [x] Linear ETA on encode progress lines (actual progress, not the milestone; date shown past midnight); none for embeds + tests
- [x] `took …` on the completion line + tests; injectable clock (`now`) in `Converter`
- [x] `formatClock` / `formatDuration` in `src/log.js` + `test/log.test.js`

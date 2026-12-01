# Tasks

- [x] `src/config.js` + tests
- [x] `src/log.js`
- [x] `src/abs-client.js` (Bearer auth, timeout, URLSearchParams)
- [x] `src/failures.js` + tests (atomic save, corrupt-file handling, metadata-key reset)
- [x] `src/media.js` + tests (bitrate choice, tag diff, outcome evaluation)
- [x] `src/converter.js` (busy checks, slot accounting, pagination, 4xx failure recording) + tests with a fake client
- [x] `index.js` (single-flight cycles, signals, heartbeat) and `healthcheck.js`
- [x] Dockerfile, `.dockerignore`, lockfile
- [x] `.github/workflows/docker.yml` (manual, amd64), Dependabot
- [x] `docker-compose.yml`, `quadlet/abs-autoconverter.container`
- [x] ESLint config
- [x] README rewrite
- [x] Verify: lint, tests, production-install smoke test against a mock ABS (docker build runs in CI; Docker Hub is unreachable from the dev sandbox)
- [x] Commit, push, open PR

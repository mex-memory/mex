---
mex: {"scope":["src/**"],"source":{"type":"ci","ref":".github/workflows/ci.yml"},"evidence":"mined","checks":[{"kind":"key","role":"complete","target":{"file":".github/workflows/ci.yml","pointer":"/on/pull_request/paths"},"saw":{"value":["src/**"]},"files":{}},{"kind":"command","role":"supporting","target":{"run":"npm test","file":"package.json","pointer":"/scripts/test"},"saw":{"exists":true},"files":{}}],"status":"active","created":"2026-12-09","id":"mx_cicheck01","kind":"procedure","one_line":"After changes in `src/**`, run `npm test` (CI runs it in `.github/workflows/ci.yml`)."}
---
After changes in `src/**`, run `npm test` (CI runs it in `.github/workflows/ci.yml`).

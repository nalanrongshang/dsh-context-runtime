# Contributing

1. Keep the plugin's boundary clear: it owns work-item validity, dependency invalidation, evidence execution and context compilation. Long-term memory belongs to `dsh-memory`; structured JSON evidence belongs to `dsh-evidence-lens`; domain acceptance oracles belong to `dsh-acceptance`.
2. Add a failing test for every behavior change or migration.
3. Do not let model-facing tools approve their own checks or mark work items `verified` without `work_verify`.
4. Run `npm test` and `powershell -ExecutionPolicy Bypass -File .\pilot\Run-Smoke.ps1` before opening a PR.
5. Never commit real credentials, private tool outputs or personal memory databases. Use synthetic fixtures for tests.

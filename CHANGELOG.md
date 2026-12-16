# Changelog

## 0.2.0-alpha.1 - 2026-12-16

- Check trust lifecycle: existing `tests/` oracle auto-trusted; other model-proposed checks require host/user approval; untrusted checks produce `unverifiable`, not `verified`.
- Artifact manifests include referenced repository test files.
- `approve-checks` host RPC and status-capsule approval button.
- Token-aware working-set budget; deterministic ordering.
- Context archive deduplication and per-workspace quota.
- State migration marks legacy checks as `proposed` instead of silently trusted.
- Tests expanded to 9/9.

## 0.1.0 - 2026-12-16

- Initial installed DSH plugin: work items, dependencies, isolated evidence, context archive/readback, read-only status capsule.

# Security Policy

This is a local prototype, not an OS-level sandbox. Report vulnerabilities privately to the repository maintainers; do not publish exploit details before a fix is available.

Important boundaries:
- `work_verify` runs registered commands in a temporary workspace copy, but does not disable network or provide container isolation.
- Archive files are local, unencrypted and may contain tool output. Do not place credentials or secrets in archived tool results.
- Repository-test checks are auto-trusted heuristically; protect `tests/` and oracle assets in the host/tool sandbox.
- Model tools cannot approve checks; `approve-checks` is a host RPC intended for the user/UI.

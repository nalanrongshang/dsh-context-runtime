# 参与贡献

1. 保持插件边界清楚：本插件负责工作项有效性、依赖失效、检查证据和上下文编译。长期记忆归 `dsh-memory`，结构化 JSON 证据归 `dsh-evidence-lens`，领域验收规则归 `dsh-acceptance`。
2. 每个行为变更或迁移都要先补一个失败测试。
3. 不允许模型侧工具自行批准检查，也不允许绕过 `work_verify` 直接把工作项标成 `verified`。
4. 提交 PR 前运行 `npm test` 和 `powershell -ExecutionPolicy Bypass -File .\pilot\Run-Smoke.ps1`。
5. 不要提交真实凭据、私有工具输出或个人记忆数据库；测试使用合成数据。

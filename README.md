# DSH Context Runtime

**版本：0.3.0-alpha.2｜2026-12-16**

这是一个面向 DSH 的非记忆运行时插件：它不保存长期用户偏好或项目知识（那由单独的 `dsh-memory` 会话/插件负责），而是负责：

1. **工作项有效性**：维护当前任务的要求、工作项、依赖和未知项；
2. **变更影响与局部失效**：自动从 JS/TS/Python 相对导入和测试引用中发现工作项依赖，需求变化时把相关工作项及其下游依赖标为 `stale`，撤销旧证据；
3. **证据执行**：在工作副本中运行已登记的检查，证据绑定工作项修订、要求版本和文件清单哈希；
4. **上下文编译**：自动向模型注入紧凑工作集，保持稳定前缀；大型工具结果结构化外置为 `ctx_` 引用，可精确回读；
5. **缓存意识**：工作集输出不含时间戳/随机 ID，稳定排序；工具结果外置和自动读取能减少未缓存输入，但实际成本以 provider usage 为准。

它不试图替代记忆会话，也不接管整个项目生命周期；当前目标是“任务里的信息不丢、变更影响能定位、证据不假、上下文不淹没模型”。

## 安装（Windows DSH Desktop）

先安装和打开过 DeepSeek Harness Desktop，然后在本仓库目录执行：

```powershell
cd dsh-context-runtime
$dsh = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'
& $dsh plugin --profile desktop add (Get-Location).Path
```

然后完全退出 DSH（包括托盘）再重新打开。插件不会修改 `dsh-memory`；它与已安装的 `dsh-evidence-lens` 共存，后者仍负责 `read` 的结构化 JSON 证据。旧的 `dsh-continuity` 是另一个历史原型，不应和本插件的默认规则同时启用。

`npm test` 是跨平台离线测试；`pilot/*.ps1` 和真实模型实验需要 Windows DSH Desktop 以及一个 DSH host bridge（见下）。

## 直接使用

不需要手动输入命令或维护 JSON。正常在同一个工作目录和 DSH 对话即可。安装后，模型可见的工具：

| 工具 | 用途 |
|---|---|
| `work_plan` | 建立/更新任务目标、原子要求、工作项、显式依赖、产物路径、检查、未知项；运行时还会自动发现本地导入/测试依赖 |
| `work_update` | 更新工作项状态（open/in_progress/implemented/blocked）、未知项，或撤回要求 |
| `work_verify` | 在独立临时快照运行检查；只有检查通过且检查已受信任时才把工作项设为 `verified`，否则返回 `unverifiable` |
| `work_state` | 读取工作集/工作项/证据摘要；`full=true` 读取完整账本 |
| `context_read` | 按 `ctx_` 引用回读外置大型工具结果（`grep`/`lines`/`read`） |

模型侧的静态规则会引导它：

- 非平凡任务先用 `work_plan` 维护计划和检查；用 `paths` 标出工作项自己的产物路径，本地 `import`/`require`/Python 导入会自动补出工作项依赖和测试绑定；
- 用户改要求时更新/撤回 `requirement`，不能只在回复里口头改；
- 工作项不能由模型直接设为 `verified`，必须用 `work_verify` 执行检查；检查必须已受信任。
- 显式 `dependsOn` 仍然是可表达的强依赖；自动依赖来自当前文件树，文件变化会在下一次 `work_plan`/`work_verify` 时刷新。

### 自动依赖发现

对每个工作项的 `paths` 扫描文件内容：

- JS/TS：相对路径 `import ... from`、`require(...)`、动态 `import(...)`；
- Python：相对导入、`from ... import`、`import ...`；
- 如果工作项 A 的文件导入了工作项 B 拥有的文件，自动记录 A 依赖 B（`inferredDependsOn`）；
- 扫描 `tests/`、`test/`、`__tests__/`、`spec/`、`specs/` 中的测试文件；测试导入某个工作项拥有的源码时，自动把该测试文件加入工作项的 `inferredTestPaths` 和产物清单哈希；
- 自动发现只作为运行时补齐，不覆盖显式 `dependsOn`；动态路径、别名、宏或未解析的跨语言引用仍应显式填写。

### 检查信任模型

- 引用工作区中现有 `tests/`、`test/`、`__tests__/`、`spec/`、`specs/` 文件的检查，自动标记为 `trusted`（`trustBasis=existing_repo_test`）；这些测试文件也会进入产物清单哈希。
- 其他模型提议的检查默认 `proposed`；`work_verify` 会返回 `unverifiable`（`untrusted_checks_require_approval`），不会误报 `verified`。
- 用户在状态胶囊中点击“确认检查”后，宿主 RPC `approve-checks` 才将其标记为 `trusted` 并绑定审批人/时间；模型工具没有这个权限。
- 旧状态中缺少信任字段的检查按 `proposed` 处理，不静默升级为可信。

### 可见状态

插件带一个只读状态胶囊：聊天输入框下方显示

```text
运行时：N 工作项 · X 已验证 · Y 待复验
```

点击展开可查看每个工作项的 ID、状态、标题和证据状态；如果模型提出的检查尚未受信任，会显示“确认检查”按钮，点击后由宿主 API 将其提升为可信检查。它不需要用户输入命令。需要完整账本时，直接问助手“当前工作项和证据是什么”，模型会调用 `work_state(full=true)`。

### 状态与数据位置

- 任务状态：`%LOCALAPPDATA%\DSH-Context-Runtime\sessions\<sessionKey>\projects\<projectKey>\state.json`
- 事件：同目录 `events.jsonl`
- 外置工具原文：`%LOCALAPPDATA%\DSH-Context-Runtime\sessions\<sessionKey>\observations\<projectKey>\ctx_*.json`
- 可用环境变量 `DSH_CONTEXT_RUNTIME_ROOT` 改变根目录。

**状态按「工作区 + 会话」隔离**：同一个工作区里新开的空会话不会继承另一个会话的工作项、证据或工作集，避免在空会话里说“继续”时误接另一个对话的任务。工具原文只允许同一会话/工作区 `ctx_` 引用回读，不接受外部路径或跨会话引用。跨会话接续应作为后续显式的“恢复任务”操作，而不是自动共享状态。

## 上下文与缓存机制

### 自动工作集

每次模型请求的 `systemPrompt.context` 会注入一个紧凑工作集（约 1.6KB 上限）：

- 任务目标；
- 优先显示 `stale/blocked/in_progress/implemented` 工作项；
- 相关生效要求的版本；
- 需要先处理的工作项；
- 指向 `work_state` / `context_read` 的入口。

排序确定性，不包含时间戳/随机 ID；状态不变时文本保持一致，便于前缀缓存复用。模型需要完整详情时才调用 `work_state(full=true)`。

### 大型工具结果外置

`tools/post-execute` 钩子对除 `read`/本插件工具外的文本工具结果，如果超过 3000 字节，将原文保存到本地 archive，并替换为小胶囊：

```text
[大型工具结果已外置 · 不是完整原文]
工具：...
大小：...
引用：ctx_...
目录：L28 [SECTION 5] ...
开头：...
需要精确内容时调用 context_read ...
```

目录只识别章节、错误标记和明确的小节标题，不会把任意 `KEY: value` 或哈希当成目录。模型用 `context_read` 的 `grep` / `lines` / `read` 回读原文；`read` 支持分页，不把整份大文本重新塞回上下文。

`read` 工具仍交给已安装的 `dsh-evidence-lens` 处理结构化 JSON；本插件不抢占它的职责。相同原文按内容哈希去重；单条原文上限 8 MiB，每个工作区 archive 默认保留 64 MiB（可用 `archiveMaxBytes` 配置），超出时清理最旧的外置记录。

## 运行环境说明

- `npm test` 只依赖 Node.js 22+，不依赖 DSH，也不需要模型凭据；
- `pilot/Run-Smoke.ps1` 与 `pilot/Run-Workstate-Live.ps1` 需要 Windows DSH Desktop；
- 真实模型实验脚本支持通过环境变量 `DSH_HOST_BRIDGE` 指向一个包含 `runtime.cjs` 与 `memory-control/provider.cjs` 的本地 DSH host adapter。该 adapter 不在本仓库内，属于 DSH 集成环境，不应提交到公开仓库。

## 验证结果

### 1. 单元/运行时测试

```powershell
npm test
```

结果：13/13 通过（含自动依赖发现、测试绑定、UI bundle、只读状态 RPC、检查信任审批、旧状态迁移和同工作区跨会话隔离）。覆盖：

- 要求变化只使相关工作项与传递依赖变为 `stale`，无关工作项仍 `verified`；
- 工作项 spec 变化使自身及依赖失效；模型不能直接设置 `verified`；
- 工作集确定性、有长度上限；
- 大型文本外置、`grep`/`lines`/分页回读与原文完全一致；
- 只读状态 RPC 与客户端状态胶囊注册；
- 同一工作区不同会话的状态隔离：空会话看到空工作集，不继承另一会话任务；
- 仓库测试自动受信任、模型自定义检查必须经宿主批准，旧状态检查默认不信任；
- 本地 JS/Python 导入自动推断工作项依赖，需求变化沿自动依赖传播失效；
- 被工作项源码导入的测试文件进入产物清单，测试文件变化使证据陈旧。

### 2. 真实 DSH 上下文压缩对照（ces/deepseek-flash）

实验在真实 DSH agent loop 中运行 6 个任务 × 2 条件；原始大报告约 6.7KB，关键字段埋在 `CURRENT_RECORD_STATE_AND_VALUE` 小节，必须精确读取后才能交付。

| 指标 | Baseline（全量工具结果） | Context Runtime |
|---|---:|---:|
| 任务正确 | 6/6 | **6/6** |
| 请求数 | 18 | 24 |
| 总 token | 104,480 | **82,664（-20.9%）** |
| 未缓存输入 token | 95,387 | **31,068（-67.4%）** |
| cache read token | 7,808 | 49,152 |
| 报告输入 token 缓存命中 | 7.6% | **61.3%** |
| 输出 token | 1,285 | 2,444 |
| 工具结果送入模型的字符数 | 80,456 | **22,952（-71.5%）** |
| 错误 | 0 | 0 |

结论：在该组“低频关键字段藏在大文本中”的任务上，Context Runtime 保持 6/6 正确，同时把总输入/总 token 和未缓存输入显著压低；代价是更多模型轮次和输出 token。该实验只有 6 个合成任务、单一模型/路由，不把它外推为所有任务上的稳定收益。

原始运行记录默认保存在本机且不纳入公开仓库（`.gitignore` 已忽略 `pilot/runs/`、`experiment/runs/`）；可用 `pilot/Run-Context-Study.ps1` 复现。

### 3. 真实模型自动依赖传播（ces/deepseek-flash）

`experiment/dependency-live.cjs` 用真实模型创建 W1（`src/a.js`）和 W2（`src/b.js`），显式 `dependsOn` 均为空；运行时从 `src/b.js` 的 `require('./a.js')` 自动得到 `W2.inferredDependsOn=['W1']`，并把 `tests/test-b.cjs` 绑定到 W2 的产物清单。

模型验证 W1/W2 后，第二轮只修改 R1，不改文件、不重新验证；运行时自动把 W1、W2 都标为 `stale`，旧证据 E1/E2 都写入 `invalidatedAt`。这项真实模型试验展示了新增的自动影响传播：**没有手写工作项依赖，也能把下游工作项拉入复验范围。**

### 4. 真实 DSH 工作项与变更失效（ces/deepseek-flash）

`experiment/workstate-live.cjs` 让真实模型完成一个小修复任务：

- 第一轮：模型调用 `work_plan` 登记 R1/W1、读取/修改 `src/value.txt`、`work_update` 置为 implemented、`work_verify` 通过，W1 成为 `verified`，证据 E1 记录 1 个产物文件；
- 第二轮：用户只改变 R1 的验收要求（不修改文件、不验证），模型更新 R1 为 v2；运行时自动把 W1 标记为 `stale`、E1 标记 `invalidatedAt`，工作区文件保持不变。

原始运行记录默认保存在本机且不纳入公开仓库；可用 `pilot/Run-Workstate-Live.ps1` 复现。

## 已知边界

- **检查信任仍是工程启发式，不是密码学信任链**：现有仓库测试文件自动受信任并纳入产物哈希；模型自定义检查必须由用户确认。但测试文件本身尚未被硬性阻止修改，独立 oracle 仍需接入 `dsh-acceptance` 或受保护测试来源。
- **自动依赖目前覆盖本地相对导入和测试引用**：JS/TS/Python 的静态相对 `import`/`require`/`from` 可推断，但还没有完整符号调用图、动态导入、路径别名或跨语言引用；语义依赖不明时仍需显式 `dependsOn`。
- **证据失效是工作项级**：比整工作区哈希细，但还不是文件/符号/检查输入级的精确依赖；一个工作项内改动一个文件会使该工作项整个失效。
- **无并发锁与多写者合并**：当前是本地单活动任务原型；多人/多会话同时编辑同一项目需要事件存储或单写者锁。
- **没有完整可编辑 UI 面板**：只有只读状态胶囊，工作项的新建/修改/验证通过模型工具完成；旧 `dsh-continuity` 阶段 UI 不作为本插件的一部分启用。
- **memory 不在本插件内**：长期项目规范/用户偏好/经验卡由 `dsh-memory` 单独维护；本插件只消费其潜在的任务线索，不修改其存储。
- **不是 OS 级沙箱**：`work_verify` 在临时副本运行命令，但没有 OS 容器/网络隔离；执行任意登记的 command check 仍需谨慎。
- **效果范围有限**：目前证明的是工具结果外置/回读、缓存前缀、要求变更局部失效这三类机制在受控小任务上的效果，不能宣称所有复杂项目上已显著优于强基线。

## 文件

- `index.js`：DSH 插件、工具注册、规则/工作集注入、工具结果外置 hook
- `src/store.js`：状态模型、要求/工作项、依赖失效、产物清单、工作集
- `src/dependencies.js`：本地 JS/TS/Python 导入与测试引用解析
- `src/verify.js`：快照复制、检查执行、证据记录
- `src/archive.js`：外置工具结果、目录索引、精确回读
- `test/runtime.test.js`、`test/trust.test.js`、`test/api-client.test.js`：单元与接口测试
- `client.js`：只读运行时状态胶囊
- `src/runtime-api.js`：状态 RPC
- `pilot/smoke.mjs`：确定性 DSH 运行时 smoke
- `pilot/Run-Dependency-Live.ps1`：真实模型自动依赖传播实验包装器
- `experiment/live.cjs`：真实模型上下文压缩对照
- `experiment/workstate-live.cjs`：真实模型工作项/变更失效测试（需要 `DSH_HOST_BRIDGE` 指向本地 DSH host adapter）
- `experiment/dependency-live.cjs`：真实模型自动依赖传播测试（需要 `DSH_HOST_BRIDGE`）


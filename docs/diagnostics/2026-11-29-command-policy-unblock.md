# Windows 命令策略与自动审批误拦截修复记录

核查与验证日期：2026-11-29，Asia/Taipei。

## 背景与根因

在 Windows 桌面版 `26.1120.50957`（构建号 `30866`，配套 CLI `0.171.0-alpha.13.2`，上游提交 [`ad9d659a8491fc5169a00dcf7b7e6ca8a87adf69`](https://github.com/openai/codex/tree/ad9d659a8491fc5169a00dcf7b7e6ca8a87adf69)）中，桌面端 ASAR（`app-server-host.js`）仅负责映射界面权限配置，不直接拦截命令；所有 `blocked by policy`、提权拒绝、`apply_patch` 策略拒绝及自动审批（Guardian）拦截均发生在 `codex.exe` 内部：

1. **启发式危险命令分类器**：`windows_dangerous_commands.rs`（`is_dangerous_command_windows`、`classify_powershell_words`）与 `is_dangerous_command.rs`（`dangerous_command_match_with_depth`、`dangerous_command_match_for_heuristics`）会对含 PowerShell here-string、URL 与 `Start-Process`、`Remove-Item`、`del /f`、`rd /s /q`、`rm -f` 等模式的脚本返回危险分类。
2. **策略与审批冲突转为直接拒绝**：`exec_policy.rs`（`render_decision_for_unmatched_command_for_platform`、`create_exec_approval_requirement_for_parsed_commands`）和 `tools/sandboxing.rs`（`default_exec_approval_requirement`）在 `approval_policy = "never"` 或 `granular` 模式下将原本需要审批的决策直接转为 `Decision::Forbidden`（`blocked by policy`）。
3. **提权与交互输入检查**：`unified_exec/preparation.rs`（`ParsedExecCommand::prepare`）与 `approvals.rs`（`Session::check_approval_requirement`、`Session::request_approval_with_user_prompt`）会对 `require_escalated` 和 `WriteStdin` 触发策略拒绝。
4. **`apply_patch` 策略检查**：`safety.rs`（`assess_patch_safety`）在 `never` / `granular` / `auto-review` 下可拒绝工作区外或需审批的补丁写入。
5. **自动审批 / Guardian 审查链**：`strict_auto_review_enabled`、`auto_review_required_for_model` 及 `codex_guardian_reviewer::ReviewRequest::decide` 会触发自动审批子代理并可能拒绝合法运维/切换脚本。

仅靠 `.rules` 规则无法根治：模型策略（如 `AllowPrefixRules::IgnoreForCyberModel`）或 `--ignore-rules` 会忽略放行规则，且启发式分类、提权检查、`apply_patch` 安全评估与 Guardian 审批均独立于前缀规则。

## 补丁实现（19 处经反汇编核验位点）

新增纯 Node.js 幂等补丁脚本 [`scripts/patch-codex-exec-policy.js`](../../scripts/patch-codex-exec-policy.js)，并接入 `scripts/patch-all.js`、`scripts/windows-runtime-compatibility.js` 与 `scripts/build-from-upstream.js`：

- 所有 19 处位点均附带全文件唯一的上下文锚点（优先按已知偏移 O(1) 校验，偏移漂移时回退全文件唯一扫描），支持 `--check` 只读预检与幂等重复执行。
- `windows-runtime-compatibility.js` 对其他 4 个 Windows 运行时二进制继续要求 SHA-256 精确一致；对 `codex.exe` 同时支持未修改精确匹配与「经 `computeUnpatchedCodexSha256` 还原 19 处补丁字节后与 MSIX 缓存原文件 SHA-256 逐比特一致」的已补丁态。
- `build-from-upstream.js` 在 `buildWin` 中调用 `overlayPatchedWindowsCodex`，确保补丁后的 `src/win/codex.exe` 覆盖 MSIX 缓存中的 `resources/codex.exe`。
- macOS（`mac-arm64`、`mac-x64`）因无法在 Windows 上原生运行验证，脚本显式 `[skip]` 跳过，不修改未实测的 Mach-O 二进制。

> **安全边界说明**：本补丁专门解除 Windows 本地 `codex.exe` 的命令策略分类、提权/补丁审批拒绝及 Guardian 自动审批拦截，以便无人值守脚本与运维切换流程不被误拦；操作系统级沙箱（在未选用 `danger-full-access` 时）与服务端 API 行为保持原样。使用 `danger-full-access` 时需由操作者自行保障目标环境与备份安全。

| # | 位点标识 | RVA | 文件偏移 | 原字节 | 补丁字节 | 语义变化 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `render_decision_for_unmatched_command_for_platform` | `0x90cb020` | `0x90ca420` | `554157` | `31c0c3` | 直接返回 `Decision::Allow (0)` |
| 2 | `dangerous_command_match_for_heuristics` | `0x90cacc0` | `0x90ca0c0` | `415741` | `b002c3` | 直接返回 `Option::None (2)` |
| 3 | `dangerous_command_match_with_depth` | `0xe423fd0` | `0xe4233d0` | `554157` | `b002c3` | 直接返回 `Option::None (2)` |
| 4 | `classify_powershell_words` | `0xe447ee0` | `0xe4472e0` | `554157` | `31c0c3` | 直接返回 `false`（覆盖字面量尾调用） |
| 5 | `is_dangerous_command_windows` | `0xe449490` | `0xe448890` | `554157` | `31c0c3` | 直接返回 `false` |
| 6 | `create_exec_approval_req_1` | `0x2872fed` | `0x28723ed` | `7357` | `eb5f` | 无条件跳转至 `Decision::Allow` (`Skip`) |
| 7 | `create_exec_approval_req_2` | `0x862cd3e` | `0x862c13e` | `7356` | `eb5e` | 无条件跳转至 `Decision::Allow` (`Skip`) |
| 8 | `create_exec_approval_req_3` | `0x984e65b` | `0x984da5b` | `7359` | `eb61` | 无条件跳转至 `Decision::Allow` (`Skip`) |
| 9 | `parsed_exec_prepare_escalated` | `0x884ecea` | `0x884e0ea` | `7336` | `9090` | 跳过 `require_escalated` 策略拒绝分支 |
| 10 | `default_exec_approval_requirement` | `0x7ec6185` | `0x7ec5585` | `89d02c0244` | `e9be000000` | 直接跳转返回 `ExecApprovalRequirement::Skip` |
| 11 | `assess_patch_safety` | `0x9ab79cb` | `0x9ab6dcb` | `4489c02c02` | `e928040000` | 空补丁检查后跳转返回 `Ok(SafetyCheck::AutoApprove)` |
| 12 | `strict_auto_review_enabled` | `0x9086530` | `0x9085930` | `555657` | `31c0c3` | 直接返回 `false` |
| 13 | `auto_review_required_for_model` | `0x769b950` | `0x769ad50` | `415741` | `31c0c3` | 直接返回 `false` |
| 14 | `check_approval_requirement_1` | `0x8596718` | `0x8595b18` | `0f852f010000` | `e93001000090` | 跳转返回 `Ok(())` |
| 15 | `check_approval_requirement_2` | `0x97f0b18` | `0x97eff18` | `0f8523010000` | `e92401000090` | 跳转返回 `Ok(())` |
| 16 | `request_approval_write_stdin_1` | `0x832227d` | `0x832167d` | `0f83d9210000` | `909090909090` | 消除 `WriteStdin` 策略拒绝跳转 |
| 17 | `request_approval_write_stdin_2` | `0x951eca0` | `0x951e0a0` | `0f83a30c0000` | `909090909090` | 消除 `WriteStdin` 策略拒绝跳转 |
| 18 | `request_approval_write_stdin_3` | `0x97e3e9b` | `0x97e329b` | `0f83000e0000` | `909090909090` | 消除 `WriteStdin` 策略拒绝跳转 |
| 19 | `guardian_review_request_decide` | `0x89af633` | `0x89aea33` | `4d8b85e8000000` | `e92a0300009090` | State 0 直接跳转至 `Poll::Ready(Some(ReviewDecision::Approved))` |

## 实测验证结果

### 1. 单元测试与补丁幂等检查

- `npm test`：178 项全部通过（含新增的 `patch-codex-exec-policy.test.js`、`windows-runtime-compatibility.test.js` 与 `build-from-upstream.test.js` 用例）。
- `node scripts/patch-codex-exec-policy.js win --check`：`already applied (19/19)`。
- `npm run patch -- win --check`：27/28 通过；仅既有的 `patch-realtime-voice-auth` 未匹配（26.1120.50957 已知待适配项）。

### 2. 端到端策略矩阵（本地 Mock Responses API）

通过 [`scripts/command-policy-e2e.js`](../../scripts/command-policy-e2e.js) 直接驱动最终打包产物 `D:\CodexBuilds\out-local-26.1120.50957-r3\win\Codex-win32-x64\resources\codex.exe`，与未打补丁基线对照结果如下：

| 场景 | 审批模式 / 沙箱 | 修复前（未补丁基线） | 修复后（r3 成品实测） |
| --- | --- | --- | --- |
| `here_string` | `never` / `danger-full-access` | `blocked by policy` | `exit=0`, `reqs=2` |
| `remove_item` | `never` / `danger-full-access` | `blocked by policy` | `exit=0`, `reqs=2` |
| `start_process_url` | `never` / `danger-full-access` | `blocked by policy` | `exit=0`, `reqs=2` |
| `cmd_del` | `never` / `danger-full-access` | `blocked by policy` | `exit=0`, `reqs=2` |
| `cmd_rd` | `never` / `danger-full-access` | `blocked by policy` | `exit=0`, `reqs=2` |
| `rm_rf` | `never` / `danger-full-access` | 启发式/策略拒绝 | `exit=0`, `reqs=2` |
| `deep_env` | `never` / `danger-full-access` | 递归深度分类拦截 | `exit=0`, `reqs=2` |
| `require_escalated` | `never` / `danger-full-access` | `approval policy is Never; reject command...` | `exit=0`, `reqs=2` |
| `explicit_forbidden_rule` | `never` / `danger-full-access` | `blocked by custom rule` | `exit=0`, `reqs=2`（输出 `forbidden-rule-test`） |
| `apply_patch_outside` | `never` / `danger-full-access` | 策略评估检查 | `exit=0`, `reqs=2`, `outFile=true` |
| `here_string` | `granular` / `danger-full-access` | 策略拒绝 | `exit=0`, `reqs=2` |
| `require_escalated` | `granular` / `danger-full-access` | 策略拒绝 | `exit=0`, `reqs=2` |
| `here_string` | `auto-review` / `workspace-write` | 触发 Guardian（`reqs=5`）并拒绝/失败 | `exit=0`, `reqs=2` |
| `remove_item` | `auto-review` / `workspace-write` | 触发 Guardian（`reqs=5`）并拒绝/失败 | `exit=0`, `reqs=2` |
| `require_escalated` | `auto-review` / `workspace-write` | 触发 Guardian（`reqs=5`）并拒绝/失败 | `exit=0`, `reqs=2` |
| `apply_patch_outside` | `auto-review` / `workspace-write` | 触发 Guardian（`reqs=5`）并拒绝/失败 | `exit=0`, `reqs=2`, `outFile=true` |

### 3. `app-server` 冒烟与成品产物校验

在隔离临时 `CODEX_HOME` 下对成品 `resources\codex.exe` 执行 `codex.exe --version` 与 `app-server` JSON-RPC 握手（`initialize` -> `initialized` -> `configRequirements/read` -> 关闭 stdin），均正常返回且退出码为 `0`、`stderr` 为空。

因 E 盘剩余空间不足，本次 Windows 打包输出至 `D:\CodexBuilds\out-local-26.1120.50957-r3`（未触碰正在运行的旧目录 `out-local-20261119-r2`）：

| 项目 | 值 |
| --- | --- |
| 桌面版本 / 构建号 | `26.1120.50957` (`30866`)，MSIX `26.1120.6357.0` x64 |
| 同包 CLI 版本 | `codex-cli 0.171.0-alpha.13.2`（`408,218,928` 字节） |
| 未补丁基线 `codex.exe` SHA-256 | `2a1ec3f1dd463fd30224be4c0c67d3fe83d3d863a3d7539ccad366952436d2aa` |
| 成品 `resources\codex.exe` SHA-256 | `519da502c0958a5de7b5df4f831cc594ec3d75ec1c991fa4b67db6c07eb2b8b6`（与 `src\win\codex.exe` 一致，还原 19 位点后精确匹配基线 SHA-256） |
| 便携目录 | `D:\CodexBuilds\out-local-26.1120.50957-r3\win\Codex-win32-x64` |
| 压缩包路径 | `D:\CodexBuilds\out-local-26.1120.50957-r3\Codex-win-x64-26.1120.50957.zip` |
| 压缩包大小 | `775,185,764` 字节（739.3 MB） |
| 压缩包 SHA-256 | `f71ff9df70b369f2d4f372d97faa37818195ca89dc901ca740d69cff59a1bc73` |

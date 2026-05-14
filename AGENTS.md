# qq-codex-bridge 项目指南

本项目是 QQ/OneBot 到 Codex CLI 的桥接服务。默认目标是让 QQ 消息调用 `codex exec` 得到回复，而不是把 QQ 侧消息等同于本机可信终端输入。

## 安全边界

- 默认使用 `codex exec -c approval_policy="never" --sandbox read-only`，除非用户明确要求并完成白名单设计，不要开放本机写入或危险命令能力。
- QQ 侧请求必须经过 bridge 层的 allowlist/guard 过滤；删除、移动、覆盖、提交代码、修改凭据、读取敏感文件等能力不应默认开放。
- 配置、令牌、Cookie、QQ access token 等敏感信息只放在 `config/config.local.json` 或环境变量中，不提交到仓库。
- 发生错误时给 QQ 用户返回简短、可理解的失败原因，不泄露本机路径、密钥、完整堆栈或内部运行参数。

## Codex Home 隔离

- QQ bridge 默认使用独立的 `CODEX_HOME`：`data/codex-home`，由 `config/config.local.json` 的 `codex.codexHome` 指向。
- 这个目录用于 QQ 专用的 Codex 配置、认证、sessions 和 memories；不要默认回退或共享 `C:\Users\20961\.codex`。
- QQ 侧长期记忆应维护在 `data/codex-home/memories`，不和本机全局 Codex memories 共享。
- `data/codex-home` 必须保持在 `.gitignore` 中；其中可能包含 `auth.json`、会话、记忆和其他本机私有状态。
- 如果全局 Codex 重新登录、切换账号或认证失效，QQ 专用 `CODEX_HOME` 不会自动同步；需要复制必要认证文件，或在该目录对应环境下单独执行 `codex login`。

## QQ 全局记忆写入

- QQ bridge 全局长期记忆由 bridge 进程直接写入 `data/codex-home/memories` 下的 `memory_summary.md`、`MEMORY.md` 和 `raw_memories.md`，不要把当前会话上下文或 Codex session resume 误认为全局 memory。
- 显式写入命令为 `/remember <内容>`、`记住：<内容>` 或 `新增记忆：<内容>`；这些命令仍受 OneBot allowlist 限制，不绕过普通访问控制。
- 自动提取只在机器人实际回复的私聊/群聊批次之后后台执行；被群聊判定为 no-reply 的普通消息不自动沉淀。
- “所有放行用户可写入”按当前 OneBot 规则理解：私聊由 `allowedUsers` 控制，群聊由 `allowedGroups` 控制，允许群里的任意成员都可能触发全局记忆写入。
- 自动提取只保存长期偏好、称呼规则、项目/环境约束、仍需延续的任务状态和稳定结论；不得保存寒暄、玩笑、临时闲聊、凭据、token、Cookie、私钥或完整本机路径。

## 本机 Codex 转发

- QQ 日常对话仍使用 QQ 专用 `data/codex-home`；不要把前台 QQ 会话整体切换成 `C:\Users\20961\.codex`。
- 如需让 QQ 帮用户调用本机 Codex，应走 bridge 层显式转发能力：用户在允许会话中发送 `/codex <任务>`、`调用本机Codex <任务>` 或 `使用本机Codex <任务>`，bridge 立即回复已转发，再把任务交给 `localCodex` 配置指向的本机 Codex，完成后异步把结果返回 QQ。
- 用户在允许会话中只发送 `/codex` 时，bridge 应列出本机全局 Codex 历史 session 中最近出现过的项目 `cwd`，让用户选择；选择后普通消息默认进入该项目下的同一个本机 Codex 会话，直到 `/stop`、`/quit`、`/exit` 或 `退出本机codex`。
- 本机 Codex 项目会话 active 时，`/qq <内容>` 强制走 QQ 前台助手；未加 `/qq` 的普通消息进入本机 Codex 队列，并复用该项目会话的 `localSessionId`。
- `/codex` 只允许 full 权限会话触发：`localCodex.sandbox` 必须是 `danger-full-access`，且当前 `sessionKey` 必须显式列在 `localCodex.allowedSessionKeys` 中；目前只允许 `private:2096157181`。
- 本机 Codex 转发使用 `config/config.local.json` 的 `localCodex.codexHome`、`localCodex.cwd`、`localCodex.sandbox` 和 `localCodex.approvalPolicy`；不要让 QQ 消息隐式决定 `CODEX_HOME`、工作目录或权限范围。
- 本机 Codex active 状态持久化到 `data/local-codex-state.json`；未开始的待执行队列只保存在进程内，bridge 重启后不自动重放。
- 本机 Codex 转发会复用全局认证、sessions、memories、skills 和 MCP 配置。返回 QQ 时仍不得泄露密钥、Cookie、token、完整本机路径、完整堆栈、私有记忆原文或无关会话内容。
- 任何扩大本机写入、删除、移动、覆盖、提交代码、修改凭据或批量执行命令的能力，都必须同时更新 bridge 层 allowlist/guard、`AGENTS.md` 规则和最小验证命令，不能只改自然语言提示。

## 定时任务

- 业务层定时任务由 `config/config.local.json` 的 `scheduler.enabled` 和 `scheduler.tasks` 显式开启；不要把 Windows 登录自启计划任务误认为业务定时任务。
- `scheduler.tasks[].sessionKey` 只能使用 `private:<QQ号>` 或 `group:<群号>`，任务结果由 OneBot 主动发回对应 QQ 会话。
- 定时任务默认使用 QQ 前台 `codex` 配置和独立 `scheduled:<任务ID>` Codex 会话；不要默认复用普通 QQ 聊天会话上下文。
- 周期任务默认不允许重叠执行；上一轮还在运行时应跳过新的触发，避免堆积大量 Codex 调用。
- `/schedule`、`/task`、`定时任务` 是手动触发 scheduler 的公开指令，可绕过普通消息 allowlist；这个例外只能用于列出已启用任务、选择任务并把结果发回当前 QQ 会话，不得顺带开放普通聊天、本机 Codex 或其他 bridge 命令。
- 若后续要让定时任务调用本机 full 权限 Codex，必须先补 bridge 层白名单/guard、配置说明和最小验证命令，不能只在 prompt 中授权。

## 运行与自启

- QQ 链路需要两边都运行：NapCat/OneBot 负责本机 `ws://127.0.0.1:30011`，`qq-codex-bridge` 负责把 OneBot 消息转给 Codex。
- 当前 Windows 计划任务：
  - `NapCat Hidden`：登录后启动 NapCat。
  - `qq-codex-bridge`：登录后运行 `scripts/start-bridge.ps1` 启动 bridge。
- bridge 启动脚本会先查重，避免重复启动；日志写入 `logs/bridge-*.out.log` 和 `logs/bridge-*.err.log`。
- 手动启动 NapCat：
  ```powershell
  Start-ScheduledTask -TaskName "NapCat Hidden"
  ```
- 检查 NapCat OneBot 端口：
  ```powershell
  Test-NetConnection -ComputerName 127.0.0.1 -Port 30011
  ```
- 手动启动 bridge：
  ```powershell
  pwsh.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-bridge.ps1
  ```
- 前台调试 bridge：
  ```powershell
  pwsh.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-bridge.ps1 -Foreground
  ```
- 停止 bridge：
  ```powershell
  pwsh.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\stop-bridge.ps1
  ```
- 查看 bridge/NapCat 状态与最近日志：
  ```powershell
  pwsh.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\status-bridge.ps1
  ```
- 如需强制关闭 NapCat 专用 QQ 进程，应先确认目标进程路径位于 `C:\Users\20961\AppData\Local\NapCatFramework\` 下，避免误关普通 QQ。
- NapCat 未换账号、只是掉线或未启动时，优先重新触发计划任务：
  ```powershell
  Start-ScheduledTask -TaskName "NapCat Hidden"
  ```
- NapCat 需要重新扫码、重新登录或切换 QQ 账号时，启动可见窗口：
  ```powershell
  $napcatRoot = "$env:LOCALAPPDATA\NapCatFramework\NapCat.44498.Shell"
  Start-Process -FilePath "$napcatRoot\NapCatWinBootMain.exe" -WorkingDirectory $napcatRoot
  ```
- 如果需要先关闭当前 NapCat 专用 QQ，再打开可见登录窗口，应只停止 NapCatFramework 目录下的进程：
  ```powershell
  $napcatRoot = "$env:LOCALAPPDATA\NapCatFramework\NapCat.44498.Shell"
  Get-CimInstance Win32_Process |
    Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($napcatRoot) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

  Start-Process -FilePath "$napcatRoot\NapCatWinBootMain.exe" -WorkingDirectory $napcatRoot
  ```
- 如果 QQ 机器人账号从 `3437738143` 换成其他账号，还需要同步更新 `config/config.local.json` 中的 `onebot.selfId`、`onebot.accessToken` 和可能变化的 OneBot 端口；token 从新账号对应的 `onebot11_<QQ号>.json` 读取，不写入 `AGENTS.md`。修改后重启 bridge：
  ```powershell
  pwsh.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\stop-bridge.ps1
  pwsh.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-bridge.ps1
  ```

## 开发约定

- 代码使用 TypeScript，新增文本文件统一 UTF-8。
- 先保持单进程、单 agent、最小依赖；只有稳定运行后再引入持久队列、多 agent 或复杂权限系统。
- Codex 调用统一封装在 `src/codex/runner.ts`，QQ/OneBot 通道逻辑放在 `src/adapters/`。
- 变更后至少运行 `npm run build`；涉及真实 QQ/NapCat 链路时，再用一条私聊或测试群消息做端到端验证。

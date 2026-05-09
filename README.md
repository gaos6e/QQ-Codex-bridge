# qq-codex-bridge

把 QQ/OneBot 消息转给本机 Codex CLI，并把 Codex 的最终回复发回 QQ。

## 快速开始

```powershell
npm install
npm run build
npm run codex:ping
```

复制配置文件后按需修改：

```powershell
Copy-Item -LiteralPath .\config\config.example.json -Destination .\config\config.local.json
```

启动桥接服务：

```powershell
npm run dev
```

## 当前默认设计

- QQ 通道：OneBot 正向 WebSocket，默认连接 `ws://127.0.0.1:30011`。
- QQ 前台 Codex：默认调用 QQ 专用 `CODEX_HOME` 下的 `codex exec`，用于日常对话。
- 本机 Codex 转发：允许的私聊会话可用 `/codex <任务>`、`调用本机Codex <任务>` 或 `使用本机Codex <任务>`，bridge 会先回复已转发，再把后台结果发回 QQ。
- 本机 Codex 项目会话：只发 `/codex` 会列出最近的本机 Codex 项目；选择后普通消息默认进入该项目的同一个本机 Codex 会话，`/qq <内容>` 临时回前台，`/stop` / `/quit` / `/exit` 退出。
- Clawvard 显式命令：`/sbti` 后台执行虾格测试，`/pet` 提供显式宠物命令；不会把对应 skill 安装进 QQ Codex，也不会让宠物插入普通聊天。
- 定时任务：`scheduler.tasks` 可按 cron 或固定间隔触发 Codex 任务，执行结果发到指定 `private:<QQ号>` 或 `group:<群号>`。
- 手动触发：任意能发到 bot 的 QQ 用户都可发送 `/schedule`、`/task` 或 `定时任务`，选择已启用任务后结果发回当前 QQ 会话；这不会开放普通聊天 allowlist。
- 权限：默认 `read-only` + `approval_policy="never"`，适合先做聊天和查询验证。
- 会话：第一版只保留进程内最近几轮上下文，后续再持久化到 SQLite。

## 配置

主要配置在 `config/config.example.json`，本机私有配置放在 `config/config.local.json`。

关键项：

- `codex.cwd`：Codex 的工作目录。
- `codex.sandbox`：建议初期保持 `read-only`。
- `codex.enableSearch`：是否给 Codex CLI 添加 `--search`。
- `localCodex.*`：显式本机 Codex 转发配置；`/codex` 只给 `danger-full-access` 且列入 `allowedSessionKeys` 的会话使用，active 状态默认保存到 `localCodex.statePath`。
- `clawvard.*`：`/sbti` 和 `/pet` 的外部 API 配置；`/pet` 的 Bearer token 只从 `clawvard.agentToken` 或 `clawvard.agentTokenEnv` 指向的环境变量读取，不通过 QQ 消息保存。
- `scheduler.enabled` / `scheduler.tasks`：业务层定时任务。任务支持 `cron`，也支持 `intervalMs` 或 `intervalMinutes`；默认用独立 `scheduled:<任务ID>` Codex 会话，避免污染普通 QQ 聊天上下文。cron 表达式支持 5 位或 6 位，5 位时最小粒度是分钟，6 位时第一位是秒。
- `onebot.wsUrl`：NapCat/OneBot WebSocket 地址。
- `onebot.allowedGroups` / `onebot.allowedUsers`：空数组表示不限制。

定时任务示例：

```json
{
  "scheduler": {
    "enabled": true,
    "timezone": "Asia/Shanghai",
    "tasks": [
      {
        "id": "daily-brief",
        "enabled": true,
        "sessionKey": "private:123456789",
        "cron": "0 9 * * *",
        "prompt": "请生成一条 200 字以内的每日提醒。"
      }
    ]
  }
}
```

## 单次测试

不连接 QQ，直接测试 Codex 调用：

```powershell
npm run codex:ping -- "你好，简短介绍你是谁"
```

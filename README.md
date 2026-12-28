# opencode-workbuddy

面向 OpenCode 2 的第三方 WorkBuddy 模型插件。通过腾讯官方 `@tencent-ai/codebuddy-code` 的 ACP 标准输入输出接口连接国内站账号。使用 Node.js 22.13+，Windows 默认从 `%ProgramFiles%\nodejs\node.exe` 启动。已在 Windows、Node.js 24.14.1 和 OpenCode 2.6.7 上验证登录、模型发现和配置加载。

## 使用

1. 在 OpenCode 的 `/connect` 中选 **WorkBuddy → 腾讯 WorkBuddy Code CLI（国内站）**。已有 CLI 登录时自动复用，否则在浏览器确认授权。腾讯凭据由 CLI 管理，OpenCode 保存本地连接标记。
2. 打开模型选择器，搜索 `WorkBuddy`。同名模型可通过 ID 和名称后的积分倍率区分。列表和倍率由 CLI 提供，实际可用额度及计费以腾讯账号为准。`x0.00` 也可能因账号额度不足而不可用。
3. 在支持的模型上切换推理档位。模型列表在连接、插件加载时更新；腾讯调整目录后可以用 `/reload` 刷新。

## 0.2.0：由 OpenCode 管理上下文

每个 CLI 进程在 `~/.local/share/opencode-local/workbuddy-runtime/` 下使用独立的配置目录、项目配置和空工作目录。`--setting-sources none` 关闭用户和项目配置加载；启动环境关闭自动记忆、父目录规则、Git 上下文、插件安装与后台管理、计划任务及额外 MCP。默认复用系统 CodeBuddy CLI 的登录状态（`system`）。独立登录环境（`isolated`）使用该目录下的 `account/`。企业策略仍然适用。

OpenCode 的系统消息按原顺序去除完全相同的块，通过 `--system-prompt-file` 传给 CLI。文件位于本次请求的私有目录中，进程正常退出后随目录清理。宿主异常退出可能留下临时文件。用户文本和历史记录不重复附带系统消息。以 `/` 或 `!` 开头的文字按用户消息传递。工具列表、规则或权限变化时，终止旧的工具等待，按 OpenCode 最新记录创建新请求。

工具由腾讯 CLI 通过 `DelegateTool` 请求。当前会话已注册工具的普通转交请求只允许一次，实际执行由 OpenCode 检查权限。插件拒绝持续授权、额外安全审批、原生文件和终端请求。对话内容、相关历史、工具定义和工具结果会通过腾讯 CLI 发往所选服务。ACP 仍经过腾讯客户端，客户端与服务端的内部协议提示、企业策略和上下文管理可能生效；这些配置不提供操作系统级沙箱。

每个新对话轮次启动独立 CLI，利用 `session/inject_history` 恢复文字和工具历史，工具返回期间保留原进程。首条回复有启动延迟。单次 ACP 请求最长 60 分钟，等待工具结果最长 45 分钟。支持本轮内嵌图片；历史图片和工具返回的图片不重放。上下文优先采用 CLI 返回的默认窗口，其次使用输入上限；未提供时按 128000 处理。未提供输出上限时，插件向 OpenCode 声明 16384。

## 安装与维护

在克隆后的项目目录中执行 `npm ci --omit=optional --ignore-scripts`。OpenCode 直接加载项目目录，请保留该目录和 `node_modules`。将以下两项合并到 `~/.config/opencode/opencode.jsonc`，把示例路径替换为实际项目路径并保留其他配置：

```json
{
  "providers": {
    "workbuddy": { "name": "WorkBuddy", "package": "aisdk:workbuddy-acp-ai-provider" }
  },
  "plugins": [
    { "package": "file:///D:/plugins/opencode-workbuddy" }
  ]
}
```

- `npm run doctor`：通过官方 CLI 读取当前账号的模型目录，不发送聊天请求。
- `node doctor.js --login`：未登录时发起国内站浏览器授权。
- `npm test`：离线测试插件、模拟对话、工具回传、取消和额度错误处理。
- 断开连接：在 OpenCode 中断开 WorkBuddy。腾讯 CLI 仍保留自己的登录状态。移除插件时仅删除上面的提供商和插件条目。

插件不搬迁桌面聊天、记忆、技能、定时任务，也不提供 Kiro 的余额面板。CLI 可在系统用户目录保留登录状态。

参考：[腾讯 WorkBuddy Code CLI 安装和登录](https://www.tencentcloud.com/zh/document/product/1316/84415) · [腾讯 ACP](https://www.codebuddy.ai/docs/zh/cli/acp) · [OpenCode 插件](https://opencode.ai/docs/build/plugins)

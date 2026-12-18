# 独立服务端部署

## 推荐拓扑

当前选择单用户、每个仓库宿主独立存储。UI 可以在另一台机器。工作区扩展、Git、SQLite、CLI 和自动 Agent 运行在仓库机器上。两条接入路径共用同一套 Core 和 schema。

| 场景 | 连接方式 | 取舍 |
|---|---|---|
| 本地 IDE | 扩展启动随包的 Node 子进程 | 不要求常驻服务 |
| 远程完整代码审查 | IDE Remote SSH + 远程工作区扩展 | 保留远端真实文件、语言服务与 Git 语义 |
| 独立远程服务或脚本 | SSH 标准输入输出 + reviewhub serve | 按连接启动，断线可重连，持久状态留在服务端 |
| Agent 主动读取 | 同宿主 MCP stdio 或经受控 SSH 转发 stdio | 不会主动唤醒 Agent |
| 未来浏览器、多人协作、网关 | 常驻 HTTPS 服务 | 需要额外的用户身份、仓库授权、并发、审计与运维设计，当前没有实现 |

需要远程部署时建议先用前两种远程方式。当前 VSIX 自带 CLI，走工作区宿主，不会直接连接任意 TCP 服务。独立服务端可以单独升级和运行，客户端与服务端需保持 v1 协议和数据库迁移兼容。不同机器不直接共享 SQLite 或假设路径互通。

插件使用 Codex 自动修复时，工作区宿主通过标准输入输出复用临时 app-server 会话，空闲 15 分钟后退出。Remote SSH 在远端运行这些进程，无需额外开放端口。独立服务端及只读问答不共用此写入会话。

## 安装服务端

将构建产物 `reviewhub-server-0.2.16.tgz` 复制到目标机器。在普通用户的独立目录里解包，目录放在业务仓库外。系统需能从 PATH 运行 Git 和 Node.js 22.13+。示例使用 POSIX shell。

```sh
mkdir -p "$HOME/apps/reviewhub"
tar -xzf reviewhub-server-0.2.16.tgz -C "$HOME/apps/reviewhub" --strip-components=1
node "$HOME/apps/reviewhub/dist/cli.js" --help
node "$HOME/apps/reviewhub/dist/cli.js" reviews list --repo /srv/project
```

也可以安装到独立前缀，例如 `npm install --prefix ~/apps/rh --ignore-scripts --offline --no-audit --no-fund ./reviewhub-server-0.2.16.tgz`，使用前缀下的 node_modules/.bin/reviewhub。Windows PowerShell 可用 `tar.exe -xzf .\reviewhub-server-0.2.16.tgz`，随后运行 `node .\package\dist\cli.js --help`。版本更新前停止所有写入并备份数据目录。

### 从另一台机器访问

示例将已配置好密钥和主机校验的 SSH 别名记为 review-host。服务端命令固定到单个已授权工作树。仓库路径由部署者指定。不要用来自评论、任务或请求的参数拼接远程命令。

```sh
printf '%s\n' '{"schemaVersion":1,"requestId":"1","op":"list"}' |
  ssh -T review-host 'node "$HOME/apps/reviewhub/dist/cli.js" serve --repo /srv/project'
```

也可在目标主机直接执行同一个 serve 命令，保持标准输入流打开。每行一个 UTF-8 JSON 请求，可重复发送。每行响应包含相同的 requestId、schemaVersion，以及 result 或 error。示例请求如下。

```jsonl
{"schemaVersion":1,"requestId":"1","op":"create","title":"API","scopes":[{"kind":"working"},{"kind":"directory","path":"src"}]}
{"schemaVersion":1,"requestId":"2","op":"state","id":"REVIEW_ID"}
{"schemaVersion":1,"requestId":"3","op":"compare","id":"REVIEW_ID","path":"src/api.ts"}
{"schemaVersion":1,"requestId":"4","op":"enqueue","id":"REVIEW_ID","ids":["COMMENT_ID"],"mode":"manual","key":"round-2"}
{"schemaVersion":1,"requestId":"5","op":"task.claim","id":"TASK_ID","agent":"external"}
```

服务端按连接串行处理。长任务执行期间使用第二条连接查看状态或取消。服务端默认拒绝启动 AI。独立的 serve 接口不开放 Claude Code 或 CodeBuddy。只有部署者显式指定 `serve --repo /srv/project --allow-codex`，并由受信客户端分别提交 mode=codex 的 enqueue 及 task.run，才会运行。请只授权可信同一用户访问，勿把标准输入输出包装成公开网页接口。部署结构只依赖 SSH 现有认证及操作系统账户权限。未实现多租户防护、外部 Agent 身份验证和任意工作区自动同步。

### IDE 和 Agent

- CodeBuddy CLI 在仓库所在机器运行。IDE 使用 `reviewhub.codebuddy`，命令行可用 `REVIEWHUB_CODEBUDDY` 指定路径。Windows 支持直接配置可执行文件或 npm 全局安装的 `codebuddy.cmd`。对后者插件会读取 npm 包的入口并用 Node 直接运行。
- macOS、Linux 在本地 IDE 安装 VSIX。图形会话 PATH 缺少 Node 时指定 `reviewhub.node`。Windows 使用 node.exe，Codex 配置指向可直接执行的程序，避免 .cmd 包装脚本。扩展以 argv 启动子进程。
- Remote SSH 先连接目标，在远程窗口打开远端仓库根目录，确认扩展安装在远程环境。输出面板 ReviewHub 显示宿主平台与连接类型。在远端终端用同一账户验证 `git rev-parse --show-toplevel`、`node -v` 和 `reviews list --repo .`。VSIX 和独立 CLI 只有使用相同数据目录、仓库工作树与宿主身份才能共享任务。远端未装语言插件时需在该宿主配置所需语言服务。
- 将 MCP 客户端的 command 设为宿主 Node，可执行参数数组设为 `["/opt/reviewhub/dist/cli.js","mcp","--repo","/srv/project"]`。实现 stdio 协议版本 2025-06-18，提供 list_reviews、list_comments、get_comment、get_task、get_review_status、claim_task、reply_comment、submit_fix。在目标机没有工作树访问能力的 Agent 应使用手动导出。需在任务宿主领取和回报，检查目标工作树映射，禁止把宿主绝对路径直接套用到其他机器。
- 建议先用纯手动任务验证全流程。启用自动派发前在同一账户检查 `codex --version`、`codex login status` 和 `codex exec --help`。可用 REVIEWHUB_CODEX 指定程序。自动任务使用工作树 cwd、workspace-write、结构化结果和临时会话，传递评论及代码片段给所配置的 Agent，遵循该 Agent 的数据政策与网络设置。新自动任务的 `fixScope.includeRelated` 为 true 时，`allowedPaths` 是起点，可按需修改同一工作树内的相关代码和测试。没有该字段的任务仍严格核对路径列表。Fix Scope 是可审计约定。外部工具和同一系统账户仍能修改其他文件，建议在独立账户或隔离工作树运行。

## 数据和维护

| 系统 | 默认目录 |
|---|---|
| Linux | $XDG_DATA_HOME/reviewhub 或 ~/.local/share/reviewhub |
| macOS | ~/Library/Application Support/ReviewHub |
| Windows | %LOCALAPPDATA%\\ReviewHub |

使用 REVIEWHUB_HOME 或宿主用户设置 reviewhub.dataDir 显式指定相同的本机私有目录。POSIX 新目录权限 0700，数据库和导出文件默认 0600，Windows 继承用户目录 ACL。禁止使用公共可写目录、业务工作树或跨机共享盘。数据库包含文本快照、评论、审查与任务，tasks/ 下有明文任务包和自动结果。停止 IDE 扩展、CLI 及任务后，整体备份或迁移该目录，包含 WAL 和 SHM。清理时先确认无活动任务且备份可用，可将专用目录整体移入归档，重新启动会创建全新独立状态。暂不自动裁剪历史或跨主机复制身份。

MCP、报告 schema 与 serve 均不允许 Agent 最终验收。人通过 IDE 或交互 CLI 验收。内部 rpc 是扩展与本机受信进程之间的接口。同账户下能运行任意命令或改写 SQLite 的程序仍能绕过业务流程。对不可信 Agent 应隔离系统账户，只授予受限协议访问。

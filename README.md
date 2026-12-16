# ReviewHub

ReviewHub 是一款在 **VS Code 和 Cursor** 中使用的 Git 代码审查工具。你可以检查尚未提交的改动，也可以选一个没有任何改动的模块，从头梳理它的实现。整个过程无需创建 PR、提交代码或推送到远端。

读代码时，选中一段实现就能向 AI 追问调用关系。发现问题后，可以先记下评论，也可以立即交给 Agent 修复。修复完成后，你可以单独查看这轮改动，决定是否解决评论。

[快速开始](#快速开始) · [审查范围](#审查范围) · [代码问答](#代码问答) · [派发与验收](#派发与验收) · [远程部署](docs/deployment.md) · [验证记录](docs/implementation-status.md)

## 核心特性

| 你想做什么 | ReviewHub 如何支持 |
| --- | --- |
| 审查新改动或已有模块 | 检查工作树和历史版本的差异，或选择任意目录和文件。可以把本次改动和相关模块放进同一次审查。 |
| 读懂一段代码的上下文 | 在原生编辑器阅读完整源码，使用 F12、查找引用和导航历史。也可以从独立的仓库文件树打开相关文件，或按路径搜索。 |
| 边读边问 AI | **问 AI** 在代码旁打开只读对话，支持连续追问、切换选区和点击回答中的源码引用。提问不会创建修复任务。 |
| 在任意代码段讨论问题 | 对未改动的行、跨行选区或中文代码添加评论，设置严重程度并在线程中回复。代码移动后尝试重新定位，无法确定时保留原文供核对。 |
| 暂停审查，稍后继续 | 按文件内容记录进度。已审文件发生变化后会标为待复查。审查、评论和任务保存在仓库所在机器，重启后可以继续。 |
| 立即或批量交给 Agent | 单条发送、多选发送或汇总剩余草稿。可用 Codex CLI 自动执行，也可导出 Markdown 或 JSON，交给其他 Agent 处理。 |
| 核对修复并人工验收 | 对比任务执行前后的代码，逐条查看处理结果、测试报告和范围告警。最终由你解决或重新打开评论。 |

## 快速开始

1. 在**仓库所在机器**准备 Git 和 Node.js 22.13+，建议使用 Node 24。首次体验可以只用本地审查和手动派发，无需安装 AI 工具或独立服务端。
2. 登录有仓库访问权限的 GitHub 账号，在 [最新发行版](https://github.com/HeavenKnows/ReviewHub/releases/latest) 的 **Assets** 中下载 `reviewhub.vsix`。在 Cursor 或 VS Code 按 `⌘⇧P`（Windows 和 Linux 用 `Ctrl+Shift+P`），执行 **Extensions: Install from VSIX…**，选中下载的文件。如果提示重新加载窗口，按提示操作。
3. 打开受信任的 Git 工作区，执行 **ReviewHub: 新建审查**。如果想先看看项目结构，选择 **模块**，勾选相关文件夹和文件，例如 `src/`、`tests/` 和 `package.json`。
4. 在左侧 **代码审查** 中打开文件。选中一段已保存的代码，右键选择 **ReviewHub: 添加评论**，输入意见并选定严重程度，再点 **保存**。这一步只保存草稿。
5. 阅读完一个文件后执行 **标记为已审**。下次可通过 **切换审查** 返回这次审查。

如果 IDE 找不到 Node，请在仓库宿主的用户设置中将 `reviewhub.node` 指向可执行文件。使用 Remote SSH 时，在远程扩展宿主安装插件，并配置远端路径。详见[部署指南](docs/deployment.md)。

## 审查范围

| 新建审查 选项 | 适用场景 |
| --- | --- |
| **工作树改动** | 对比创建审查时的 HEAD 和当前磁盘内容，包含暂存、未暂存及未被忽略的未跟踪文件。 |
| **模块** / **指定文件** / **整个仓库** | 递归检查目录、指定文件或全仓库可读文本，包括没有改动的代码。 |
| **工作树改动 + 模块** | 同时查看本次改动和相关模块，重合的文件只列一次。 |
| **暂存区** | 只看创建审查时已暂存的内容，排除未暂存的修改。 |
| **对比两次提交** / **从分支共同祖先对比** | 比较两个指定版本，或从两个分支的共同祖先比较到目标分支。 |

使用 **查看差异** 查看审查基准与目标快照的差异。暂存区和历史版本比较在创建时冻结。已删除文件可以从差异左侧阅读。历史审查和基准侧的评论仅供讨论，历史虚拟文档不提供实时语义导航。

### 跨目录审查一个模块

例如，登录流程分散在 `src/auth/`、`api/session/` 和 `tests/login.test.ts`。在 **新建审查 → 模块** 中搜索路径，勾选第一个文件夹，清空搜索条件后继续勾选其他位置。按 Enter 确认，给这次审查命名为“登录流程”。一次审查中的所有路径都来自同一个 Git 仓库。

- 在 **审查范围** 右侧点 **+** 可以继续批量添加。也可以在 **仓库文件** 中点文件夹或文件旁的 **+**。范围重叠时，同一个文件只显示一次。刷新时会包含所选目录中的新增源码。
- 点击模块文件默认打开普通源码，已删除文件显示删除前的只读内容。需要对比时，点文件旁的 **查看差异**。在组合模式中，只有模块范围外的工作树改动会自动标记改动行。

### 查看范围外的文件

例如，你正在审查 `src/auth`，想确认登录失败时调用方如何响应。可以直接跳到引用，也可以展开侧栏底部的 **仓库文件**，点击放大镜或执行 **ReviewHub: 查找仓库文件**，输入文件名或相对路径。已在审查中的文件标有 **已加入审查**。

- **只查看**：打开文件和使用 问 AI 都不会改变审查范围。工作树审查打开真实文件，历史审查打开对应目标快照。
- **加入审查**：在活动工作树审查中，点击文件旁的 **+**，或直接在该文件保存评论。移除审查范围会保留已有评论。
- **刷新文件列表**：执行 **刷新快照**。列表基于最近一次快照，默认排除忽略文件及依赖目录。

## 代码问答

在活动的工作树审查中，选中已保存的代码，右键 **ReviewHub: 问 AI** 或点击编辑器标题栏的星光图标。未选中时使用光标所在行。右侧面板显示文件路径和行号，点击可预览选区。先试着问“这段代码在什么条件下执行？”，再追问“上游调用者如何处理失败？”。按 Enter 发送，Shift + Enter 换行。可随时停止本轮请求。

- 第一次发送时需要确认。问答调用仓库宿主的 Codex CLI，使用临时会话和 `--sandbox read-only`。会向配置的模型提供问题、选区及最近 6 轮问答，CLI 还可以查阅仓库里的其他文件。请留意模型费用、敏感代码及该 CLI 自身的工具配置。若找不到 CLI，请设置宿主上的 `reviewhub.codex`。
- 选区上限 16,000 个字符。面板保留打开时的选区快照，换文件或修改代码后再次执行 **问 AI** 更新选区。点击回答中可识别的仓库内文件行号，可跳回源码。历史选区不会逐段重发，每轮历史回答最多携带 4,000 个字符。关闭面板、清空对话或切换审查会清除对话上下文。
- 问答不会新增评论、扩大审查范围或启动修复任务。跳转到同仓库范围外的正常源文件，仍能评论或提问。保存评论才会自动追加文件。外部库、被忽略的文件及不支持的内容默认不显示入口。

## 派发与验收

假设你发现了三个问题。第一个会阻塞登录，可以先用 **保存并派发** 单独派发。继续审查时把另外两个保存为草稿，再用 **派发全部待处理评论** 合成第二个任务。已经派发的第一条不会重复进入第二个任务。只想处理部分草稿时，在侧栏多选后使用 **派发选中评论**。

### 选择处理方式

| 模式 | 发送后会发生什么 |
| --- | --- |
| **手动派发** | 生成任务并等待领取。用 **复制任务提示词** 复制提示词，或用 **导出任务** 复制宿主上的任务包目录路径。需要由你将内容交给 Agent。 |
| **Codex CLI** | 在你确认工作树和允许修改的路径后启动 Codex。需在仓库宿主安装并登录，可能产生费用。同一工作树同时只运行一个受管理的写入任务。 |

### 检查本轮修复

1. **查看任务状态** 展示每条评论的处理结果、Agent 自报的测试结果及 ReviewHub 实际观察到的变更。若没有实际改动、报告过期或出现超范围修改，请先检查告警。
2. **验收修复** 仅比较领取任务前和提交报告时的快照。这个时间段内你或其他工具做的修改也可能出现在差异中。允许修改的路径用于事后核对，无法强制隔离所有写入。
3. 确认修复后执行 **标记为已解决**。需要继续处理时先用 **重新打开评论** 将评论恢复为草稿，再派发，旧任务记录会保留。如果原评论定位已过期，选中新位置后执行 **重新定位到选区**。
4. **完成审查** 会提示尚未解决的评论及未审或待复查的文件。ReviewHub 不会自动提交、推送或重置工作树。

## 服务端与 CLI

独立部署包 `reviewhub-server-0.2.3.tgz` 包含已打包的 Node 入口与协议，无运行时 npm 依赖。可与扩展分开安装。详见[部署方案和远程命令](docs/deployment.md)。

- **独立服务端**：在仓库所在机器运行 `reviewhub serve --repo /path/to/repo`，可通过 SSH 标准输入输出访问，无需开放额外的 HTTP 端口。
- **MCP**：使用 `reviewhub mcp --repo /path/to/repo`，让兼容客户端查询审查、领取任务、回复评论和提交修复报告。MCP 接口不提供最终验收操作。

下面以手动任务为例。将示例路径和 ID 换成仓库中的实际值。使用源码时，可将 `reviewhub` 替换为项目中的 `node dist/cli.js`。

```sh
reviewhub reviews create --repo . --title "登录校验" --scopes '[{"kind":"working"},{"kind":"directory","path":"src"}]'
reviewhub reviews list --repo .
reviewhub reviews get REVIEW_ID
reviewhub reviews refresh REVIEW_ID
reviewhub comments add --review REVIEW_ID --path src/login.ts --range 0,0,0,6 --body "处理空值" --severity warning
reviewhub comments list --review REVIEW_ID --status draft --json
reviewhub tasks create --review REVIEW_ID --comments COMMENT_ID --mode manual --key round-1
reviewhub tasks export TASK_ID --format markdown
reviewhub tasks claim TASK_ID --agent local-agent
reviewhub tasks report TASK_ID --input result.json
reviewhub tasks get TASK_ID
reviewhub tasks diff TASK_ID --path src/login.ts
reviewhub comments resolve COMMENT_ID
reviewhub comments reopen COMMENT_ID
```

- 省略 `--comments` 派发全部待发送评论。额外写入文件用 `--allow tests/login.ts,src/check.ts` 明确指定，精确匹配。CSV 参数不支持路径中的逗号，可用服务端 JSON 数组。相同审查内复用 `--key` 返回原任务。
- 默认输出 JSON。范围是 0 起始 UTF-16 的起始行、起始列、结束行、结束列，结束位置不含。Markdown 显示 1 起始行号。多行选区内部按 LF 比较，hash 为实际文件字节的 SHA-256。CLI 可传 `--hash` 以拒绝过期选区。
- [任务包](schemas/task.v1.json)和[报告](schemas/report.v1.json)使用 schemaVersion 1。先领取再改动，以领取返回的 beforeSnapshotId 为准。报告须覆盖每个 ID 和 revision。outcome 支持 fixed、partial、blocked、not_addressed。测试未运行时说明原因。报告不得包含 resolved。
- `tasks create --mode codex` 直接启动，`tasks run TASK_ID` 启动已授权的 Codex 队列项。启动失败的排队任务可取消后用手动模式重发。一个工作树同时只有一个受管理写入者。自动执行最多等待锁 30 分钟。
- `tasks cancel TASK_ID` 可取消排队任务或请求停止自动进程。手动任务无法强停，确认写入者已停止后才用 `--stopped`。手动任务通过 `tasks heartbeat TASK_ID` 续租。自动任务超过 2 分钟、手动任务超过 24 小时无心跳时，下次访问会标记 interrupted，保留锁直至人工检查并取消。不会自动重试、撤销修改或提交。
- `comments resolve/reopen/edit` 走终端交互确认，MCP 不提供这些操作。Agent 协议和本地受信 UI 的权限边界详见部署文档。

## 构建与验证

推送代码到 GitHub 后，[ReviewHub 工作流](https://github.com/HeavenKnows/ReviewHub/actions/workflows/test.yml) 会在 Linux、Windows 和 macOS 上测试并打包。仅在本地执行 `git commit` 不会触发云端构建。

- **试用开发版**。打开对应提交的工作流运行记录，在 **Artifacts** 下载 `ReviewHub`，解压后安装其中的 `reviewhub.vsix`。
- **发布正式版**。确认 `package.json` 和锁文件中的版本号已更新，将对应提交的 `v<版本号>` 标签推送到 GitHub。三个平台测试通过且标签与插件版本一致后，工作流会在 [Releases](https://github.com/HeavenKnows/ReviewHub/releases) 发布同一份 Linux 构建的插件、独立服务端包和 `SHA256SUMS`。普通分支推送不会创建发行版。

也可以在本地构建和验证。

```sh
npm ci --ignore-scripts
npm test
npm run package
npm run server
npm run smoke -- code
npm run smoke -- cursor
node scripts/codex-probe.cjs
```

默认测试离线，仅使用临时仓库。最后三个命令按需运行，前两个启动已安装 IDE 的隔离实例，最后一个需要真实 Codex CLI、POSIX shell 和本地回环端口，使用固定响应服务。IDE 测试仅为临时夹具禁用工作区信任提示，测试后关闭临时实例。无须修改全局配置。

## 数据存储与使用限制

- **本地存储**：SQLite 数据库、任务包和源码快照默认保存在仓库宿主的用户数据目录，可用 `reviewhub.dataDir` 或 `REVIEWHUB_HOME` 指定。快照可能包含审查范围外的文件。请勿在含有不宜持久化内容的仓库中使用。
- **文件支持**：当前面向单用户和中小型受信仓库。单文件上限 2 MiB，跳过二进制、非 UTF-8 文本、符号链接、子模块及 Git LFS 指针。
- **验证范围**：已在 macOS 本地验证 VS Code、Cursor 和独立服务包。GitHub Actions 在 Windows、Linux 和 macOS 验证构建与自动测试。跨机器 SSH 界面仍需实际环境验证。详见[实施与验收记录](docs/implementation-status.md)。

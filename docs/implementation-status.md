# ReviewHub v0.2.2 实施与验收记录

## 2026-12-16 · v0.2.2

- 左侧增加默认折叠的 Repository Files，按目录浏览或按路径快速搜索。工作树使用真实文档，历史审查读取目标快照。浏览与添加范围分离。
- 14 组离线测试通过，新增目录索引、同名文件、Unicode 和历史快照读取测试。Cursor 隔离实例验证打开仓库视图、快速选择范围外文件、显式加入不同文件，读回审查范围符合预期。

## 2026-12-16 更新

- 增加编辑器 Ask AI 只读多轮问答、选区预览、源码引用跳转、停止和清空。修正编辑器右键参数处理，按工作树可用源码列表展示入口，跳转到范围外的仓库源码可以评论。
- 12 组离线测试通过。Cursor 隔离实例验证安装、打开问答面板、通过引用跳转到范围外未修改文件、使用原生评论输入框保存中文评论并自动扩展范围。
- `node scripts/codex-probe.cjs --ask` 使用真实 Codex CLI 0.177.4 和回环固定响应验证两轮问答，第二轮携带首轮上下文，工作树保持不变。未向在线模型发送用户源码，未人工验收真实模型回答质量。

## v0.2.0 基线

2026-12-15。当前交付为单用户开发预览。使用临时仓库及临时 IDE 用户目录，未向真实业务仓库写入，未修改用户全局 Git 或 IDE 配置，未部署到外部服务器。

## 技术验证与决策

- macOS 15.7.3 arm64，Git 2.39.5，Node 24.3.0，内置 SQLite 3.50.1。临时仓库验证 Git NUL 分隔路径、中文和 CRLF，SQLite WAL 可用。当前 Node 把 node:sqlite 标记为实验性。选择 TypeScript、npm lockfile、esbuild，将 CLI 与扩展分别打包。仓库宿主的独立 Node 进程处理 SQLite，避开 Electron ABI 和扩展宿主同步扫描。主机标识为首次迁移生成的 UUID，和 canonical root、common Git 目录组合标识工作树。
- SQLite 迁移位于 src/store.ts，使用 user_version、外键、单写者唯一索引、busy_timeout 和 BEGIN IMMEDIATE。评论、范围和锚点以版本化审查记录聚合存储，任务单独建表。源码以 SHA-256 去重，不使用临时 Git index 或 Git 引用。整次采集重复读取并比较，发生竞争重试，再失败则拒绝提交快照。该机制无法提供文件系统原子性。
- 初次 IDE 测试发现临时 Git 环境变量不完整，导致 rev-parse 和 no-index diff 失败。Git 子进程现在单独整理环境。早期报告处理重复插入同一快照导致事务回滚，已统一为单次写入。两项均通过回归。语义导航用 TypeScript 导入符号验证，未验证全部语言和每个调用位置。
- UI 复用[原生扩展 API](https://code.visualstudio.com/api/references/vscode-api)及[工作区扩展宿主](https://code.visualstudio.com/api/advanced-topics/remote-extensions)。独立服务端与 MCP 共用 CLI 和事务接口。MCP 采用[标准输入输出传输](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)。Codex 适配器采用[非交互执行](https://developers.openai.com/codex/noninteractive/)，测试通过[自定义模型服务](https://developers.openai.com/codex/config-advanced/)返回固定事件。
- 远程部署优先 IDE Remote SSH 和按 SSH 连接启动独立进程。没有常驻 HTTP 服务，无需开放额外入站端口。每台主机负责自己的状态，未提供跨主机任务写入、账户管理或数据同步。详见[部署文档](deployment.md)。

## 验收证据

| 编号 | 结果 | 证据或限制 |
|---|---|---|
| A01、A02、A06 | 本地自动化通过 | VS Code 1.137.0 和 Cursor 3.30.14（VS Code API 1.147.0）均在隔离目录安装 VSIX 并激活。每个宿主均返回 1 个跨文件定义、3 个引用。已验证真实文件定位 emoji 选区、原生差异编辑器和标记已审查的持久化。未人工点击 F12 或逐个菜单。 |
| A03–A05、A15 | 通过 | 真实 Git 夹具，涵盖 index 与磁盘内容不同、未跟踪、忽略、删除、同内容改名、无提交仓库、混合范围与移除。检查 HEAD、index 字节及工作区内容。补测历史删除文件与基准评论。 |
| A07、A08、A11 | 核心通过，交互部分验证 | UTF-16、多行、中文、emoji、CRLF、回复、过期 hash、插行、同内容重命名、重复上下文与删除。原生线程由已有评论恢复，行号按钮新建、回复菜单、外部编辑期间的提示未逐项手工验收。 |
| A09、A10、A12–A14、A17、A18 | 通过核心用例 | 跨进程竞争、单条后批量、幂等、领取、报告版本校验、部分成功、无变化、取消、模拟心跳过期、重启读回、人工状态转换与结果快照。迁移仅实测空库到 v1 和重复启动。未强制断电测试。 |
| A16、A19、A25 | 通过本机夹具 | 路径穿越、符号链接、超范围审计、多 worktree、独立数据目录、限定服务端工作树。不同物理机器未实测。 |
| A20 | 适配器通过，外部集成部分验证 | 离线替身和真实 codex-cli 0.177.4 已测。真实 CLI 使用临时 CODEX_HOME 和仅回环固定响应，执行文件修改、接收 JSON 报告、生成差异并停在 ready_for_review。也观察到无实际修改时进入 needs_attention。未调用线上模型，未测试真实账户计费、进程树取消或第三方 MCP 客户端。MCP 仅测试工具枚举。 |
| A21–A24 | 部分通过 | macOS 本地与空格、中文路径通过。独立包解压后在临时环境创建审查，重启服务，读回列表和差异。服务端拒绝未启用的自动派发、越仓请求和人工验收调用。Windows、Linux、实际 SSH 链路、UNC、junction、大小写差异待验证。已提供三平台 CI，未运行远端 CI。 |

## 复验

- `npm test` 运行 10 组离线集成测试。脚本见 tests/core.test.cjs 和 tests/fixture.cjs。
- `npm run package` 后分别执行 `npm run smoke -- code` 与 `npm run smoke -- cursor`，也可传完整 IDE 命令行程序路径。脚本在独立用户目录安装 VSIX，通过 tests/host.cjs 检查宿主并从外部读取数据库状态。
- `npm run server && node scripts/test-package.cjs` 解压独立服务包，验证没有源码和 node_modules 的部署目录。
- `node scripts/codex-probe.cjs` 为可选本机测试。只使用临时仓库和固定响应，不衡量模型修复质量。

## 待验证与限制

1. 大型仓库仍需优化。每次刷新双读工作树，可能持有数据库写锁较久，无分页和自动清理。单文件限制 2 MiB，跳过二进制、非 UTF-8、LFS 指针、子模块和链接。生成目录默认过滤。超限和特殊条目只能做有限元数据审计，可能误报。忽略文件、Git 元数据和工作树外写入不在审计范围。路径与编码不受支持时会拒绝或显示跳过。未实现 Git clean/smudge 过滤，换行转换可能显示额外差异。
2. 锚点使用内容 hash、唯一新增同内容路径与文本上下文。重命名同时大量编辑、短选区和不确定匹配可能需手动定位。未实现 AST、完整 Git 相似度改名映射或历史 LSP。实时文件的导航不冻结编辑器内容。
3. 仅同宿主自动执行，显式逐次授权。未提供长期自动派发偏好、外部会话注入、跨主机调度或完整多轮审查管理。批量结果保守要求对应评论文件有变化，跨文件修复可能需要人工检查。Agent 自报测试未自动复跑。历史版本仅讨论，不向旧代码直接派发。
4. VSIX 及服务包为本地构建，未签名或发布。没有指定发行许可证。上线前需对目标端进行权限、性能、工作区信任、断线和备份恢复测试。未自动登录服务器或传输代码。

<div align="center">

# WorkDaddy

**WorkBuddy 桌面端增强工具 · 多账号 / 免打扰 / 自动续跑** · Windows

[![License: AGPL-3.0-or-later](https://img.shields.io/badge/License-AGPL--3.0--or--later-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/Ray9426/workdaddy-cn?include_prereleases&style=for-the-badge&logo=github&label=Release)](https://github.com/Ray9426/workdaddy-cn/releases)

</div>

---

## 这是什么

WorkDaddy 是 WorkBuddy / CodeBuddy 桌面端的**本地增强助手**：多账号独立备份与账号池互通、点切即用；免打扰模式让 AI 无人值守跑长任务；跨账号会话迁移、异常中断自动续接；暂存 / 快捷提示词；毛玻璃主题与更多实用功能。账号与配置全部留在本机，通过本机回环 CDP 注入。

**来源（不是原创）**：WorkDaddy 原项目仓库已不可用，源码由社区从本机安装版 **1.2.23** 完整重建；本仓在其社区重建版本上接手，独立维护、发现即修、按 bug 出修复版。版权与许可沿用 AGPL-3.0-or-later，原始版权声明见 `LICENSE`，每一版改了什么记在 `NOTICE`。

- 当前版本：`5.2.12`（`DAEMON_BUILD_ID = release-5.2.12-deep-optimizations`）
- 技术栈：纯 Node.js + 浏览器 JavaScript，无构建期打包，运行时只依赖 `ws`
- 平台：Windows 10/11 x64（当前维护重点；macOS / Linux 脚本保留）

| 平台 | 产品 | WorkDaddy 状态 |
|---|---|---|
| Windows | WorkDaddy（`workbuddy-cn`） | ✅ 当前维护，已出便携包 |
| Windows | WorkDaddy AI（`workbuddy-ai`） | 📦 源码脚本保留，暂不随本分支出包 |
| Windows | CodeDaddy CN（`codebuddy-cn`） | 📦 源码脚本保留，暂不随本分支出包 |
| Windows | CodeDaddy（`codebuddy-intl`） | 📦 源码脚本保留，暂不随本分支出包 |

---

## 本分支新增功能（上游没有的）

### 耗尽重续

会话运行中因当前账号积分耗尽、或当前模型限额耗尽而停止时，自动接上，不用人守着：

- **两类耗尽都换号** —— 积分/账号额度耗尽（14001、14012、14013、14014、14018、14019、14022、14023、11145）与模型限额耗尽（6003、6004、6007、6008、14024）都会切换账号并续跑；刷新各账号真实积分，切到余额最多的账号（不限量优先）
- **限额模型避让** —— 模型限额耗尽时优先选同一模型未被记录限额的账号，全部被避让时仍回退完整候选池，不阻断续跑
- **同步会话后自动续跑** —— 把该会话同步到新账号（共享池迁移 / 普通模式强制复制），客户端冷重启或页面重载后自动打开目标会话并发送「继续执行」
- **不重复发送** —— 待续跑记录持久化在 `%APPDATA%\WorkDaddy\quota-resume.json`，发送前原子领取状态，重载或并发监测不会发两次；发送未确认不重试；输入框已有草稿不覆盖
- **不误触发** —— 请求频率限流（6000 / 纯 429）只记频率限制，不当作耗尽去换号
- **错误码对齐 WorkBuddy 5.13.2** —— 6000 = 请求频率限流、6003/6004/6007/6008/14024 = 模型用量限额；面板「模型限制」标签与预计恢复/解封时间按新语义显示
- **兜底错误消息也能识别** —— 5.13.2 把终局额度/限额错误渲染成一条「服务错误兜底」助手消息、`sessionStore.error` 留空时，按官方文案还原耗尽结论（快照与常驻观察者共用）
- **切号后不反复轮换** —— 打开新账号里同步过来的会话副本时，早于待续跑记录的旧耗尽消息视为已处理，不再二次换号

### 多账号与会话

- **账号池互通** —— 账号页只读扫描其它三个产品的已登录账号，可一键导入，已存在的不覆盖
- **一套运行时四个产品** —— 同一份 `scripts/` 构建 WorkDaddy / WorkDaddy AI / CodeDaddy CN / CodeDaddy，八项面板能力共用
- **账号与会话共用** —— 所有账号共用一套会话，切换只转移归属；积分低于 100 时任务完成自动切到积分最高账号
- **会话工具** —— 跨账号复制与迁移、自动同步、Fork、全局搜索、置顶同步、导入导出
- **客户端全盘发现** —— 支持非系统盘与新电脑，可一键恢复丢失的调试端口
- **Windows 自动检查更新** —— 按安装形态匹配包型并校验 SHA-256

### 界面与性能

- **低负载模式** —— 手动开启后停用毛玻璃、注入层动画与视频壁纸，并降低后台轮询频率
- **面板性能** —— 侧边栏分组接口 15 秒缓存，写操作立即失效，页面隐藏时暂停轮询
- **跨产品体验对齐** —— CodeDaddy 面板跟随宿主深浅色、页面操作走 IDE CDP 回落；滚动条统一为 6px 圆角
- **关闭桌面窗口后双击打不开** —— WorkBuddy 关闭主窗口后驻留托盘且主窗口隐藏，快捷方式检测到已在 CDP 模式就只注入不恢复窗口；现在先调 `/api/client/show-window` 把隐藏主窗口恢复并置前

---

## 本分支已修的问题（上游没有的）

### 自动化与运行时（5.2.12）

- **自动化结果不再「假成功」** —— 新增账号级台账（成功 / 跳过 / 失败）、`logic.catch markFailed` 显式开关与运行历史持久化（最近 40 次 / 每次 200 条日志）；部分账号失败记为「部分完成」，面板显示成功 / 跳过 / 失败计数，新增 `/api/automations/history`
- **模型角色抽象** —— 任务模型支持 `role:daily-flash` 等角色，按实时模型目录优先 ID、回退显示名自动解析，兼容模型下架或改名；模型切换确认以页面实际渲染为准
- **兼容性自检** —— 面板新增「兼容性正常 / 提醒 / 异常」徽标与刷新按钮，检查 CDP、注入、模型目录、账号凭据与注入体积；新增 `/api/automations/compat`
- **逐账号提速** —— 启动时 4 并发预取全部账号 `activity.today`（限流自动退避）；`session.wait` 支持 `mode: accepted` 按回执立即返回；注入源码去除缩进与整行注释，`inject.js` 体积约 −15%
- **回归测试** —— 新增 `automation-optimizations.test.js` 10 项，全量测试 341 项（340 通过 / 1 跳过 / 0 失败，41 个测试文件）

### WorkBuddy 5.14.2 适配

- **5.14.2 调试端口被门控** —— 5.14.2 打包版启动时剥离 `--remote-debugging-port` / `--inspect`，仅开发态放行；现在对 Windows 官方版（`workbuddy-cn` / `workbuddy-ai`，安装版本 ≥ 5.14.2）自动以 `NODE_ENV=development` 启动并设置 `WORKBUDDY_REMOTE_DEBUGGING_PORT`，低版本维持原启动方式
- **开发态登录位切到 `-dev.info`** —— 客户端在 `NODE_ENV=development` 下改用 `workbuddy-desktop-dev.info` / `workbuddy-desktop-ai-dev.info`；现在 WorkDaddy 登录位自动跟随，并在首次升级后从原正式登录文件迁移两处登录位（旧文件改名 `.wd-prod-backup` 移出扫描范围，迁移标记防已登出账号复活）
- **5.14.2 常驻激活托盘子进程导致一键恢复恒 409** —— 根目录 `WorkBuddy.exe --wb-activation-tray-host` 与 `versions\<版本>\WorkBuddy-app.exe` 同属一个安装根，进程验证与运行目标选择按同一安装根归一，不再误判多个安装目录；不同安装目录仍拒绝
- **升级后旧版本主程序缓存失效** —— 客户端升级会删除旧 `versions\<版本>\` 目录，`wbBinaryCache` 增加文件存在性校验并自动重算

### 账号与会话

- **会话同步覆盖删除** —— 开启自动同步后，官方删除也会按来源关系删掉其它账号的同源副本，不再复活
- **删除前两级确认** —— 先预览会话数与涉及账号，再单独说明不可恢复与跨账号影响，危险按钮冷却后才可点
- **点「删除」没有反应** —— 面板内改用本地 `tr()`，并补一条真实驱动删除流程的运行时测试
- **会话分组对齐官方空间** —— 按 `space_id` 分组、标题用 `spaces.name`，排序沿用置顶与 `sort_order`，目录只作兜底
- **空空间也列出** —— 官方空间即使没有会话也显示成分组，并区分「该空间还没有会话」与「当前筛选下没有会话」
- **空间边界** —— 目录反查按账号分域，空间写入后立即作废缓存，读取失败保留最近索引最多 5 分钟
- **版本化安装** —— 判定统一容忍一层 `versions/<版本>`，修复账号读取失败、自动登录失效与注入目标被拒；附件过多的会话不再无法 Fork
- **共享会话池** —— 备份改用一致性快照，恢复失败自动回滚；去重改为隔离区搬运，冲突返回 `409`
- **WorkBuddy 5.13 双登录位** —— 两处登录文件成对读写删除，切号不再假成功、新登录账号自动入池、删号不再复活
- **切号后停在登录欢迎页** —— WorkBuddy 5.13 在客户端目录写 `.logged-out` 退出标记，旧版切号只清扩展目录那份；现在两处一起清
- **5.13 版本化安装进程识别** —— 运行中的 `versions\<版本>\WorkBuddy-app.exe` 不再被判为「另一安装目录」，并加入进程允许名单，冷切换与自动刷新窗口恢复
- **吊销账号仍显示有效** —— 服务端 refresh token 已吊销（`invalid_grant`）的账号在账号页标记失效，重新登录后自动恢复
- **无感登录第一遍不识别** —— 登录弹窗的透明遮罩覆盖整个面板，等待期间点到空白就关掉弹窗并中止轮询，浏览器随后显示「登录成功」也不会入库；现在只有「取消」按钮能关弹窗，文案提示在浏览器点「上次登录」即可，轮询补并发守卫与诊断日志
- **切号慢** —— 冷切换约 46s → 约 15s：等待退出改 PID 探活（最多 8s 等客户端优雅退出，不再每 200ms 冷启 PowerShell），每轮只用一次已验证快照，强制退出跳过已死 PID 的复验，重启后的窗口恢复改后台单次轮询不阻塞接口；冷退出失败会回滚已应用的共享个性化投影，中文系统 CIM 的「找不到」不再被误判为进程枚举不完整
- **切号与逐账号自动化报「当前账号已变化」** —— 共享个性化开启时，在官方登录页或客户端内换号不会经过切号接口，`persona/settings.json` 的 `activeUid` 停在旧账号，之后每次切号与逐账号自动化都失败；现在启动后与备份后自动把共享个性化对齐到当前账号，并按「上次生效的共享投影 → 共享规范副本 → 当前账号目录」择一可用来源重新投影
- **冷切换后自动会话复制失败（无法确认会话状态）** —— 客户端刚重启时注入脚本还没挂好 `__wbsSessionsBusy`，旧版 2.25 秒重试在探针就绪前耗尽，当前会话没复制过去；现在复制前最多等 20 秒探针就绪，空计划不等待，超时仍给出明确报错

### 界面与运行时

- **自动化任务卡住、草稿被暂存** —— WorkBuddy 5.13.2 启动骨架遮罩在窗口最小化时摘不掉，旧版没等它消失就点发送，草稿留在输入框、切号后又被暂存；现在注入层看门狗主动摘除残留遮罩，发送前再确认一次，自动化等待改用 MessageChannel 不受后台节流，模型弹层等真正关闭再继续
- **切号重载后更新检查刷屏** —— 页面每次就绪都会强制请求更新源，切号频繁时被限流；改为 10 分钟内只强制检查一次，其余只读缓存
- **WorkBuddy 5.13.2 适配** —— 会话点击 handler 改为按新标记组识别，打开/复制后的会话激活恢复可靠；侧栏选中会话读取 `data-selected="true"`；工作区绑定从编辑器 store 读取 `draft.selections.cwd`
- **5.13.2 耗尽重续不生效** —— 额度/限额终局错误在 5.13.2 里只落在「服务错误兜底」助手消息上（`sessionStore.error` 为空），旧判定看不到耗尽、不换号；现按官方文案还原耗尽结论，并避免切号后副本上的旧错误消息引发循环轮换
- **切号自动化发送误报「账号已变化」** —— 切号写入登录位后立即失效当前账号缓存，自动化切号后的 `session.create` / `session.wait` 不再读到上一账号而中断发送
- **自动化选择模型瞬时失败** —— 遇到页面导航导致的 `Promise was collected` 等 CDP 错误自动重试；未知模型报错会列出当前可用模型 ID（5.13.2 已移除 hy3）
- **5.13.2 首页运营弹窗漏关** —— 内置「页面就绪后自动关闭首页弹窗」模板升到 revision 4，补上 5.13.2 头像上方三合一运营位的关闭按钮
- **模型限频与用量写反** —— 5.13.2 里 6000 是频率限流、6004 等是模型用量限额，旧代码记反导致限额模型不续跑、频率限制被当耗尽
- **模型限额不触发续跑** —— 限额模型耗尽现在同样走换号 + 同步会话 + 自动发送继续指令
- **CodeDaddy 切号后右上角仍是旧账号** —— 切号后刷新所有 `workbench.html`
- **CodeDaddy 滚动条与 WorkDaddy 不一致** —— 统一为 6px 圆角、悬停显色
- **低负载模式开关报 `ReferenceError`** —— 改为按 DOM 查询控件，状态正常落盘
- **CodeDaddy 面板静默缺少整块 UI** —— 共用卡片不再放进只有 WorkDaddy 会走的分支，`pane-parity` 用真实拼接校验
- **新增界面文案冗余** —— 去掉机制解释、括号计数与句末句号，只保留状态
- **挂到 `.wbs-root` 外的浮层背景透明** —— 持久浮层统一带 `data-wbs-panel-overlay`
- **进程探测** —— 补入 `WorkBuddy-app.exe` / `WorkBuddyAI-app.exe`，状态未知时不再误判未运行
- **退出收尾** —— 客户端完全退出后数秒内自动收尾，不再等 2 分钟
- **过期 `watchdog.pid`** —— 提权后与标准用户一致按进程快照判定
- **本地 API 认证** —— 重启客户端同样需要本地 token

### 构建与发布

- **更新源可配置** —— 只认 `WBSWITCH_UPDATE_REPO` 或包根 `update-repo.txt`（内容 `owner/name`）；未配置时不查更新、不发网络请求、关于页不出现死链
- **关于页仓库入口跟随配置** —— 仓库按钮、问题反馈按钮与 Star 文案在未配置时整块隐藏
- **便携包启动器没有图标** —— Go 改目录模式构建并提交 `rsrc.syso`，安装包图标按产品探测
- **构建不清场导致测到旧包** —— 全量构建先清理 `release/`，只保留 `.cache/`
- **包内测试目录取仓库版本** —— 打包时覆盖 `scripts/test`，避免包内测试测到旧代码
- **更新链路** —— 修复点「安装新版本」抛 `ReferenceError`，包型按安装形态匹配，缺可信 SHA-256 即停止；下载按磁盘字节推进，安装按 `STAGE` 回执显示百分比

---

## 怎么用

### Windows 便携版

从 [Releases 页](https://github.com/Ray9426/workdaddy-cn/releases) 下载最新版本（当前 **v5.2.12**）的 `WorkDaddy-Portable-5.2.12.zip`，解压到任意目录：

1. 先退出 WorkBuddy 客户端与旧版 WorkDaddy（运行目录里的 `Stop-WorkDaddy.cmd`）
2. 解压覆盖到程序目录（首次安装则解压到新目录即可）
3. 双击 `WorkDaddyLauncher.exe`，或运行 `Start-WorkDaddy.cmd`
4. 升级时替换整个程序目录，账号与配置保存在 `%APPDATA%\WorkDaddy`，不受影响

- 仅含 **WorkBuddy 国内版（`workbuddy-cn`）** 便携包；不含 Setup.exe 安装版
- 包根 `update-repo.txt` 写入 `Ray9426/workdaddy-cn`，自动检查更新使用该仓库；也可以自行填写 `owner/name`，或置空关闭更新检查
- 目录里的 `WorkDaddy.portable` 是便携标记；数据**不随程序目录移动**，仍在 `%APPDATA%\WorkDaddy`（账号备份在其 `accounts\` 子目录）
- 卸载 = 退出程序后删掉程序目录；运行数据在 `%APPDATA%\WorkDaddy`，如需彻底清理请自行删除

### 开启耗尽重续

1. 打开 WorkDaddy 账号面板，确认「**耗尽重续**」开关已开启（沿用原「智能轮换」的开关状态）
2. 保持 WorkBuddy 客户端正常运行，让任务继续跑
3. 当前账号积分耗尽或当前模型限额耗尽导致会话停止时，WorkDaddy 会自动刷积分、切到可用且余额最多的账号、同步会话，并在客户端重启或页面重载后自动发送继续指令
4. 面板会提示续跑结果；待续跑记录保存在 `%APPDATA%\WorkDaddy\quota-resume.json`

> 请求频率限流（6000 / 纯 429）不会触发换号；积分耗尽与模型限额耗尽都会换号续跑；输入框已有草稿时不会覆盖。

---

## 已知问题

- **只有便携包，没有 Setup.exe 安装版** —— 构建安装版需要 Git Bash、Inno Setup 6、Python 与 Go 工具链
- **便携布局下 `safeClientRunning()` 探测可能降级** —— 切号走「写两处 + 面板刷新」而不是冷退出重启；实测切换与续跑均生效，只是不会自动重启客户端
- **耗尽重续依赖页面注入运行** —— WorkBuddy 客户端未启动或注入失败时无法自动续跑
- **便携包不执行安装式更新** —— 只做新版本提示，升级请手动替换程序目录
- **当前只发布 WorkBuddy 国内版** —— WorkDaddy AI / CodeDaddy CN / CodeDaddy 的源码脚本保留，但不随本分支出包

---

## 与上游的差异

| | WorkDaddy（本仓） | 上游 WorkDaddy-M87 |
|---|---|---|
| 维护状态 | 持续维护，发现即修、按 bug 出修复版 | 更新长期缓慢 |
| 发布范围 | 只维护 WorkBuddy 国内版 Windows 便携包 | 四产品多包线 |
| 更新源 | 只认 `WBSWITCH_UPDATE_REPO` / 包根 `update-repo.txt`，未配置不查更新 | 写死上游仓库 |
| 账号登录位 | 适配 WorkBuddy 5.13 双登录位，切号 / 删号 / 退出成对处理 | 只处理单处 |
| 会话与注入 | 兼容版本化安装、按 `space_id` 分组、修复会话库误判 | — |
| 耗尽重续 | 有（积分耗尽与限额模型耗尽都自动切号并续跑） | 无 |
| 发布策略 | push / PR 只做校验，发布作业手动触发，包根带 `update-repo.txt` | push master 自动发版 |

---

## 编译与测试

要求 **Node.js >= 22**（daemon 使用 `--experimental-sqlite`）。

```powershell
node --check scripts/daemon.js
node --check scripts/inject.js
node --check scripts/win-launcher.js

# 构建矩阵 / 测试清单 / PowerShell 语法守卫
node scripts/check-build-matrix.js
node scripts/check-test-inventory.js
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-powershell.ps1

# 版本一致性 / 全量测试
node scripts/check-release-config.js
node --test --test-timeout=120000 scripts/test/*.test.js

# 四个产品全量构建（需要 Git Bash、Inno Setup 6、Python、Go）
powershell -File scripts/build-win-release.ps1 -Version 5.2.12

# 只打一个产品的便携包（不清理 release/，避免删掉其它产品的产物）
WORKDADDY_BUILD_PROFILE=codedaddycn bash scripts/build-win-zip.sh
```

- `scripts/` 是唯一改动面；`release/` 是产物目录，不要直接改里面的脚本当作修复
- 测试文件（`scripts/test/*.test.js`）纳入版本控制；当前基线：**341 项测试 / 41 个测试文件**。只有 `scripts/test/` 顶层的 `*.test.js` 会被流水线收集，子目录或其它位置的测试视为未覆盖，`check-test-inventory.js` 会直接拦下
- 推送任意分支或 PR：只做源码语法、版本一致性、构建矩阵、测试清单、PowerShell 解析、全部单元测试与 Go 启动器测试，不发布
- GitHub Release 通过手动运行 `Windows Release` 工作流触发；当前对外发布只含 WorkBuddy 国内版便携包与 `SHA256SUMS.txt`
- 版本号三处同步：`scripts/daemon.js` 的 `DAEMON_VERSION` + `DAEMON_BUILD_ID`、本 README 的当前版本行与构建示例、`scripts/check-release-config.js` 校验
- 推送前可在本地启用同一套门禁：`git config core.hooksPath .githooks`

运行数据默认位于 `%APPDATA%\WorkDaddy`，账号备份位于其 `accounts/` 子目录；CodeDaddy CN 使用 `%APPDATA%\WorkDaddy\profiles\codebuddy-cn`。这些数据不属于源码，已被 `.gitignore` 排除。

`scripts/node_modules/ws` 是运行时唯一内置依赖（MIT），为保持仓库可直接运行而保留；新增依赖时请同时提交 `package.json` 与锁文件。

---

## 许可

**AGPL-3.0-or-later** —— 本项目沿用上游 **GNU Affero General Public License v3.0 or later**。原始版权与中文许可声明（已原样保留）见 `LICENSE`，GNU AGPL v3 全文见 `LICENSE.AGPL-3.0.txt`，本分支的修改说明见 `NOTICE`。

AGPL 允许使用、修改、分发和商业使用，但有义务：

- 修改版必须以 AGPL-3.0-or-later 发布；
- 分发二进制或安装包时，必须向接收者提供完整的对应源码；
- 通过网络提供服务时，应按 AGPL 第 13 条向用户提供源码获取方式；
- 保留版权、许可与修改说明，不得移除原有声明。

仅在自己电脑上使用通常不触发分发义务；一旦公开分发安装包或提供在线服务，请先完成上述合规动作。源码完整包含在本仓库中（`scripts/` 即对应源码）。

第三方组件：`ws`（MIT）、React / ReactDOM（MIT，见 `toast-runtime.js`）、DOMPurify（Apache-2.0 / MPL-2.0）、marked（MIT）等，相关许可声明保留在源文件中。

## 声明

本项目与 WorkBuddy / CodeBuddy 官方无隶属关系；WorkBuddy 及相关商标、资源归其权利人所有。请自行评估使用风险并遵守相关服务条款。

## 致谢

- [M87shaonv/workdaddy-M87](https://github.com/M87shaonv/workdaddy-M87) —— 社区维护基线
- [jjls995/WorkDaddy](https://github.com/jjls995/WorkDaddy) —— 参考支线
- WorkDaddy 原作者与社区重建参与者 —— 从本机安装版 1.2.23 重建源码
- `ws`、React / ReactDOM、DOMPurify、marked 等第三方组件作者
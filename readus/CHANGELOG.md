# Project-X CHANGELOG

## 2026-12-01：新增自动更新检查选项（Issue #321）

- **做什么**：管理员控制台与扫描端「扫描设置」各多出一张「版本更新检查」卡，显示本机版本、最新发布版本、发布时间与上次检查时刻，并有「立即检查」和「自动检查新版本」开关。只查不装：服务端不下载、不替换、不重启，安装包未代码签名，装不装仍由人决定。
- **判据**：比对基准取本机运行版本——打包部署取随包的 `build-info.json`，源码直跑取 `package.json`。`0.0.0` 这类兜底值不作为版本号，读不出本机版本时结论是「暂时无法确定」，不会显示成「有新版本」或「已是最新」。最新发布来自本仓库的 `releases/latest`，草稿与预发布天然排除；自定义镜像若把明确标记草稿/预发布或 tag 带预发布后缀的记录当作最新发布返回，归一化时同样拒绝，本机预发布版本与正式版比较的能力保留。
- **默认关闭**：`system_settings.update_check_enabled` 默认 `0`。没经过管理员同意，不让生产服务器主动连外网。定时任务每 5 分钟醒一次只为让刚打开的开关尽快生效，真正联网节奏由「上次结论是否已过期（12 小时）」决定，服务频繁重启不会变成反复打外网；库里躺着读不懂的脏值时按「没有结论」重查，而不是让心跳停摆。
- **接口**：`GET /api/app/update/status`、`POST /api/app/update/check`、`PUT /api/app/update/enabled`（开关写入直接返回最新完整视图）。权限口径一致：管理员始终可用；扫描端内嵌服务（`PROJECTX_ENABLE_SCANNER=1`）放行已登录教师；学生与中心服务端教师一律 403；未强制鉴权时沿用匿名兼容放行。读取口没放进 `/api/admin/console`，因为那套 `requirePermission` 在没有登录身份时直接 401，扫描端会读不到自己的版本结论。60 秒内的重复触发回 429 并给出等待秒数，响应体附带最新检查结论。
- **脱敏与边界**：目标地址固定为本仓库，只允许 `PROJECTX_LATEST_RELEASE_URL` 覆盖且必须是非凭据的 http/https；响应只给版本、时刻、发布页链接与原因，不含地址、端口、目录。发布页链接只收 https，`javascript:`、`file:`、`http:` 一律回落到仓库发布页——前者是点击即执行的风险，后者会被扫描端 https-only 的外链闸门挡成死链。
- **评审后修正**：读取口从 `authMiddleware` 收紧为 `requirePermissionCompat(SYSTEM_MANAGE)`（同等内容的 `/api/admin/console/build` 本就只给管理员，学生账号不该从这里读到部署版本；compat 版在免登录单机模式下仍放行，扫描端不受影响）；跳转手动逐跳处理，发出请求前就校验协议、凭据与 origin，同源规范化跳转可用，跨域目标（含跨域后再跳回原站）收到 0 次请求，所有跳共用同一超时预算，提前返回时取消未读响应体，读体阶段超时同样归为「检查发布页超时」；自定义镜像返回草稿/预发布时拒绝；429 响应带着的最新结论刷新卡片，页面恢复可见时只重读本机状态，后续操作报错优先展示，开关保存直接使用 PUT 返回体；响应上限改按解码后字节边读边判，压缩或分块时不再先把整份读进内存；装完新包重启后按运行期版本重算状态，不会出现「本机 2.8.0」与「发现新版本 2.8.0」并列；随包资产名封顶 12 条 / 每条 120 字符，避免落库结论顶爆读取上限导致新鲜度闸门失效；失败结论按 1 小时退避而不是等满 12 小时；`GET /api/system-settings` 不再给 `update_check_enabled` 补默认值——全局设置页保存时会回写整个 draft，掺进一个本页不渲染的键会把别处刚改的开关盖回去。
- **验证**：`npm run typecheck` 通过；`verify:update-check` 150/0（假发布服务器 + 真 Express + 真 SQLite：权限矩阵含扫描端教师与免登录单机放行、开关取值校验与不落库、结论落库、限流未联网、定时闸门与失败退避、脏 JSON、超时与读体超时、非 http 指针、同源跳转采信、跨域跳转与跨域后跳回均 0 请求、草稿/预发布拒绝、落库预发布记录作废与本机预发布比较、按解码后字节判体积上限、并发共用一次联网、三种部署布局取版本、升级后结论自洽）；`verify:update-check-ui` 48 项通过（四种状态渲染、缺依据留「—」、点按钮真发 POST 并刷新、429 用返回体刷新最新结论、恢复可见刷新、报错优先级、开关写入专用接口并直接使用 PUT 返回体）；`npm run build:web` 与 `npm run build:scanner` 均构建通过；复跑未受影响项：`verify:build-info` 59/0、`verify:console-build-info-ui` 全过、`verify:security-critical` 431/0、`verify:auth` 149/0、`verify:core-logic` ALL PASS、`verify:scanner-panel-session` 三件 PASS、`verify:student-web-settings` 通过、`verify:release-integrity` 73/0。
- **测试有效性反向核对**（改坏实现必须变红，改回即绿）：摘掉路由权限门 → 2 项变红；绕过定时开关闸门 → 2 项变红；放行兜底值 `0.0.0` → 5 项变红；删掉扫描端的卡片挂载 → `verify:scanner-panel-session` 报 `Update check card is mounted...` 失败。其中定时闸门那条起初测不出来（结论太新时先被新鲜度闸门挡住），已改为把落库结论改到过期，让两道闸门各自被单独验。
- **已知边界**：`npm run build:server` 在本机跑不完——`src/apps/answer-card/server/ocr-models.ts` 引用的 `@tesseract.js-data/chi_sim` 与 `/eng` 在 `package-lock.json` 有登记，本机 `node_modules` 却没装；已用同提交 `c1d7fe6a` 的零改动工作树复用同一份 `node_modules` 复现同一条 `Cannot find module`，属本机依赖不全而非本改动引入，`npm ci` 后无此项。MariaDB 侧未跑（本机无实例），本次没有表结构与迁移改动，写入走既有 `buildUpsertSQL` 双方言路径；真实扫描仪与安装包内的界面验收仍需现场。

## 2026-11-07：发布构建只跳过纯文档改动，发版核对与失败重试收口

- **构建触发**：推 `main` 与指向 `main` 的 PR 只跳过纯文档改动（根目录 `*.md`、`readus/**`、`docs/**`）。安装包内的 `licenses/*.md` 仍会触发；排除表不会漏掉新增代码目录，工作流、脚本、源码与原生件改动仍会触发完整打包检测。
- **发版的提交固定**：`Publish release` 预检把本次运行的完整 SHA 传给后续作业；构建结束后重新核对 `main` 仍停在该提交，再用 Git references 接口创建标签。标签已存在时，只有解析到本次提交才沿用；指向其它提交直接终止。
- **草稿发布**：先创建草稿 Release 并上传资产，公开前再次核对标签与 `main`。核对不通过时 Release 不会公开，失败清理会删除本次创建的草稿与标签（清理失败时保留现场）。
- **失败重试**：上传失败或核对不通过时，工作流删除本次创建且仍指向本次提交的草稿与标签；运行器被强杀留下的残留由下一次预检识别（草稿带本工作流标记、标签仍指向本次提交）后清理。已发布的 Release 不会被删除或覆盖。
- **并发分组**：发版调用把标签写进 `release-build.yml` 的并发组，不同标签的构建互不取消；推 `main` 与 PR 检测仍按分支取消旧运行。
- **验证**：工作流 YAML 解析与 21 段 `run` 的 `bash -n` 语法检查通过；用真实 GitHub API 确认不存在的标签返回空数组且被正确判为「不存在」；`verify:release-integrity` 76/0、`verify:build-info` 59/0（本地临时目录避开 Windows 8.3 短路径）、`npm run typecheck` 通过。

## 2026-11-03：发布构建进 CI，控制台显示服务器更新时间

- **发布工序**：安装包构建在 `.github/workflows/release-build.yml`。推 `main` 和指向 `main` 的 PR 自动打 32 位扫描端 MSI 与 Ubuntu 服务端包并上传工件；Actions 里也可以手动 Run workflow。正式发版在 `.github/workflows/release-publish.yml`：Actions 里填 `v<版本号>`，核对与 `package.json`、`main` 当前提交一致且标签尚未存在后，调用同一套构建再建 GitHub Release。版本号仍以 `package.json` 为准，工作流不替人改版本。Releases 此前停在 `V1.9.6` 而主干已到 v2.7.1，就是这条手工断点的结果。
- **32 位包的 MSI 只在 Windows runner 上编**（`windows-latest`，WiX 原生运行，不需要 Wine）。曾并列的 `ubuntu-latest` + Wine 线在本 PR 的 CI 上实测红在编 MSI 那一步：WiX 4 是 .NET 程序，Wine 只给到 `experimental wow64 mode`，`candle.exe` 一起就撞 `Wine Mono` / CLR 不可用；留一条常年红的线只会变成「环境问题」的借口，故删除。非 Windows 出包仍按 `readus/Windows32位扫描端交叉打包.md`（macOS/Linux 准备 + Windows 编）。本 PR 的第三跑 `41488043846` 已实测通过：Windows 线编出 `答题卡扫描端-2.7.1-ia32.msi` 并通过包内件核对（工件 142.3 MB），服务端包 9.3 MB。预置的 stage 目录与 `build-native-mingw.sh` 同构：三件可执行 + `source-sha256.txt` + `licenses/`（TWAIN 第三方声明从源码目录补，随包 licenses 里原本没有）+ `ucrtbase.dll` 与 15 颗 `api-ms-win-crt-*.dll`；不带 `msvcp140*` / `vcruntime140*` / `concrt140` / `opencv_world4130.dll`——交叉件的 OpenCV 与 libstdc++ 确实静态链接，但 C 运行库按 `api-ms-win-crt-*` 导入，缺 UCRT 的旧 32 位工作站会以 `0xC0000142` 退出。打包前先跑 `verify:scanner-page-timeout` 的 ⑥ 核对入库 exe；重编原生件仍走 `native-ia32.yml`，产物不逐字节可复现。
- **打包脚本四处改动**：Windows 上不再直接起 `npm`——`execFileSync("npm")` 报 `ENOENT`（npm 其实是 `npm.cmd`，不走 shell），改成 `npm.cmd` 又撞上 Node 20+「不带 shell 不许 spawn `.cmd`」的 `EINVAL`；现在用当前 `node` 直接跑官方发行版自带的 `npm-cli.js`（`node_modules/` 与 `lib/node_modules/` 两种布局都找），找不到就明确报错，POSIX 仍走 PATH 上的 `npm`、原路不改。新增 `--skip-native-build`，只跳过 MinGW 原生编译，其余工序与架构核对一步不少，且与 `--prepared` / `--verify-msi` 互斥、缺件在装依赖前就报错；包内入口文件的核对改按本机分隔符拼路径——原先写死正斜杠字面量，而 `@electron/asar` 按 `path.sep` 切分归档路径，在 Windows 构建机上必然查不到，会在 MSI 已编好之后误报「缺入口文件」把整条线判红（同一归档实测：正斜杠查不到、`path.join` 查得到）；Windows 主机上的 MSI 载荷核对改用系统自己的 Windows Installer（`msiexec /a` 解包后与 stage 逐字节比），因为 electron-builder 给 Windows 下的那颗 `7za` 读不出 WiX 4 包的压缩流（对每个文件报 `ERROR: Data Error : xxx_f`），而同一结构的包在 macOS/Linux 上用 7za 验一直是对的——坏的是解包器不是包；换 msiexec 还多证明了一层「安装程序本身读得动这份包」。`npm run package:scanner:win32:cross` 行为不变。
- **服务器更新时间**：`npm run build:server` 在 `dist/server/` 写 `build-info.json`（版本、提交、是否脏、构建时刻、CI 引用与运行链接），随 Ubuntu 包一起部署；`GET /api/admin/console/build`（要求 `system:manage`，只给文件名不给目录，`no-store`）返回构建信息与本次启动/运行时长，管理员「控制台」新增「服务器版本与更新时间」区块。构建时间新、启动时间旧＝包到位没重启；缺依据显示「—」并给原因，不拿当前时间冒充构建时间。公开健康检查未加字段。构建信息只认与服务端产物同目录那一份，**不按 cwd 兜底**：源码直跑时仓库里那份 `dist/` 属于上一次构建，当成这次运行的构建时间恰好会误导「这台服务器是不是新包」。「本次启动」在模块加载时定一次——每次请求用 `now - floor(uptime)` 反推会在跨秒时抖一秒，看起来像服务在反复重启。
- **一处误导报错改正**：`package-server-ubuntu.cjs` 核对随包 Linux 补识别器源码摘要时，CRLF 检出的 Windows 工作副本也会被它报成「源码变了，请重编」。现在按行解析容许 `\r`，并区分两种成因：行尾被改写就直说是检出问题、要换 LF 检出（CI 的 ubuntu runner 不受影响），源码真变了才维持原来的拒绝打包。摘要比对仍用原始字节，门禁没有放松。
- **CI 首跑逮到一个只有 CI 能发现的问题**：`collectBuildInfo` 里把 `git status --porcelain` 的空输出折叠成了 `null`，而空串的含义是「工作区干净」。本机工作区常年有改动，所以本地一路是 `true`、看不出来；CI 的检出永远是干净的，正式版本的构建信息会被全部写成「未记录」，恰好丢掉管理员最该看到的事实。现在区分三种结论：干净 → `false`、有改动 → `true`、git 取不到 → `null`，并用临时 git 仓库把三条分支都钉住（`verify:build-info` 新增该段）。
- **评审采纳情况（PR #372）**：Codex 三条意见里，「npm→npm.cmd 没分平台」的锚点是旧提交 `de2f6069`，该映射已在 `48488802` 整段换成官方 `npm-cli.js` 走法并由三跑验证；「两条扫描端线同名 MSI 会挡住发布」的前提也不成立——Wine 线在 `6913f58a` 已删除，现只留一条线（同名保险逻辑留着，注释改成说明它何时才会触发）。第三条成立并已采纳：PR 触发范围补上 `package.json` 与 `package-lock.json`（打包脚本直接从它们取 Electron、better-sqlite3、sharp 版本与产物版本号，升依赖正是最容易把打包弄坏的一类改动），并把 `resources/native/correction-linux-x64/**` 一并纳入。另有一轮专门针对「打标签→发布」这条 CI 跑不到的路径做事前检查，改掉四处：`[ -n "$integrity" ] && cp` 在 `set -e` 下会静默中断；清单会列出本次不发布的产物，导致收包方 `-c` 报错（改为只保留确实发布的行，一条都不匹配时直接中止）；按空格切列会截断含空格的文件名（改为按固定列位取摘要与路径）；标签可能打在未合并分支上，发出「标题像最新、内容不是最新」的包（预检用 `compare/main...<sha>` 拒绝）。发布说明里的校验步骤也改成按真实改名后的清单文件名写。
- **第二轮评审（维护者 chuh2006 + Codex 新一轮）改掉三处**：
  1. 构建信息不再是进程级永久缓存，改按文件 mtime + 大小失效后重读。原写法让「构建时间已更新而启动时间更早」这条判据在最该起作用时失效：管理员先打开过控制台，再把新包拷进来，进程仍返回第一次读到的内容（`no-store` 管的是 HTTP 缓存，管不到进程内缓存）。文件被删（回滚、清理）时也不再返回旧结果。回归按此演：两次请求之间换盘上的文件，不清缓存、不动环境变量指针。
  2. 标签预检从「`identical` 或 `behind` 都放行」收紧为**只接受 `identical`**：`behind` 表示标签指向主干上更早的提交，放过去等于把旧源码发成最新版本。
  3. `msiexec` 参数引号修对了两层规则：给 `Start-Process -ArgumentList` 的元素必须让双引号成为**字符串内容**（PS 单引号字面量包住一对双引号），否则引号只是 PowerShell 的定界符、到 msiexec 就消失，带空格的目录被拆成多个参数；同一个字面引号又不能用在传给 cmdlet 的 `-LiteralPath` 上，那里会被当成路径字符。本机用带空格、带单引号、带中文的路径逐项验（4 个参数不散、退出码落文件）。
  维护者提的前两条（npm 起法、干净工作区被写成未判定）与上一轮修复同源，已在 `48488802` 改掉并由 `41488043846`、`41535020397` 跑绿，回复里附了日志依据。
- **第五跑我自己改坏的一处，已修**：为评审调整 `msiexec` 引号时把属性写成整段包裹的 `"TARGETDIR=D:\out"`。msiexec 认的是 `TARGETDIR="D:\out"`，整段包裹会被当成未知参数并弹出用法对话框；非交互会话里没人应答，`-Wait` 挂满 15 分钟，日志只留下一句 `ETIMEDOUT`。现在属性形态改对，超时收到 5 分钟并在报错里带上 `/l*v` 日志尾部，`-Wait` 之后改有界轮询等载荷落盘（msiexec 会再拉子进程，先返回就立刻比对会误报缺件）。参数形态用产品代码里的同一组拼接函数在本机回显核过：`/a "包" /qn /l*v "日志" TARGETDIR="目录"`，带空格与中文的路径各自成整体、闭合引号前无反斜杠；没有真起 msiexec（形态错会弹框，不该在桌面上试）。五跑 Windows 线红在这一步，MSI 本身已编出；六跑 `41540594987` 已复绿（同批 `CI` `41540595057` 全绿）。
- **第三轮评审两条，都已采纳**：PR 触发范围补上 `native/ScannerBridge/third_party/THIRD_PARTY_NOTICES.md`——打包工序无条件把这份 TWAIN 声明拷进 stage，它被重命名或删除时原先要等到打标签执行 `cp` 才第一次报错，而普通 CI 不跑这条命令；发布说明里让 macOS 用户跑 `sha256sum` 也是错的（macOS 自带的是 `shasum -a 256`），Linux 与 macOS 分行写清。
- **第四轮评审一条，已采纳**：PR 触发范围再补 `native/**`。服务端打包会按 `resources/native/correction-linux-x64/source-sha256.txt` 逐个哈希比对 `native/**` 源码，⑥ 门槛比对 win-ia32 两颗 exe，而 `ci.yml` 不跑打包器——只改 C++ 源码而没重编随包件时，原先要等打标签才第一次报错，现在合并前就会跑（第八轮 `41543678446` 与同批 `CI` `41543678063` 均全绿）。
- **第五轮评审一条，已采纳并加了一道门禁**：随包 `scanner-bridge.exe` 的来源原先没人核对——⑥ 门槛只搜几颗字串（字串还在就看不出包内件是旧的），而 `resources/native/win-ia32/source-sha256.txt` 只列识别器源码、`native/ScannerBridge/**` 一颗都不在里面，且这份 win-ia32 清单此前没有任何地方校验过（只有 Linux 补识别器那份在打包时逐个哈希比对）。新增 `npm run verify:native-provenance`（扫描端作业里紧跟 ⑥、打包之前，该作业改 `fetch-depth: 0`）：按清单逐行哈希比对 ia32 源码（沿用「CRLF 检出」与「源码真变」分开的判读），并按内容比对 `scanner-bridge.exe` 入库提交与 HEAD 之间的桥接源码差异，有差异就拒绝发布。清单补全桥接源码这一步没做：改 `scripts/build-native-mingw.sh` 的摘要行会立刻让清单里记录的该脚本哈希失配、要求重发现场在用的二进制，实测确实如此，故与下次 ia32 重编同批做。
- **第九跑红因与修法**：新门禁在 CI 上第一次跑就红，红的是我自己脚本的一个假设——它写「请在 LF 检出（Linux 构建机或 CI）上跑」，可这道门禁住在 Windows 作业里，而 Windows runner 的机器级 git 配置就是 `core.autocrlf=true`：14 个源码文件全被检出成 CRLF，而清单是 Linux 上 `cmake -E sha256sum` 记的原始字节哈希，永远对不上（门禁本身没查出任何真漂移，桥接那条内容核对是通过的）。修法是该作业检出前先关掉行尾转换，`.gitattributes` 显式声明的 `eol` 仍生效（`*.sh` LF、`*.bat` CRLF）。
- **第十跑仍红，说明上面那个修法不完整**：`core.autocrlf=false` 确实执行了，文件还是 CRLF。原因是 `.gitattributes` 的 `* text=auto` 把这些源码判成 text 之后，检出用哪种换行由 `core.eol` 决定（默认 `native`，在 Windows 上就是 CRLF），只关 autocrlf 管不住它——这个坑我在本机做 LF 副本时踩过一次，写工作流时却忘了。现在两个设置一起关，报错文案也改成给出具体动作。修完在本机复现验证：同一套设置做 LF 检出后逐行比对，15 行清单全部与原始字节哈希相符（CRLF 工作副本连字节数都不一样）。第十一跑 `41548200173` 与同批 `CI` `41548200323` 全绿。
- **第六轮评审三条，都已采纳**：
  1. 来源核对原先只比 `native/ScannerBridge/scanner-bridge`，漏了 TWAIN 头 `third_party/twain-dsm-2.5.1/include/twain.h`——它是 `native/CMakeLists.txt` 直接引用、`twain_controller.cpp` 实际 `#include` 的编译输入，头改了而包内件没重编同样会发出行为对不上的 exe。现已一并纳入比对。
  2. 那条评审还暴露了我脚本里的隐藏弱点：桥接路径原先配了一个**根本不存在**的 `native/ScannerBridge/CMakeLists.txt`，代码用 `.filter(existsSync)` 把它静默丢掉——路径写错等于没配。现在配置的路径缺失直接判失败。
  3. UCRT 随包集合改为**按计数下限校验**（≥15 颗 `api-ms-win-crt-*.dll` + `ucrtbase.dll` 存在 + 拷完逐个确认落进 stage）。原先 `cp $src/api-ms-win-crt-*.dll` 在源目录被删一颗时会安静少拷，而后面的包内核对只认三件可执行，可能发出在老 ia32 工作站上打不开的包。正反两面本机都跑过：15 颗通过；故意少一颗时拒绝并退出 1。
  4. 触发范围补 `scripts/verify-native-provenance.ts` 与 `scripts/verify-scanner-page-timeout.ts`：这两道门禁脚本本身就是发布链路的一部分，而 `ci.yml` 不调用它们——只改脚本又不在 PR 上跑一次，坏掉或被放宽要等到打标签才看得出来。
- **第七轮评审三条，都已采纳**：
  1. 构建信息的结构版本改为**白名单判定**（只认 `BUILD_INFO_SCHEMA`）：缺 `schema`、类型不对、或来自未来版本，一律判不可用并显示「—」加原因，不再按字段猜读旧/新语义——那正是版本号想避免的事。
  2. 采集 git 来源前先确认「构建目录自己就是工作树根」（`rev-parse --show-toplevel` 比对 realpath）。原先从压缩包解出来、落在别的仓库工作树里构建时，`git -C` 会往上找到那个父仓库，把毫不相干的提交记成 Project-X 的来源；现在这种情况如实留 `null`。
  3. 发布作业改为**每条产物线都必须交齐载荷 + 校验清单 + 完整性报告**：`upload-artifact` 的 `if-no-files-found` 是按整批判的，只缺清单时仍会成功上传，原先的 `[ -n "$sums" ]` 分支会静默跳过，可能带着不完整材料走到 `gh release create`。本机用工作流原文脚本跑过正反两面：缺 `BUILD-INTEGRITY.txt` 时退出 1 并点名缺什么；两线齐备时装配成功且两份改名清单都通过 `sha256sum -c`。
- **第八轮评审（独立复核）两条阻塞 + 五条不阻塞，全部改掉**：
  1. **发布出去的验证材料与说明互相矛盾（阻塞）**：`release-publish.yml` 只把清单按构建线改名并重写路径前缀，
     `cp` 走的完整性报告仍是打包脚本在原目录里生成的正文——里面教收件方比对 `SHA256SUMS.txt`、跑
     `node scripts/hash-release-artifacts.cjs --check --root <产物目录>`，而 `--check` 只认精确的 `SHA256SUMS.txt`，
     且 `SKIP_NAMES` 不认改名后的形态。本机按发布后的文件布局实测：直接报「找不到清单」退出码 1；
     手工把一份改回 `SHA256SUMS.txt`，另一条线的文件又被判成「清单外多出的文件」，同样退出码 1。
     现在三处一起收口：`--check` 认 `<构建线>-SHA256SUMS.txt` 并跳过 `<构建线>-BUILD-INTEGRITY.txt`、
     清单里带目录前缀而产物平铺时按文件名对应；报告正文改成把两种命名都写清楚（本机叫
     `SHA256SUMS.txt`、Release 上按构建线改名，`--check` 两种都认），发布作业因此只剥产物清单的
     `server-ubuntu24/` 前缀、**不**再替换正文里的清单名——替换会把叙述句里的本机名也改成线名，
     编出「本机构建目录里的清单叫 <线名>」这种假话（第八轮复审指出，已避开）；
     README 那段（还写着「标签触发的发布构建」和带 `-*-` 的错名）、报告正文与 Ubuntu 包内的
     《部署说明》Package Integrity 一节（原先只教 `sha256sum -c SHA256SUMS.txt`）同步改成两种命名都写清，
     并提醒「一个目录里只放你要校验那条线的清单」。
     回归补在 `verify:release-integrity`：同一份产物分别按本机命名与发布命名各跑一次 `--check`。
  2. **来源门禁没有覆盖面下限（阻塞）**：`verify-native-provenance.ts` 与 `package-server-ubuntu.cjs` 都只遍历
     `source-sha256.txt` 现有的行，清单被截断成空文件、或 16 行里删掉 15 行，两处照样打印「全部一致」并放行；
     而 Ubuntu 侧的解析正则只接受 `native/**`，Linux 线连构建脚本自己都记不进清单。判据收到
     `scripts/lib/native-source-manifest.cjs` 一份实现里（两条线共用）：先算出这条构建线必须由哪些源码决定
     （识别器目录下每个 `.cpp/.hpp` + `native/CMakeLists.txt` + 该线 toolchain + 该线构建脚本），清单必须逐项覆盖，
     空清单、缺覆盖、有无法解析的行都判失败；同时补上
     `resources/native/correction-linux-x64/source-sha256.txt` 缺的那行 `scripts/build-recognizer-linux.sh`
     （摘要取自 LF 字节，与 `git cat-file blob` 一致）。
  3. 不阻塞·`scanner-bridge.exe` 的基线可被「重新提交一份 exe」重置（`git log -1 -- <exe>` 随二进制移动）。
     彻底闭合要把桥接源码摘要写进清单，而那必须与一次 ia32 重编同批做——本机没有 MinGW 出件条件，
     这轮先把限制写进门禁头注释与文档「已知边界」，不在没重编的情况下伪造覆盖。
  4. 不阻塞·MSI 解包核对只比 3 颗原生件：被反复强调的 15+1 颗 UCRT、licenses、`source-sha256.txt` 有没有进包没人管
     （发布作业那道计数下限验的是仓库目录与 stage）。现在改为整个 stage 目录逐字节比对。
  5. 不阻塞·解包后的有界轮询只看「文件名出现」就 break，紧接着比长度与字节——子进程还在写时会误报
     「与构建产物不一致」这种查不出原因的假失败。等待判据改成「名称+长度+内容都对上」，
     顺手把 `execFileSync("ping")` 当 sleep 的写法换成 `Atomics.wait`（这段本来就跑在 async 流程里）。
  6. 不阻塞·发版调用没把标签传下去：`release-publish.yml` 是在 main 上 dispatch 再 `uses:` 调构建线，
     那条构建的 `GITHUB_REF_NAME` 永远是 `main`，正式包的 `ciRef` 写不出版本号，而文档与夹具都写着标签。
     现在 `workflow_call` 收 `ci_ref`，构建步骤导出 `PROJECTX_CI_REF`，`collectBuildInfo` 优先取它、没有才退回
     `GITHUB_REF_NAME`，`verify:build-info` 钉住三种取值（标签、分支、都缺时 null）。
  7. 不阻塞·文档「已知边界」留着上一版（标签触发）的三条矛盾：仍写「发布作业只在推标签时执行」、
     `compare/main...<sha>` 复述两遍、以及「要重发就先删那条 Release」——删 Release 不删 Git 标签，
     而新加的标签存在性检查会照样把重发拒掉。改成删除标签的真实工序，并把重复两条合并。

  8. 第八轮的验证：`verify:release-integrity`（新增本机命名与发布命名两种 `--check` 回归）、`verify:build-info`（ciRef 标签/分支/空白/都缺四种取值）、`scripts/lib/native-source-manifest.cjs` 的覆盖面判据用真实仓库文件跑通（`verify-native-provenance.ts` 本体要完整 git 历史，另在合成 git 副本里整脚本跑绿：两条线 entries=15 / required=15、missing 空；把 ia32 清单删掉一行立刻判红并点名缺 `vision_utils.cpp`）、`package-server-ubuntu.cjs` 改用的同一份库在 LF 副本上真跑出 zip。**MSI 那条扩断言不再是推断**：把 CI 工件 `scanner-ia32-windows`（run 41671951692 的 142.3 MB）下载到本机，用 `msiexec /a` 解包后与按 workflow 工序重建的 stage 集合逐文件比对——41 个文件全在包里（20 个字节全等，21 个只差行尾，因本机是 CRLF 检出而 CI 两侧同为 LF），所以「必绿」是实测结论。仍未验证：真的建出一条 Release；以及 Windows 作业里由脚本自己跑这段核对（本机只独立验了同一判据的输入输出）。
- **验证**：`typecheck`、`build:web`、`build:scanner:full`、`build:server`（确认 `build-info.json` 落盘）、新增 `verify:build-info` 55/0（归一化、写盘读回、工作区三种状态、部署替换与文件删除后不返回旧值、真实 HTTP 的未登录与教师 403、构建时间与盘上一致、本次启动不随请求抖动、缺失口径、响应不含目录）、新增 `verify:console-build-info-ui` 26/0（挂载真实控制台组件断言渲染结果：有信息时版本/短号/平台/时长/本地日期都在，无信息时显示「—」并给原因，半截字段不漏 `undefined` 字面串，外链带 `rel=noopener`），两者都已接入 `ci.yml`，另新增 `verify:native-provenance`（接在发布作业的扫描端线里，`ci.yml` 不跑它）并在第十二、十三跑实机通过；`verify:release-integrity`、`verify:systemd-hardening` 110/0 通过；LF 检出副本上 `package-server-ubuntu.cjs` 真跑出 zip 并核对包内含 `dist/server/build-info.json`；`@electron/asar` 的分隔符行为用临时归档在本机实测。渲染回归还逮到一个显示缺陷：刚重启 42 秒的服务「已运行」算成「0 分」，看着像没数据，改成说秒。**未验证**：真机安装与扫描验收；本轮不涉及 SQL 与 MariaDB。详见 [发布构建与服务器更新时间](发布构建与服务器更新时间.md)。
## 2026-11-03：扫描端一直待命

- 工作台在已有扫描批次时增加「继续扫描」，沿用当前扫描仪和分辨率直接开下一批，不必先打开扫描后处理。
- 扫描设置增加「一直待命」。打开后，一班答题卡扫完会自动再等下一班；把卡放进进纸器就接着扫，点「结束」才停。进纸器空等超时会再开一轮等待，打不开设备或扫到一半失败则停下来让老师处理。各班结果仍汇总在同一张答题卡的扫描后处理页。

## 2026-11-01：PR #358 上传与备份恢复收尾

- 数据变更锁由异步任务持有，统一等待上传写入、断连清理及异常收尾；后台扫描、AI、定时清理与成绩通知加入维护等待。
- 导出先在维护窗口生成完整快照，再独立下载 ZIP；恢复提前校验和暂存，排空已有任务后替换数据库与文件，失败时一起回退。回退失败保留恢复材料与状态文件，并阻止业务请求和重新启动。
- 恢复及回退同步重建数据库连接、吊销会话并清理权限、分析、原卷容量、密钥和反馈缓存；成功恢复收尾历史 AI 在途任务并释放配额。独立审核补齐识别上传断连、维护 URL 匹配、SSE 关闭及同名文件保护，新增实际 HTTP 故障注入及双方言恢复回归，详见 [反馈与备份恢复收尾说明](反馈与备份恢复收尾说明.md)。

## 2026-10-28：扫描端启动重试、闪退恢复与界面文案整理

- **首次启动偶发失败**：Chromium Brotli 拦截首次装不上时先原地重试 3 次（400/800ms 退避），运行期重连失败再补 2 次；仍失败才 fail-closed 退出。启动失败弹窗不再回显技术错误，细节留在 `main.log`。瞬时失败不再弹「扫描端暂时无法连接服务器」，延迟 6 秒且确认仍未恢复才提示。
- **闪退/白屏恢复**：渲染进程崩溃后 5 分钟内最多自动重载 2 次，并弹出「界面已自动恢复」提示；界面无响应时提供「继续等待 / 重新加载界面」。全局未捕获错误改成可关闭的诊断卡，不再整页白屏覆盖；两块提示都由 React 通知卡（v2 组件 + 语义令牌）渲染，不往页面里塞内联样式。
- **异常卷订正草稿**：改分/考号格选与未落格的手输考号即时写本机草稿，页面 revision 与页数完全一致才恢复；保存成功或回到原值即清除；考号面板与订正页共用同一份草稿，来回切换编辑器不会把只输了一半的考号删掉，在订正页保存格选后也会跟着新 revision 保留。同一时间只解码当前页原卷，翻页时回收旧 blob，避免多页 300DPI 大图把渲染进程顶到 OOM。
- **回到上次处理**：按答题卡记住扫描会话列表、活动卡与停留的组；闪退重载后自动回到扫描后处理页，正常返回工作台/卡片列表时清掉停留位置。工作台新增「查看扫描后处理（N 批）」入口。
- **恢复位置与端口稳定**：恢复停在异常队列中间某条时直接落到那一条；在队列里翻到别的条目后离开再回来，停在刚才那一条而不是最初点开的那条；此前队列上报的「当前项」会被写回定位请求，恢复非队首项时两边来回拉扯，React 报 `Maximum update depth exceeded`。本机服务端 5174 被占时沿 5174–5183 固定阶梯选端口，不再每次交给系统随机分配，页面 origin 不变，本机草稿与恢复标记下次仍读得到。
- **继续扫描**：完成或中断后可直接「继续扫描」，沿用当前数据源与 DPI/色彩/纸型设置立即新建下一批；批次仍汇总在同一张答题卡的扫描后处理页，可一起核对保存。扫描中关闭面板或返回卡片列表时，先终止后台扫描再把已扫页面交给后处理页，不再出现「设备继续送纸、这一批却没有入口」；进度流晚连或重连时本地页数可能为 0，交接前按服务端记录核对，已落盘的页不会被当成空批次撤掉。点开始扫描后立刻离开（版本请求还在路上）也不会留下晚到的会话与进度流；停止失败会明确提示检查设备，而不是当作已停止。
- **闪退后的在途批次**：闪退重载回到后处理页时，上一批可能还在扫描或识别。此时页面进入等待态并定时重拉，服务端收尾后自动打开，不再停在「加载失败」；等待中可「停止这一批」终止设备，取消的批次保留已扫页面，等后台把已扫页面落完即可读回并按需显式保存，但不会随首次上传自动补传。
- **提示可见与图片失败**：扫描端此前从未挂载通知容器，工作台与后处理页里的 `notify` 提示（保存成绩、删除记录、停止失败等）实际都不显示；入口补上 Toaster。考号面板原图加载失败时给出提示与「重试加载原图」，不再只剩一块空白画布。
- **上传进度卡**：位置改为主区域右上角，避开 340px 侧栏按钮；支持收起为一行状态。
- **成绩分析原卡预览**：`/api/scanner/exam/:examId/student/:studentId/scans` 同时读取扫描端 `twain_scan_records` 与旧导入 `scan_records`，扫描端原卷走 `scan-image`；此前只查旧导入表，扫描端扫出的卷预览为空。
- **考试管理批量删除答题卡**：勾选考试后可「删除选中答题卡」，删除答题卡并解除考试关联，考试与成绩保留，复用统一删除确认与引用冲突处理。
- **文案整理（#356）**：清理面向师生的技术黑话、数据库字段名/环境变量名、裸 SQL、冗长免责声明与「请停手」「知晓代价」等口吻；技术细节收进「技术细节」或日志，初始密码、自定义公式等说明与实现对齐。
- **验证**：`typecheck`、`build`、`build:scanner` 通过；`verify:scanner-postprocess-ui`（含「恢复停在队列中间某条」与「带定位目标挂载首帧即目标项」）、`verify:scanner-batch-results`（含「未收尾会话返回 409、取消后能读回已扫页面」）、`verify:scanner-panel-session`（含继续扫描）、`verify:scanner-recovery`（含内嵌服务端口阶梯与按账号隔离，已接入 CI）、`verify:scanner-notice`（崩溃恢复/未捕获错误两块通知卡，已接入 CI）、`verify:permission-scope`（含扫描端原卷预览）、`verify:core-logic`、`verify:scan-correction`、`verify:p1-integrity`、`verify:progress-score-rate`、`verify:security-critical` 均通过。未实跑 MariaDB、真机扫描仪与 MSI 首次安装；等现场日志再对点根因。

## 2026-10-27：#357 主站问题反馈页（管理员 + 教师端）

- `全局设置` 新增管理员「问题反馈」区，`账号设置` 新增教师 / 管理员「问题反馈」页签：类型 / 标题 / 正文 / 可选联系方式，自动附带版本、页面、浏览器与系统信息；反馈落 `feedback_reports`（SQLite / MariaDB v66，迁移时 UTC 时间归一化到目标库本地）。教师提交后只能查看自己的反馈与附件，全部列表、标记处理、删除仍仅管理员。
- 反馈可附带最多 15 个、单个小于 100 MiB 的文件（日志、截图、PDF、压缩包等），文件存 `data/answer-card/feedback/<uuid>/`，元数据在 `feedback_attachments`（v67）；管理员可下载，下载固定按附件下发，不在页面内联。multipart 文本字段数 / parts / 单字段体积有上限；`feedback/` 聚合容量默认 8 GiB，可用 `PROJECTX_FEEDBACK_ATTACHMENT_TOTAL_MIB` 调整（天花板 100 GiB）。
- 上传按实际文件字节流式预留：文本字段不占配额，文件写入受配额背压；声明 Content-Length 不提前锁整包，慢速连接只占已写入的字节；并发文件共用同一请求的累计目标，并发请求按首次预留顺序先到先得，更早请求尚未满足的目标会预留容量，已开始写文件的早到请求还会按声明长度预留剩余 body，后到者不能反超；只声明长度、还没写文件字节的慢请求仍不锁配额。准入用量缓存 15 秒，删除 / 清理后失效。纯文本反馈不依赖附件目录，配额已满或临时目录故障时仍可提交；只有真正带文件的上传在目录不可用时返回 503。 附件总数默认上限 8000 个（`PROJECTX_FEEDBACK_ATTACHMENT_MAX_FILES`，天花板 12000），并会按恢复条目预算继续收紧，避免大量极小文件把备份条目推过解压预算；全零字节附件写库失败也会清掉临时目录。
- 临时文件在存储引擎中逐个登记，断连或失败时先清理再释放预留，删不掉的继续按占盘计数；过期的 `_tmp` 清理会跳过仍在进行的上传；启动清扫读目录失败时只拦带附件的请求，重试清扫成功后再放行。
- 删除先把附件目录原子移动到 `feedback/_trash`，数据库删除成功后再清理、失败则移回；同一反馈删除串行执行，暂存标记只由持有者清除；附件目录已被外部删掉时按已清理处理，继续删除数据库记录。结算失败时在同一配额队列里清理目录、失效缓存再释放预留。
- 备份与提交 / 删除、原卷 / 答案页删除共用同一把数据变更锁，数据锁持有到响应真正结束，客户端中途断连不会提前放行备份 / 恢复；异步鉴权后、进入 Multer 前再次复查断连；上传成功后在临时件清理完成时手动释放，413 / Multer 错误不再提前放锁；断连后跳过响应的终止路径也显式释放锁；原卷 / 答案页上传也在 multer 之前进入这把锁，并在锁后刷新账号、重跑写权限门；答案页上传 / 删除在取得锁后刷新账号快照并复核权限，反馈提交 / 删除 / 状态更新在锁内重新加载账号并复核教师 / `SYSTEM_MANAGE` 角色，删除答题卡 / 考试、导入答题卡也在同一把锁内刷新账号、重跑写权限门并清理磁盘资产，恢复替换账号或权限后不会再用旧身份写库；反馈接口未知异常只记日志、返回固定文案，不再外泄服务端路径或 SQL。数据库快照与附件目录复制处于同一视图。备份前先收敛 `feedback/_trash`，`_tmp` / `_trash` 都不进 ZIP，核对失败会中止备份，导出前按条目数 / 累计字节 / 单条上限校验恢复预算，装不下的 ZIP 不导出。备份只跳过系统数据库及其 sidecar 的确切路径，反馈目录下的合法 `.db` 附件完整打包。
- 备份 ZIP 只为 `data/answer-card/` 保留一个根目录标记，不写每个反馈目录的条目；孤儿目录回收与恢复 / 删除共用变更锁。恢复上传改为流式落盘、逐条目解压，同一时间只允许一个任务，结构校验失败 / 维护闸门 409 / 魔数校验失败 / 异常路径都会清理上传 ZIP 与解压目录；上传阶段断连会立即中止并释放恢复闸门，稍后的 `finish` 不会再进入业务；交接后 ZIP 由恢复任务清理，客户端断开不会提前删除。
- 恢复累计解压预算默认 = 原卷配额 + 32 GiB 辅助数据预留 + 反馈附件配额，天花板与三项配额的天花板对齐；恢复先把新数据树复制到同卷暂存目录，复制失败时数据库还没动，换树失败会回滚旧目录。恢复成功后无条件吊销全部登录 Token 与媒体票据，所有用户必须重新登录，数字 userId 复用不会继承旧凭据；恢复期间持有变更锁，拒绝新的 multipart 反馈（已有活跃上传时 409），闸门由任务结束释放，客户端中途断开不会放行并发恢复。
- 恢复替换数据树后重置反馈运行时状态（下次上传重建 `_tmp`、孤儿目录重新扫描），并失效用量缓存。
- 事务失败后的附件目录清理失败会排队重试；首次上传核对并回收无附件记录的孤儿目录，未满 10 分钟的记住复查，复查删除前重新确认引用，扫描读目录失败不标记完成、下一轮重试。
- 账号设置页签切换时显式隐藏未激活的 `TabsContent`，问题反馈内容不再被隐藏页签留下的空白顶下去。管理员问题反馈区在提交表单下方单独列出「全部反馈」，计数区分全部与我的。
- 权限：提交、`/api/feedback/mine`、自己的附件下载对教师 / 管理员开放；全部列表、状态变更、删除仅 `system:manage`。单机免登录模式没有提交人身份，前端不显示反馈入口（后端保持 401），避免出现「看得见但提交必失败」的入口。标题 ≤100、正文 ≤5000、联系方式 ≤100 字，超限返回 400；清理控制字符；环境信息只收白名单扁平标量（≤30 键、≤8KB）。
- 验证：本机 SQLite 运行 `verify:feedback` 213/0（MariaDB 模式会跳过依赖备份文件的用例，数量较少）、`verify:auth` 154/0、`verify:security-critical` 541/0、`verify:permission-scope` 155/0、`verify:core-logic` 118/0；typecheck、Web / 服务端构建通过，MariaDB 方言路径由 CI 覆盖。

## 2026-10-27：「本次正确答案」新增「原文件直接下发」模式（迁移 v68）

- **背景**：v54 起学生只有一条答案通道——教师上传的文件留在服务端做 OCR，学生永远只看 `exam_answer_keys` 的文字。OCR 识别失败时老师没有可用答案，想「把答案 PDF / 扫描图原样发给学生」做不到。本次把「发哪一份」变成考试级二选一。
- **数据**：`exams.answer_key_mode`（SQLite `TEXT` / MariaDB `VARCHAR(16)`，`NOT NULL DEFAULT 'text'`），迁移 **v68 `exam-answer-key-mode`**。默认值即历史行为，**存量考试不回填**，老库升级后仍是 `text`。取值只在 `src/shared/answerKeyMode.ts` 一处归一：只认 `'file'`，脏值一律回落 `text`，读写两侧共用该判据。
- **号位说明**：本支最初取 v64，合 main 时 64/65 已被占用。v66 `feedback-reports` 与 v67 `feedback-attachments` 留给反馈分支，SQLite 与 MariaDB 的答案展示模式都登记为 v68。`scripts/verify-mariadb.ts` 删除并重跑的是 68。两端号序严格递增、与反馈迁移不重号。
- **闸门仍全在后端**：`/api/scores/me/exams/:examId/paper` 的准入条件由「已公布 + 显示原卷」放宽为「已公布 +（显示原卷 **或** 模式为 `file`）」；原卷图片路由额外要求 `show_original_paper=1`，新答案文件路由额外要求 `answer_key_mode='file'`，不满足都是 404。列表 `paper_visible` / 详情 `paperVisible` 同步这条口径，只开直发、不开卷的考试也会有入口，且不会出现「点进去 404」。
- **一份响应只装一种答案**：`text` 模式不下发 `answerFiles`；`file` 模式不下发 `answers` 与 `pages[].answers`。响应新增 `answerKeyMode` / `showOriginalPaper` / `answerFiles[]`（每项带 `fileUrl`），客户端只按模式排版、不自行推断。切换模式**不销毁另一侧数据**，文字答案与已上传文件都原样保留。
- **新接口**：`GET /api/scores/me/exams/:examId/paper/answer-file/:pageIndex` —— 文件名一律取库中登记值（不接受请求里的名字），`Cache-Control: private, no-store`（媒体 URL 不含账号，不能让换账号的浏览器命中上一名学生的缓存），DOCX 带 `Content-Disposition: attachment`；路径已加入 R30 媒体白名单（`mediaAllowlist.ts`），否则会绕过鉴权中间件或被日志脱敏误伤。
- **图片原件**：新上传的图片按原字节、原扩展名落盘，学生直发拿到的就是这一份。旁边另写 `<base>.preview.jpg` 给 OCR 和教师预览。这次改动之前已经压成 JPEG 的历史页没有原件，预览和直发都继续用登记的那一份。列表入口在 MariaDB 上用精确比较，脏值 `FILE` 不再被当成 `file`。
- **教师端**：`ExamAnswerKeyPanel` 增加「答案展示方式」分段控件（即时 `PATCH`，失败回滚显示），直发模式下上传改带 `?ocr=0` 不再白跑识别、隐藏「重新识别」、未上传任何文件时给红字提醒；考试管理页对直发考试加「答案直发」标记（卡片与表格两种视图）。
- **学生网页端**：`StudentExamPaper` 按模式渲染——图片内联，PDF / DOCX 给「打开 / 下载」两个动作（下载带 `download` 属性保留原文件名）；`text` 模式视图保持原样。合入 main 的「原卷旋转查看」后，右上角旋转同时作用于原卷页、**直发答案图片**与作答图块（扫描件歪放的可能性和原卷一样，不该只对原卷生效）。
- **验证**：`npm run verify:exam-paper` **119 项全绿 / 0 失败**（含「v66 已记成 feedback-reports 时仍由 v68 补列」、原图字节一致、答案文件 `no-store`、脏值 `FILE` 不放行，以及两种模式各自的下发内容、闸门组合、越界/未登记页码、DOCX 附件头、未公布 404、双闸关闭时入口标记归 0）。`npm run typecheck` 通过。`npm run verify:mariadb` 在空库 `projectx_ci`（MariaDB **10.11.14**）上通过，含入口 SQL 对脏值 `FILE` 的精确比较。界面用 `scripts/answer-key-mode-ui-server.ts` 起真实 HTTP + 真实字节（jpg / pdf / docx）服务，在浏览器里过了教师面板三态与学生端三态。
- **升级说明**：无新增环境变量、无新增配置项，列由两种方言的建表与 v68 迁移自动到位。**上线次序**：先发小程序新版本，再对具体考试打开直发——旧版本小程序不认识 `file`，会把直发考试显示成「老师尚未录入逐题答案」（详见 [原卷与逐题答案-使用说明](./原卷与逐题答案-使用说明.md) 第 4 节）。
- **已知限制**：小程序真机未验（`wx.openDocument` 对 PDF / DOCX 的实际表现、转存菜单）；tesseract.js 端到端识别仍未跑。
## 2026-10-26：扫描端防护恢复与 Service Worker 注册拦截

- 调试通道重连耗尽后，本机回环 API 继续可用；后续远端请求按退避重新安装编码限制，安装期间取消请求，成功后允许调用方重试。修正本地主窗口失败回调的窗口参数，提示和日志保留实际错误。
- 移除无效的 `disable-features=ServiceWorker` 开关，在发送请求前拒绝带 `Service-Worker: script` 的注册及更新请求，并在默认会话首次加载页面前清理历史注册。
- 实机回归提供有效 Service Worker 脚本：先验证无拦截时能够注册，再检查历史注册清理、缓存预热后的注册拒绝和服务端零新增脚本请求；超时直接判失败。HTTPS 测试域名直连本机夹具，避开开发机系统代理。
- 新窗口取消首次导航后，在收尾事件退出后的下一轮执行 `about:blank` 预热；Electron 将旧导航收尾交给新加载而报 `ERR_FAILED` 时，等待空白文档实际就绪后才安装防护，超时则失败关闭。探针按完整 URL 分别等待普通与 `noopener` 窗口的结果。

## 2026-10-25：CVE-2026-111497 运行时门槛与扫描端 Brotli 解码拦截

- **服务端**：Node.js 低于 22.23.4、24.22.1、26.12.1，或属于已停更的 20 / 23 / 25 和预发布版本时，进程以退出码 78 结束，不监听端口。检查放在 `startServer()` 里，导入 `createApp` 本身不会退出。Ubuntu 安装脚本在 `/usr/bin/node` 未修复时拒绝安装，并清掉 `PROJECTX_NODE_VERSION_UNDER_TEST`，避免测试变量放行旧运行时。systemd 增加 `RestartPreventExitStatus=78`。
- **扫描端 Node**：Electron 39.8.10 自带的 Node 22.22.1 仍未修复。同步解码和 `new BrotliDecompress()` / `.end(chunk)` 直接拒绝。`createBrotliDecompress` 不在调用当场抛错：这个版本的 undici 接不住同步异常，进程会退出；改成把字节挡在普通流里，等 `fetch` 接上读取器后再失败。gzip 保持可用。
- **扫描端 Chromium**：已核对 Electron 39.8.10 的 Chromium 142.0.7444.265 仍会解码 Brotli。`PROJECTX_SERVER_MODE=remote` 时，每个非 DevTools 的 webContents（含同源 `window.open`）在首次网络请求前只接受 gzip 与 deflate。本地壳加载的是 `127.0.0.1`，页面里填写的远端地址由渲染进程直接请求；本地壳会在第一次远端请求创建前先经本机回环让主进程装好编码限制，装好前的远端请求一律取消，不再「按住后放行」——请求一创建，accepted encodings 就固定了，放行时再补 CDP 覆盖改不回来。调试通道一旦断开（例如打开开发者工具），立刻停掉当前加载、清掉已保护标记，并在请求发出前取消这个窗口的新请求；编码限制重新装上之后才继续导航。只有远端壳的主窗口在拦截失效时退出整个扫描端；预览、答案、PDF 这类辅助窗口只关闭自己。Service worker 在扫描端始终关闭。纯本机使用不挂调试通道。
- **拦截装不上时自动重试**：编码限制装不上不再是终态。失败后按指数退避（5 秒起、封顶 60 秒）记一个可重试时间点，下一次远端请求会再装一次，装上即恢复放行；期间远端请求一律取消，页面自己的探活/上传重试会在装好后恢复，扫描端也会提示一次「扫描端暂时无法连接服务器」。首次安装与重连一样先关闭开发者工具（调试通道只允许一个使用者，开发者工具占着就装不上）。
- **导航重放**：`did-start-navigation` 只记主框架的真实导航，子框架与 `pushState`/`replaceState` 这类同文档导航不再被当成顶层地址在恢复时重放。
- **Accept-Encoding**：去掉 `br` 时按编码令牌判断，`br;q=1.0` 也会去掉。
- **update.sh**：按候选逐个检查版本。`Program Files` 里的 Node 未修复时，继续看 Kimi 运行时和 PATH，不再在第一个能启动的旧版本上直接退出。候选路径含空格也能选中。IPv4 映射地址 `::ffff:127.0.0.1`（URL 主机名会变成 `::ffff:7f00:1`）仍算本机，不会为了它挂上调试通道。
- **验证**：`verify:node-runtime-cve`。有 Electron 二进制时，用 `ELECTRON_RUN_AS_NODE=1` 再跑一遍 Node 闸门，并另跑 Chromium 实机对照：不挂拦截的窗口能解出 br，挂上之后顶层文档、同源新窗口（含 `noopener`）、iframe 和 Worker 都返回 `ERR_CONTENT_DECODING_FAILED`，且请求不再声明 `br`；另有一段「回环页面访问非本机地址」的闸门场景，第一发远端请求必须被取消、服务端不应收到，装好后重试才发出且不声明 br，恶意 br 响应也解不出原文。CI 的 Electron 作业设置 `PROJECTX_REQUIRE_ELECTRON_PROBE=1`，缺 Electron 二进制会直接失败而不是跳过；其余作业仍用 `--ignore-scripts`，不下载 Electron。`package.json` 的 `engines` 与两份锁文件同步更新。

## 2026-10-22：#349 交错客观/主观题块顺序保存后丢失

- **现象**：设计器里排成「一、二、三、四、五、六」（客观/主观交错），保存后重新打开、导出 PDF、`/layout` 和扫描识别都变成「先全部客观、再全部主观」。设计图与导出件不一致。
- **根因**：`bodyBlocks` 是交错数组，但落库拆成 `objective_blocks` / `subjective_blocks`；两个插入方法都把 `sort_order` 硬编码为 0，`findById()` 又固定先读客观表再读主观表，跨类型顺序没有落点。
- **修复**：保存时按 `bodyBlocks` 下标写整卡级 `sort_order`（跨两表连续唯一）；`findById()` 把两张表按 `sort_order` 合并。历史数据（`sort_order` 全 0 或按类型各自编号）继续按旧的分组顺序读取，重新保存后自动升级，不改变存量卡原有顺序。
- **影响范围**：PDF 导出、`/api/cards/:id/layout`、扫描识别、整卡订正、设计器重新加载。存量卡若已被错误分组，需老师重新拖动一次题块并保存——旧数据无法推断原本的交错意图。
- **验证**：新增 `verify:card-block-order`（临时 SQLite 隔离库）：交错块保存/读取往返、`buildLayout` 顺序、历史 0 序号兼容、历史卡重新保存升级；脚本在导入数据库模块前切到临时工作目录，并在首次写入前断言方言为 SQLite，避免本机 `config.yml` 的 remote 配置把回归写到真实库；`typecheck` 通过，CI 已接入。MariaDB 未在本机实跑（无客户端），读取路径为方言无关的 JS 合并，未新增列/迁移。

## 2026-10-20：#347 调班后历次考试跟随现班 + 原卷旋转查看

- **调班即回溯考试归属**：`reanchorStudentExamClasses` 在人工调班（迁移学生、加入班级、移出班级、导入新建班级关联）后，把该生全部考试的 `exam_class_memberships` 重写为调班后的班级，考号保持不变。此前 `captureExamClasses` 一旦为某场考试落过快照就永不改写，`preserveStudentExamHistory` 又把改动前的旧班级冻结进历史表，所以强基班调整、转班、留级跳级之后，历次考试与班级统计仍停在原班（issue #347 ①）。
- **回溯的取值口径**：只取该生仍在读的班级；考试范围（班级或年级）与现班不再重合时（跨年级调班、原班专属考试）仍归到现班，不让历史成绩落进筛选盲区。学生已无在读班级时保持原样（包括只剩归档关联的情况），不把历史改成「未知班级」或旧归档班；反过来，归属为「未知班级」的历史考试在被分配班级后会一并补上。班级排名与分数本身不在回溯范围内重算，按现有口径随成绩变化重算。
- **跟随归属的下游口径**：班级汇总、班级对比、梯队与年级梯子、成长曲线的班均分、成绩导出、按班筛选与钻取、重新判分后的归属全部按调班后的现班；实际参加名单（`exam_participants`）仍按考试记录存在与否判定，回溯班级不改名单人数。
- **调班接口的权限**：`POST /api/classes/:id/students/:studentId/move` 从只允许 `class:manage` 改为复用现有范围判断——管理员与持 `class:manage` 者直通；教师侧只放行源班班主任（按班关系 `teacher_classes.is_head_teacher` 指定，或显式 `teacher_role=班主任` 的旧数据兼容）与学年主任。源班级与目标班级都必须落在 `getAccessibleClassIds` 的范围内，并且无论范围是否为全校都要过源班级的 `can_view_students` 开关。未配置细分角色的旧数据教师即使在读取侧被兼容成全校可见，也不获得调班权；前端隐藏按钮不作为授权依据。
- **原卷旋转（issue #347 ③④）**：新增 `RotatedCardImage` / `RotationButtons`，扫描端「查看与订正异常卷」的改分画布、学号点选、整卡改分弹窗，以及网页端扫描原卷预览、答题卡放大查看和学生端「查看原卷」都可 90° 步进旋转。改分画布把图片与填涂格热区放进同一个 SVG 变换，旋转后点选坐标不变；旋转只影响显示，不写回图片、坐标或识别结果，弹窗关闭后复位。
- **#347 ②「无法确定考试归属」**：报告人复核为本场重复送卡，不是归属缺陷，本次不改代码。
- **PR #348 评审修复**：① 调班门不再把「范围不受限」当成「跳过其他权限检查」，学年主任也要过源班名单矩阵；班主任资格按源班关系判断，并补显式拒绝的 POST 回归；② `RotatedCardImage` 在图片加载成功时就记录尺寸——原先只在已请求旋转时才记录，导致「先看图再点旋转」的正常流程里同一个 `<img>` 不会再触发 load，旋转永远不生效；③ 90°/270° 时容器宽高比与 `viewBox` 同源互换（`rotationBox`），顺时针按钮与 SVG 正角度一致；④ 放大框 `contain` 模式给 SVG 旋转后的固有像素宽高，不再塌成替换元素默认小图；⑤ 媒体票据重签后的新地址写回组件状态，旋转后的 `<image>` 不再引用已淘汰的旧票据，且 SVG 分支的加载失败也会透传；⑥ 只剩归档关联时不再把历次考试改挂到旧归档班；⑦ 源班与目标班相同的重放请求在路由返回 400、仓储直接 no-op，不再触发历史归属回溯。
- **文档**：`AGENTS.md` 的班级口径、`readus/整卡改分说明.md`、`readus/原卷与逐题答案-使用说明.md` 同步改写。
- **验证**：`npm run typecheck`、`vite build --mode web`、`vite build --mode scanner` 通过；`verify:exam-class-memberships`（含回溯后的排名、对比、梯队、趋势、导出、筛选、重新判分与「只剩归档关联」断言）、`verify:class-archive`、`verify:permission-scope`（148/0，含调班显式拒绝与成功路径）、`verify:card-rotation-ui`、`verify:scan-correction`、`verify:scan-correction-security`、`verify:scanner-correction-safety`、`verify:scanner-postprocess-all` 均 ALL PASS。
- **已知限制**：以上验证只在 SQLite 上执行，本机没有 MariaDB 实例，MariaDB 方言分支未跑；调班入口目前只在「账号管理 → 班级管理」下（受 `user:manage` 门禁），教师虽已被接口允许，仍缺可见入口；真机扫描仪与浏览器端人工验收未做。

## 2026-10-22：#340 评审收口——背景上传与移除串行、单机清退入口隐藏

- **上传与移除不再交错**：`handleBgUpload` 与透明度 PATCH、移除 DELETE 进同一条队列；上传或移除进行中两个按钮与文件选择都禁用。避免 rename 晚于 DELETE 时「已移除」却仍有文件，或旧上传带走刚移除的图。
- **队列跨页面挂载共享**：写入队列提升为登录身份级（`backgroundWriteSession`），离开账号设置再返回时，新的 DELETE 仍排在旧实例的在途 PATCH 后面；身份切换后旧队列里尚未执行的任务直接丢弃，不会用新账号凭据落库。卸载时仍清理未发送的防抖定时器。
- **移除失败回填**：DELETE 失败时把本地透明度与浮层恢复到移除前，不再显示「已关闭」而服务端仍保留背景；删除文件改用 `rm(..., { force: true })`，双标签页并发删除不再因 ENOENT 返回 500。
- **免登录单机模式隐藏清退入口**：`GET /api/system-settings` 返回 `authenticated`，全局设置页只在有登录身份时渲染「清除学生历史背景」；后端匿名 401 保留。`ACCOUNT-CONTROL.md` 登记该边界与「已注销账号残留文件不在清退范围」。
- **验证**：`verify:student-web-settings` 新增管理员 `authenticated=true`、免登录 `authenticated=false`、跨挂载队列顺序与身份切换丢弃断言；`verify:auth`、`verify:security-critical`、`typecheck`、`build` 通过。未做真实浏览器与 iOS15 验收。

## 2026-10-18：#336 学生历史背景的清退入口

- 不在启动或迁移时删文件。学生已经看不到这些图，静默清盘会让人分不清教师的图有没有被一起带走。
- `DELETE /api/users/me/background`：登录用户删除自己的 `backgrounds/<userId>.jpg`，并把 `background_opacity` 归零。学生可以调，账号设置页不显示按钮；教师和管理员在背景区有「移除背景图」。
- `POST /api/admin/backgrounds/purge-students`（`system:manage`）：只删除当前学生角色的 `<id>.jpg`，只把这些账号的透明度归零。教师、管理员、临时文件和随包默认图都不动。全局设置页有确认对话框。

## 2026-10-18：#335 背景图上传上限改为三档

- `POST /api/users/me/background` 的体积闸门不再写死 5 MiB。`PROJECTX_BACKGROUND_UPLOAD_MIB` 默认 5、天花板 32；非法值回落默认并打印 `[background-upload-limits]`，超过天花板则夹紧。单一来源 `src/shared/backgroundUploadLimits.ts`。
- 超限仍是 413 `UPLOAD_ERROR`，文案带上当前生效上限，例如「上传文件超过大小限制（≤5 MiB）」。这句只属于背景图上传，其它 multer 闸门的文案不变。
- 账号设置接口多返回 `backgroundUploadLimit`，设置页在背景区注明「单张不超过 N MiB」。学生账号仍然不能上传。

## 2026-10-22：PR #344 恢复凭据与单卷保存边界修复

- 当前版本的未入库卷也校验既有恢复指纹；原图变化后重新显示核验入口，保存事务和确认入库拒绝失效凭据，普通保存不能重新盖章。上传完成入库也检查已有恢复指纹。
- 点名「保存此卷」仍有存疑题、实际没有入库时返回 409 和逐题确认提示；同会话其他卷缺学号、缺识别或未上传完成时，完整的所选卷可独立保存，其他卷的页面状态保持原样。
- 异常列表缓存正在执行的会话查询，同一刷新内并发处理多个回执时共用结果；下一次刷新重新读取。
- 新增 `verify:scanner-correction-boundaries`，通过 HTTP 和数据库终态覆盖当前版本凭据失效、取锁前原图变化、重新核验恢复、存疑题拒绝与确认后保存、单卷隔离、幂等重试和缓存并发。接入 SQLite 与 MariaDB CI。
- 本机 macOS / Node 24 / 隔离 SQLite：新增回归及 10 项既有专项通过，类型检查、Web、扫描端与服务端构建通过。MariaDB 验证由本提交 CI 执行。

## 2026-10-21：PR #344 旧卷订正凭据与异常卷队列收口

- **v64 之前保存的旧卷也要重新核验**：已入库旧卷的订正快照没有 `recovery_fingerprint` 时，不再当成普通扫描直接改正式成绩；打开成绩修改会返回「待核验」草稿，必须走签名补识别并保存后才能继续。`loadSessionCorrection` 与 `saveStudentCorrection` 共用同一判断，避免只在保存时才发现。
- **异常卷列表不再被 validate 回执灌满**：只保留 `held/roster/conflict/correction` 与「曾经入库过」的 pending；同一会话的页面、会话、卡片与分组在一次刷新内缓存，避免逐行重复读整会话。仅点过「校验」、尚未保存的正常卷仍留在扫描端待保存，不进教师异常队列。
- **单卷保存只回报本卷**：`saveGroupId` 指定时，`/complete` 与整卡订正返回的 results/failures 只包含该组；同会话其他组的名单或重复卷问题留给各自处理，不再把已成功保存的卷报成失败。
- **建表事实源补齐**：`scanCorrectionSchema()` 的 SQLite / MariaDB 共用 DDL 增加 `recovery_fingerprint`，v64 迁移继续做幂等补列；新库、老库升级与重放迁移走同一份列定义。
- **保留必要的一致性读取**：指纹包含保存后的 `revision`，因此写后加注仍要重新计算一次；没有复用写前哈希，避免把旧 revision 的指纹写回。
- **验证**：`verify:scanner-legacy-correction`（含迁移前无指纹→签名重识别→恢复可信）、`verify:scanner-batch-results`（新增双组单卷保存隔离）、`verify:scan-correction`、`verify:scan-correction-security`、`verify:scanner-correction-safety`、`verify:scanner-upload-flow`、`verify:scanner-pending`（本机在切图回滚清理断言处既有失败，已在干净 PR head 复现，与本次改动无关）与 `typecheck` 通过；MariaDB 方言未在本机运行。

## 2026-10-20：#345/#346 进步/退步按得分率判定 + 独立分析页交付收口

- **判定口径**：跨考试与跨学期的进步/退步一律按得分率变化（百分点）判定，阈值 ±3 pp，显著档 ±10 pp；缺满分时返回 null 并显示「—」，不虚构分母、不退回绝对分。服务端学生自助路径、React 页面、打印报告与独立分析页共用 `src/shared/scoreProgress.ts`。
- **独立分析页单文件交付**：`Grade-Analysis-System-mobile.html` 不再通过 `<script src="src/shared/scoreProgress.global.js">` 引用仓库内路径，生成包直接内联进页面；`scripts/sync-score-progress-browser.ts` 负责生成并内联，`verify:progress-score-rate` 校验内联内容与源码一致。按文档只复制 HTML 的部署方式不会再因 404 整页不初始化。
- **live 数据顺序**：`/api/exams` 与 `/api/scores/me` 都是最新在前，页面在 `fetchExams` / `fetchStudentScores` 统一整理为按考试时间升序；学生分析以该生实际有成绩的最近一场为锚点，缺考最新一场不再抛错或把方向算反。
- **零变化展示**：打印报告单与学期对比的得分率、总分、名次零变化统一显示「持平」，不再出现「↑ +0 pp」。
- **题块满分**：独立页题块判定只用题块自身满分，取不到即跳过并说明原因，不用整卷满分兜底。
- **验证**：`verify:progress-score-rate` 77 项通过，其中新增执行页面真实内联脚本的 live 顺序、缺考回退断言，以及打印报告单零变化的结构断言；`typecheck`、`build` 通过。未运行浏览器端到端与 MariaDB 专项。

## 2026-10-19：#342 客观题「每题分值」同步逐题配置，卡面总分与导出弹窗同源

- **现象**：题块 10 题、每题分值 1.5，卡面标题写「共15分」，点 PDF 后导出弹窗却是「总分 50 分」并弹「通常应为 100 或 150 分」告警。
- **根因是两套总分算法**：卡面标题按 `questionCount × scorePerQuestion`，导出弹窗与判分按逐题 `score` 求和（`objectiveQuestionDefinitions()` 里逐题值优先于块级值）。而「每题分值」输入框只写块级字段，逐题配置却会在点标准答案、改题目数/选项数/题型时被隐式物化，取的是当时的块级默认值（新建块默认 5 分）。所以「先点过答案再改分值」必然分叉。
- **不止显示**：判分满分按逐题值算，这张卡实际按每题 5 分判；`insertObjectiveBlock()` 写库时块级列取 `firstQuestion.score`，老师填的 1.5 不落库，重新打开变回 5。
- **修复**：新增 `applyScorePerQuestion()`，改「每题分值」时同步覆盖已物化的逐题 `score`（与同面板「选项数」「题型」一致的 blanket 行为）；新增 `objectiveBlockTotalScore()` 作为题块总分唯一事实源，卡面标题改用它逐题求和，「展开每题配置」里的手工覆盖不再让标题算错。
- **验证**：`verify:core-logic` 第 14 节新增 5 条回归断言（复现路径、旧卡无逐题配置、逐题覆盖、浮点尾差），全绿；`typecheck` 与 `build:web` 通过。浏览器端点击流程未在本机实跑（dev 会连仓库配置的库），改动为纯函数接线。
- **存量数据**：库里 `score_per_question` 已被写成 5 的卡不回填——无法判断历史意图。这类卡上线后需老师重新填一次每题分值，届时会正确同步到逐题与标题。

## 2026-10-23：#352 扫描端整卡改分归属、存疑卷上传与空白题零分

- **归属不唯一仍可整卡改分**：本地扫描会话的 `GET/PUT /api/scanner/session/:sessionId/groups/:groupId/correction` 不再因「多场候选考试」或「只剩归档考试」直接 409。会话作用域只对本地订正路径放行，订正路由再要求教师/管理员、`GRADE_WRITE`，并且**每一场候选考试都要过整卷阅卷授权**（与归属唯一时同一条门：只有单题块授权、或与某场考试无归属关系的教师仍被拒绝）。候选考试按「这场扫描真正可能属于谁」取：会话已经绑过在用考试就只认这些绑定，同卡被别的在用考试复用不再牵连授权；从未提交过才退回同卡全部在用考试。整套判定抽成 `scannerAuthorizationCandidates`（`scannerExam.ts`）+ `authorizeAmbiguousLocalSession`（`scanner-scope.ts`）一处实现，由**订正文档、文档里的原图（`/api/scanner/scan-image/:recordId`）与进订正前必读的结果演算**（本机 `POST /session/:id/validate`、远端 `GET /session/:id/results?previewOnly=1`）共用：此前只放行 `/correction`，教师拿到 200 的订正文档却在原图上吃 403（改分视图停在「完整答题卡图片加载失败」），或者后处理页连结果都加载不出来、根本点不进订正。`POST /results`（正式入库）不在放行范围内，归属不唯一仍然 409。正式成绩入库仍要求唯一考试归属，归属不唯一时只保存本机草稿。会话只要有**任意一条**回执绑定落在已被保留策略清理的考试上（含「一场已清理 + 一场仍在用」的混合绑定），同样按「考试不存在」拒绝（管理员除外）——整卡订正保存会连带改写这些保留回执里的成绩快照，只看「还有没有在用考试」会把已清理考试的保留数据暴露出去。
- **存疑卷照常上传**：扫描工作台与后处理页不再用 `needsReviewCount > 0` 拦下整卷上传；图片与识别结果先上传，复核计数随回执返回，后续在服务器或异常卷流程处理。边界写清：**未识别学号、缺页、冲突副本这类没有身份或归属的失败卷仍留在本机**（服务端没有可挂这份成绩的归属，硬上传只会造出无主回执），教师改考号或重识别后照原路径上传。
- **存疑卷也直接成绩入库（2026-10-24 维护者拍板）**：`scannerSubmissions` 的点名字保存不再因 `needsReviewCount > 0` 只留草稿——低置信度、未配标准答案这类复核标记随成绩一起写进 `student_scores`，回执照常带回 `needsReviewCount`，异常卷队列与 Web 成绩修改继续做复核；`ScannerPostprocessPage` 的「保存成绩入库」不再预先过滤掉存疑卷（`failures` 里那类没有学号或没有完整页的卷本来就不在 `results` 里，照旧不提交）；`saveSessionCorrection` 改一部分就入一部分，返回「改分已入库，这一卷仍有 N 题存疑待复核」；远端单卷「保存此卷」也不再回 `SCAN_CARD_NOT_SAVED` + 存疑文案。代价写清楚：**入库之后本机订正被明确拒绝**（`此卷已入库或已作废，请从成绩修改进入整卡改分`），所以「在本机把存疑题一题一题确认完再入库」这条路径没了，后续改动统一走成绩修改侧。`blockUnreviewed` 参数保留为调用方显式打开的保守入口（现无生产调用方），用于需要「先确认后入库」的场景。
- **失败但可续传的任务同样锁住改分**：`error` 不等于安全——只要远端会话已经建立，「重试失败页」只会补传失败的那几页并现读最新订正，成功过的页仍是旧识别结果，照样拼出半旧半新的一份快照。判据从「未到终态」改为 `isUploadLocking(status, remoteSessionId)`：在途，或 `error` 且已建远端会话；`done`、`cancelled`、以及从未建过会话的失败不挡改分。锁的取值还要看**持久化的恢复记录**：`dismissJob()` 只是把进度卡从内存里摘掉，`scan_upload_recovery` 还在，重新入队会由 `restoreRecovery()` 接回同一个远端会话和已成功的页——所以关闭进度卡、甚至重启扫描端都不能解锁（与 `localGroupDeleteBlock` 保住原图的口径一致，记录损坏时也按「挡住」处理）。为了不把教师锁死，新增明确出口 `abandonGroupUpload`：删掉这一组的恢复记录并摘掉该组的失败任务，改分随即恢复；正在传输的任务与一条任务里混着别组页面的情况都不能被放弃顶掉。放弃后这一卷按新会话整卷重传，服务器那份永远等不到 `complete` 的半成品不写入成绩。锁的取值最后收成一把四态判定 `groupUploadBlock()`：`in-flight`（还在传，只能等它结束或在进度卡里取消）、`partial-pages`（有页已传出去、还有页能续传，允许放弃）、`completion-pending`（页全传完只差提交，例如重复学号被服务器拒）、`recovery-damaged`（本机恢复记录损坏，读不出远端会话与逐页进度）。四者都禁止改分，但只有 `partial-pages` 旁边给出「放弃续传」：只差提交时放弃等于清掉去重凭据，下一次 reload 会把同一份原卷当成新会话再传一遍；损坏记录更危险——它可能原本就是「只差提交」，甚至 complete 已经成功只是响应丢了，这时放弃再重传会生成第二份回执、把原成绩撤出（评审 P2 独立复现：已入库 5 分 → 记录损坏 → 放弃成功 → 改答案重传 → 两份回执冲突、原成绩被撤）。所以损坏状态只给一个显式出口 `discardDamagedRecovery()`：界面上是「已核对服务器，清除损坏记录」，确认框会带上从损坏记录里尽量捞回来的原远端会话号（`damagedScanUploadRecoverySessionId()`，`remoteSessionId` 字段还能认出时用它，认不出就如实说没有），要求教师先在成绩或异常卷列表核对那一份没有已保存的成绩，确认后才删记录、解锁并把这一卷按新会话重传。两个入口的禁用文案按这四种状态分别措辞。放弃还必须**连带清掉调用方自己的入队标记**（工作台 `uploadJobsRef` 那一行、后处理页 `queuedByPage` 那把 key）：标记留着的话 `queueSuccessfulUploads` 与 `syncAfterFix` 会永久跳过这一组，界面承诺的「改完整卷重传」根本不会发生，所以改分页新增 `onUploadAbandoned` 回调由页面清 key（评审 P2）。
- **上传在途禁止改分**：远端模式下存疑卷随批立即入队，而逐页上传时每一页都现读本机订正——任务还在飞就保存，先传出去的页保留旧识别、后传出去的页带上新识别，服务器会收到半旧半新的一份快照。上传管理器新增 `isGroupUploading` / `isUploadingStatus`（未到终态即在途），扫描工作台与后处理页据此禁用整卡改分/保存并给出原因。回归：`verify:scanner-upload-manager` 断言在途为真、终态为假，两条 UI 冒烟分别断言两个入口在途时禁用、恢复后按原规则可用。
- **先上传后改分不再静默**：存疑卷现在随批上传，之后在本机改分不会重传（重复上传同一份卷子会被服务端判成第二份原卷并撤掉已保存成绩）。后处理页与扫描工作台改分保存后都会明确提示「该卷已随本批上传，改动请走 Web 成绩修改」。
- **记录级读取与删除同样认归档绑定**：`/api/scanner/scan-image/:recordId`、`/api/scanner/record/:recordId` 此前只看「还有没有在用考试」，混合绑定（在用 A + 已清理 B）时持有 A 的教师能读原卷、甚至删除记录，连带清掉共享的 `scan_correction_pages`，把已清理考试的保留证据毁掉。现在与整卡订正同口径：非管理员一律 404。
- **扫描端 Key 不再绕过归档绑定**：机器分支（`enforceMachineRecordBinding` / `enforceMachineExamBinding`）过去只拒绝「绑定全部被清理」的会话，`X-Api-Key` 因此在混合绑定下照样能 `GET`/`PUT` `/api/scanner/upload/sessions/:id/groups/:groupId/correction`，把已清理考试留下的 `score_snapshot` 改写在用考试的卷面上——给人用的 CR4 口径换一根凭据就失效。现在任一回执绑定落在已清理/已不存在的考试上，机器调用者一律按「考试不存在」404（管理员例外只适用于有用户身份的请求）；卡级还没有会话时保持原「全部绑定已清理」判定。
- **空白题直接零分**：客观题没涂（原始选项为空）直接 0 分，不再因低置信度进复核；主观题分数格没画给分斜线（`invalid + no_valid_subjective_score` 且没有 `invalidCells`）同样按 0 分确认。两条现场例外继续保留：被选项数过滤掉的越界标签算识别异常，**无论置信度高低都挂复核**并说明「识别到超出选项范围的标签」——`normalizeOptions` 会先把越界值丢掉，只看置信度的话高置信度卷会带着空答案静默入库；同一标签去重（`["A","A"]`）不算异常。多页/双面卡里本页未上报的题（`gradeObjectiveRecognition` 合成的条目）算「未上报」，不会把另一页真实的存疑答案顶掉。扫描端改分视图与低置信度面板不再各自写一套「低于阈值就算存疑」，统一复用共享判分的 `needsReview`。跨页择优还补了页序这一半：`gradeSessionStudentResults` 的 `isBetterObjective` 过去在「同分 + 同为存疑」时不替换，没上报的那一页排在前面就会让它合成的空条目占住位置，真实涂的答案被抹成未作答，并随 `processScannerSession(..., save)` 落进 `question_scores` / `result_json`（评审 P1）。现在择优多一级「本页真的上报过优先」，全部页都没上报的题仍按「未上报」挂复核；这一级放在**比分之前**——漏选倒扣分的计分规则下真实结果是负分、合成条目按未作答拿 0 分，比分那一级会把实际涂选的结果整条换掉（评审 P1 复核）。
- **已确认接受的风险**：分数格里读不到任何红笔时，「考生没画斜线」与「用黑笔/蓝笔写了分数」在识别结果里完全同形（`status invalid` + `no_valid_subjective_score` + 有效格与拒绝格都为空）。按上面的口径两者都算未作答 0 分且不再挂复核，也就是说非红笔写的分数会被静默判 0。兜底只剩「阅卷必须用红笔」的规范，以及 issue #331 ③ 的强制彩色 + 整页零红笔告警；判分侧不再加额外分支。`verify:recognizer-red-line` 的 blank grid 与 black pen 两例期望随之改为 0 分不复核，并在用例注释里写明这一取舍。
- **上传契约保留主观题失败原因**：`scanner-upload` 的识别结果校验此前会丢掉 `subjectiveQuestions[].message`，服务端因此永远认不出 `no_valid_subjective_score`，空白大题传上去仍算存疑。字段补进白名单（限长 120），并在 `verify:scanner-upload-flow` 里直接解析一次钉住。
- **异常队列按整份卡判一次**：低置信度面板原先逐页判分，双面卡的另一页会把「本页没上报的客观题」列成一堆置信度 0 的「未答」存疑项。改为合并整份卡后判一次，与改分视图同一口径。
- **已上传的存疑卷给出明确指路**：存疑卷现在先上传，之后在本机改分不再重复排队（重复上传同一份考卷会被服务端当成第二份原卷，反而撤掉已保存的成绩），界面会提示「已随本批上传，改动请走 Web 成绩修改」，不再静默。
- **本轮验证**：`typecheck`、`verify:core-logic`（116/0）、`verify:scan-correction`（改成「带存疑的订正保存即入库、成绩写入、入库后本机再保存被拒」三断言）、`verify:scanner-postprocess-delete-smoke`（点名的存疑组回执 `saved`、两组都写 `student_scores`）、`verify:scanner-postprocess-ui-smoke`（「保存成绩入库」的 POST 组号含存疑组）、`verify:scanner-correction-boundaries`（远端单卷保存 200 入库 + 回执复核计数 + 入库后本机改分 409）、`verify:security-critical`（533/0）、`verify:p1-integrity`（15/0）、`verify:p1-scope`（19/0）、`verify:grading-published-exam`、`verify:scanner-pending`、`verify:scanner-batch-results`、`verify:scanner-duplex-correction`、`verify:scanner-correction-safety`、`verify:scanner-legacy-correction`、`verify:scanner-local-correction`、`verify:scanner-upload-flow`、`verify:scanner-retry-concurrency`、`verify:scanner-review-regressions`、`verify:scanner-panel-session`、`verify:scanner-upload-manager` 全绿；把 `scannerSubmissions` 的门改回原条件后，边界与后处理两条断言如期变红。
- **验证**：`typecheck`、Web 与扫描端构建；`verify:core-logic`（118 项，含空客观题、高置信度越界标签仍挂复核、重复合法选项只是去重不算异常、跨页合成题不顶掉真实答案（正反两种页序 + 漏选倒扣分那一级）、空白大题零分）；`verify:scanner-upload-flow`（低置信度卷仍上传、入库并保留 `needsReviewCount`）；`verify:scanner-panel-session`（断言「放弃续传」出现、放弃后行内入队标记清除且下一次刷新真的重新排队整卷，以及在途不提供放弃）、`verify:scanner-postprocess-all`（改分页断言放弃按本卡本组本会话点名、`onUploadAbandoned` 回调触发、解锁按钮消失且保存回到脏数据规则）、`verify:scanner-legacy-correction`、`verify:scanner-local-correction`（多场候选下的本地改分、单题块授权 403、整卷授权 200、归档绑定与混合绑定 404、复用卡不牵连授权、歧义会话的原图与结果预览/演算 200 而正式入库 409、同一状态下扫描端 Key 的正常归属 200 与混合绑定 GET/PUT 404 且两侧快照保持不变）、`verify:scan-correction`、`verify:scan-correction-security`、`verify:scanner-correction-safety`、`verify:scanner-correction-boundaries`、`verify:scanner-pending`、`verify:scanner-batch-results`、`verify:scanner-duplex-correction`、`verify:scanner-upload-manager`（两页部分成功：error 仍锁、关闭进度卡仍锁、重建 manager 仍锁，放弃续传后解锁并删掉记录、原图不再为续传保留；在途任务与跨组任务拒绝放弃；单页全传完但 `/complete` 被拒时判成 `completion-pending`——仍锁改分、拒绝放弃、补一次提交即完成，工作台与后处理页在这三种状态下都不出现「放弃续传」按钮；损坏记录单独断言「锁着、不可放弃、确认核对后才可清除、清除后解锁并删记录」，并把「核对过才清」的确认框做成负验证：去掉确认直接清除时两处 UI 冒烟都会红）、`verify:scanner-review-regressions`、`verify:security-critical`（533/0）、`verify:permission-scope`（148/0）、`verify:recognizer-red-line`（18 例 × 150/300 DPI，本机用随包 win-x64 识别器）通过。本机只运行 SQLite，MariaDB 由 CI 执行。

## 2026-10-23：鲁棒性审查——小数题号、模板总分、计分边界与失败回显

- **MariaDB 小题号**：语文模板的 13.1/17.1 等题号原先写入 `INT` 列，strict mode 会 500、非 strict 会把 13.1/13.2 截成同一个 13。迁移 v65 把 `subjective_questions.number`、`question_scores.question_number`、`knowledge_points.question_number`、`answer_overrides.question_number` 改为 DOUBLE；SQLite 新建表同步为 REAL（旧库动态类型本就能存小数）。
- **填空模板总分**：英语语法填空 10 个空、数学填空 3 个空原先每个都带分，但版式与校验只认首个得分格，导致整块只算 1.5/5 分。改为把块总分 15 记在首个空，其余空不带分。
- **判分边界**：历史 `indeterminate` 模式改走统一的多选判定；客观题计分规则的分数按 `[-maxScore, maxScore]` 收敛，非有限值归 0；主观题上报分同样先做有限值检查再裁剪。
- **半分数分桶**：班级对比的分数段改用与总览相同的 `histogram()` 半开区间，89.5 这类半分数不再落在 80-89 与 90-100 之间的空隙。
- **Windows 切图回滚**：递归 `mkdir` 可能返回 `\\?\C:\...` 扩展长度路径，`path.resolve` 不认识它，导致回滚只删文件、不删新建目录。新增路径归一化后再做目录归属判断；`verify:scanner-pending` 从失败转为通过。
- **失败不再静默关窗**：新建大考、原卷信息保存、新建答题卡在服务端失败时保留表单并显示错误；扫描后处理删除失败留在页面提示，不再触发扫描端全局未处理 rejection 遮罩；损坏的上传恢复记录改为可读错误。
- **统计刷新**：大考详情的题目分析/班级对比在切换文理后重新请求，不再显示上一 track 的旧数据。
- **验证**：`typecheck`、`build`、`verify:core-logic` 104/0、`verify:auth` 153/0、`verify:security-critical` 523/0、`verify:scanner-pending`、`verify:exam-class-memberships`、`verify:class-archive`、`verify:scanner-batch-results`、`verify:scan-correction`、`verify:student-score-display`、`verify:progress-score-rate` 77/0；新增 MariaDB 小题号插入回归，由 CI MariaDB 作业执行。本机无 MariaDB，未本地运行该专项。
- 评审补充（P2）：扫描后处理页强制删除自身失败（网络错误 / HTTP 500）时，只关了 `confirmOpen` 没清掉上一轮 409 留下的 `blockedNotice`，而确认框开关是 `confirmOpen || blockedNotice`，框会继续挡在错误提示前面。现在失败时一并清空 `blockedNotice`，原因直接显示在选择栏，勾选取舍保留可重试；`verify:scanner-postprocess-ui` 新增「非 force → 409 → force → 500」剧本，断言框已关闭且错误当场可见（退回旧写法时该断言即红）。

- 评审补充（P1）：填空模板把块总分记在首个空后，其余小空的满分是 0，而识别切块的题号清单会列出块内全部小空、网阅面板也照样提交——`ReviewService` 原样按「题号不在答题卡题目范围内」拒绝，英语语法填空（57–65）与数学填空（13–14）的整块卷子从此交不出去。现在满分 0 的本块小题按不可评分对象跳过（不报错、也不写逐题成绩），块总分仍记在首个空；真正不属于本题块或卡面的题号依旧拒绝。`verify:review-submit` 新增逐题模式与题块总分模式两份填空块回归（含落库题号只应有首个空的断言），退回旧实现时直接抛「题号 57 不在答题卡题目范围内」。
## 2026-10-17：PR #332 —— 双面批次收尾、红笔分数格强制彩色与告警可恢复、DPI 逐轴取证

- **批次结束按单双面分别判定**：单面时 `MSG_ENDXFER` 的码 7（随包 `twain.h` 2.5.1 的 `TWRC_ENDOFLIST`）且 `Count==0` 才收批；双面时该组合仍继续等待当前张背面，背面到达才成功，未到达则保留正面并报部分失败，不再出现「只出一面却报整批成功」。收尾码与 `Count` 的组合由假 DSM 夹具编译真实扫描循环回归，只在 CI（Linux + g++）执行。
- **含红笔分数格的答题卡强制彩色扫描**：版面含 `score_cell` 时，历史会话记录或显式选择里的灰度/黑白由服务端升级为彩色后再送桥接，会话行记录实际生效值，`[checkpoint]` 标注 `colorMode=...(forced)` 并在扫描前提示操作员；不含分数格的卡保持原选择，灰度/黑白照常可用。`resolveScanColorMode` 只有明确写成 `gray`/`bw` 才按低色彩处理，缺省与无法识别的值一律彩色。
- **零红笔按页告警**：一批卷子里真含分数格的页一张红笔都没读到时给可执行告警，不再静默按 0 分入库。计数逐页确认分数格（只扫到客观题页不会被算成「N 张都没读到」），且只统计分数格真被采样过的页——二维码或定位点失败使整页识别提前失败时，故障由该页的识别状态与失败原因报出，不再混成「红笔一张都没读到」。「看到红笔但未采纳」与「全是灰线」分别给不同文案，前者不提色彩模式。斜线判定的原生阈值未改。
- **扫描告警跟着会话留下**：色彩升级、DPI 取证、零红笔三类告警写入 `twain_scan_sessions.warnings_json`（SQLite 与 MariaDB 双方言建表，迁移 v63；按文本去重，只留最近 20 条）。SSE 订阅或断线重连时先排空该会话仍在队列里的告警、补发已落库告警，再补终态事件；初始化补发完成前收到的终态事件先排队，不能抢先关流。重识别走真实进度回调，告警同时落库并通过结果的 `warnings` 返回给扫描端展示。`completed` / `error` / `cancelled` 三个终态一律经 `markSessionTerminal` 写入——取消请求在终止桥接前先记录意图，完成/错误转换不得越过它；随后先把告警落库完成，再以 `status NOT IN ('completed','error','cancelled')` 的条件更新进入终态，避免完成或错误覆盖已接受的取消。取消接口在转换未生效时返回数据库里的实际终态。
- **DPI 取证按轴判定并两路交叉**：同时取桥接回报的 `dpi_x`/`dpi_y`（来自 `DAT_IMAGEINFO`，桥接强制 `ICAP_UNITS=TWUN_INCHES`，故即 DPI）与出图像素尺寸反查，逐页先核对横、纵两轴、像素长宽比及两路来源，再看整批代表值；任一台卷异常都不会被其他页的中位数抹平。350×250、325×275 这类非等比例变形，以及设备回报正常但像素长宽比与纸型对不上，都以 `type:"warning"` 报给操作者并写进 `[checkpoint]`，方向异常保留在 `deliveredDpiX`/`deliveredDpiY`。不回报 `dpi_x`/`dpi_y` 的旧桥接自动退回纯尺寸反查。尺寸侧分不清「密度被驱动替代」与「实际进了同比例的不同纸张」（A4 与 A3 长宽比相同），所以几何来源的提示同时要求核对进纸纸张与所选纸型。
- **随包 `win-ia32` 原生件已更新**：`resources/native/win-ia32/scanner-bridge.exe`（含上述收尾判定）与 `answer-card-recognizer.exe`（含 2026-10-15 的坐标映射，异常卷整卡改分依赖它）按 `[build-native]` 关键字触发的交叉打包工序重编入库；`scripts/verify-scanner-page-timeout.ts` ⑥ 常驻核对随包件是否带当前源码的收尾日志与坐标映射，核对用的日志字串从 `twain_controller.cpp` 现场取，不在脚本里写死，以免门槛锁住过期产物。
- **升级说明**：无新增配置项，也不需要手工迁移；`warnings_json` 列由两种方言的建表与 v63 迁移自动到位。已部署的 Windows 扫描端要换 32 位包才拿到本次收尾与识别器修复。
- **已知限制**：`resources/native/win-x64` 两颗原生件未更新，缺本次收尾判定与坐标映射，而 electron-builder 默认 win target 是 `msi`/`x64`，出 64 位扫描端包前须先按 `readus/Windows32位扫描端交叉打包.md` 的 MSVC 工序重编；红笔打「×」是否放宽原生阈值待现场样本；真机扫描仪与异常卷改分未做硬件验收，以上结论只覆盖自动化验证。

## 2026-10-17：#322 学生网页端权限收敛 + #283 readus 文档校订

**#322「移除学生账号在网页端修改阅卷设置和上传背景图的能力」**

- **阅卷字段按权限位拒绝**（`PATCH /api/users/me/settings`）：成绩显示方式 `scoreDisplayMode`、
  复核置信度阈值 `reviewConfidenceThreshold` 需要 `grade:write`（`canWriteGradingSelfSettings()`），
  不写死 role 名单。请求里带上这两项又没有权限时整单 403，同一次里的其他字段也不写；
  不带这两项时，皮肤、亮暗、底部导航栏仍可保存。
- **背景图对学生关闭**（整合 #337）：`isStudentAccount()` 按学生身份判定，不看 `grade:write`。
  `GET /api/users/me/settings` 把学生的 `backgroundOpacity` 改写成 0（库里的历史值保留）；
  `GET /api/app/background` 对学生返回 404，自定义图和默认图都不下发；
  PATCH 里出现 `backgroundOpacity` 则整单 403。历史文件不删除。
- **背景图上传按身份拒绝**（`POST /api/users/me/background`）：`requireBackgroundUploadAccess`
  对 `student` 一律 403，**故意不看权限位**：给某人放开壁纸不应连带给他改分权限。
  门挂在 `multer.single()` **之前**，否则被拒的请求已经把上传体落盘到 `dataDir/backgrounds` 才返回 403。
- 前端隐藏阅卷 Tab 和整段背景区（透明度滑块、上传按钮），保存载荷按权限拆开。
  页签只在当前停在被隐藏的阅卷页时回到客户端，AI 页签仍可达。学生本人的 AI 服务商配置不在本次范围。
- `scripts/verify-auth.ts` 第 7 节新增 11 条断言，含两条源码接线检查（门必须在 multer 前、
  settings 路由必须引用字段门）与免登录模式口径断言；本轮实测 `verify:auth` 与
  `verify:security-critical` 均 0 失败（用例数会随功能增长，不写死在文档里）。

**#283「readus 目录下文件亟待更新」**

- 新增 `readus/README.md` 索引：把**现行规范**与**某一天现场记录**分开登记，并逐份标注
  「本轮是否对照代码复核过」；时间点记录保留原文不改写，只作「当时为什么这样做」的证据。
- 八份现场记录（BUGFIX-SUMMARY-2026-07-19、CODE-REVIEW、SECURITY-AUDIT-NOTES-2026-10-04 等）
  加时点横幅；ADMIN-GUIDE、多端使用说明、KNOWN-ISSUES、演示数据、AI成绩分析、SPONSOR-PAGE、
  双方言SQL 清单补复核时点。
- **两处会误导安全判断的反向描述已纠正**：`ACCOUNT-ARCHITECTURE.md` 与 `ACCOUNT-CONTROL.md`
  都把 `PROJECTX_AUTH_ENFORCE` 写成「未设置 = 默认不拦截」，而 `isAuthEnforced()` 的真实语义是
  **未设置即强制**，只有 `0` / `false` 才关闭。同时补上兼容门读的是 `createApp` 时写入的模块级快照这一层。
- `ACCOUNT-CONTROL.md` / `DATABASE.md` 的会话描述从「8 小时 token + `?token=` + 6 个月持久化」
  更正为 Cookie 主通道（HttpOnly `projectx_auth_token`）、令牌只存 SHA-256 摘要、短会话 8 小时 /
  持久会话 30 天、URL 凭据收敛到媒体白名单与单次 `?mt=` 票据（安全 R30）、改密前 428 闸门。
- **一处不存在的权限入口**：文档称管理员可在 `PUT /api/admin/permissions` 改「角色权限位」，
  实际那条路由管的是教师权限矩阵 `teacher_permissions`；`roles.permissions` 由建库脚本播种，
  **当前没有任何界面或 API 可改**。另记 `invalidatePermissionCache()` 只置空缓存，
  之后 `loadRolePermissions()` 返回硬编码三角色兜底表，直到 `initPermissionCache()` 再跑。
- `DATABASE.md` 迁移水位从 v34 更正为 **v60**，新增 v35→v60 编号台账，如实写明 v39/v40 作废原因与
  v57/v58 故意留空的原因（两者都是「把合法状态当脏数据清理」被评审拦下）。
- `ARCHITECTURE.md`：mode 数量 11→**12**（补 `admin-console`），路由壳组件名对齐 `*RoutePage`，
  默认皮肤由 `flat` 更正为 `paper-edge`（`DEFAULT_SKIN`，v44 迁移列默认值同向），
  v1.9.x 段标注为发布历史按语（含已删除的 `styles.css`）。
- `UI-ARCHITECTURE.md`：删除不存在的 `npm run sync-tokens` / `scripts/sync-tokens.mjs` 流程，
  改为「生效副本 `client/theme/tokens.css` + 设计副本 `design/tokens/tokens.css` 人工双改 + `diff` 自查」；
  `docs/superpowers/specs/...` 按 AGENTS.md 降级为过程稿而非规范来源。
- **顺带修掉一处真实漂移**：两副本 `tokens.css` 的 `[data-skin="paper-edge"] [role="radiogroup"]`
  选中态选择器不一致，设计副本仍停在 `button[data-state="on"]`，生效副本早已修正为
  `button[aria-checked="true"]`（Radix RadioGroup 用 `aria-checked`）。本轮把设计副本对齐，两文件重新逐字节相同。
  **没有任何脚本会发现这种漂移**，这是删除虚假同步流程后必须靠约定的地方。

**PR #334 评审返修（同日，两条 P2）**

- **学生 AI 页签被误锁**：`AccountSettingsPage.tsx` 原写 `canEditGradingSettings ? settingsTab : "client"`，
  普通学生没有 `grade:write`，于是每次渲染都被按回「客户端设置」——点「AI 设置」状态变了、`Tabs` 的
  `value` 没变，学生无法添加/编辑/删除自己的 AI 服务商。这超出 #322 的收敛范围，也与本文件上方
  「学生仍保留本人 AI 服务商配置」直接矛盾。改为仅在请求的正是被隐藏的 `grading` 时回退。
  `verify:auth` 加了两条源码接线断言（正向式 + 反向禁止一刀切），因为仓库没有 DOM 测试设施，
  页签可达性这类前端约束目前只能这样守。
- **文档把鉴权下限写高了**：`ACCOUNT-CONTROL.md` §6 新增说明称「`authMiddleware` 保护的路由任何取值下都要求登录」，
  实际 `src/server/middleware/auth.ts` 在 `via === "none"` 且 `!isAuthEnforced()` 时直接 `next()`；
  新加的 `requireBackgroundUploadAccess` 同样在兼容模式放行匿名请求。按「挂了哪个门」重写为三行表格：
  `authMiddleware` 兼容模式放行、`requireRole`/`requirePermission` 自己查 `req.user` 因此始终 401、
  本次新增字段门与开关对齐。「Web 不要关强制鉴权」的警告保留并给出关掉后的具体后果。
  §4 中间件一览里 `authMiddleware` / `requireRole` / `requirePermission` 三行同步纠正（原来一律写「否则 403」，
  漏了未认证是 401）。
- **本分支用 `git merge origin/main` 对齐当前 main**（合并提交，不变基、不改写已推送的三个返修 sha）：
  main 在本分支基线之后有 #324/#326/#328/#330/#332/#333 六个提交，版本到 **2.7.1**、迁移到 **v63**
  （v61 `scanner-session-card-version`、v62 `scan-correction-pages`、v63 `scan-session-warnings`，均扫描端表/列）。
  两处冲突都按并集解：`server/index.ts` 的 `./middleware` 导入块同时保留 main 新加的
  `requireWholeExamGradingAccessForExam` 与本轮新增的字段门符号；`CHANGELOG.md` 顶部两条 2026-10-17 都留。
  `DATABASE.md` 水位据此推到 v63 并补这三行台账，文档头同步改 v2.7.1——台账不完整就是新造一处漂移。
- **合并后重过索引，补登 11 份漏登记文档**：`readus/README.md` 是本分支新建的文件，合并 main 时**不会冲突**，
  于是 main 期间新增的 10 份文档（`整卡改分说明`、`虚拟扫描仪验证`、`虚拟机全链路测试脚本说明` 三份规范，
  与 `异常卷手动处理修复验证-20261011`、`扫描异常卷整合验证-20261011`、`英语听力测试扫卡图片缺失调查-20261011`、
  `全链路生产模拟测试-20261015`、`剩余问题修复与虚拟机复测-20261015`、`OCR重新识别与人工改分并发修复-20261015`、
  `主观题红笔划线识别修复记录-20261017` 七份现场记录）会静默漂在索引之外，另加此前就漏收的
  `Windows32位扫描端交叉打包.md`。逐份按「现行规范 / 时间点记录」归类登记，未对照代码核的都写「未逐条复核」；
  `readus/images/` 与「改整卡改分、出 32 位包」两个任务入口一并补上。维护约定新增第 3 条：**合并 main 后必须重过一遍索引**，
  这种漏项在 diff 里看不见，只能比对目录清单。
- #335（背景图上传 5 MiB 硬编码改「默认值 + `PROJECTX_*` + 天花板」三档）仍待做。
  #336 里「学生是否还能看到背景、透明度是否纳入禁令」已由随后整合的 #337 决定：学生网页端不显示背景，
  也不能改透明度；历史文件本身仍不删除。

**PR #334 第二轮返修（bot inline 评审 5 条，同日）**

- 第 1 条与上面 P2-1 同源（页签一刀切），已修。余下四条都是**我自己在 #283 里造成的新漂移**：
  宣称某节「描述当前实现」，但该节正文没跟上一轮评审，属于「改了口径没改完全」，逐条对照代码补齐。
- `ACCOUNT-ARCHITECTURE.md`：**凭据流向写反**——§1 数据流与 §3.2 时序图仍说前端从 `localStorage`
  读 `projectx_auth_token`、所有请求带 Bearer，而 `client/auth/api.ts` 是同源 HttpOnly Cookie、
  只有跨域 API 模式才把 token 放内存并加 `Authorization`（`localStorage` 在 `AuthContext` 里只剩界面偏好）。
  据此改了架构图两处、数据流 1/2 两条、§3.2 整段时序与「关键实现」四条，§5 取舍表的
  「前端 Token = localStorage」与「持久化 6 个月」两行（实为哈希存储、普通 8 小时 / 持久 30 天）。
- `ACCOUNT-ARCHITECTURE.md`：§2 组件表把 `admin-permissions.ts` 称作「按角色编辑权限位的入口」，
  与同文档 §2.1 的正确表述自相矛盾；改为「教师权限矩阵 `teacher_permissions` 行」。
- `UI-ARCHITECTURE.md`：上一轮只改了 §2 的标准流程，**残留三处自动同步指令**——§1 铁律「只改设计副本 + 跑同步」、
  §3 换色第 5 步「同步脚本会自动更新 `theme.ts`」、§6「禁手改 `app.css`（`@theme` 块是同步产物）」。
  实际 `app.css` 是分层的入口与手写 `@theme` 映射（`--color-*: var(--px-*)`），改令牌要人工补一行。
- `UI-ARCHITECTURE.md` §7 皮肤段过期：称「当前仅默认 `flat` 一套」「默认皮肤不设 `data-skin` 属性」，
  实际 `SKIN_OPTIONS` 有 `paper-edge` / `flat` 两套、`DEFAULT_SKIN = "paper-edge"`，且 `App.tsx` 的
  同步 effect **无条件**写 `dataset.skin`（纸锋覆盖块依赖该选择器），`main.tsx` 首屏前预置防白闪。
  「显式选择 vs 默认落盘」由 sessionStorage `projectx-skin-chosen` 承载，与属性写入无关。
  索引里两行的复核状态同步改写，避免「标记为已复核却仍是旧模型」把下一个人带走。

**PR #334 的 CI 假红（同日，与 #322/#283 无关）**

- `verify:scanner-warning-replay` 在合并 main 后的首个 CI run（573）里报
  `cancelled：终态必须等告警写完（本次只等了 249ms）`。这段是**用墙钟量延迟**：`DELAY_MS = 250`
  的实现确实等满了，但 `Date.now()` 两端各自向下截断到毫秒，相减就能得 249，于是断言
  `waited >= DELAY_MS` 恰好踩在边界上。同一脚本在 main 的 run 571 与本机连跑三次均通过，
  所以是既有的脆弱断言，不是本次合并引入的回归。
- 改法：计时换成 `performance.now()`（单调、亚毫秒），并给定时器留 10ms 容差。
  容差不会把它变成空断言——不排队就写终态的实现在这里量到的是 ~0ms，照样红；
  同一节里另有「旧顺序确实读不到告警」的反证用例兜住行为本身。

**PR #334 第三轮：背景图缓存与免登录写入口径（同日）**

- `GET /api/app/background` 按 Cookie 身份返回不同正文（学生 404、本人自定义图、随包默认图）。
  默认图原先是 `Cache-Control: public, max-age=86400` 且没有 `Vary`，共享缓存或同一浏览器换账号后会把教师看到的默认图交给学生，
  或把学生的 404 留给下一位教师。现在该接口的每一条响应都是 `Cache-Control: private, no-store`，
  并带 `Vary: Cookie, Authorization`（学生 404、自定义图、默认图、缺图 404 同一口径）。
- 免登录模式（`PROJECTX_AUTH_ENFORCE=0`）下，无令牌请求能进入这两条处理器，但不再匿名写库：
  `PATCH /api/users/me/settings` 没有用户 id 时 401；`POST /api/users/me/background` 同样 401，并删掉临时上传文件，
  避免落成 `backgrounds/undefined.jpg`。`ACCOUNT-CONTROL.md` §6 按这个行为改写，不再写「这两条变成匿名可写」。
- `ARCHITECTURE.md` 文末迁移水位从 v60 改为 v63，与 `migrations.ts`、`DATABASE.md` 一致。

**PR #334 第四轮：打包命令与令牌目录隔离**

- `ACCOUNT-ARCHITECTURE.md` §6 不再写不存在的 `npm run electron:msi:all` 和「三端共 6 个 MSI」。v1.6.1 起只打扫描端，命令是 `electron:msi`（x64）和 `electron:msi:ia32`。
- 令牌文件目录支持 `PROJECTX_TOKEN_DIR`。`os.homedir()` 在 macOS / Linux 上不看 `USERPROFILE`，只改这个变量的认证脚本会把测试账号令牌写进运行账户的 `~/.projectx/tokens.json`。会登录或启动 `createApp` 的脚本在导入 `AuthService` 之前把该变量指到本次临时目录。

## 2026-10-16：扫描 DPI 同步、单面设备兼容与失败批次恢复

- 修复普通队列消息先经扫描消息泵、后经隐藏窗口回调而重复提交 DSM 的问题：派发期间标记已检查的消息，窗口回调匹配后仅跳过一次重复提交；驱动直接通知、驱动内部消息泵、嵌套通知及字段相同的新同步消息继续正常处理。回归编译实际 `WndProc` 与扫描循环，覆盖窗口、线程及其他窗口消息路径。
- 修复驱动窗口覆盖单双面设置后仍按旧设置配对的问题：每帧就绪后、原生取图前回读确认单双面模式，复用启用前的确认及合法单面设备回退逻辑；不匹配或无法确认时停止并保留已扫页面。回归覆盖显式窗口、无界面启动失败后弹窗、`CHECKSTATUS` 隐式窗口、同步或延迟就绪、后续帧模式变化，并检查启用后不再写入单双面设置。
- 修复驱动替换色彩模式后仍继续扫描的问题：`ICAP_PIXELTYPE` 回读必须与请求匹配，否则在启用扫描前报错；每帧取图前再核对 `DAT_IMAGEINFO.PixelType`，驱动窗口或后续帧覆盖模式时停止并保留此前已扫页面。回归覆盖彩色、灰度、黑白、设置被拒、替代、回读失败及取图时模式变化。
- 修复 ADF 在 `ENDXFER Count=0` 后读取送纸器状态失败就立即结束的问题：状态 5 直接等待 `XFERREADY` / `CLOSEDSREQ`，沿用配置的等纸超时；移除启用扫描后对 `CAP_FEEDERLOADED` 的查询。原生回归使用拒绝该查询的严格驱动，覆盖延迟下一页、双面背面、超时、关闭与上限。
- 修复进度连接晚到或断线重连后只收到终态错误时，已有页面被误判为零页的问题：终态错误及手动刷新先读取会话持久化页面，恢复页数、查看、订正和显式保存入口；读取失败可重试，切换会话后忽略旧响应。回归覆盖仅终态回放、丢失部分页面事件、状态读取失败、真实状态 API 与 SSE 回放。
- 补齐中途失败批次的结果页：保留页面后显示查看、订正、重新识别及显式保存入口，并持续展示原始设备错误。刷新和订正后的汇总沿用失败会话状态，成功卡仅在点击保存时上传；零页错误继续显示扫描设置。React / SSE 回归覆盖结果可见性、原图预览、汇总失败恢复、本地与远端手动保存及下一会话状态重置。
- 修复 PR #330 的 P2：单面设备明确报告 `CAP_DUPLEXENABLED` 与 `CAP_DUPLEX` 都不支持时允许单面扫描；设备通信失败、异常容器及请求双面时仍要求可确认的模式。
- 纸型、色彩、ADF 与双面配置完成后，最后设置 `ICAP_UNITS=TWUN_INCHES` 和 X/Y 分辨率，回读确认请求 DPI 已生效。能力设置被拒或替代时停止走纸并报告错误；两轴独立设置，避免 X 轴失败后漏设 Y 轴。
- 每帧在传输前核对 `DAT_IMAGEINFO` 的实际 X/Y DPI，发现驱动窗口覆盖设置时报告失败。JPEG 保存显式写入图像 DPI，修复 150 DPI 图像被 GDI+ 标成 192 DPI 的问题；桥接 JSON 新增 `dpi_x` / `dpi_y`，日志同时记录请求、生效与实际输出值。
- 达到张数上限、保存失败或关闭驱动窗口时，按 `ENDXFER → RESET → DISABLEDS` 所需状态收尾，保留错误和已扫图像。扫描部分失败时会话及 SSE 终态为 error；识别完成的已有页面支持查看、订正和重试，界面保留原始设备错误并等待显式保存或上传。
- Windows 11 官方虚拟扫描仪在 ia32 / x64 各通过 23 个场景，覆盖 5 档 DPI × 3 种色彩、批量、上限、默认设备及不支持设置的拒绝；显示驱动窗口时已观察到请求的 300 DPI。完整记录见 [虚拟扫描仪验证](虚拟扫描仪验证.md)。柯达 i3000 现场驱动与机械走纸需使用更新扫描端复测。

## 2026-10-15：2.7.1 默认彩色扫描与 ADF 续扫复核

- 扫描端色彩模式默认改为彩色，四处同源：面板初始选项、本机 TWAIN 路由兜底值、会话入库默认值、原生桥 `ScanConfig`。显式传入的色彩模式仍优先于默认值；`ScannerPanel` 不持久化该项，每次打开面板取默认彩色。README 版本徽章此前停在 2.6.0（2.6.1 漏同步），一并校正到 2.7.1。
- 「连 TWAIN 只扫一张」增加 ADF 续扫等待：送纸器启用且 `MSG_ENDXFER` 报 `pending.Count=0` 时，继续等待下一帧 `XFERREADY`，等待上限为 `pageTimeoutMs`（默认 60s）。托盘空可能是纸已进入走纸通道；驱动未发出结束通知时，正常批次结束也会等待这段超时。达到最大张数后直接结束。最初实现依赖 `CAP_FEEDERLOADED` 读取，现由 10 月 16 日修复改为直接等待状态 5 事件。
- 双面模式在当前物理张内等待背面，背面到达后再进入下一张正面；`Count=0` 后送来的背面沿用当前张号。等背面超时保留已扫页面并报告失败。`enableADF` 回读失败或容器格式异常时，统一以 SET 是否成功决定是否复核，并记录回读/回退原因。色彩设置新增 `ICAP_PIXELTYPE` 请求值、生效值与协商结果日志。
- 双面配对前回读 `CAP_DUPLEXENABLED`，设置被拒、替代或无法确认时在走纸前报错；单面扫描也显式关闭设备残留双面设置，硬件仅支持单面时可通过 `CAP_DUPLEX=TWDX_NONE` 确认。父进程超时预算覆盖每帧完整的 `pageTimeoutMs`、传输余量及收尾等待；双面奇数页上限按完整物理张估算，不限页数时用实际帧进度续期看门狗。
- 等帧消息泵在普通窗口派发前将每条消息交给 DSM，并保留 `ENABLEDS` 内同步送达的 `XFERREADY` 状态。`ENDXFER` 返回非零剩余数（含 `0xffff` 未知数量）时直接保持就绪并接收下一帧，遵循 TWAIN 状态 6 契约。官方软件扫描仪复现了旧实现覆盖首帧就绪状态，以及第一张后误等新就绪事件而结束批次的问题。
- 桥接进程 stderr 随进程运行按行写入服务端日志（Electron 下即 `main.log`，前缀 `[scanner-bridge]`），覆盖成功、失败、超时和取消，支持跨数据块的 UTF-8 文本与末尾未换行内容。扫描检查点日志补 `color=` 字段。新增原生扫描循环模拟回归与真实子进程日志回归，覆盖在途最后一张、双面配对、能力回退及取消/超时日志。
- 数据库列的历史默认值保留为 `gray`；应用创建会话时显式写入配置，缺省写入 `color`，显式灰度/黑白设置仍生效。
- 验证边界：已通过 x64 / ia32 桥接构建（staged exe 含全部新诊断串）、`npm run typecheck`、20 个扫描端回归脚本全绿。**未覆盖实机验收**：`CAP_FEEDERLOADED` 复核能否真正解决柯达 i3000「只扫一张」需真机确认；现场可据新增的 `[scanner-bridge]` 日志判断驱动究竟有没有接受 `CAP_XFERCOUNT=-1`，据此决定下一步。

## 2026-10-14：2.7.0 整卡改分与旧卷补识别

- 异常卷处理和成绩修改支持在完整原卷上点击学号、客观题与手阅分数格，按正确/合法与错误/异常显示蓝红框，修改显式保存。
- Ubuntu x86_64 服务端包新增独立识别器，仅对服务器已存原图、缺少坐标数据的异常卷显式补识别；结果先作为草稿，保存时校验原图、版式和版本。普通扫描、上传与批阅沿用原链路。
- 修复 MariaDB 旧库升级漏建订正快照表，新增 v62 迁移，并补全 SQLite → MariaDB 的快照迁移清单。
- 补识别草稿由服务端签名，拒绝篡改及过期结果；成绩改分选择最近成功批次，删除原卷、会话、考试及过期原卷时同步清理快照。
- 单卷订正将回执登记、重复冲突和成绩撤出限定在当前卷及其实际冲突卷，避免同批次无关重复卷撤出其他学生已保存成绩。
- 增加两种数据库的草稿/保存回归、Linux 原生识别坐标回归以及服务端包可执行权限检查。

## 2026-10-14：部分成绩公布、变更策略与错误反馈

- 单场、批量公布均允许应考学生未全部出分；缺考、异常卷未入库、名单为空或未设置范围不再阻塞已有成绩公布。无需从应考名单删除缺考者，公布也不会补造零分记录。
- 仍校验操作权限、考试阶段和至少一条成绩；批量包含无成绩考试时整体拒绝并返回原因。
- 公布、批量公布、撤回失败时在确认弹窗内显示错误，重新打开或重试会清除旧错误。未进入阅卷阶段的考试可点击公布并获得明确原因。
- SQLite API 与 MariaDB 回归改为验证部分成绩可公布；旧的全员出分断言不再是业务要求。管理员可在全局设置中开启「成绩变动时自动撤回公布」；默认保持公布并更新排名、赋分和统计。该配置覆盖补录、扫描冲突/重新识别/恢复、人工改分、答案重评、网阅、仲裁及赋分重算。仅影响之后的数据变更，不会自动重新公布已撤回的考试。未保存此设置的现有库和新库均默认保持公布，无需迁移数据；保存后立即生效。
- CI 同时验证默认保持公布和开启自动撤回，两种模式均覆盖学生可见性、审计、统计及扫描冲突处理。
- 契约文档与注释同步（本次改动的文档侧，不改判定行为）：README 成绩公布段落与 `verify:*` 用例数、[PR248 发布说明](PR248-成绩公布发布说明.md)（§1.2/§1.3/§3.2/§3.3/§四/§六 标注已被取代，新增 §七现行契约）、ACCOUNT-CONTROL 学生侧硬约束条目，以及 `scannerResultPersistence`、`score-editing` 逐题改分门、判分上传与整卷授权门四处注释——它们原先仍写成「写分必然自动撤回公布」「公布必须名单齐全」。


> **项目起点：2026-06-07 建库**（GitHub 仓库创建，`Initial commit` 于同一分钟提交）。本文件只记录建库之后的真实提交与发版；建库之前的任何日期/版本均为误记，已删除。

## 2026-10-11：2.6.1 异常卷手动处理与历史会话恢复

- 重复冲突原卷按会话、分组去重，保存使用目标会话凭据及版本，订正后待保存的原卷继续保留操作入口。
- v61 同时升级 SQLite / MariaDB，新增服务端会话版本及来源记录。旧会话缺少原指纹时支持明确记录恢复版本；旧按钮空请求体可恢复，有记录的会话继续校验原版本。
- 恢复撤回成绩时保留完整人工改分快照和原切图归属；相同原图、身份和识别结果的重传可以按审计清单撤销，旧队列重试不会再次激活副本。
- 增加旧库迁移、历史按钮、切图恢复及撤销回归；详见 [异常卷修复验证](异常卷手动处理修复验证-20261011.md)。

## 2026-10-11：PR #324 / #325 整合与异常卷上传隔离

- 保留历史会话版本恢复、冲突清单去重、完整人工成绩快照及切图归属恢复。
- 扫描桥以 TWTY_INT16 设置 CAP_XFERCOUNT=-1；零页设备错误可回退系统 DSM 重试，已有页的失败不重扫。保留 #325 的 x64 / ia32 桥接资产。
- 单次最多张数支持 400 张，单双面折算，上传会话默认上限 800 页；桥接超时按页数估算。
- 只有原图字节、布局页、学号、身份和识别记录一致才自动归档相同重传。答案相同但原图不同、同批多份同学号卷保留人工核对。
- 作废仅限重复冲突中的未入库副本，统一使用 discarded，保留原图、识别记录与切图；历史归档副本不参与重复计数，重试不能重新激活。已保存原卷和成绩快照受到保护。
- 直扫成功卷自动入队，订正后新增成功卷也会上传；图片导入每份答题卡独立会话。关联异常仅提示正在上传或排队的任务，不改写其执行状态；已撤回成绩的旧任务显示待处理。
- 上传失败原卷可查看，未涂学号可核对后订正；损坏图像无法用人工学号绕过识别校验，需要重扫或替换清晰图片。
- SQLite、MariaDB 10.11、Windows 11 客户端及 Edge 实际界面完成异常卷与后续正常卷流程验证，详见 [扫描异常卷整合验证](扫描异常卷整合验证-20261011.md)。真实 i3000 / TWAIN 扫描仪验收尚未完成。

## 2026-10-06：PR #311 / #312 整合与匿名 AI 全局配额修复

- 在 #312 分支合入 #311 的考试班级快照与多班统计修复。大考天梯同时保留历史班级、逐科去重，以及学生仅聚合本人参加考试的范围限制。
- SQLite / MariaDB 保留 #311 的 `v59 exam-class-memberships`，答题卡版本迁移改为 `v60 answer-card-revision`。v60 同时幂等补齐快照表，兼容旧 #312 已将 answer-card-revision 记作 v59 的库；已有 revision 和班级快照不被改写。
- 匿名 AI 调用也读取全局排队任务与在途调用，并在原子准入中占位。全局满额时返回 429 和 Retry-After；用户频次及 token 用量仍按真实用户归因。
- 合并双方 CI 回归步骤及一次性数据库；班级快照与 SQLite 到 MariaDB 迁移测试留在 MariaDB 作业内。
- 回归覆盖两条 v59 升级路径、学生参与子集与历史班级的组合行为、SQLite / MariaDB 匿名并发突发和名额释放，以及本地免登录模式的真实知识点分析 HTTP 拒绝路径。

## 2026-10-06：PR #312 评审返修（2 项 blocker + 6 项重要）

这一轮评审给了八条：A1/A2 是「上线前必须修」的 blocker，B1–B6 是重要项。八条都在
`fix/security-r02-scanner-access` 上修完。共同特征是**闸门本身是对的，漏在边界上**：
一条让整条范围校验对某类凭据形同不存在，一条让新加的性能优化变成自伤，其余六条分别是
同级路由、锁与事务的先后、启动清理的作用域、后补列的默认值、首次登录、以及错误文案里的 PII。

**Blocker**

- **A1 扫描端 API Key 不再穿透范围校验**（`src/server/middleware/scanner-scope.ts`）：
  `requireScannerRecordScope` / `requireScannerCardScope` / `requireScannerExamScope` 三处函数第一行都是
  `if (isApiClient) { next(); return; }`，而旁边注释写着「raw X-Api-Key never grants a bypass」——注释是愿望，
  代码是反面。这把 Key 就写在扫描机的 `config.yml` 里，同局域网内一个能碰到它的教师就能按任意 ID 读原卷，
  R04/CR3/CR5 建起来的「考试 / 卡 / 页」三级收口对这类凭据整体失效。
  扫描端确实没有教师身份可谈（可见考试集合、题块矩阵、逐生分配在它身上都没有对应物），
  但**「无法按人授权」不等于「按 ID 任意读」**：机器调用者改走数据绑定校验——recordId/sessionId/cardId/examId
  必须解析得到真实行、归属链完整、且绑定的考试不是「全部已被数据保留策略清理」（与给人用的 CR4 同一口径），
  否则 **404**；未绑定任何考试的本机首次扫描照旧放行，那是扫描流程的正常起点。
  拒绝时的状态码与文案与用户路径**完全一致**，避免「换一种凭据就能探测 ID 是否存在」。
  残留口径（如实写进代码注释与 README）：扫描端 Key 目前仍是全场共享的一把，它覆盖所有*未清理*的考试；
  收到「这台机器只能扫这几场」需要给 `api_keys` 加归属列（新迁移 + 签发界面 + 存量 Key 回迁），
  v59 已被 #311 占用，合并顺序归维护者。列表类端点（`scanner-sync.ts` 的 `/exams`、`/exam-groups`）
  保持 Key 直通是有意的——它们的职责就是「把未清理的考试列出来给扫描端挑」，没有可绑定的 ID，
  且查询本身已经带 `EXAM_NOT_SOFT_DELETED_SQL`。
- **A2 原卷上传不再每次作废容量缓存**（`paperQuota.ts`、`routes/paper-routes.ts`）：CR14 那条改动的
  `finally { invalidatePaperUsageCache(); }` 把**五条返回路径**（成功、转换后越界回滚、写盘失败、预算拒绝、
  参数错误）全部变成「缓存作废」，于是每次上传都要重扫一遍整个 `papers/`——R10 的 60 秒 TTL 与早停
  本是给全局实测做的性能设计，结果被上传这条高频路径逐次清空。更要紧的是 `sumDirBytes` 没有并发合并：
  N 个并发上传各扫一遍盘，越接近容量上限目录越大、扫得越久，形成**自我加宽的拒绝服务**。
  修法是让写路径不再打自己的脸：提交成功后按**本轮实测落盘字节**把缓存向前推（`adjustPaperUsageCache`），
  只有失败/回滚（字节数不可信）才作废缓存，删除页与**整卡删除**（这条此前漏了）才重扫；
  同时给同上限的实测加在途合并（`inflightTotalScans`），并发上传共享一次扫描。
  README 里「全局这一维沿用 admission 的缓存值加上本轮实测增量」这段文档从一开始就是对的，
  **是代码没跟上文档**。回归不用计时器证伪，用计数 seams：`readPapersTotalScanCount()` 断言
  「失效缓存后 +1 次」「四个并发读取只扫一次」「成功上传扫盘次数不变而总量增长」「删除后重扫且总量回落」。

**重要**

- **B1 同级路由与清单/溯源的逐生切片收口**（`server/index.ts`、`routes/review.ts`、`ReviewPoolService.ts`）：
  `scanner/index.ts` 的 grading-image 拿到了 `requireScannerCardScope({wholePaperRead:true})`，
  而**同一批物理文件**的另一条读取入口 `/api/cards/:cardId/grading/preview/:fileName` 只有 `cardGate`——
  加上媒体白名单允许这条路径在 URL 里带凭据，收口等于留了一扇侧门。现在它复用同一个
  `enforceScannerCardScope()`（与建会话入口共用一份判断，不会两边各自漂移）。
  另一侧：`/api/review/exams/:examId/block-crops` 与 `/trace` 只挂了 `requireExamAccess` + 题块权限，
  没有按 `assigned_student_ids` 收口，于是「读不到别人的切块图，却能在清单和溯源里看到他的
  学生 ID 与学号」——横向越权从「看不见图」升级成「拿得到名单」。两处都接上
  `buildAssignedSliceClause()`：它逐块调用**同一个** `getAssignedStudentIdSet()`，并沿用领取侧那条
  「本人切片 ∪ 已离开首评队列 ∪ 本人已领取」的逃生口径，所以清单、溯源、领取、切块图四条路径
  共用一份谓词，不会出现「这边放行那边拦」的二义。特权调用方（`getPermittedBlocks` 返回 null）
  与非强制模式的本地扫描照旧不受限。
- **B2 AI 准入锁不再在 COMMIT 之前释放**（`db/mysql.ts` 新增 `transactionWithNamedLock`，`aiQuota.ts` 改用）：
  旧写法是 `db.transaction(tx => withLock(tx, fn))`，`RELEASE_LOCK` 在 `fn` 返回那一刻执行，
  COMMIT 还要再往后一步——第二个进程拿到锁时读到的是上一笔**尚未提交**的快照，跨进程窗口照样超发。
  现在整段临界区在同一条连接上按 GET_LOCK → BEGIN → fn → COMMIT → RELEASE_LOCK 顺序执行，
  放锁时占位行已对外可见；锁超时仍映射成 429「请重试」而不是 500。
- **B3 启动清理只碰出窗的在途行**（`aiTelemetry.ts`）：`markInterruptedAiRuns` 原来无条件把
  `success IS NULL` 全判 `INTERRUPTED`，依据是「启动阶段不存在真正在途的调用」——这在多实例部署
  与金丝雀/滚动更新下不成立：实例 A 启动会把实例 B 正在真实执行的调用改成失败，还顺手把它的占位
  提前释放成可用名额（误杀 + 超发同时发生）。现在按 `AI_ACTIVE_RUN_STALE_MS` 划界，
  且与准入读账本共用同一份归一化 SQL（`sqlTimeAt`，抽到 `db/timestamp.ts`）——
  「哪一行算过期」这件事两边必须给同一个答案。**任务行那一半故意没有跟着改**：
  `queued` 的名额计数没有时间边界，把清理也窗口化会让崩溃残留在此后不再重启的部署里永久压着名额，
  比现状更糟；理由写在 `aiAnalysisJobs.ts` 的注释里。
- **B4 历史公开口令按哈希事实判定**（`db/index.ts`）：`password_change_required` 是**后补的 `DEFAULT 0` 列**，
  所以「建库早于那次迁移、管理员从未改过口令」的存量库标志位天然是 0，只看它就等于把
  「一直没动过 `admin123`」读成「已完成首次改密」，跳过轮换——正好推翻 R01 对外承诺的「升级即失效」。
  现在两条都判：标志位是**意图**，哈希能否被历史公开口令验通才是**事实**，不一致按事实办
  （`LEGACY_PUBLIC_BOOTSTRAP_PASSWORDS` 集中一处，将来再泄露只加一个元素）。命中即换发一次性随机口令、
  重新要求登录后改密，并打 `[SECURITY]` 日志说明原因。`readus/ADMIN-BOOTSTRAP-PASSWORD.md` 已补这格表格
  和「这类库升级后第一次重启管理员会先登不进去」的取回口令路径。
- **B5 首次登录也要过明文凭据闸门**（`client/auth/api.ts`）：R32 的闸门挂在「本机已存有 token / API Key」上，
  于是**第一次登录**恰好漏在外面——那时两者都为空，而登录请求的 body 里就是明文口令，
  配了跨机 `http://` 的 Web 端会把管理员口令直接发出去，正是这条整改要挡的事。判据改成
  「这条请求会不会带出凭据」：`bodyCarriesCredentials()` 对 JSON 按**带引号的键名 + 冒号**匹配
  （值里含 `password` 字样的普通请求不算），对 `URLSearchParams` 与 `FormData` **按键名**判
  （它们序列化出来没有引号，照 JSON 正则匹配等于漏判——回归就是这么抓出第一版实现的）。
  仍按「带凭据才拦」：无凭据的健康探测照常发出，界面才分得清「连不上」与「连得上但明文被拦」。
- **B6 公布 409 只给人数**（`examPublication.ts`）：缺应考学生成绩时的 409 会把最多 5 个人的
  「姓名(学号)」拼进消息，并原样出现在前端提示里；公布是教师一次点很多场的高频操作，
  而这些人恰恰是「本场没有成绩」的学生，姓名本身就是可读结果（与 CR12 同一条口径）。
  现在文案只给「应考 N 人，缺 M 名」，人数另以结构化字段 `missingCount` 提供，
  批量路径拼接多条原因时也不再有第二处 PII 出口。

验证：`verify:security-critical` 由 485 增至 **505 条、0 失败**（A1 的机器入口 404 矩阵与正向对照、
A2 的扫盘计数 seams、B4 的三类口令态、B5 的源码不退化、B6 的响应体不含姓名/学号），
`verify:permission-scope` 由 110 增至 **118 条、0 失败**（同级路由 200/403 与题块级教师改走 cards 路径同样 403、
切块清单与阅卷溯源按逐生切片收口），`verify:insecure-remote-transport` 由 57 增至 **64 条、0 失败**。
`npm run typecheck` 通过。本地 MariaDB 12.3.2（临时实例 @13306，CI 是 10.11，版本不同源、CI 仍是最终裁判）：
`verify:mariadb` **16 段全 PASS**（含真库下的并发准入突发、命名锁跨提交、出窗/在窗两种在途行的清理结果、
公布 409 不含姓名），`class-archive:mariadb` 9 段、`verify-ladder-students --mariadb` ALL PASS、
`demo-credentials:mariadb` 91/0、`card-export-revision:mariadb` 66/0。
SQLite 侧 CI 同款清单全绿：`auth` 137/0、`core-logic` ALL PASS、`ladder` ALL PASS、`class-teachers`、
`student-score-display`、`class-archive`、`p1-integrity` 15/0、`p1-scope` 19/0、`p1-readgate` 15/0、
`grading-published-exam`、`scan-page-numbering`、`scanner-page-timeout`、`scanner-batch-results`、
`demo-credentials`、`systemd-hardening` 108/0、`release-integrity` 61/0、`card-export-revision` 66/0、
`stage-vc-runtime`；CI 清单外补跑 `scanner-cancel` 33/0 与 `analysis-batches-2-4` 76/0（AI 异步任务流，
直接覆盖 B2/B3 的改动面）。上面的数字是在**最终提交的 HEAD 上重跑**得到的（不是改代码前的旧一版），
MariaDB 段那次重跑里 `grading-published-exam` 因为坑 4 被排除在真库清单之外，它照旧属于 SQLite 段且通过。
**CI 尚未跑过这批提交**——本分支是 stacked PR，`ci.yml` 只在
`pull_request → main` 触发，要等合并顺序定了才有 CI 结论。

本轮踩到的三个坑，记下来免得下次重踩：

1. **回归夹具要用真图**：A2 的上传断言第一版直接拿脚本里那份「只有 PNG 魔数」的 `pngBytes` 当原卷，
   转换器（sharp）报 `Input file has corrupt header` 把整条断言变成假红。用 `sharp` 现场生成
   600×850 白底 PNG 才是这条路径的真实输入。
2. **`URLSearchParams` 没有引号**：`bodyCarriesCredentials` 第一版复用 JSON 那条带引号的正则去测
   `body.toString()`，于是 urlencoded 登录（正是 B5 要挡的那条）判为「不带凭据」。回归把这一形态
   单独钉住后才发现，改按键名判。
3. **本地跑 CI 全量时环境变量会串味**：把 `PROJECTX_MARIADB_*` 导出给 MariaDB 段之后，
   只 `unset PROJECTX_DB_TYPE` 不够——只要 `PROJECTX_MARIADB_HOST` 还在，`db/index` 仍推断成 MariaDB 模式，
   于是 SQLite 段的 `verify:grading-published-exam` 去连 `projectx` 库拿 `ER_DBACCESS_DENIED_ERROR`，
   是一条**假红**。串行跑（两套都要起真实 HTTP 服务，并行会端口相撞）且 SQLite 段前把六个变量全部清掉。
4. **`verify-grading-published-exam.ts` 不是 `--mariadb` 脚本**：它只调 `initializeDatabase()` 再同步取
   `getMysqlDb()`，从不 `await initMariadbSchema()`，所以硬塞 `PROJECTX_DB_TYPE=mariadb` 时第一条
   `INSERT INTO grades` 撞 `ER_NO_SUCH_TABLE`——同样是假红，成因却在「建表是调用方的责任」这一侧。
   `db/index.ts` 那句「schema seeded …」日志与旧注释（「`getMysqlDb()` 首次调用时自动执行」）都在暗示
   它会自动建表，实际 `getMysqlDb()` 只是同步造适配器；注释已改成如实描述，免得下次再按旧话去复用这个脚本。
5. **清环境变量的写法会把日志清空**：`env -u VAR npx tsx …` 在这台机器的 Git Bash 下**退出码照常是 0，
   重定向出来的日志却是 0 字节**，于是「跑过了」和「什么都没跑」看起来一模一样。改成子 shell 里 `unset`
   再执行才有输出。回归 harness 因此加了 `bytes=0` 也算一条问题——静默的绿色不可信。

## 2026-10-05：PR #312 复核返修（2 项 P2）



冲突解除后评审又给了两条 P2。两条都是「闸门本身是对的，但交接处漏了一段」。

- **P2 建会话入口补考试范围**（`src/server/middleware/scanner-scope.ts`、`src/server/routes/scanner-upload.ts`）：
  扫描接口的范围中间件按 `/sessions/:sessionId` 挂，而建会话的请求**此刻还没有 sessionId**、卡号又在请求体里，
  于是这个入口从来没过范围校验。R35 的版本核验只证明「这张卡是真的」。叠加起来的结果是：一个能读到这张卡、
  却不在该考试范围内的教师，可以对着它反复建会话——后续的页上传会被 403 挡住，但每个会话已经落
  1 行 `twain_scan_sessions` 与最多 `MAX_SCAN_SESSION_PAGES`（默认 200）行待上传记录和令牌，
  属于**越权者可无限堆积的写入**。
  修法是把列表端点那份判断抽成 `enforceScannerCardScope(req, res, cardId)`（中间件与新入口共用同一份逻辑，
  避免两处各自漂移），在事务之前调用。顺序上放在版本核验**之前**：越权方因此也读不到 409 文案里的服务器版本指纹。
  `isApiClient`（扫描端 API Key）按设计继续直连，非强制模式下的本地扫描与「卡还没绑定任何考试」也不受影响。
- **P2 AI 任务交接期间名额不再出现空隙**（`src/server/services/aiAnalysisJobs.ts`）：CR8 的账本是
  「`queued` 任务行 + `success IS NULL` 运行行」两段接力，相加才是不重复的在途数。但旧实现是**先**把任务改成
  `running`，运行行要等到 `trackAnalysisCall` 内部才插——中间那一刻两条腿都不占位。串行队列本身不放大它，
  放大它的是准入：另一个提交恰好在交接间隙读账本，看到 0 个排队、0 个在途，上限 8 就能放进 9 个。
  现在新增 `claimAiAnalysisJobForRun(jobId, spec)`，把「建运行行」和「任务转 running」写进同一把准入锁、
  同一个事务，返回的 `runId` 作为 `reservedRunId` 交给 `runAiAnalysis`（它只回填这一行，不再另起一行）。
  交接失败（准入锁超时、连接故障）时任务就地判 `error`，否则它会一直停在 `queued` 压着名额、轮询方永远等不到终态。

验证：`verify:security-critical` 由 478 条增至 **485 条、0 失败**，新增的 7 条分别钉住
「越权教师建会话被 403 且一行都不落」「拒绝响应不含版本指纹」「API Key 直连未被误伤」，以及
「交接前后名额总数不变、既不空洞也不双计」「交接建出的运行行按任务创建者归因、口径与自建一致」
「回填即释放」。类型检查通过；CI 同款清单已复跑全绿——`verify:auth` 137、`core-logic` 93、
`permission-scope` 110、`p1-integrity` 15、`p1-scope` 19、`p1-readgate` 15、
`insecure-remote-transport` 57、`card-export-revision` 66、`scanner-cancel` 33、
`analysis-batches-2-4` 76（含 AI 异步任务流一节，直接覆盖交接改动），另有扫描页码 / 页超时 /
批量结果 / LLM 用量四条 smoke 全部通过，0 失败。仓库外唯一另建会话的脚本是
`scripts/deployment-business-smoke.ts`，它以管理员身份登录且不在 CI 清单内，新闸门对管理员按设计放行。

## 2026-10-05：PR #313 评审返修（3 项 P1 + 9 项 P2）

第五批提上去之后评审给了十二条：3 个「上线前必须修」的 P1，9 个「这一轮改动自己带出来的」P2 回归。
两条 P1 会让功能整体不可用（远程上传一律 409），一条 P1 会**删掉真实账号**，P2 里最重的一条是
「服务从默认路径起了个旧版本、还报告安装成功」。逐条按「症状—根因—为什么这样修」处理如下。

**P1**

- **P1-1 答题卡指纹按 JSON 传输语义规范化**（`src/shared/cardVersion.ts`）：客户端手上的卡是「JSON 往返之后」
  的形状（值为 `undefined` 的键根本不存在），服务端从库里构造的那份带着这些键。旧的规范化把前者编成 `null`、
  后者编成「没有这个键」，同一张卡算出两个指纹——普通客观题/主观题卡的**远程上传全部 409**。
  现在与 `JSON.stringify` 同语义（键跳过、数组元素里的 `undefined` 编成 `null`），并加反向对照：
  真正的内容差异照样改变指纹，规范化没有把校验变成空转。
- **P1-2 媒体票据随账号权限撤销失效**（`src/server/middleware/auth.ts`、`AuthService`）：票据认证直接采用**签发时的用户快照**，
  改密 / 重置密码 / 禁用账号之后旧链接在剩余寿命内仍能读到资源，被降权的人还沿用旧角色。
  两处一起收紧：`revokeUserTokens` 这个统一撤销入口连带作废票据；票据命中后回库核对当前账号与角色，
  账号已停用或删除就地清空该用户票据并回落——与令牌路径同一个口径。
- **P1-3 演示导入不得覆盖 / 删除真实账号**（`DemoDataService`）：清理阶段按**用户名**匹配演示账号，
  于是叫同一个名字的真实教师会被改名或删掉。现在只认明确的演示归属标记；v1.9.8 起建号与打标在同一条
  INSERT 里完成，正常流程不再产出 `is_demo=0` 的演示教师，因此收紧不影响任何正常导入。
  建号事务里的「同名就 UPDATE 收编」分支随之删除——清理之后仍在的名字只可能是非演示账号。

**P2（本轮改动自己带出来的回归）**

| 症状 | 修法 |
|---|---|
| 切到别的标签页触发自动保存后，回来点导出 PDF 被判成「答题卡已被其他窗口改动」 | 隐藏页面那次 `keepalive` PUT 成功后**把服务端返回的新 revision 接住**，同时落到 `latestCardRef` 与 `card` state；仍受世代与卡片身份约束，迟到的响应不能覆盖更新的一轮改动 |
| 服务地址没变、再点一次保存，HTTP 的明文许可就被抹掉 | 补发许可的条件里加上 `explicit-allowance`（旧写法只认 `blocked-plaintext`，命中许可的地址反而在「原样再存」时被清掉），换 https/回环时依旧照旧清除 |
| 跨源模式连续看九张图，回看第一张一直 401 | 客户端票据缓存按服务端同一档位与同一驱逐策略走（上限取自 `shared/mediaTicketLimits`，不写死 8），并给 `<img>` 补一条 `onError` 重签退路：只对失败的那一个 URL 重试一次，重签前先剥掉旧 `mt` |
| Web 端登录后两条皮肤 effect 交替 PATCH，账号偏好被本机旧值定住 | 补上扫描端那道 `skinPatchDecision` 护栏：首见某个 `user.id` 的那一轮不信任闭包里的陈旧 `skin`，按「同步落定值」判定 |
| 正常截图（top-down BMP，负高度）被识别器判成伪造尺寸 | `biHeight` 按有符号 `int32_t` 读取再取绝对值；**宽度仍按无符号**，R19 对伪造尺寸的防护不受影响 |
| 安装目录经合法 junction 时，随包 `twaindsm.dll` 被当成外部 DLL 拒绝加载 | 安装目录与 DLL **两边都解析成真实路径**再比；只在目录侧解析失败时退回逻辑路径，DLL 侧解析失败仍然拒绝 |
| 扫描端里点「复制诊断」毫无反应 | 默认全拒的权限策略开一条白名单：**只对壳自己加载的 origin 放行写剪贴板**，读剪贴板仍全拒；渲染端同时补回退路径，并以 `execCommand` 的真实返回值决定「已复制」提示 |
| Windows 打包的 ZIP 里 `install.sh` 没有执行位，解压后 `sudo ./systemd/install.sh` 直接 Permission denied | 打包时给 `.sh` 条目显式写 `0755` 并把 made-by 标成 Unix（解压器只在这 16 位被标成 Unix 时才信它）；文档一律改写 `sudo bash systemd/install.sh`，与解压器行为无关 |
| 给了 `PROJECTX_APP_DIR` / `PROJECTX_DATA_DIR`，包体和数据确实落到自定义目录，systemd 却仍按 `/opt` 与 `/var/lib` 起服务 | 单元按**指令键名**整行重写（`WorkingDirectory` + 四条 `Environment` + `ExecStart`，用 awk 的 `index()/substr()` 避开 sed 里 `&` 与反斜杠是元字符的坑），装完前逐行自检；锚点一旦与包内单元漂移就非零失败，而不是留下一个「报告成功却指向旧路径」的服务 |

**验证**：`npm run verify:security-critical` **477 通过 / 0 失败**（本轮新增 24 条，每条 P2 都配反向对照；
其中 R23 的旧断言「权限请求处理器一律 `callback(false)`」按新策略改写为「默认拒绝 + 唯一白名单分支」，
不改写就会把这条放行判成回归）。`scripts/verify-systemd-hardening.ts` **108 通过 / 0 失败**——新增的第 8 节
把 install.sh 里标记之间的重写片段连同真实单元在临时目录**跑两遍**（自定义目录 + 默认目录）并做键名漂移的
反向对照，第 9 节用合成 ZIP 验证执行位与 made-by。P1-3 走 `verify:demo-credentials`（SQLite **91 / 0**）与
`verify:demo-safety`（**23 / 0**）。`npm run typecheck` 通过。
**两处踩过的坑记在这里**：验收脚本一开始用 `bash -c` 传片段，Git Bash 经 Windows 命令行重解析反斜杠续行后
把 `"$APP_DIR"` 变成空串，症状是「安装脚本逻辑坏了」——片段落成文件再执行才是真实形态（install.sh 本来就是文件）；
生成物必须统一 LF，模板字面量在 Windows 上会把 `\r` 带进 `install.sh` 的 shebang，导致 bad interpreter。

**边界**：客户端的票据上限拿到的只是默认档位（浏览器读不到运维环境变量），所以它只保证「不超过」，
不保证「不失效」——真正的兜底是 `onError` 重签那条退路。P2-5 / P2-6 只改了源码，
**必须 `npm run native:build:x64` / `:ia32` 重建才会落到包内产物**，本轮 `resources/native/` 下的 exe 仍是改动前的构建。
三条判定口径（为什么读剪贴板不放行、为什么宽度不改、为什么目录侧允许退回而 DLL 侧不允许）写在
`readus/SECURITY-AUDIT-NOTES-2026-10-04.md` 第九节。

**全量复检（同日，返修之后）**：把 CI 跑过的与 CI 没跑的都过了一遍——`npm run typecheck`、
**56 套 `verify:*`**（SQLite 全量，另加 5 套 `--mariadb` 走本机临时实例）、LLM 边车两套 Python 回归
（21 + 18 条），以及 `scanner-bridge.vcxproj` 的 Release/x64 构建。三条结论：

1. **抓到一处真缺陷并已修**：P2-6 那句「两边都解析成真实路径」当时只是纸面成立——解析用的
   `CreateFileW(…, 0, …, FILE_ATTRIBUTE_NORMAL, …)` **打不开目录**（目录句柄需要 `FILE_FLAG_BACKUP_SEMANTICS`，
   本机最小探针实测 gle=5），目录侧永远退回逻辑路径，junction 安装照样被误拒。改为
   `FILE_READ_ATTRIBUTES + FILE_FLAG_BACKUP_SEMANTICS`，并补一条锁住该标志组合的断言
   （`verify:security-critical` 现为 **478 / 0**）。源码形状断言看不出这类问题，是本轮复检的价值所在。
2. **CI 之外的脚本里有一条长期空转**：`verify:round5-groupby`（A2 的三处 GROUP BY 等价性）自建的最小夹具
   缺 `exams.card_id`、`grades`、`classes`、`class_students.joined_at`，脚本在**第一条断言之前**就崩，
   等于一直没守住。补齐夹具后 **9 / 0**。
3. **仍有一条本地红**：`verify:a3` 在原生识别环节报「未找到二维码」（预期 30000001 第 1 页）。
   复检时先怀疑「包内 exe 是旧构建」，于是**用当前源码重建了识别器**（Release/x64，退出码 0）再跑一次，
   报的是同一个错——**「构建过期」这个解释被证伪**。它也不可能是本轮带出来的：`recognition.ts` 未被触碰，
   识别器源码这轮只改了 BMP 高度读法，而这条链路喂的是 PNG。旁证是同一条原生 QR 路径在
   `verify:card-identity`（同样真起识别器）上是绿的，所以红在 **A3 这一页的形状/旋转处理**上，
   不是 QR 通用能力。它不在 CI 里，因此既不是本轮回归，也不能算已验证通过——留作单独一条待查项。

顺带记一条判据：复检首轮 MariaDB 报了 4 条红，换一个**干净的临时实例**后 5 套全绿——旧数据目录处于
「表查得到但 `SHOW TABLES` 不列」的不一致状态。本机 MariaDB 的红先排除实例污染，再怀疑代码。

**合并快照漏掉了本节（同日发现，由 PR #314 带回）**：#313 于 07:58 以 squash 并入
`fix/security-r02-scanner-access`（合并提交 `15f4987`），但取的是 `76e71aa` 这一份快照——
**上面这批 CR 返修之前**的版本。判据是 `git diff 76e71aa 15f4987` 为空（两棵树完全一致），
且 base 分支上 `twain_controller.cpp` 仍是旧的 `FILE_ATTRIBUTE_NORMAL`、`lib/mediaTicketRetry.ts` 不存在。
因此 `76e71aa` 之后的 14 个提交（3 条 P1 + 9 条 P2 + 复检两条）当时并没有进入合并结果。
分支上补了一个 `-s ours` 合并提交 `a748e15`（父提交 `c76ac17` 与 `15f4987`）把那份快照认领为祖先：
**树内容与 `c76ac17` 完全相同**，唯一作用是把 PR #314 的三点 diff 收窄到这 14 个提交（35 文件 / +1305 −297），
而不是把第五批的 102 个文件再审一遍。已合并的历史不改写；推送与合并仍按分工走。

## 2026-10-05：导出 PDF 与答题卡版本绑定（安全审查第五批 C · R45）

答题卡是 1200ms 防抖自动保存的，而 PDF 是从**库里当前值**渲染的。老师点「导出」时手上那一版可能还没落库，
PDF 真开始生成时随后一次防抖又可能把它覆盖成另一版——于是**打印出来的答题卡**和**阅卷用的坐标布局**
可以来自不同的两次保存：纸上的题格与判分位置对不上，且全程没有任何提示。
前端其实一直在传 `?v=`，但 `/pdf` 路由**从来不读它**；而且传的是 `updatedAt`——它由 `CURRENT_TIMESTAMP`
写入只有秒级精度，同一秒内的两次保存取到同一个值，PUT 响应里那个又来自 `new Date()`，本来就当不了版本令牌。

- **R45 加单调版本号**：`answer_cards` 新增 `revision`（迁移 **v59**，SQLite / MariaDB 各一份，
  三份建库语句同步）。自增写在 SQL 里（`revision = revision + 1`）而不是读—改—写，避免并发丢号。
- **请求体自带的 revision 一律不采信**：接口返回的版本号取自落库结果。PUT 一个 `revision: 9999`
  既改不了库里的值，也拿不到与之匹配的 PDF。
- **`/pdf` 在渲染前过闸门**：版本相等放行，不等回 **409 `CARD_REVISION_MISMATCH`**（带两个版本号），
  畸形回 **400 `CARD_REVISION_INVALID`**；三种结果都带 `X-Card-Revision`，且响应头在判定之前设置，
  被拦时调用方也能看到服务器当前是第几版。`?v=` 保持可选（部署冒烟与修复基准工具不带它，不在这个竞态里），
  但**传了就必须是合法整数**——旧客户端的 ISO 时间戳判为无效而不是静默放行，否则这条整改会被绕过。
- **前端三处配合**：导出前有界收敛待存改动（最多 3 轮，用户持续敲键时明确放弃而不是无限重试）；
  `?v=` 改传 revision；并先 `GET` 一次卡本地比对——PDF 在新标签页打开，服务端的 409 客户端接不到，
  只会让人看到一个渲染失败的空白页。
- **R36 / R39 本轮是给处置而不是改代码**，判定与**重新评估的触发条件**写在
  `readus/SECURITY-AUDIT-NOTES-2026-10-04.md` 第八节：赞助接口返回的是运营方自己的收款渠道、
  不含任何校务数据，判为按设计公开（路径穿越与越权读文件两条已逐条核对为不成立，现场可用
  `enabled: false` 或反代屏蔽收口）；数据目录换位置导致「答题卡还在、文件打不开」这条，
  服务端没有可靠的判别依据（「新目录是空的而库里有卡」对合法迁移同样成立），
  给的是整目录搬迁 + 显式路径 + 对数自检的运维口径。

**验证**：`npm run verify:card-export-revision` 在 SQLite 与本地 MariaDB 12.3.2 临时实例上各 **66 通过 / 0 失败**。
关键几条是量出来的：连发 25 次保存得到 25 个互不相同的 `revision`，同期 `updated_at` 只有 1 个取值，
并断言其格式无小数位——直接证明秒级时间戳当不了版本令牌；伪造 `5027` 与 `-1` 后库里仍按 +1 递增；
摘掉列与迁移记录重跑迁移，存量卡回填 0（老卡升级后首次导出不会被误拦）。闸门是纯函数，穷举 20 种畸形取值。
**验证脚本抓到两个真问题**：数组形式的 `?v=` 原先会被 join 后可能被解析成合法值（同一个参数传两次，
取哪个都是猜，现在一律判无效，且不做 `String()` 兜底，否则 `toString()` 返回 `"7"` 的对象能冒充版本号）；
以及 MariaDB 模式下脚本跑完不退出——`closeDatabase()` 只关 SQLite 实例，连接池要靠 `resetAdapter()` 才 `end()`，
否则 CI 步骤会挂到超时，同批的 `verify-demo-credentials.ts` 有同样毛病，一并修了。
CI 增加 SQLite 与 MariaDB 两步（新库 `projectx_card_revision_test`）。`npm run typecheck` 通过，
`verify:security-critical` 仍 407 / 0。
**边界**：闸门只保证「导出那一刻」版本一致，不解决多写者丢更新——两个窗口同时改一张卡，
后保存的仍会覆盖先保存的且都不报错。要做严是 PUT 层乐观锁（`If-Match`），但它会让「两个标签页开同一张卡」
这种日常操作频繁报错，属产品决策，本轮未做。

## 2026-10-05：发布产物完整性凭据（安全审查第五批 C · R42）

扫描端的 exe / msi 一直是**未签名**的（`build.win.signAndEditExecutable` 是 `false`），发布时也没有任何
校验和：收件方看到的是一个「未知发布者」的可执行文件，而且**没办法判断手上这份有没有被改过**——
这个客户端持有能向服务器写入扫描结果的 API Key。没有证书就签不了名，证书更不能入库，
所以这一条的处置不是「补上签名」，而是把未签名变成**可验证、可交代**。

- **R42 打包即产出完整性清单**：新增 `scripts/hash-release-artifacts.cjs`（`npm run release:hash`），
  在 `release/` 下生成 `SHA256SUMS.txt`（`sha256sum -c` 兼容、LF、按路径排序，跳过构建中间物与
  `*-unpacked/`）与 `BUILD-INTEGRITY.txt`（版本、构建提交、是否 dirty、每个产物的校验和与**签名状态**、
  未签名的原因与现场后果、两种校验方法）。`--check` 模式给收件方：篡改一个字节、清单外多出文件、
  清单里有而目录里缺文件，三种情况都退出码 1 并点名。
- **五条打包命令全部接线**：`electron:dist` / `electron:dist:ia32` / `electron:msi` / `electron:msi:ia32` /
  `package:server:ubuntu24` 都以 `npm run release:hash` 收尾，产物不可能在没有清单的情况下被打出来；
  `electron:pack`（`--dir`，产物是目录不是分发物）刻意不接。Ubuntu 包内部署说明也加了 Package Integrity 一节。
- **签名状态是量出来的，不是从配置推的**：脚本用 PowerShell `Get-AuthenticodeSignature` 逐个 exe/msi 取状态；
  产物名是中文，所以文件清单写成 UTF-8 文件让 PowerShell 自己读、结果落文件再取回（直接拼 `-Command`
  会被控制台代码页吃掉）。本机把 `release/win-ia32-unpacked/答题卡扫描端.exe`（180 MB 真实产物）交给它，
  返回 **`NotSigned`**。
- **「以为签了」的守卫**：环境里给了 `CSC_LINK`/`WIN_CSC_LINK` 但 `signAndEditExecutable` 仍是 `false` 时打印警告
  ——这种情况下 electron-builder 不会用那张证书，产物照样未签名。
- **顺带查清了开关来历**：`signAndEditExecutable: false` 是 2026-06-14 提交 `c4cdb02`（修图标显示异常）
  顺带加上的规避手段，不是一个签名决策。README 新增「Windows 扫描端安装包：未签名与完整性校验（安全 R42）」
  一节，写明现状、`certutil` 与 `--check` 两种校验方法、以及拿到证书后启用签名的步骤与前置检查
  （图标与非 ASCII `executableName` 在 rcedit 环节要重新确认）。

**验证**：`npm run verify:release-integrity` 61 通过 / 0 失败——一次性临时目录里真跑生成与校验，
覆盖改一字节 → 失败、改回 → 通过、塞入清单外文件 → 失败、删掉清单内文件 → 失败、
目录里没有清单 → 失败且不静默通过、空目录 → 不生成空清单冒充「已校验」，产物名刻意用中文；
Windows 上另断言报告里的签名状态是逐个产物的真实值而不是笼统的「无法检测」。
CI 增加 `Release artifact integrity manifest (R42)`。
**边界**：校验通过只说明「与打包机产出时相同」，不等于已签名——它防传输途中的篡改与拿错包，
防不了发布方本身被攻破。这句话同时写在 `BUILD-INTEGRITY.txt` 与 README 里。

## 2026-10-05：Ubuntu 服务器包不再以 root 运行（安全审查第五批 C · R37）

第五批 C 前两条收的是「凭据怎么过网段」「演示数据能不能进生产库」，这一条收的是**部署形态**：
服务以谁的身份跑、数据目录谁能读。改动全部做在打包脚本里，现场不需要记任何新规则。

- **R37 生成的 systemd 单元从 root 改为专用系统账号**：原来单元里只有
  `Type`/`WorkingDirectory`/`Environment`/`ExecStart`/`Restart`，systemd 默认以 **root** 启动，
  而部署说明教的又是 `sudo cp -a . /opt/project-x-server/`——一个持有全校成绩、答题卡扫描件与
  SQLite 库的进程以 root 常驻，数据目录还是解压时的 `0777&umask`。现在单元带
  `User=projectx`/`Group=projectx`/`NoNewPrivileges=yes`/`UMask=0027`，外加
  `ProtectSystem=full`、`ProtectHome`、`PrivateTmp`、`PrivateDevices`、
  `ProtectKernel{Tunables,Modules,Logs}`、`ProtectControlGroups`、`ProtectClock`、`RestrictNamespaces`、
  `RestrictSUIDSGID`、`RestrictRealtime`、`LockPersonality`、空 `CapabilityBoundingSet`、
  `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK`（少了 `AF_NETLINK` 会让 glibc
  的 `getifaddrs` 失败）、`SystemCallArchitectures=native`；`HOME` 指到数据目录，
  `After`/`Wants` 改用 `network-online.target`（MariaDB 远端模式下路由未就绪会直接起不来）。
- **新增幂等 `systemd/install.sh`，安装与升级走同一条命令**：建 nologin 系统账号 →
  铺包体到 `/opt/project-x-server`（root 所有、`g+rX,o-rwx`、目录 `0750`，用 `g+rX` 而不是统一
  `chmod 0640` 是为了不改坏 `node_modules/.bin`、`dist/server/index.mjs`、`.venv/bin/python` 的执行位）→
  `/var/lib/project-x`（库 / 答题卡 / 自动备份）交给服务账号并 `0750` → 安装单元 +
  `daemon-reload`/`enable`/`restart` → 回显 `User`/`Group`/`UMask`。因此「升级时不小心退回 root」
  这条路不存在，旧的 root 手工安装重跑一次即完成迁移。账号名与路径可用
  `PROJECTX_SERVICE_USER`/`PROJECTX_SERVICE_GROUP`/`PROJECTX_APP_DIR`/`PROJECTX_DATA_DIR` 覆盖，
  自定义账号名时脚本会 `sed` 重写单元里的 `User=`/`Group=`。`start.sh` 以 root 运行时打印警告并指向它。
- **两条常见加固刻意不启用，理由写在单元注释与部署说明里**：`MemoryDenyWriteExecute=yes` 会让
  V8 的 JIT 起不来（node 启动阶段即崩）；`SystemCallFilter=@system-service` 在 Node 与 Python sidecar
  的系统调用集随版本漂移的前提下容易变成生产崩溃循环——单元里给出 drop-in 启用示例与
  `systemd-analyze security project-x-server` 复核命令。`ProtectSystem` 同理用 `full` 而不是 `strict`：
  AI sidecar 的 `.venv` 与 `llmclient/.env` 就在 `/opt/project-x-server` 下。部署说明因此也改了
  venv 的创建位置——**必须在最终位置建**，临时目录里建好的 venv 复制过去后 console script 的
  shebang 会指向失效路径。
- **顺带修掉一个会让整条整改失效的既有缺陷**：`scripts/package-server-ubuntu.cjs` 在 Windows 上是
  CRLF 检出，模板字面量把 `\r\n` 带进生成物——`start.sh`（以及新的 `install.sh`）的 shebang 会变成
  `/usr/bin/env bash\r`，Ubuntu 上直接 `bad interpreter`，单元的 `Environment=PORT=5174` 也会多个尾随 `\r`。
  四个生成器统一过 `toLf()`；打包动作收进 `buildPackage()` 并由 `require.main === module` 触发，
  这样验证脚本不需要 `dist/` 就能 require 生成器。

**验证**：`npm run verify:systemd-hardening` 77 通过 / 0 失败——渲染四份生成物做静态断言，含两条**否定**断言
（不得出现 `MemoryDenyWriteExecute`、不得有生效的 `SystemCallFilter`）、单元身份与安装脚本默认值逐项一致、
数据目录三处 `0750`、代码目录 `g+rX,o-rwx`，并对 `install.sh`/`start.sh` 跑 `bash -n` 语法检查、
断言四份生成物都不含 `\r`。CI 增加 `Ubuntu server package systemd hardening (R37)`，另加一个
`continue-on-error` 的 `systemd-analyze verify` 作参考输出。**未验证的部分**：打包机是 Windows，
本机跑不了 systemd，「服务真的以 `projectx` 身份起来、上传/字体/备份在沙箱里都能写」没有实测证据，
靠部署说明里的 `systemctl show` 与三条 `sudo -u` 自检命令在现场兜底。
文档同步：`deploy-guide.md` 新增 2.3 节与第九节第 7 条，包内部署说明的 Contents / AI Service /
Systemd Service 三节重写，`readus/SECURITY-AUDIT-NOTES-2026-10-04.md` 第八节记录判定与边界。

## 2026-10-04：演示数据凭据与导入闸门（安全审查第五批 C · R33/R48）

演示数据本来是给现场演示用的，但它有两个副作用会**直接落到生产库上**：导入即安装一套口令写在公开文档里的
教师账号，以及固定演示卡号可能撞上一张真实答题卡、然后静默改写它。这两条都不再靠「记得别在生产库点」。

- **R33 演示口令随机换发，教师可见范围收敛**：`demo-teacher` / `demo-teacher-2` 的口令曾固定为
  README、`testdata/README.md`、`readus/演示数据.md`、`manifest.json` 里公开写着的 `teacher123`，
  16 名演示学生的口令等于学号；而这两个教师账号建号时**没有 `teacher_role`**，正好命中
  `routes/scores.ts` 的兼容分支「未配置角色的教师＝全校可见」。合起来就是：生产库导入过一次演示数据，
  任何读过 README 的人都能用公开口令登录并看到全校成绩。现在教师口令用 R01 那套
  `generateBootstrapAdminPassword()`（16 位四类字符）每次导入随机换发，学生口令走批量导入既有的
  随机初始密码；口令只在导入响应的 `message` 里出现一次，并用 `encryptField` 存入 `users.initial_password`
  （管理员从既有「导出账密」即可查回，**不需要新的明文通道**，也不进服务端日志）。
  同时补上 `teacher_role='subject_teacher'` 并任课「演示1班 / 演示2班」——`subject_teacher` 的可见班级
  来自 `teacher_classes`，挂演示班级后可见范围恰好圈在演示数据里；网阅演示不受影响（阅卷访问按
  `review_assignments` 判）。v1.9.8 之前崩溃残留的同名账号（`is_demo=0`）照旧收编，但一律换发口令、
  补角色、打 `is_demo=1`，因此**升级后 `teacher123` 当场失效**（与 R01 同口径）。
- **R33 导入闸门**：新增单一来源 `src/server/services/demo/demoDataPolicy.ts` 与两个布尔开关——
  `PROJECTX_DEMO_FIXED_CREDENTIALS`（恢复固定口令，**仅限隔离测试环境**；`testdata/demo-exams/scripts/seed.ts`
  会自己打开它并打印警告，好让 `verify.ts` 能按 `manifest.json` 逐条登录断言）与
  `PROJECTX_DEMO_ALLOW_PRODUCTION_IMPORT`（免逐次确认）。开关取值非法一律**按关闭处理**并打印
  `[demo-policy] …`，绝不静默放宽。库里已有真实考试或真实账号（`admin` 除外）时，
  `POST /api/db/import-demo` 返回 **409 `DEMO_IMPORT_REQUIRES_CONFIRMATION`** 并带回确认串
  `IMPORT_DEMO_INTO_PRODUCTION`，前端二次确认后回传；若 `demo-teacher` / `demo-teacher-2` 已被
  **在用**的真实教师占用（任课真实班级 / 被分配过阅卷 / 创建过考试）则返回
  **409 `DEMO_TEACHER_USERNAME_TAKEN`**，不改一个真实账号的口令与角色。
- **R48 演示卡号撞真实卡：整单拒绝而不是静默改写**：演示用固定卡号（`88000001`/`88000002`/`88000999`
  与周报晨测卡号），而真实卡号由 `generateCardId()` 产出、落在 `10000000~99999999`——**同一区间**。
  建卡用的是 `INSERT … IGNORE`，撞号不报错：演示考试会静默挂到那张真实卡上，再给它补一个标准答案为
  `A/B/C/D/A` 的 5 题选择题块、作文/填空块、知识点与 `assets/<cardId>/fig-demo.png`，
  **真实考试从此按演示答案判分**且界面看不出异常。现在 `assertDemoCardIdsFree` 在导入前比对全部演示卡号，
  命中即 **409 `DEMO_CARD_ID_CONFLICT`**（错误里点名卡号与卡标题，处置＝删除或重建那几张真实卡）；
  三道闸全部在 `ensureCrossExamTables` / `cleanupDemoData` **之前**判完，拒绝时库里一个字节都没动。
  另有纵深防线 `isDemoCard()`（`src/server/services/demo/demoCardIds.ts`，卡号单一来源）挡在
  `ensureDemoObjectiveBlock`、`essayDemo`、`fillBlankDemo`、`reviewDemo` 四条写题块路径前面，
  判据**只看 `is_demo` 归属标记、不按卡号前缀猜**。
- **文档口径同步**：README 的登录表不再把 `teacher123` 列为演示教师口令，改为「一次性随机口令」，
  并新增一节写明两个开关；`testdata/README.md`、`testdata/demo-exams/README.md`、`manifest.json`、
  `readus/演示数据.md`（新增「演示账号口令口径」小节）、`readus/ADMIN-GUIDE.md`、
  `user guide/Project-X用户使用说明.md`、`docs/视觉检查方法论与依赖.md`、`deploy-guide.md` 一并更正。
  `verify.ts` 的演示口令改由 `PROJECTX_DEMO_TEACHER_PASSWORD` / `PROJECTX_DEMO_STUDENT_PASSWORD`
  覆盖，登录失败时直接给出「用 seed.ts 重新导入或传入口令」的提示，而不是含糊的 ✗。

**验证**：新增 `npm run verify:demo-credentials`（SQLite **84 通过 / 0 失败**，MariaDB 同一脚本
`--mariadb` 跑同一套断言，CI 两个 job 各加一步）——默认导入下两名教师口令互不相同、长度 ≥16、
用 `teacher123` 校验**失败**、`teacher_role='subject_teacher'`、`teacher_classes` 恰好 2 条且全部指向
`is_demo=1` 的班级（指向真实班级为 0 条）、`decryptField(initial_password)` 等于返回口令；
16 名演示学生逐条 bcrypt 校验，**用学号登录成功的数量为 0**；重复导入后上一轮口令立即失效且账号不叠加；
开关 `=1` 时 `teacher123` 确实能登录（证明开关生效而非被静默忽略）、`=maybe` 按关闭处理；
生产闸门与卡号冲突两条都断言**拒绝时零改动**（用户/考试/答题卡/年级/题块计数逐项比对、
真实卡上的 `subjective_blocks` 与 `knowledge_points` 为 0、没有「演示-」考试挂到真实卡上）；
保留名被占用时 `password_hash` / `is_demo` / `teacher_role` 原样不动，三条「在用」判据逐条触发拒绝；
并断言脚本接管的变量清单与 `DEMO_POLICY_ENV_VARS` 全等。`verify:security-critical` **406 通过 / 0 失败**
（新增 26 条 R33/R48 静态断言：口令来源、教师角色、闸门位置与顺序、错误码、响应体剥离口令明文、
四条写块路径的 `isDemoCard`、文档不再列公开口令）；`verify:demo-safety` 23 通过 / 0 失败
（其中「与演示 id 重叠会主键冲突，无法构造」那句旧注释是错的——`INSERT IGNORE` 根本不报冲突，已更正）。

## 2026-10-04：跨机明文凭据闸门（安全审查第五批 C · R32）

第五批 A 收浏览器侧、B 收原生进程，C 收的是**部署与现场配置**：地址怎么填、包怎么装、
演示数据能不能进生产库。本批第一条 R32 直接对着 v2.5.6 那条现场修复的副作用来。

- **R32 跨机明文 HTTP 默认不再发送凭据**：服务器地址由老师手输，少写一个 `s` 就是明文；
  v2.5.6 为了修「填 `192.168.1.10:5174` 连不上」给缺 scheme 的输入自动补 `http://`，
  那条修复要留（不能要求每台内网机都装证书），但**明文不能继续是送 Key 的默认路径**。
  新增单一来源 `src/apps/answer-card/client/lib/remoteCredentialTransport.ts`，判定顺序固定为
  `https` → 回环 → 老师按 `host:port` 显式放行 → 拒绝；`api.ts`（`fetchJson`/`authFetch`/
  `remoteScannerFetch`/带 token 的媒体地址）、`scannerUploadManager`（按**建单时快照**的
  `remoteBase` 判定，否则「先 https 建单再切 http」可绕过）、`scannerSync`（被拦是配置错误，
  **不静默回退本机缓存**）三处接同一份判定。回环识别只认 `localhost`、完整四段 `127.0.0.0/8`、
  `::1`，`127.1`/`128.127.0.0.1` 一律按远端 fail-closed。构建期的 `VITE_PROJECTX_API_BASE`
  **不在闸门内**（部署方的显式选择，Web 端没有界面可放行）。
  无凭据的 `/api/app/health` 探测照常放行，所以「测试连接」能分清「连不上」与「连得上但明文被拦」；
  被拦的错误带 `noRetry` + `code`，上传队列不会把它当网络抖动重试。
  `ServerConfigDialog` 增加「隔离内网测试环境」勾选框，**地址一改勾选就自动取消**，
  保存时先撤销旧放行再按当前地址记账；`ScannerWorkspace` 在已连接状态下把明文风险直接写在界面上。
  三份用户文档的 `http://192.168.x.x` 示例全部换成 `https://`（示例就是现场照抄的东西）。

**验证**：`npm run verify:insecure-remote-transport` 57 通过 / 0 失败——起真实 HTTP 服务并从
`os.networkInterfaces()` 取 LAN 地址，跨机明文发带 Key 请求时**服务端观察到 0 个请求**
（证明凭据没离开进程），去 Key 的健康探测通过，放行后 Key 送达、撤销后再次被拦，
回环明文在空放行列表下仍可用；`verify:security-critical` 380 通过 / 0 失败（新增 R32 静态断言：
判定顺序、精确匹配、闸门在 `X-Api-Key` 之前、快照 base、保存拒绝先于 `saveUrl`、
勾选框随主机变化取消、`normalizeServerUrl` 的 http 补全不得回退）；`scanner-sync-smoke` 全部通过
（新增场景 10 锁 R32 行为，并顺手修好第五批 B 起就红着的场景 4/8——R35 把
`fetchCardByIdSynced` 改名成 `fetchCardDetailSynced`，smoke 当时漏跑没发现）。
CI 增加 `Plaintext remote transport guard (R32)` 步骤。

## 2026-10-04：扫描端与原生进程边界（安全审查第五批 B · R19/R23/R31/R34/R35/R38/R40）

前四批加的都是**服务端**闸门，第五批 A 收的是浏览器侧。本批改的是三个 **Windows 原生进程**：
Electron 主进程、TWAIN 桥接子进程、答题卡识别器子进程。共同点是「一旦出错就不是 4xx，
而是崩溃、误杀进程、把答卷挂到别人名下，或加载到别人的 DLL」，所以每条都配了真机或双架构证据。
识别器的新档位仍按前四批定下的三档口径交付（默认值 + `PROJECTX_*` 环境变量 + 安全天花板，
非法值回落、超天花板夹紧、生效档位打印出来），只是打印目标是 **stderr**——`stdout` 必须只有那一份 JSON。

- **R19 识别器解码与布局无资源边界**：识别器原先用 `std::istreambuf_iterator` 把整张图片读进内存再交
  `cv::imdecode`，布局 JSON 同样不设限、`width` 写 `1e9` 或 `--dpi` 写 `1e9` 都会一路走到
  `std::llround` 的整型溢出；#280 只在服务端夹了 dpi，**子进程这一侧完全没有闸门**。
  新增 `recognizer_limits.{hpp,cpp}` 作为单一来源，七档：`MAX_IMAGE_BYTES`、`MAX_IMAGE_PIXELS`、
  `MAX_LAYOUT_BYTES`、`MAX_LAYOUT_ITEMS`、`MAX_LAYOUT_MM`、`MIN_DPI`、`MAX_DPI`。
  图片走**三段**：压缩字节上限 → **解码前**按容器头声明的宽高预拒（PNG IHDR、BMP DIB 含
  BITMAPCOREHEADER、JPEG SOF 标记游走、TIFF 首个 IFD 的 256/257 标签且条目循环上限 512、
  WebP VP8X/VP8L/VP8 ）→ 解码后按真实 `total()` 复核。**像素预算放在解码之前是本条的关键**：
  声明炸弹（头部写 20000×20000、数据几 KB）若只在解码后判，OpenCV 会先把几 GB 分配出来，
  在 32 位扫描端上那是崩溃而不是拒绝。布局侧按数组条目数、毫米有限性与 `±MAX_LAYOUT_MM` 界、
  非负宽高逐项校验（`assert_array_size` 落在 9 处数组上）；mm→px 先做 `double` 预检再 `std::llround`，
  结果过一遍像素预算。`warp_to_layout` 的输出尺寸同样过预算。
  `main.cpp` 另加 `SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX)`——
  被 Node 逐页 spawn 的子进程绝不能停在模态错误框上等点击。
  **像素默认值按架构分档**：x64 默认 100 Mpx / 天花板 400 Mpx，ia32 默认 40 Mpx / 天花板 70 Mpx
  （32 位只有 2 GB 用户地址空间）。参照物 A4@300 = 8.7 Mpx、A4@600 = 34.8、A3@600 = 69.6、
  A4@1200 = 139、A3@1200 = 278：UI 只提供 150–600 dpi，所以默认档位覆盖到 A3@600；
  真要在 x64 上跑 A4@1200 需显式设 `PROJECTX_RECOGNIZER_MAX_IMAGE_PIXELS=160000000`，
  而 **ia32 天花板抬到 70 Mpx 以上没有意义**（再高不是拒绝而是崩），这点写进了 README。
- **R23 Electron 权限与导航未收口**：扫描端页面不需要任何媒体/设备权限（扫描走 TWAIN 桥接子进程），
  但 Electron 默认会弹权限询问，且 `setWindowOpenHandler` 只管新窗口——**页面内 `location` 跳转不受限**，
  一旦跳到任意来源，之后所有请求都出自那个来源。现在 `session` 级安装
  permission request/check/device 三个处理器一律拒绝；主框架导航按同源放行、跨源 https 交系统浏览器
  （与新窗口同一套口径）、其余协议一律拦下。
- **R31 默认库路径依赖 `process.cwd()`**：换个工作目录启动就静默新建空库，现场表现为「数据全没了 +
  管理员口令按引导态换发」（并因此触发 R01 的随机口令）。**这里刻意不做自动切库**——
  静默改用探测到的另一个库与静默新建空库是同一类错误、只是更难发现。改为在建库之前把事实说出来：
  解析到哪、是否已存在、同机还有哪些候选库（从模块目录向上四级探测 `data/projectx.db`，
  不写死任何厂商路径），日志前缀 `[db-path]`，由运维显式设 `PROJECTX_DB_PATH` 收口。
- **R38 兜底强杀可能打到无关进程**：Windows 回收复用 PID，取消扫描那条 2 秒兜底 `taskkill /F /T /PID`
  有可能杀掉一个完全无关的进程并带走它整棵子树。现在启动时记录身份快照（父 PID + 可执行文件路径 +
  启动时刻），强杀前用 PowerShell CIM 读回真实进程信息比对；**任一项读不到**（权限不足、进程已消失）
  或已观察到退出，一律跳过强杀，交桥接自身超时兜底。判定抽成纯函数 `decideForceKill` 以便直接断言；
  `close`/`error` 统一走 `retireActiveScan`（既清注册项也清兜底定时器），避免定时器在 PID 被复用后才触发。
- **R34 兼容模式页序错位会把答卷静默挂到别人名下**：无二维码时学号只靠填涂区识别，页序一错就是
  「分数没错、人错了」。现在兼容模式下**只有布局第 1 页能为本组定学号**（学号填涂区只在第 1 页生成），
  其它页即使读到学号也只记在自己名下并打 WARN，人工订正不受此限；`session-results` 新增
  `legacyIdentityProblems`（单份卡：没有第 1 页 / 第 1 页无学号 / 别页冒出学号 / 与第 1 页不一致）与
  `legacySessionBlockReason`（会话级：纸张总数不是每份卡用纸数的整数倍，或任一份第 1 页学号不可信 →
  **整批不入库**，交人工归组）。两者都只在存在 legacy 记录时生效，严格模式有二维码逐页校验、行为不变。
- **R35 扫描端离线期间服务器改了卡，按旧版卡算出的分数静默入库**：新增 `src/shared/cardVersion.ts`
  按卡内容算 96bit 指纹，客户端在 `ScannerPanel`/`ScannerWorkspace` 与上传管理器（建会话 + 提交完成两处）
  都带上；缺指纹按**不可重试**错误立即失败而不是盲发。选卡改走 `fetchCardDetailSynced`，
  命中离线缓存时先让老师确认，工作台常驻版本提示。服务端 `POST /sessions` 与
  `/sessions/:sessionId/complete` 双端核验，返回 400 `CARD_VERSION_REQUIRED` / 404 `CARD_NOT_FOUND` /
  409 `CARD_VERSION_MISMATCH`，被拒时不建会话、不改状态、不入库并打 WARN。
  **指纹刻意不含 `updatedAt`**（本地导入会重盖时间戳，含进去会让每次上传都被误判为版本不一致），
  也**不用 Web Crypto**（`http://局域网IP` 这类非安全上下文没有 `crypto.subtle`）。
- **R40 TWAIN DSM 走不受限搜索回退**：候选里最后两项是裸名 `TWAINDSM.dll` / `twain_32.dll`，
  交给 `LoadLibraryW` 按默认搜索顺序解析（当前工作目录与 PATH 都在其中），而扫描端的工作目录取决于
  启动方式——往 CWD 或任何可写搜索目录放一个同名 DLL 就能让扫描端执行任意代码。现在候选一律先规范化成
  绝对路径，顺序为「显式环境覆盖 > 安装包自带（exe 同目录）> Windows 目录」，裸名候选删除；
  `TWAIN_DSM_DLL` 只接受绝对路径（相对值/裸名忽略并写进诊断）；加载前校验目标是存在的**非空常规文件**
  并把字节数记进 `dsm_path`，包内那份还要经 `GetFinalPathNameByHandleW` 解析 junction/符号链接、
  真实路径离开安装目录即拒绝；加载改用
  `LoadLibraryExW(LOAD_LIBRARY_SEARCH_DEFAULT_DIRS | LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR)`
  （DSM 自身依赖也不再走 CWD/PATH，老系统返回 `ERROR_INVALID_PARAMETER` 时退回
  `LOAD_WITH_ALTERED_SEARCH_PATH`，同样不搜 CWD）；`wmain` 第一件事就是
  `SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_DEFAULT_DIRS)`。**代价**：便携使用（exe 拷到别处、
  旁边放一份 DSM）不再可行，安装包因此必须自带 `TWAINDSM.dll`——`verify:security-critical` 已加断言：
  凡 `resources/native/win-*/scanner-bridge.exe` 存在，同目录必须有 `TWAINDSM.dll`。
- **踩坑（四处）**：① 本机原本缺 `D:\opencv4-13` 与 `D:\nlohmann`，两个架构都编不出来，
  也就无法给出 R19/R40 的真机证据。恢复方式全部在仓库外、不改任何构建脚本：目录 junction 指回本机已有的
  OpenCV，ia32 的导入库用 `dumpbin /exports` + **不带引号**的 `.def` + `lib /def /machine:x86` 从已打包的
  ia32 DLL 合成，`json.hpp` 取 nlohmann/json v3.11.3（`curl` 直连 raw.githubusercontent 报 SSL exit 60，
  改 git clone）。`.def` 里给导出名加引号会让 `lib.exe` 把引号写进符号名，链接时 41 个 LNK2001 全对不上。
  ② `/sdl` 下 `std::getenv` 是**编译错误**，环境变量一律走 `getenv_s`。③ `recognizer_limits()` 单例
  调用了定义在它之后的 `describe_recognizer_limits_raw`，需要文件作用域前向声明。
  ④ `layout_pixel_size` 里保留了历史的浮点运算顺序（`mm / 25.4 * dpi`）——换成等价写法会带来 ±1 px 漂移，
  而识别器的定位标记判定对这一像素是敏感的。
- **验证**：`npm run typecheck` 通过。新增 `npm run verify:recognizer-limits`（`scripts/verify-recognizer-limits.ts`）
  在 x64 与 ia32 两份产物上各 **45 通过 / 0 失败**（ia32 用 `ANSWER_CARD_RECOGNIZER_EXE=…` 指定）：
  正常卡识别 + 学号 + `[recognizer-limits]` 摘要、七个档位各自的越界拒绝（退出码 2 且错误信息点名对应环境变量）、
  `MAX_IMAGE_PIXELS` 收紧时错误信息含「头部声明」以证明**拒绝发生在解码前**、非法值回落默认、
  超天花板夹紧（并用一对相反用例证明夹紧是有效的）、`MIN_DPI > MAX_DPI` 时按 `MAX_DPI` 回落、
  脚本清理的环境变量名单 == 模块 `*_ENV_VARS`、README 含全部 7 个变量名。
  既有的 `verify:recognizer-layout`、`verify:recognizer-pencil` 在**两个架构**上同样全绿
  （即「加了边界没有把正常卡拒掉」）。`verify:security-critical` 从 300 项增到 **365 项全过 / 0 失败**
  （第五批 B 逐次为 324 → 344 → 352 → 365），新增 R23/R31/R38/R34/R35/R40/R19 的源码不退化断言，
  其中 R40 七条锁的是「裸名候选与 `LoadLibraryW` 不得回来」、R19 锁的是「三档齐全且每档天花板不低于默认值、
  `read_capped_file` 在 `cv::imdecode` 之前、`assert_pixel_budget` 在 `cv::warpPerspective` 之前」。
  `verify:scanner-cancel` **33/0**（新增第 5 节 13 条 R38 身份校验断言）；`verify:scan-page-numbering`、
  `scanner-batch-results-smoke`（SQLite 与本机 MariaDB 12.3.2 / 13306 临时实例 + 专用空库两种方言都跑）、
  `scanner-upload-manager-smoke`、`scanner-upload-release-smoke`、`verify:card-identity`、
  `verify:permission-scope`、`verify:scanner-dpi`、`verify:scanner-page-timeout` 全通过。
  R40 的真机证据（KODAK i3000、x64/ia32 各自 `list` 成功、CWD 投毒被拒、相对路径环境覆盖被忽略）
  记在 `readus/SECURITY-AUDIT-NOTES-2026-10-04.md` 第七节。
- **文档**：README 新增「原生识别器的解码与布局边界」档位表（7 档 × x64/ia32 默认与天花板）、
  扫描端的兼容模式归属规则与卡版本核验口径、DSM 加载路径与 `TWAIN_DSM_DLL` 必须为绝对路径的说明、
  `[db-path]` 日志与 `PROJECTX_DB_PATH`、Electron 权限默认拒绝；`SECURITY-AUDIT-NOTES-2026-10-04.md`
  新增第七节，逐条记下取舍理由、真机证据与本机恢复构建前提的方式（**这些路径不入库、不进 CI**）。
- **产物**：`resources/native/win-x64` 与 `win-ia32` 下的 `answer-card-recognizer.exe`、
  `scanner-bridge.exe` 均按仓库既有脚本重新构建并提交（x64 与 ia32 两个配置 MSBuild Release 均成功）。

## 2026-10-04：Web 端凭据、导入资源与数据保真（安全审查第五批 A · R05/R12/R17/R30/R41/R44/R46/R49）

前四批都在服务端加闸门。本批的前四条改的是**浏览器这一侧怎么带凭据、以及教师上传的东西会不会反过来打到本域名的用户身上**，后三条是核对清单时发现的数据保真与显示错误。新增的档位仍按三套口径交付（默认值 + `PROJECTX_*` + 安全天花板，非法值回落、超天花板夹紧、启动日志打印生效档位）。

- **R05 导入插图可变成同源脚本执行**：答题卡导入把插图以 **base64 内联在 JSON 请求体**里（不走 multer），于是完全绕过上传侧的预算；资源端点原先用 `res.sendFile()`，响应类型由扩展名推导，而本仓库 CSP 允许 inline script——一张 `.html` 改名塞进导入包，就得到「在 Project-X 的域名下执行任意脚本」，同域令牌立即可被读走。现在两端一起收：`src/apps/answer-card/server/validate-upload.ts` 增加**闭合**的「扩展名 → Content-Type」表（`.png/.jpg/.jpeg/.bmp/.tif/.tiff/.webp`，**刻意没有 `.svg`**：SVG 是 XML 文本、可内嵌 `<script>`）与「扩展名 → 允许的魔数」表，`<html>…` 改名 `.png` 会因魔数不一致被拒；资源响应带 `nosniff` + `default-src 'none'; img-src 'self'; sandbox` + 显式 `Content-Type`/`Content-Disposition`，非图片扩展名直接 404。新增 `src/shared/cardAssetLimits.ts`（四档：单图 6 MiB、单次导入 200 条、累计 8 MiB、上传件 12 MiB），**不合规资源在入库前拒绝并计入 `warnings.rejectedAssets`**——既不静默丢图，也不让一张坏图毁掉整份答题卡（导入仍返回 201）。**放宽这几档不会让更大的导入通过**：外层是全局 `express.json({ limit: "8mb" })`，base64 膨胀约 4/3，本批用单张 6 MiB 插图实测到 body-parser 的 413 并把这条交互写进注释与测试；现场真要导更大的图集应改前端形态，不是把天花板抬高。
- **R30 URL 携带主会话令牌**：跨域模式下 `<img>`/`<iframe>`/`EventSource` 带不了 `Authorization`，前端就把主令牌拼进 `?token=`；URL 进浏览器历史、代理与访问日志，而主令牌能读任意 GET 接口，泄漏一次等于整份只读权限外泄。整改分三层：① `src/server/lib/mediaAllowlist.ts` 把 `?token=` 的适用范围收敛成**只读媒体白名单**（14 条模式，逐条与真实路由注册核对过；CSV/Excel 导出走 `downloadBlob → authFetch` 的头认证，因此不进白名单），白名单外一律 401 且提示改用 `Authorization`；② `src/server/services/mediaTicket.ts` 发**短命、绑定 pathname、仅 GET/HEAD** 的一次性票据 `?mt=`（`POST /api/auth/media-ticket` 换取，登出即吊销），换路径复用、POST、过期都判 401；新增 `src/shared/mediaTicketLimits.ts`（寿命 300 秒、单账号 8 张、全局 2 万张）。**票据刻意只放内存**：落库就会随备份长期存活，变成它本来要替代的那种长效凭据；③ `src/server/lib/logRedaction.ts` 把 `token`/`mt`/`access_token`/`api_key`/`key` 的查询串值与 `Authorization` 头统一截断为前 6 位 + `***`，错误对象走 `safeErrorForLog()`（返回脱敏副本，原对象不动）。代理侧的 `access_log` 归部署方管，`deploy-guide.md` 给了一份**只记路径不记查询串**的 nginx `log_format`。
- **R12 独立移动页面可被链接诱导泄漏 Bearer**：`Grade-Analysis-System-mobile.html` 原先从 `?api_base=`/`?apiBase=` 选后端，又把 `localStorage.px_token` 以 Bearer 发往该地址——转发一条带参数的链接就能收走点开它的人的凭据。现在目标只取自页面内 `<meta name="px-api-base">`（同源留空、跨源由部署方写死，非 https 跨源拒绝），URL 参数一律忽略并在页面底部给出可见提示。该页面**是**部署产物（`deploy-guide.md` 教人 `cp` 到静态目录），所以选择原地收紧而不是删页；跨域部署步骤已同步改写。
- **R41 废弃独立页面**：`Grade-Analysis-System-database.html` 不在 Vite 生产入口、无任何文档/脚本引用，且内联脚本本身有语法错误（非 async 回调里用 `await`，实际解析得 `SyntaxError: Unexpected identifier 'fetchExams'`）——一个「打开就跑不起来、 yet 仍在仓库里被扫描器当成攻击面」的页面按清单建议删除。需要历史内容从 git 取回（`git checkout HEAD~1 -- Grade-Analysis-System-database.html`）。
- **R17 CSV 公式注入**：`src/apps/answer-card/client/util/download.ts` 的本地 `esc()` 只处理引号/逗号/换行，姓名或班级里出现 `=cmd|…`、`@SUM(1-9)*…`、`1-2` 时会被 Excel/WPS 当公式执行；临界生名单正是「从别的系统导入再导出」的链路，字段来源不完全可控。现改为复用 `src/shared/csv.ts` 的 `csvCell()`（与服务端名册导出同一套口径），并加了一条**源文本守卫断言**防止本地 `esc` 被重新引入。
- **R44 逐题选项布局被归一化丢弃**（数据保真，非安全项）：`objectiveQuestionDefinitions()` 已算出逐题 `optionLayout`（`config.optionLayout ?? block.optionLayout ?? "horizontal"`），但 `normalizeObjectiveQuestions()` 的返回对象漏了该字段——于是每次 `normalizeCard` 与 `CardRepository` 写库都把逐题 `vertical` 抹平成 `undefined`，题块级 `horizontal` 覆盖上去，表现为 PUT→GET 之后布局变样。判分坐标系与 PDF 排版坐标系必须同源，这里显式带上。
- **R46 不定项显示成单选**：规范拼写是 `indefinite`，历史数据里还留着 `indeterminate`，而散落的三元判定只认后者，规范拼写会掉进「单选」分支。新增 `src/shared/objectiveMode.ts` 作单一口径（`objectiveModeLabel` / `isMultiSelectMode` / `isIndefiniteMode`），`OptionAnalysisPanel.tsx`、`ScoreFixPage.tsx` 接入，`types.ts` 与 `schema.sql` 的注释同步更正为 `single / multiple / indefinite` 并注明历史拼写来源。
- **R49 皮肤切回原值不持久化**：`App.tsx` / `ScannerApp.tsx` 原先「PATCH 在飞、期间又切一次」时按最后一次**响应**写回本地状态，旧请求的响应会赢，界面显示与服务端记录不一致（切回原值时最常见的竞态）。核心抽成 React 无关的 `src/apps/answer-card/client/lib/skinPreferenceWriter.ts`（请求序号单调递增，只有「仍是最新的那一次」才回写，失败则回滚并可选 refresh），`lib/skinSync.ts` 提供 hook 包装，`AuthContext` 增 `patchUserLocal` 做本地回写。回归 `verify:scanner-skin-patch-guard` 从 13 项扩到 **17 项**，其中 R49-2 故意复现修复前的缺陷（服务端停在 `paper-edge` 只发一次 PATCH），保证这条断言不是空跑。
- **踩坑（三处）**：① `logRedaction.ts` 里用模板串拼正则时，字符类含反引号会**提前终止模板字面量**（TS1002），改用普通单引号串拼接；② 文档注释里写 `cards/*/paper` 这类通配路径会因 `*/` **结束块注释**（TS1109/TS1127），注释里的路径示例一律改 `:id` 形态；③ 白名单最初按「看起来像媒体」直觉列了几条，与真实路由核对后发现 `/api/cards/:id/paper/pages/:n/image`、`/api/export/*.csv` 等根本没有对应注册或本就走头认证，多写的模式等于无谓扩大 `?token=` 的适用面——白名单必须来自 `grep router.get` 的结果，不能来自印象。
- **验证**：`npm run typecheck` 通过；`npm run verify:security-critical` **300 项全过 / 0 失败**（上批基线 251，新增 49 条：两个新模块的「脚本清理的环境变量名单 == 模块 `*_ENV_VARS`」一致性、三档解析（默认/合法覆盖/非法回落/超天花板夹紧）与 `describe*()` 摘要、`IMAGE_CONTENT_TYPES` 不含 `.svg`、`detectImageLabel` 与「扩展名与魔数不一致」两类拒绝、真实导入往返 `{ok.png, evil.html, fake.png, lying.png}` → 只有 `ok.png` 落库且 `rejectedAssets` 点名三条、资源端点非图片 404 + 图片响应头 + 目录穿越拒绝、超配额 413 且答题卡数只 +1、单张 6 MiB 命中 body-parser 413、`isUrlCredentialAllowedPath` 正反例、白名单内 `?token=` 200 而 `/api/users` 401、票据签发/解析/换路径/POST/过期/登出吊销、真实 HTTP 下 `/api/auth/media-ticket` → `?mt=` → 他径 401、三类脱敏输出、`csvCell` 精确输出与 `download.ts` 源文本守卫、R44 逐题 `optionLayout`、R46 两种拼写的标签与多选判定）。`verify:scanner-skin-patch-guard` **17/0**。MariaDB 侧见本节末的实跑记录。
- **文档**：README「API 接口一览」新增两张档位表（答题卡插图、单次媒体票据）与 R12/R41/R17 口径；`deploy-guide.md` 把跨域部署的 `?api_base=` 步骤改成 `<meta name="px-api-base">`，并新增「访问日志不记查询串」的 nginx 配方；`readus/SECURITY-AUDIT-NOTES-2026-10-04.md` 补 R41 删除判定、R12 原地收紧的理由与 R30 的部署方配合事项。

## 2026-10-05：PR #312 评审返修（chuh 的 15 条 CR + 复核补充项）

第四批合入 PR #312 后，评审人给出 15 条 change request。它们不是新一批漏洞清单，而是对**已交付闸门的口径复查**：范围收敛收敛错了轴、原子性只做到「先读后写」、超时只覆盖到响应头、容量只量了输入而没量落盘。逐条返修如下（按提交分组）。

- **CR2–CR5 扫描接口的读写范围（`efee663` / `e28550a`）**：CR2——`/complete` 的部分失败中间态里会话与页面都没进终态，但分组回执已 `saved`，旧令牌仍能覆盖**已入库成绩**的图片与识别结果；改为看回执归属（`savedReceiptOwnerOfPage`），页面/切块上传一律 409 `SCAN_PAGE_SAVED` 并带上 `examId`，被拒请求不产生任何改写。CR3——`/progress/:sessionId`、`/sessions/:cardId`、`/card/:cardId/scans`、`/grading-image/:cardId/:fileName`、`/exam/:examId/*` 此前完全不受考试范围约束，详情已拒绝的教师仍能按 `sessionId`/`cardId` 读回其它考试的学号、记录 ID 与总分；新增 `requireScannerCardScope`（卡号 → 绑定的全部考试逐一可见）并补齐进度流与考试级挂载。CR4——`resolveScannerExam` 把归档过滤做成 `archived` 标记并保留 `allExamIds`，「绑过的考试全被软删除」不再被当成「未绑定考试」放行，非管理员统一按 404 处理。CR5——扫描接口从「按题块分配写入、全卷开放读取」收紧为**读写同口径**：记录级按排版页（`mapScanPageToLayout`）收口，列表按页过滤，同页他人题块的识别结果由 `filterRecognitionJson` 剔除，整卷总分不再随识别结果外发；会话结果这类整卷聚合入口统一要求整份答题卡的阅卷权限。这两条新读路径（回执归属、归档留痕）另外补了 MariaDB 真库回归——`CASE WHEN EXISTS` 相关子查询的可执行性在 SQLite 上证明不了。
- **CR1 / CR6 / CR9 试卷池（`fcac1a5`）**：CR1（P1，双评/三评无人可领）——逐生分配把切片当**永久所有权**，首评提交后原教师被「已批阅过」拦下、其他教师又被 `assigned_student_ids` 拒绝，pending 卷就此无人承接。现在切片只约束首评：凡是离开首评队列的卷子（`review_round>0` 或状态为 pending/disputed）对题块内所有教师放开，领取候选在 SQL 侧收敛并把本人切片排在队首，避免二评卷按学号挤掉尚未开评的首评工作量。CR6（P1）——`/exams/:examId/blocks/:blockId` 补 `requireGradingScope` 并把 `assignedStudentIds` 传给清单过滤；原卷/切块图片直连入口 `/api/answer-block-crops/:cropId/image` 补齐考试存在性、软删除、可见范围、题块授权与「本人切片 / 已离开首评队列 / 本人已领取」的判定；选项改名 `onlyStudentIds → assignedStudentIds`，语义随之写明。CR9（P2）——领取临界区改为「同一位教师一把命名锁」，`GET_LOCK(px_review_claim_<teacher>)` 包住「读持有量 → 选卷 → 占卷」，SQLite 侧事务本身互斥故不加锁，特权阅卷人豁免；新增 `PROJECTX_REVIEW_CLAIM_LOCK_TIMEOUT_MS`（默认 3000 / 天花板 30000）。
- **CR7 / CR10 / CR11 / CR12 权限判定（`4f53785`）**：CR7（天梯范围）——`checkLadderParticipation` 原来是「参与过集合里任意一场就整榜放行」，组天梯与 `mode=selected` 的混合选择会把本人未参加那几场的姓名/学号/分数一并读到，`week`/`month` 等日期模式压根没有明确集合、直接跳过判定。现在判定返回**参与子集**，组天梯按子集聚合，跨考天梯把子集收敛下沉到 `getCrossExamTotal`（新增 `participatedByStudentId`，在考试集合解析完、含公布过滤之后再收敛），两种模式共用 `filterParticipatedExamIds` 一条口径。CR10（应考名单出路）——R29 的两条范围判定都建立在**当前** `class_students` 上，调班/升级一改，已冻结进 `exam_participants` 的历史应考者就成了「越权 ID」，于是「把缺考者从名单里剔除」这条唯一正当出路被拦死，而公布完整性又要求先剔除。现在冻结名单内的既有成员一律放行，收敛只作用于本次新加入的 ID——R29 拦的是「把人塞进名单」，不是「保留名单里已有的人」，越权面没有放宽。CR11（只读教师被误拦）——`isBlockedToOwnGradingBlocks` 把「空集」当作「题块级受限」，但空集的真实含义是「这场没有任何阅卷授权」，只读教师（`can_view_scores=1`/`can_view_students=1`/`can_grade=0`）因此被判定「没有读权限」、读整卷成绩详情直接 403。读写是两条独立授权，读取权已由 `requireExamAccess` 与两个查看门决定，现在空集视为不受此门约束，确实只有题块级授权者仍被拦。CR12（拒绝即泄露）——`PARTICIPANT_OUT_OF_SCOPE` 的 403 消息原先把范围外学生的「姓名(学号)」查出来拼进文本，等于用一次拒绝换取身份；现在只回显调用者本来就提交过的标识。
- **CR8 / CR9 AI 名额（`83f652b`）**：CR8（并发口径）——并发名额改为「`ai_analysis_jobs` 里还在排队的任务 + `ai_analysis_runs` 里 `success IS NULL` 的在途调用」，任务进入 running 后由它自己的运行行接手占位，既不重复计数也不会因为任务行还在而漏放；同步入口（知识点提取、学生成绩分析）原先**完全不占名额**，现在先 `reserveAiCall()` 落一条在途运行行，调用结束由 `finalizeAiRun()` 结算释放；在途占位带失效窗口，进程被杀留下的僵尸行不会永久占位，启动清扫 `markInterruptedJobsFailed` 同时把 `success IS NULL` 的运行行标为 INTERRUPTED（`success=0`），账本与名额一起归位。CR9（原子准入）——检查与占位合并为一次事务（`runInAiAdmission`/`checkAiQuotaInAdmission`/`reserveAiAnalysisJob` 取代原先「先读快照、再插任务」的两步，`assertAiQuota` 已删除），四个入口全部改走预留；SQLite 单连接下并发 `db.transaction()` 会抛 `cannot start a transaction within a transaction`，因此准入额外挂一条进程内串行链，MariaDB 多连接再叠 `GET_LOCK('px_ai_admission')` 跨连接互斥（锁在事务的连接上获取与释放，才能覆盖 COMMIT）。新增 `PROJECTX_AI_ACTIVE_RUN_STALE_MS`（默认 300000 / 天花板 3600000）与 `PROJECTX_AI_ADMISSION_LOCK_TIMEOUT_MS`（默认 2000 / 天花板 30000）。
- **CR13 解压炸弹（`e8e0ead`）**：CR13 指出「限额发生在完整解压之后」——解压库把输出上限设为 ZIP 头部**声明**的解压后体积，而把那一栏改成 0 就等于不封顶；adm-zip 0.6.0 的 Inflater 只在声明值 >0 时才设 `maxOutputLength`，声明 0 的条目会被整条展开成 Buffer 之后才轮到体积检查，而本仓库 `package-lock` 恰好钉在 0.6.0（`node_modules` 里已经是带 1 字节地板的 0.6.1），CI 用 `npm install` 才躲过去、`npm ci` 的现场会装到有洞的那版。依赖下限提到 `adm-zip@^0.6.1` 并同步刷新 lock，**但闸门本身不依赖库版本**：新增纯函数 `worstCaseEntryBytes`，声明为 0 的条目按「压缩负载 × 最坏展开比」预估（DEFLATE 取物理上界 1032:1，STORED 按负载本身，未知方法不预估），预估越界就在 `getData()` 之前判 413——内存和磁盘都拿不到那份被隐去的体积。第四档预算 `PROJECTX_RESTORE_ZIP_MAX_RATIO`（默认 1032 / 天花板 1032）沿用三档设计、只能收紧。顺手补一个相邻的完整性洞：头部不自洽时 adm-zip 是「静默解出 0 条」而不是抛错，原样走完会**报告恢复成功而实际一个字节都没写回去**，空包现在一律 400 拒绝。
- **CR14 / CR15 / 复核补充项（`b418ce9` / `dd7843d`）**：CR14——原卷容量闸门原本只看**输入字节**，而原卷是要转换的：一张 844 KiB 的 JPEG 会落成 jpg 加配对 PDF、实测约 1.41 MiB，1 MiB 的单卡额度被直接穿透，且放大倍数随图片内容变化、估不出来。改成写完再量：`storePaperPageFile` 返回本次真实写入字节（`sizeOf` 读不出来就抛错，不再静默算 0——这个数字现在是容量闸门的唯一依据），事务提交前用 `assertWrittenPaperWithinQuota` 以磁盘实测增量复测，越界抛 `PaperQuotaRollbackError`、页行随事务回滚、已写文件逐个删除，返回与 admission 同一形状的 413 并带 `measuredAfterConversion: true`。单卡这一维重新实测，全局这一维沿用 admission 的缓存值 + 本轮增量（每次上传都强制重扫整个 `papers/` 会把 60 秒 TTL 缓存的收益全部赔掉）；`papers/_tmp` 整棵从全局实测里排除——那是「正在路上的请求」的暂存副本，计入等于每条上传把自己算两次、并发上传还会互相挤占额度；暂存目录改由 `storage.ts` 单点导出 `paperTmpDir`。CR15——微信出站的超时与并发都只覆盖到**响应头到达**：`fetch` 一成功就归还槽位，而调用方紧接着还要 `response.json()`，那段读取既不在超时预算内也不在并发预算内；半挂连接（头给得出来、正文永远不给完）会把一条连接和一个槽位永久占住，4 个槽位占满之后全校订阅推送再也发不出去。`wechatFetch` 现在返回 `WechatFetchResponse`（正文已在闸门内读完），槽位从排队一直占到正文读完，截止点由读侧 `Promise.race` 自己守着、不依赖传输层理会 AbortSignal；正文越界/读取失败时取消响应体，连接才会归还，定时器改在外层 `finally` 清理。CR15 的 smoke 替身换成真 `Response`——用缺体的 `{ ok, json() }` 替身会绕过正文路径，等于没测到这段。复核补充项——预算是在正文还没收完时就回 413 再把请求断开的，而 multer 正在消费同一个流：`req.destroy()` 会让它随后抛出 `Request aborted`/`LIMIT_FILE_SIZE`，原卷路由的手写错误回调因此晚到半步，无条件 `res.status(400).json(...)` 就是对一个已结束的响应二次写入（`ERR_HTTP_HEADERS_SENT`）——轻则把 413 覆盖成误导的 400（客户端按「参数不对」处理而不是按「少传点」），重则未捕获异常。新增 `isUploadAlreadyRejected(req, res)`（以预算符号位为主判据，`headersSent/writableEnded/destroyed` 覆盖其它已答复路径），回调先回收临时件、再问过守卫才决定要不要写——**回收与响应彼此独立**，被预算拒掉的请求照样不在 `_tmp` 留副本；全局错误处理器同一类写入也收紧（已经结束/销毁的响应不再补 `res.end()`）。`exam-answer-key-routes.ts` 的同形回调**故意不加守卫**：那条链上前面没有 `requestUploadBudget`、`requireExamAccess` 又在 multer 之前（403 时 multer 根本不运行），「已经答复过」恒为假，加了就是死代码。
- **踩坑（六条，都值得留在文档里）**：① `GET_LOCK` 的参数单位是**秒**，把 3000 毫秒原样传进去等于等 3000 秒——一次并发挤兑就挂住连接并把后续所有领取都变成「等待锁超时」，本机表现为整节回归只看到锁错误；现按 `Math.max(1, round(ms/1000))` 换算，并在回归里加时长断言与「突发前锁无人持有」的前置体检，锁泄漏与单位回归都会第一时间暴露。② 探针客户端最初复用 keep-alive 连接，被预算断开的那只 socket 会被下一条请求捡走，于是只看到 `ECONNRESET`——那测的是连接复用而不是响应行为，测试里每条请求 `agent: false` 各用一条连接。③ `npm ci` 会按 lock 装到有洞的 adm-zip 0.6.0，本地 `node_modules` 已是 0.6.1，于是「本地全绿、CI 现场有洞」。④ SQLite 单连接下嵌套事务直接抛错，原子准入必须额外挂进程内串行链，不能只靠数据库锁。⑤ 缺少响应体的 fetch 替身会让正文读取路径整段被绕过，改造后的闸门看起来测过了、实际没测。⑥ 判定「越权面是否放宽」要看收敛后的集合而不是看代码分支——CR10 放行的是冻结名单内的既有成员，`filterParticipatedExamIds` 在 SQL 报错时回退为「不过滤」，这种只在 MariaDB 方言下才坏的静默放行，SQLite 回归证不了。
- **验证**：`npm run typecheck` 通过。`verify:permission-scope` 53 → **71**（CR2–CR5）→ **93**（CR1/CR6/CR9）→ **110/0**（CR7/CR10/CR11/CR12，含教师侧对照、调班保留冻结成员、只读教师与查看门两条出路）。`verify:security-critical` 251 → 256 → 257 → 263 → 270 → 279 → **285 通过 / 0 失败**（新增：暂存区不计入全局容量、844 KiB 估算放行 vs 1.41 MiB 实测拒绝、回滚错误形态与文案脱敏、「响应头先到正文后到」的连接级并发峰值仍 ≤ 闸门上限、半挂正文按预算整体判负、失败路径归还槽位、与线上同形的「预算 → multer → 手写回调」迷你链跑真实 Express + 真实 multer + 分块无 Content-Length 请求并断言二次响应被挡下、以及真实路由源码里「清理在前、守卫在 400 之前」，避免回归链与线上代码各写一套）。MariaDB 侧本机 12.3.2 / 13306 临时实例真跑 `verify:mariadb` 13 → 14 → **15 个分区全绿**，含真锁路径：并发 6 投只收 2、锁被占用时按毫秒预算等待（实测 2010 ms）后返回「请重试」且不落任务行、在途占位与僵尸行结算、启动清扫归零，试卷池 5 并发在配额 2 下恰好 2 成、锁无泄漏、等锁时长 3004 ms。另 `verify:auth` 137/0、`verify:exam-paper` 69/0、`verify:wechat-grade-release` 21/0、`verify:p1-scope` 19/0、`verify:review-ranking-degradation` 30/0、`verify:analysis-batches-2-4` 76/0，scanner 系列 smoke 全绿。CR14/CR15 与其余各条**均未改动需要重跑的迁移**，MariaDB 侧只补回归、不动 schema。
- **并入第五批后的合并树（`fix/security-batch5-web-scan-deploy`）**：CR 返修与第五批两套断言合流，只有三处冲突（全局错误处理器、验证脚本 import 行、本文件），一律按「两侧都保留」解决——`safeErrorForLog()` 的日志打码与「已结束/已销毁的响应不再写入」的守卫同时生效。合并树全量复检：`npm run typecheck` 通过；`verify:security-critical` **441 通过 / 0 失败**（第五批新增与本轮 CR 新增互不覆盖），`verify:permission-scope` 110/0、`verify:auth` 137/0、`verify:exam-paper` 69/0、`verify:wechat-grade-release` 21/0、`verify:p1-integrity` 15/0、`verify:p1-scope` 19/0、`verify:p1-readgate` 15/0、`verify:review-ranking-degradation` 30/0、`verify:scanner-cancel` 33/0、`verify:card-export-revision` 66/0、`verify:demo-credentials` 84/0、`verify:systemd-hardening` 77/0、`verify:release-integrity` 61/0、`verify:recognizer-limits` 45/0、`verify:insecure-remote-transport` 57/0、`verify:scanner-skin-patch` 17/0、`verify:p1-security` 11/0、`verify:demo-safety` 23/0、`verify:reliability-filter` 21/0、`verify:176-178` 12/0，其余 smoke/回归退出码全 0。MariaDB 侧本机 12.3.2 / 13306 临时实例真跑 `verify:mariadb` **16 节全 PASS**（两处真锁照旧：试卷池领取等锁 3004 ms、AI 准入等锁 2010 ms），`verify:demo-credentials:mariadb`、`verify:card-export-revision:mariadb`、`verify:class-archive:mariadb`、`verify-ladder-students --mariadb` 各按自己的一次性空库跑通——这些变体要求 `PROJECTX_MARIADB_DATABASE` 等于它专属的库名，复用会留表的 `projectx_ci` 会被直接拒绝。仍红的两条是本批之前就存在的 `verify:a3`（缺 A3 样张与原生识别器）与 `verify:round5-groupby`（引用当前 schema 里不存在的 `card_id` 列），与本轮改动无关，未一并处理。
- **再同步 `origin/main`（#304/#305/#308 共八个提交）**：唯一真冲突在 `src/server/db/mysql.ts` 的 **v58**——本支带着「清理学生在读班级多份关联」的 `DELETE`，而 main 在 #308 评审后已把同号改成**故意留空**（多班在读本身合法，调班残留与有意的多班关联在数据上不可区分，评审实测执行后同一学生的两条在读关联变成一条）。这里取 main 的留空口径、只保留本支的 v59（答题卡 `revision` 列）：按「保留我们的」解决等于把一次已回退的破坏性数据改写重新送回生产线。SQLite 侧同号本就是注释占位，合并后 `grep -rn dedupe-class-students src/ scripts/` 为空，`verify:grading-published-exam` 随新基线报「sqlite 迁移 54 条 / mariadb 42 条，v57/v58 均空置」。同步后的复检仍全绿：`verify:security-critical` 441/0、`verify:permission-scope` 110/0、p1 三条 15/19/15、`verify:class-archive` 与 `verify:card-export-revision` 66/0 两侧同形，MariaDB 侧 `verify:mariadb`、`verify:class-archive:mariadb`、`verify:card-export-revision:mariadb`、`verify:demo-credentials:mariadb`、`verify-ladder-students --mariadb` 退出码全 0。另一条 #312 的头分支按 `git merge-tree` 对 main 试合**零冲突**，且合并结果同样落在 main 的 v58 留空口径上——它不需要额外处理。
- **文档**：README 的原卷容量、微信出站、解压预算、AI 配额、试卷池五张档位表同步本轮新增/改口径的档（`PROJECTX_RESTORE_ZIP_MAX_RATIO`、`PROJECTX_AI_ACTIVE_RUN_STALE_MS`、`PROJECTX_AI_ADMISSION_LOCK_TIMEOUT_MS`、`PROJECTX_REVIEW_CLAIM_LOCK_TIMEOUT_MS`），并写明锁预算的秒/毫秒换算、`_tmp` 不计入全局容量、413 带 `measuredAfterConversion`、微信槽位覆盖正文读取、「回收与响应是两件独立的事」等行为口径。

## 2026-10-04：服务端资源与 AI 链路整改（安全审查第四批 · R10/R11/R14/R16/R20/R24/R25/R26/R27/R43）

前三批处理的是「谁能接进来、谁能读谁的数据」。本批处理**已认证用户能把服务打到多疼**：磁盘、模型账单、出站调用、解压内存，以及边车侧的 SSRF 探测面。所有新上限一律按前三批定下的三档口径交付（默认值 + `PROJECTX_*` 环境变量 + 安全天花板，非法值回落默认、超天花板夹紧、启动日志打印生效档位），没有新增硬编码。

- **R10 原卷累计容量**：原卷上传只挡「单个文件 50 MiB」，`original_paper_pages` 没有任何累计口径——同一张卡反复上传、或无限张卡都能把数据盘写满。新增 `src/shared/paperStorageLimits.ts`（六档）+ `src/apps/answer-card/server/paperQuota.ts`，在写盘前判三条累计线：单卡页数（默认 60）、单卡体积（1 GiB）、`papers/` 全局体积（20 GiB）。**体积走磁盘实测而不是给表加 `size_bytes` 列**：新列对存量行只能是 0（等于对老部署失效），而图片页会同时落 jpg 与配对 pdf，只有扫盘量得到真实占盘；全局扫描带 60 秒 TTL 缓存 + 越界早停，上传/删除后即时失效。判定一律用「严格大于」——磁盘实测可能是下界（早停、符号链接、权限受限），恰好等于上限时宁少拒不误拒。符号链接不跟随、不计入精确值（否则一个指向 `/` 的软链就把「磁盘用量」变成「任意文件读取」）。
- **R10 AI 组包**：送分析时把整目录原卷读进内存再 base64，页数/体积都不设限。`getPaperFiles()` 改为按预算读取：超过 40 个文件或 512 MiB 直接 **413** 拒绝，**不静默截断页**（截断后的原卷会得到「自信的错误分析」，比失败更贵）。
- **R14 上传残留**：multer 的 `dest` 落盘发生在路由之前，请求被中断、数量/体积被拒、进程崩溃都会留下无人引用的临时件；原先只有「进入了处理函数」那部分有 `finally` 兜底。补齐三层：multer 错误分支即时删除已落盘的兄弟文件（含 `req.file` 单数字段形态）、路由失败回滚 `writtenPaths`/`storedPaths`、上传入口顺带清理超过 1 小时存活期的 `_tmp` 普通文件（不引入定时器，重启后第一次上传即自愈）。答案页上传（`exam-answer-key-routes.ts`）同样补上错误分支删除与滞留清理。
- **R11 AI 计费与并发**：此前只判「有没有配服务商」，而一次提交会真的打向模型并产生费用。新增 `src/shared/aiQuotaLimits.ts`（四档）+ `src/server/services/aiQuota.ts`，在**建任务之前**读已落库事实：`ai_analysis_jobs` 的该用户/全局未完成任务数、`ai_analysis_runs` 的滚动 1 小时调用数与滚动 24 小时已结算 token。账本落库不放内存——重启会清零，账单不会。四个入口全部接闸（考试学情、班级学情、大考组、知识点提取），被拒请求**既不落任务行也不落观测行**（否则打满时的尝试会污染账本本身）。拒绝返回 **429 + `Retry-After`**（并发 30/60 秒、频率 1 小时、日用量 24 小时），全局错误处理器也认得 `retryAfterSeconds`——限流不是故障，不该让客户端把它当故障重试。
- **R11 踩坑（SQLite 时间窗恒为 0）**：`ai_analysis_runs.created_at` 由列默认值写入，SQLite 是**空格分隔的 UTC**，而本仓库 `databaseTimestamp()` 在 SQLite 上按既有约定产出 **ISO（带 `T`/`Z`）**；`created_at >= ?` 的字符串比较里 `' '` < `'T'`，于是默认值写入的行永远不进窗口——配额「看着生效、实际从不计数」。现用 `SUBSTR(REPLACE(col,'T',' '),1,19)` 把两侧归一（只用两方言同名同义的函数）。MariaDB 侧本机 12.3.2 实跑确认：列默认值是本地时间 `DATETIME`、与 `databaseTimestamp()` 同基（`NOW()`=本地、`UTC_TIMESTAMP()` 差 8 小时），归一是无操作；而**直写带 `T` 的 ISO 会被 `Incorrect datetime value` 拒绝**，所以写入侧仍只走列默认值。前提假设已写进 README：数据库与应用同机/同时区。
- **R20 微信出站**：换 openid、取 token、发订阅消息三处都是裸 `fetch`——无超时（半挂连接永久占住请求）、无并发上限（批量公布时整校请求同时打向同一 AppID，只会换来 45009 让全校推送一起失效）、绑定接口无次数限制（一个脚本可打空当日额度）。新增 `src/shared/wechatLimits.ts`（四档）+ `src/server/services/wechatThrottle.ts`：`wechatFetch()` 带截止时间 AbortController + 并发信号量 + 非 2xx 响应体取消；`takeWechatBindAttempt()` 单账号每小时 10 次、全校每分钟 60 次（微信频控按 AppID 算，所以必须有全校线，换账号绕不开）。路由侧 429 带 `Retry-After`、超时 **504**、微信侧失败 **502** 且**不回显 `errmsg`**（里面常带 AppID/openid）。这里的计数刻意留在内存：它限的是出站呼叫次数，重启清零不损害任何资金或数据事实。
- **R16 PDF 渲染隔离**：PyMuPDF 解析的是教师从外部拿到的任意 PDF，且原先与边车同进程——畸形件死循环、字体子集递归、「解压炸弹」页（1×1pt 声明 20000×20000 裁剪框，单页 pixmap 就是几 GB）都能带走整个 AI 服务。现在解析与渲染都在一次性子进程里完成（`llmclient/pdf_render_worker.py`），父进程只给墙钟预算、超时即 terminate/kill；子进程在 POSIX 叠 `RLIMIT_CPU/AS/NPROC`，Windows 无 `setrlimit` 改用「逐页像素预算 + 累计字节预算 + 超时」三道代。像素预算在 `get_pixmap` **之前**按页尺寸估算，不让它先把几 GB 分配出来；受密码保护的 PDF 直接拒绝；对外消息不含主机路径，超时 504、页数超限与预算越界 400。**没有用 `multiprocessing`**：边车以 `python -m uvicorn llmclient.server:app` 启动，spawn 出来的子进程会重新执行 uvicorn 那个没有 `__main__` 保护块的入口，等于父进程起了第二个服务器——这点写进了模块文档。
- **R43 备份恢复解压预算**：恢复接口把上传的 ZIP 直接交给 adm-zip，条目数与解压后体积都不设限（zip bomb 同时打满磁盘与内存），条目名越界另说。新增 `src/shared/restoreZipLimits.ts`（三档：2 万条 / 单条 1 GiB / 累计 6 GiB）+ `src/server/services/restoreZip.ts`：先按 ZIP 头部声明的解压后体积预拒（不可信输入，只做预拒），解压中按**实际读出的字节**累计并早停，条目名的 `..`/绝对路径/盘符单独拦。
- **R25 运维错误脱敏**：恢复与导出失败原先把 mysql 客户端报错原样回给管理员，里面带 `--result-file=<绝对路径>`、`'projectx_app'@'10.0.0.7'` 与 POSIX/Windows 路径。新增 `src/server/lib/opsErrorMessage.ts`：**保留错误类别**（`ENOENT`、`1045`、`ECONNRESET`）供现场排障，抹掉路径、账号与内网主机；细节进服务端日志。同时修掉一个过头规则——旧的「整串是中文就回退固定文案」会把有意义的中文摘要一起吞掉，改为「抹完占位符后若无残留才回退」。
- **R24/R26/R27 边车可达范围与口径**：R27 给回环 http 加**端口白名单**（默认 `11434,8000,8080,1234,5001,3000,30000`，`PROJECTX_LLM_LOOPBACK_PORTS` 显式加白；非法值或空集合回落默认而不是「全放行」），否则个人 AI 配置能把边车变成本机端口探测器（`:631` CUPS、`:9200` ES、`:8080/actuator`）。R24：显式指定 `providerId` 时必须「属于本人且已启用」，解析不到直接拒绝，不再静默回落默认服务商、停用的服务商不得继续执行。R26：班级/年级汇总工具的 `classId` 等范围参数由服务端强制注入，模型自带范围参数被拒绝而不是采信。**已核对为「无需新增代码」的一项**：单次调用的输出上限由边车常量固定（`providers.py` 8192、`providers_knowledge_points.py` 4096），请求体注入不进去——原先注释里写的 `PROJECTX_LLM_MAX_OUTPUT_TOKENS` 并不存在，本批把文档改成事实。

- **验证**：`npm run typecheck` 通过。`npm run verify:security-critical` **251 项全过 / 0 失败**（上批基线 200，新增 51 条：三档解析器一致性 12 条——每个模块「脚本清理的环境变量名单 == 模块 `*_ENV_VARS`」都单独断言，宿主机预置档位不再可能伪造默认值；容量判定边界 4 条 + 磁盘实测含配对 pdf + TTL 缓存失效 + 滞留清理只删过期普通文件 + 41 文件越界后 `_tmp` 残留为 0；配额四条线各自越界的原因与 `Retry-After`、教师/学生两个入口的 429 与「被拒不落任务行」、按人归因不误伤他人、两种时间格式进窗而 25 小时前的两条不进窗；微信绑定单账号线与全校线、真实本地 HTTP 探针测到的并发峰值 ≤ 上限、半挂连接在预算内被判 `WechatTimeoutError`）。同批回归全绿：`verify:p1-integrity` 15/0、`verify:p1-scope` 19/0、`verify:permission-scope` 53/0、`verify:auth` 137/0、`verify:exam-paper` 69/0。MariaDB 侧本机 12.3.2 / 13306 临时实例真跑 `verify:mariadb` **12 节全 PASS**。Python 侧新增 `llmclient/scripts/verify_pdf_render_isolation.py` **21 项全过**（含真实渲染的解压炸弹页拒绝、加密 PDF 拒绝、子进程协议与父进程隔离），既有 `verify_llm_usage.py` 18 项仍全过；另用一次性 MariaDB 探针（跑完即删库）验证配额 SQL：dialect=mariadb、两种时间格式与窗口边界、并发线判定、`assertAiQuota` 抛 429，**5/5 通过**。
- **文档**：README「API 接口一览」新增六张档位表（原卷容量、AI 配额、微信出站、解压预算、边车 PDF、回环端口白名单）与各自的行为口径（413/429+Retry-After/504/502/400/413），新增 `readus/SECURITY-AUDIT-NOTES-2026-10-04.md` 记录「已由既有实现覆盖 / 接受风险 / 待确认」的条目与本批判定的复检证据口径。边车档位是 **Python 进程**的环境变量，需在启动 `llmclient` 的环境里设置。
- **CI**：新增 `LLM Sidecar (Python) Regression` 作业——装 `llmclient/requirements.txt`（含 PyMuPDF）后跑 `verify_pdf_render_isolation.py` 与 `verify_llm_usage.py`，并挂进 `build` 的 `needs`。此前这两套只在本地跑过，而缺 `pymupdf` 时真实渲染用例会**静默 skip**：「全绿」证明不了 R16 的边界被验过，现在必须由 CI 装齐依赖后跑出 `Ran 21 tests`。
- **未覆盖 / 已知**：A01（学生伪造红笔标记）维持主理人「接受风险」的结论，本批未动。R36 待产品确认、R39 待复核，随第五批一并处理。生产（dl5zx.cn）仍是 v2.5.6，本批与前三批都需随上线才生效。


## 2026-10-04：成绩公布校验收紧（回到 #248 P1-1/P1-2 口径）

上一批留了一条「已知红」：`verify:p1-integrity` 9 通过 / 6 失败，争的是发布前要不要要求整班名册覆盖。主理人定调**收紧**，本批据此把校验恢复到 #248 发布说明的原始契约，并顺带把三条 P1 回归注册进 CI。

- **收紧后的唯一谓词（单场与批量共用，`src/server/services/examPublication.ts`）**：① 一条成绩都没有 → 409「该考试尚无成绩记录（批改未完成）」；② 既无年级/班级范围又无显式名单 → 409「【完整性校验】未确定应考范围」，**#296 留下的「仅校验非空」退路不再恢复**；③ 名单为空（空班级 / 显式名单被清空）→ 409「【完整性校验】应考名单为空」；④ 名单可知且非空 → 做集合校验「**应考集合 ⊆ 已评分集合**」，缺任何一名应考学生即 409，并把缺的人按「姓名(学号)」点名回去（最多 5 人，超出写「等 N 人」）。
- **单向校验保持不变**：快照之外的多余成绩（外班学生、误识别）**不阻断**发布，也不会被并进快照——#248 就是这么定的，收紧的是「缺人」而不是「多人」。结考门槛（`status IN ('grading','closed')`）与「缺考者从应考名单剔除」的官方出路（发布说明 §3.2）都照旧。
- **代价（必须让一线知道）**：恢复严格口径等于**要等名单里每个人都出分才能公布**。现场若确有缺考/辍考学生，只能走「应考名单」把缺考者剔除，或补设范围后按名册剔除；不能像 #296 那样先公布一部分。这也是本次收紧的已知副作用，不是缺陷。
- **踩坑（三处，都是"测试比代码先漂移"）**：① `verify-mariadb.ts`、`verify-p1-scope.ts`、`verify-security-critical.ts` 里都留有 #296 时代的断言（「无范围 + 1 条成绩 → 200」「显式名单缺人 → 200」「批量含无范围 → 200」「快照缺 B 不阻塞 A 公布」），收紧后全部变红——这些是**期望值本身要跟着口径改**，不是回归失败；② 直接 `INSERT INTO exam_participants … 'explicit'` 模拟剔除缺考者会撞 (exam_id, student_id) 主键（名册快照已占位），必须先 `DELETE` 再插，与真实路由 `setExplicitParticipants` 的「先清空再写」保持一致；③ 「写分间隙公布后被下一次写分撤回」的竞速夹具原来靠"只数人数"才可能在一半学生出分时公布，收紧后必须让名单齐全才放行——改成「班级只有已出分的那名学生 / 或两次写分后再公布、第三次写分撤回」，`markScoreMutated` 的撤回语义本身没有动。
- **验证**：`npm run typecheck` 通过；`verify:p1-integrity` **15 通过 / 0 失败**（原 9/6）、`verify:p1-scope` **19/0**（原 15 项，收紧后补了"剔除缺考者可公布""入班后可公布""批量拒绝不部分生效"等 4 条正向出路）、`verify:p1-readgate` **15/0**；`verify:security-critical` **200/0**、`verify:permission-scope` **53/0**、`verify:auth` 137、`verify:p1-security` 11，以及其余依赖公布/阅卷的 smoke 与回归（`verify:exam-paper`、`verify:grading-published-exam`、`verify:weekly-demo`、`verify:block-total{,-coverage}`、`verify:scoring-mode{,-config}`、`verify:online-review-scoring-mode`、`verify:review-ranking-degradation`、`verify:review-submit`、`verify:176-178`、`verify:demo-safety`、`verify:class-teachers`、`verify:card-identity`、`verify:wechat-grade-release`、`verify:reliability-filter`、`verify:objective-context`、`verify:core-logic`、`verify:score-grid`、`verify:round5-db-upsert`、`verify:round5-demo-cleanup`、`verify:round5-participant-search`、`verify:round5-crop-silence`、`verify:scanner-cancel`、`verify:scan-page-numbering`、`verify:scanner-page-timeout`、`verify:fill-blank-upgrade`、`verify:student-score-display`、`verify:class-archive`）退出码全 0。MariaDB 侧本机 12.3.2 / 13306 临时实例真跑：`verify:mariadb` **12 节全 PASS**（其中「发布完整性」一节按新口径重写：无范围 409 → 名单缺人 409 且 `listMissingParticipants` 在 MariaDB 上能正确点出缺考者 → 剔除后 200 → 无成绩 409），`verify:class-archive:mariadb`、天梯 `verify-ladder-students.ts --mariadb` 均 ALL PASS。
- **CI**：`typecheck-and-test` 作业新增一步 `Score publication integrity regression`（`verify:p1-integrity && verify:p1-scope && verify:p1-readgate`），此前这三条 P1 回归只在本地跑，正是 #296 能悄悄放宽的原因。
- **未覆盖 / 已知红**：`scripts/verify-a3.ts`（需要原生识别器与 A3 样张，本机 `未找到二维码`）与 `scripts/verify-round5-groupby.ts`（`AnalysisRepository.getExamFullScoreMap` 引用的 `card_id` 列在当前 schema 不存在）为本批之前既有失败，与发布校验无关，未一并处理；`testdata/demo-exams/scripts/verify.ts` 需要本地 5174 服务在跑，本轮未启动服务故未执行。

## 2026-10-04：权限边界整改（安全审查第三批 · R03/R06/R08/R09/R13/R15/R18/R21/R29/R47）

前两批处理的是扫描接入与上传闸门；本批处理「谁能读/写谁的数据」——即所有已通过身份认证、也确实看得见这场考试，却不该拿到这份数据的通路。

- **R21 班级花名册可被任意教师遍历**：`GET /api/classes/:id/students` 只有 `requireRole(admin, teacher)`，任何教师按 `:id` 递增即可列举全校学生姓名/学号/账号。新增 `canReadClassRoster`：先按成绩侧同一份口径 `getAccessibleClassIds`（null=全校 / 班主任与任课=仅其班级 / 其余=空）收敛，再叠加权限矩阵 `can_view_students` 的班级级开关。
- **R29 应考名单**：GET 侧 `requireExamAccess` 对学生同样放行，学生能读走同班/同年级整份名单；现按「`grade:read` + `can_view_students`」收口（用 `requirePermissionCompat`，未开启强制鉴权的单机部署不受影响）。PUT 侧此前只确认目标 ID 是学生，教师可把任意年级的学生塞进自己的考试——既越权建立权威名单，也借名单读到范围外学生。新增 `findStudentsOutsideParticipantScope()`：学生须同时满足「属于考试的班级/年级名册」与「落在调用者可访问班级内」，否则 403 `PARTICIPANT_OUT_OF_SCOPE` 并把越权学生点名回去（便于纠错，而非静默丢弃）。
- **R18 建考/改考可越出任教范围**：`getVisibleExamIds` 把「本人创建的考试」计入可见集合，于是教师在建考表单里任意指定 `grade_id/class_id` 等于**自行开通**那个组织的名单与成绩可见性。`POST /api/exams` 与 `PATCH /api/exams/:examId` 现要求目标组织落在本人任教（或班主任）范围内，改 `subject`/`exam_mode` 一并校验（改成 quiz 会经 `withQuizExamIds` 放大为全体教师可见）；拒绝时 403 `ORG_OUT_OF_SCOPE`。
- **R09「可见即可写」**：`PUT /:examId/student/:studentId/scores`（改分并重算全场排名）、`PUT /:examId/answers`（改标准答案并重算全场）、`PUT /api/exams/:examId/assigned-formula`（赋分公式重算）三个整卷级写操作只过 `requireExamAccess`。现叠加 `grade:write` + `requireWholeExamGradingAccess`（矩阵/分配优先，兼容回退时再要求组织归属；考试创建者保留短路）。
- **R08 学生逐题明细**：`GET /:examId/student/:studentId/scores` 返回全卷逐题分、班级均分、姓名考号与扫描记录，此前学生只要参加本场考试就能按 `studentId` 读走**任意同学**的完整成绩单。现为学生加 `requireStudentOwnDetail`（只允许本人），为教师加 `grade:read` + 两个查看门 + `isBlockedToOwnGradingBlocks`（仅持题块级授权者不得读整卷详情）。**踩坑**：第一版直接把 `requirePermissionCompat(GRADE_READ)` 挂在该路由上，学生只有 `score:read`，于是把小程序的成绩详情页打挂——凡带 `grade:read` 的门都不得出现在学生自助路径，故用 `teacherSideOnly()` 包装教师侧三门。
- **R03 网阅读取面**：`/blocks`、`/block-crops`、`/trace` 只判「看得见这场考试」，题块级阅卷人因此能列出全卷题块与每题统计、读到他人题块的切块清单。现统一按 `getPermittedBlocks` 收敛（`null`=不受限，`[]`=什么都看不到），`listReviewBlockCrops` 增加 `blockIds` 条件。批注接口原先只认 `cropId`：拿到（或猜到）一个 ID 就能读任意考试任意题块的批注、向他人题块注入批注，`DELETE /:id` 更是无条件删除。现 `resolveCropScope()` 把 cropId 还原到 (examId, blockId) 后走 `canGradeBlock`，删除要求「本人写的」或特权阅卷人（管理员/学年主任）。
- **R15 试卷池**：领取不看逐生分配范围（题块级授权被放大为整块任意卷），也没有持有量上界（一人可锁走整块卷子导致他人无卷可领）。`claimNextPaper`/`claimSpecificPaper` 现按 `getAssignedStudentIdSet` 收敛，并用 `assertHeldQuota()` 卡两档配额；越权与超限返回 403 `ReviewPoolScopeError`（与「池里没卷了」的 409 分开），管理员/学年主任豁免。**配额同样不做硬编码**（主理人对上一批上传上限的同一要求）：新增 `src/shared/reviewPoolLimits.ts`，默认 20 份/题块、60 份/整场，`PROJECTX_REVIEW_MAX_HELD_PER_BLOCK` / `PROJECTX_REVIEW_MAX_HELD_TOTAL` 可覆盖，天花板 500 / 2000，非法值回落默认、超天花板夹紧并留 `[review-pool-limits]` 告警，启动日志打印生效档位。
- **R06 删除/关联答题卡越权**：`DELETE /api/cards/:cardId` 的 `unlinkExams` 分支执行 `UPDATE exams SET card_id = NULL WHERE card_id = ?`——一条全表改写，波及**别人的考试**；409 响应还把引用考试的名单原样送出；`import` 的 `link` 分支可把任意别人的考试指向这张卡（换掉其判分依据）。现按 `hasExamOrganizationAffinity`（管理员/学年主任/本人创建/该班班主任或任课）过滤，只对范围内考试解绑（`… AND id IN (…)`），范围外一律 403 `EXAM_OUT_OF_SCOPE` 且只给**数量**不给名单。
- **R47 争议复评可被原老师自决**：`answer_block_crops.score_breakdown` 的每一条都算一票，而争议卷恰恰会回退给原老师追加复评打破僵局——A=10、B=4 触发争议后 A 再提交一次就成了 `[10,4,10]` 三票，中位数与均值被同一人重复计票拉向自己，原老师靠反复提交即可把争议判成想要的结果。新增 `latestVotesByReviewer()` 按 `reviewerId` 取最后一轮（保持首次出现顺序）再进聚合；**故意不动**轮次闸门（`scoreBreakdown.length >= reviewMode`）与 `reviewMode + 2` 的复评上限，让僵局照常落进争议池走仲裁，而不是被自愈掩盖。反向对照：还原旧的「逐条算票」实现，「原老师复评不把自己的票变成两票」与「争议卷仍留在争议池」两条断言即失败。
- **顺带发现的存量缺陷（非本批引入）——题块满分 SQL 在 MariaDB 直接报错**：`listReviewBlocks` 把「各小题满分求和」写成相关子查询里套派生表，MariaDB 的派生表看不到外层 `abc.*`（无别名 `ERROR 1064`，加别名 `ERROR 1054`），SQLite 却能跑——即线上 MariaDB 部署打开题块列表就是 500，而本地 SQLite 全绿看不出来。现改为 `loadBlockMaxScores()` 独立非相关聚合 + 内存按题块合并，一句话两方言通用；并把口径写进 `readus/双方言SQL函数安全清单.md`（新增「相关派生表」与「空数组 `IN ()`」两条禁止项，另附本条事故记录）。同批给 `listReviewBlocks` 补上空集合短路，避免权限集合为空时拼出 `IN ()`。
- **验证**：`npm run typecheck` 通过；新增 `npm run verify:permission-scope`（隔离 SQLite + 真实 HTTP，**53 项全过 / 0 失败**，覆盖上表每一条的正反两向：范围外 403、范围内 200、越权写入零改写、R06 破坏性步骤放最后）；`npm run verify:security-critical` **200 项全过**（新增试卷池配额的 4 组解析器断言）；`verify:auth` 137、`verify:p1-scope` 15、`verify:p1-readgate` 15、`verify:review-ranking-degradation` 30/0、`verify:review-submit`、`verify:block-total`、`verify:scoring-mode`、`verify:online-review-scoring-mode`、`verify:176-178` 12、`verify:class-teachers` 全部退出码 0。MariaDB 侧用本机 12.3.2 起 13306 临时实例真跑：`verify:mariadb` 全 PASS（**新增一节「题块列表」**，按真库断言满分汇总、HALF 位与 R03 题块收敛），`verify:class-archive:mariadb`、天梯 `verify-ladder-students.ts --mariadb` 均 ALL PASS。`verify:permission-scope` 与 `verify:security-critical` 已注册进 CI 的 `typecheck-and-test` 作业（此前这两个安全回归只在本地跑）。
- **已知红（非本批引入，未动）**：`npm run verify:p1-integrity` 为 9 通过 / 6 失败（T2/T4/T6a/T6b/T7/T8，集中在「发布前是否要求整班名册覆盖」的口径），stash 基线复现同样 6 条，属 `assertScoresPublishable` 的既有语义争议，留待主理人定调。 → **同日已定调并修复**：见本文件顶部「成绩公布校验收紧」一节，现 `verify:p1-integrity` 15/0。
- **未覆盖**：`/api/cards/*` 除本次新增的关联/删除门外，读取与 `PUT` 仍缺「按考试归属」的鉴权（设计器语义，收紧会影响单机使用）；生产（dl5zx.cn）仍是上一版本，本批需随上线生效；教师端界面未做浏览器视觉验收（改动全在服务端门层）。

## 2026-10-04：扫描/判分上传上限改为可配置（安全 R22/R28 追加）

- **为什么要改**：上一节把限制值集中到 `src/shared/scanUploadLimits.ts` 时按**硬编码常量**交付，理由是「少一个能配错的开关」。实际场景不成立——300dpi 整场联考一次提交、单页原卷体积随扫描仪设置浮动，把数字写死意味着现场要么上传被拒、要么只能改代码发版。主理人要求改成可配置，本轮据此返工。
- **机制（默认值 + 环境变量覆盖 + 安全天花板三档）**：`LIMIT_DEFS` 描述八档（键名、环境变量名、单位、默认值、天花板），`resolveScanUploadLimits(env)` 是纯函数解析器：未设置用默认；非数字 / 0 / 负数**回落默认值**并记一条 `[upload-limits]` 告警；超过天花板**夹紧到天花板**并记告警；合法覆盖则采纳并在告警里写明是哪一档。体积类环境变量按 **MiB** 填（`PROJECTX_UPLOAD_MAX_SCAN_IMAGE_MIB`、`..._CROP_IMAGE_MIB`、`..._CROPS_TOTAL_MIB`、`..._PAGE_REQUEST_TOTAL_MIB`、`..._BATCH_TOTAL_MIB`），数量类按个数填（`..._MAX_SESSION_PAGES`、`..._MAX_CROPS_PER_REQUEST`、`..._MAX_BATCH_FILES`）。这样「可配」不等于「可关」——一个拼错的数字只会退回默认值，不会把保护整档取消。
- **对外接口保持不变**：八个导出名（`MAX_SCAN_IMAGE_BYTES` 等）仍是编译期常量语义，取值来自解析结果，`scanner-upload.ts` 与答题卡服务端零改动；新增 `describeScanUploadLimits()` 一行摘要与 `SCAN_UPLOAD_ENV_VARS` / `DEFAULT_SCAN_UPLOAD_LIMITS`，摘要打在 `startServer()` 的启动日志里（沿用 F-12-8 的脱敏口径，**没有**塞进公开的 `/api/app/health`）。解析发生在导入期且不抛错，避免「一个错别字导致服务起不来」。
- **验证**：`npm run typecheck` 通过；`npm run verify:security-critical` **196 项全过、0 失败**（新增 6 条解析器断言：脚本清理的 `PROJECTX_UPLOAD_*` 名单与限制表逐一对应、未配置时等于默认值且无告警、合法覆盖按 MiB/个数采纳并逐项留痕、非法值三例全部回落默认、超天花板两例被夹紧、启动摘要按生效值输出）；反向对照用 `tsx -e` 实跑一次三层配置（`MAX_SESSION_PAGES=999999` → 夹紧 2000、`MAX_CROPS_PER_REQUEST=oops` → 回落 50、`MAX_BATCH_TOTAL_MIB=2` → 生效 2 MiB），启动摘要如实显示 `会话页数 ≤2000 … 累计2MiB`；并在宿主机预置 `PROJECTX_UPLOAD_MAX_SESSION_PAGES=1 MAX_CROP_IMAGE_MIB=9999` 的污染环境下重跑整套，仍是 196/0（测试自行清场）。`scanner-image-limits-smoke`（7 例真实 HTTP）、`verify:scanner-dpi` 退出码 0。本档改动不涉及 SQL，MariaDB 侧沿用上一节的 11 节 PASS。
- **文档**：README 的「API 接口一览」新增八档默认值/天花板对照表（顺带修掉了此前把接口表格拦腰截断的引用块），`readus/SCANNER-SETUP.md` 的 400/413 排障行补充「默认值可放宽、天花板、启动日志确认」的现场操作口径。

## 2026-10-04：扫描接入与上传预算（安全审查整改第二批 · R02/R04/R07/R22/R28）

- **R02 已完成会话的上传令牌可重放**：`POST /api/scanner/upload/sessions/:id/pages` 只校验令牌属于该会话，页面 `ocr_status` 变成 `completed` 之后旧令牌仍然可用；切块端点 `/pages/:recordId/crops` 同样不看会话终态。持有历史令牌（日志、截屏、被回收的扫描机）即可覆盖已判分页面的图片与识别结果，把「已完成扫描」变成对既有成绩的静默改写。现两端点在会话 `status='completed'` 或该页 `ocr_status='completed'` 时返回 409 并明确提示「请新建扫描会话后重新上传」。`/complete` 自身的语义未改动——既有设计依赖关闭后的回执完成补交与切块关联，收紧它会更危险。
- **R04 扫描记录图片与删除接口越过考试/题块范围**：只带 `recordId` / `sessionId` 的接口此前完全没有考试口径，任何具备扫描侧凭据的账号按 ID 递增即可读走其它考试、其它学生的原卷图片（`/api/scanner/upload/records/:recordId/image`、`/api/scanner/scan/:sessionId`、`/api/scanner/record/:recordId` 的 GET/DELETE）。新增 `requireScannerRecordScope()`（`src/server/middleware/scanner-scope.ts`）：记录 → 会话 → 答题卡 → `resolveScannerExam` 映射后，归属唯一时复用 `requireExamAccess`，**一张卡被多场考试复用时要求全部候选考试都可见**（否则越权考试会借「另一场可见」的名义被读走），学生一律 403，`DELETE` 额外要求整份答题卡的阅卷权限（取消/读取不再要求整卷）。同时列表与详情接口不再外发 `imagePath` / `image_path`（改为 `hasImage`，预览统一走图片端点），两个图片端点还加了「解析后必须仍在数据目录内 + 扩展名白名单」，被改写的绝对路径不再变成任意文件读取。
- **R07 切块清单可越出切块目录**：`manifest` 的 `pageNumber` / `segmentIndex` 会被直接拼进落盘文件名，且 `path` 采信客户端上报值——`"pageNumber": "../../evil"` 或一个绝对 `path` 就能让上传方决定服务端写文件的位置。现在清单走 `cropManifestSchema`（页码/分段号/题号/矩形/像素/dpi/文件名全部收敛，客户端的 `path` 与任何额外字段被 zod 丢弃），落盘路径由服务端生成并双重确认（路由侧仍在本次临时目录内、服务层仍在「该卡该记录」切块目录内），文件名拼装前 `safePartIndex` 再兜一次；切块临时目录改为**在响应之前**清理，重试不再在盘上留残余。
- **R22 会话页数无上限**：`pageCount` 由扫描端上报，直接决定一次请求写入多少条 `twain_scan_records` 与发放多少枚令牌，此前没有任何上界。新增 `parseScanSessionPageCount()`（1–200 的整数，缺省 1 页），并将会话行与其全部待上传页收进同一个 `db.transaction`——中途失败不再留下「会话存在但缺页」导致 `complete` 卡死的半成品，`page_count` 也改存真实页数。
- **R28 multipart 只有单文件上限**：multer 的 `limits` 没有「本次请求累计字节」这一档，切块上传的最坏情况是 50 张 × 50 MiB = **2.5 GiB 全进服务端内存**，批量判分上传连文件数量都没有上限。新增 `src/server/lib/uploadBudget.ts`：`requestUploadBudget()` 先看 `Content-Length` 零成本预拒，再在 `req` 的 `data` 事件上旁路累计实际字节，超限返回 413 `UPLOAD_BUDGET_EXCEEDED` 并在响应写完后断开剩余正文。限制值统一到 `src/shared/scanUploadLimits.ts`：原卷单张 50 MiB / 页请求累计 64 MiB；切块单张 12 MiB / 单次 50 张 / 累计 160 MiB；落盘批量判分与识别 300 张 / 累计 1 GiB（保留既有「24 张 × 3 MiB 批量必须通过」的验收口径）。扫描端 `recognition` 上传链与远程上传链同口径。
- **实现踩坑（避免重演）**：① 累计字节计数最初挂在自定义 StorageEngine 的 `file.stream` 上，结果流在 `diskStorage` 的 `pipeline` 接管前就开始流动，真实上传全部以 `MulterError: STREAM_DESTROYED`（HTTP 400）失败——计数必须放在请求层旁路观测，不能介入存储引擎；② 超预算后请求被销毁，全局错误处理若无 `res.headersSent` 兜底会尝试二次写响应；③ 服务层曾对「源切块文件必须在 `dataDir` 内」加反向校验，误伤了以系统临时目录作源的识别器链路（`verify-round5-crop-silence` 2 项失败），已回退该处只保留目标路径收敛——生产里的切块源本就由服务端自建临时目录产生，远端无法指定。
- **验证**：`npm run typecheck` 通过；`npm run verify:security-critical` **190 项全过、0 失败**（本批新增 25 条：R22 页数上下界与非法请求不留半成品会话、R04 越权教师 403 / 全量权限 200 / 目录外路径 404 / 被拒删除零写入 / 详情不再外发绝对路径、R02 页面与切块 409、R07 清单 400 + `path` 覆盖失效 + 临时目录无残余 + 服务层兜底 + `isInsideDir` 拒绝同前缀兄弟目录、R28 数量 400 / 单张 413 / 独立 express 实例的累计预算 413 与放行）；`scanner-image-limits-smoke`、`scanner-upload-manager-smoke`、`verify:round5-crop-silence`、`verify:scanner-cancel`、`verify:scan-page-numbering`、`verify:scanner-batch-results`、`verify:scanner-dpi`、`verify:p1-scope` 全部退出码 0。MariaDB 侧用本机 12.3.2 起 13306 临时实例真跑 `npm run verify:mariadb`，11 节全 PASS，其中新增一节「扫描会话 + 待上传页同事务提交、回滚不留半成品会话（R22）」；CI 的 MariaDB 作业为 10.11，版本不同源，仍以 CI 为最终裁判。
- 未覆盖：真实 TWAIN 硬件与 Electron 扫描端未做端到端联调，「会话完成后重扫」在扫描端界面上的体验（新建会话、归属回执不变）仅由 API 层断言保证；Web 端预览改用 `hasImage` 后未做浏览器视觉验收；生产环境（dl5zx.cn）仍是上一版本，本批变更需随上线才生效。


## 2026-10-04：R01 管理员引导口令改为一次性随机口令（安全审查整改第一批）

- **根因**：`src/server/db/index.ts` 把管理员口令写死为公开常量 `admin123`，且只要 admin 还停留在「未改密」引导态，**每次启动都把哈希重置回该常量**并吊销全部会话；而 `/api/auth` 挂在强制改密门（428）之前，引导态会话可直接调 `change-password`。两者叠加＝任何读到公开文档的人都能登录未改密的部署，改密后把公开凭据永久转成私有所有权。安全审查清单 R01（核对日期 2026-10-03）判为 P0。
- **机制**：删除 `BOOTSTRAP_ADMIN_PASSWORD` 常量，新增 `generateBootstrapAdminPassword()`（16 位、四类字符至少各一、剔除易混淆字符、`randomBytes` 拒绝采样后洗牌）。`ensureDefaultAdmin()` 改为**以 `bootstrap-admin.txt` 为引导态口令的唯一事实源**：文件里是有效口令时什么都不做（不再重启恢复、不再踢掉既有会话）；只有文件缺失/为空，或内容等于历史公开口令时才换发新随机口令。已完成首次改密的账号行为不变。
- **升级影响（主理人决策：直接失效，不设宽限期）**：仍处引导态的存量库在升级后首次启动即换发新随机口令，`admin123` 当场失效，需读 `bootstrap-admin.txt` 登录；已改密的库完全不受影响。行为、各部署形态的取回路径、备份还原后的语义详见新增文档 [readus/ADMIN-BOOTSTRAP-PASSWORD.md](ADMIN-BOOTSTRAP-PASSWORD.md)。
- **逃生阀**（独立提交，可单独回退）：`PROJECTX_ADMIN_PASSWORD` 显式指定引导态口令并不写引导文件，供容器/一键部署与基准工具使用；仅在引导态生效，口令与库中哈希一致时幂等不轮换。
- **恢复流程**：SQLite 还原分支原先只是「删引导文件 → 再引导」，注释以 `admin123` 为事实描述，现更正口径并补上轮换后吊销该管理员会话；MariaDB 还原分支（`restoreMariadb`）此前**完全没有**再引导步骤，跨机还原备份后本机引导文件会对不上库，现补上与 SQLite 同口径的清理 + 再引导。另外把「引导文件是事实源」收紧为**文件口令必须与库中哈希对得上**才认定可信，否则照样换发——避免「换了库没换文件」把管理员锁死成无人能自愈的状态。
- **文档脱钩**：`README.md`、`SERVER-README.md`、`readus/SCANNER-SETUP.md`（含原先「删库重启回到 admin/admin123」的复位配方，改为按账号状态分两条路径）、`src/server/db/schema.sql` 注释全部去掉固定口令；`user guide/Project-X用户使用说明.md` 里与代码不符的「随机密码」表述改为与新实现一致，并写明升级时旧口令当场失效。
- **脚本脱钩**：`scripts/verify-security-critical.ts` 原先正向断言「新库使用 admin123」「引导态存量库启动时重置为 admin123」，现改为 9 条新断言（随机口令、事实源稳定不轮换、公开口令失效、文件缺失自愈、逃生阀及其幂等、HTTP 层 `admin123` 401、以及「引导态登录 → 强制改密 → 再次引导」的接管链关闭）；`scripts/deployment-business-smoke.ts` 改读被测部署引导文件；`testdata/demo-exams/scripts/verify.ts` 与 `testdata/demo-exams/README.md` 去掉 `admin123` 兜底改为显式报错；`tools/repair-benchmark`（`run.mjs` + `wsl-runtime.sh`）通过 `PROJECTX_ADMIN_PASSWORD` 固定隔离部署口令。
- **验证**：`npm run typecheck` 通过；`npm run verify:security-critical` **165 项全过、0 失败**（含新增的管理员引导断言）。MariaDB 侧用本机 MariaDB 12.3.2 起 13306 临时实例真跑 `npm run verify:mariadb`，新增一节 `mariadb admin bootstrap`（新库随机口令 / 事实源稳定 / 公开口令失效 / 失配换发 / 已改密不动 / 逃生阀幂等）连同既有 8 节全部 PASS。反向对照：把 `ensureDefaultAdmin()` 恢复为「引导态一律重置」时，「引导态库重复启动不轮换口令」与「已改密账号重启后状态不变」两组断言即失败。
- 未覆盖：生产环境（dl5zx.cn）仍为上一版本，本次变更的现场生效要等上线；`verify-mariadb.ts` 的管理员引导节需要空库，CI 的 MariaDB 作业会在下次运行时自然覆盖。
- 全仓口径核对：`grep -rn "admin123"` 现只应出现在历史 CHANGELOG / 审计报告条目、本条变更说明、失效口令黑名单（`LEGACY_PUBLIC_BOOTSTRAP_PASSWORDS`）与「已失效」的测试标签中。

## 2026-09-29：班主任清空后的遗留权限撤销

- 班主任替换和清空在同一事务内处理按班标记及全局 `head_teacher` 的无科目旧关联，防止清空最后一个标记后旧关系重新获得全科权限；保留带科目的任课关系及其他班关系，不新增迁移。
- SQLite HTTP 回归覆盖更换后清空、直接清空多条旧关联和两个权限消费者；MariaDB 集成回归覆盖同一仓储写入及关联保留。


## 2026-09-25 — 班级改名 + 班主任 + 分科任课教师（2026-09-23 反馈第 8 条）

- **班级改名**：此前只有年级能改名，班级没有入口。新增 `PUT /api/classes/:id`（`class:manage`）与班级列表行的重命名按钮，仅改当前未归档班级名称，历史数据不动。
- **班主任**：班级页新增「班主任」下拉，可在全部教师中选择、不限学科。班主任是**按班关系**：迁移 `52 / class-head-teacher` 为 `teacher_classes` 增加 `is_head_teacher` 列，设置班主任只在该班的关联行上置标记（兼任任课的只撤/置标记保留科目，纯班主任则增删整行），**不改动教师的全局 `users.teacher_role`**——否则会把该教师在其它任课班级的可见范围一并放大且清除后不恢复。权限消费者（`getVisibleExamIds`、成绩侧 `getAccessibleClassIds`）同步改为「任教学科匹配的班级 + 按班班主任班级全科可见」。更换班主任先校验后替换，事务内原子完成，并以「事务首行锁班级行 + 提交前唯一性断言」保障一班至多一名班主任；清除班主任不影响其他班任课记录。
- **分科任课教师**：班级页按 9 个学科各列一行，只列出「教师本人任教学科 = 该学科」的教师，选中即 `POST /api/classes/:id/teachers`（带科目）。`teacher_classes` 主键是 (teacher_id, class_id)，同一教师改科目走 upsert 原地更新，不会产生重复行；已设置的教师以标签展示，可单独解除——解除的是班主任本人时界面会先确认（该操作会连带移除班主任身份）。已停用教师与配置列表口径一致，指派任课/班主任一律拒绝。
- 学科列表收敛到 `src/shared/subjects.ts`，教师管理页与服务端校验共用同一份，避免多处硬编码漂移。

复审修订（2026-09-26）：初版曾按全局角色实现班主任并声称无 schema 变更，评审指出会扩大其它任教班级权限后改为上述按班方案（迁移 `52 / class-head-teacher`）；本条目按最终实现重写。

复审修订（2026-09-27）：补上存量库的模型迁移缺口。迁移 `52` 只加列（`is_head_teacher` 默认 0）**不回填**，历史班主任（旧模型 = 全局 `users.teacher_role='head_teacher'` + 一条班级关联）全部落在「有关联、无标记」状态——班级页显示「未设置班主任」、换班主任时旧关联也清不掉；而旧教师仍凭全局角色对其**关联的全部班级全科可见**，且新版 setter 不再写该角色，该状态无法自愈。现新增迁移 `55 / backfill-class-head-teacher`（SQLite 用 TS 逻辑回填；MariaDB 因逐班取唯一班主任的 SQL 易踩 `ER_UPDATE_TABLE_USED`，在迁移清单外用一次同口径 TS 步骤执行并照常写入 `schema_migrations`，幂等且只补齐无标记的班级，不覆盖新版界面的显式设置），并把 `getVisibleExamIds` / `getAccessibleClassIds` 的 `head_teacher` 分支收敛为与学科教师同一套「按班标记 + 学科匹配」判定——全局角色不再单独放大范围，换人后旧关联行即使因带科目而保留，也不会再越权看到非任教学科考试。

复审修订（2026-09-27，二轮 · Codex 评审 + CI）：CI 的 `verify:auth` 有 3 项失败，根因是**遗留班主任的读时推导**缺失。

- **遗留班主任改为读时推导**：旧模型用「全局 `teacher_role='head_teacher'` + 一条不带科目的班级关联」表达班主任，且 `verify:auth` 的夹具正按此形态直接插库构造。一轮只补了迁移回填，按旧形态构造的库仍会失去本班全科可见（3 项失败：班主任仅本班最新出分 / #246r2 组内含软删除成员 / #246r2 恢复后可见集合）。现在 `getVisibleExamIds` 与 `getAccessibleClassIds` 在 `teacher_role='head_teacher'` 时把「不带科目的关联行」也视为班主任标记（带科目的关联不算，因此「班主任同时任课该班后被换下」仍不会凭全局角色看到非任教学科）——**三轮已把该兼容收窄为「该班尚无按班标记时」才认可，见下**。`verify:auth` 137 项全过。
- **看板补上班主任豁免**：`DashboardService` 对 `subject_teacher` 一律追加 `e.subject = user.subject`，导致兼任班主任的教师在首页统计与「最新出卷 / 最新出分」里漏掉班主任班级的其它学科（与 `getVisibleExamIds` 的全科口径不一致）。现对 `is_head_teacher=1` 的班级豁免该学科过滤。
- **教师选择器分页取全**：班级页原先只取 `/api/teachers?pageSize=500` 的第一页，教师规模较大的部署里靠后的教师无法被选为班主任或任课教师。改为按 `total` 翻页取全（上限 20 页），兑现「在全部教师中选择」。
- 已确认无需改动（对应 Codex 同类意见）：`PUT /api/classes/:id/head-teacher` 一轮即为「先校验后替换」，失败不删现任；班级页解除班主任本人的任课标签已有显式确认弹窗（文案「解除任课会连带摘掉按班班主任标记」），非静默行为。
- 待产品决策（未改）：`POST /api/classes/:id/teachers` 不校验「任课学科 == 教师本人学科」。收紧会移除既有的「同一教师按班改科目」能力（`verify:class-teachers` 有对应用例、本条目亦记该能力）；若改为按班科目参与可见性判定，属语义升级而非本次修缺范围。

复审修订（2026-09-28，三轮）：两条 P1（第二条为跨 PR 的合并风险）。

- **[P1] 同班多名遗留班主任无法被替换流程撤权**：迁移每班只标一位（`teacher_id` 最小者），其余遗留关联仍是 `is_head_teacher=0 + subject=NULL`；二轮的读时兼容却把这类关联**无条件**视为班主任，于是通过界面更换班主任后，未被标记的那位旧教师继续全科可见——权限判断与配置/替换流程不一致。现把读时兼容收窄为「**该班尚无按班标记**时才认可遗留关联」（`NOT EXISTS (… h.is_head_teacher = 1)`），并把全局 `head_teacher` 的**任课班级**判定一并收紧（不再接受 `subject IS NULL` 的宽松匹配——这类行是旧班主任标记，配置页也只把带科目的行列作任课）。效果：替换流程清掉标记即等于权限即时失效；同时旧库仍可用（班里没有标记时按遗留语义全科可见），`verify:auth` 137 项保持全过。
- **[P1] 迁移编号与 #301 撞号**：本 PR 原用 `53 / backfill-class-head-teacher`，而并行分支 #301 已占 `53 / wechat-grade-release-notifications` 与 `54 / exam-original-paper-and-answer-keys`。执行器只按 `schema_migrations` 已记录的 version 判重，**同号会让其中一套永久跳过**——这是部署顺序问题，不是文本冲突，所以必须实测两种顺序。现改号 `55 / backfill-class-head-teacher`（SQLite 与 MariaDB 两侧同步）；并写了一个合并顺序探针：把两套**真实**迁移函数跑在同一内存 SQLite 上，按 `#300→#301` 与 `#301→#300` 两种部署顺序断言 52/53/54/55 四个版本都记账、#301 的微信 2 表与原卷答案 2 表齐全、#300 的班主任回填生效（两种顺序各 6 项，共 12 项全过）。反向对照把编号改回 `53` 后精确复现两侧失败：顺序一微信表缺失、顺序二回填未生效（8 通过 / 4 失败）。

验证：`npm run verify:class-teachers`（新增并已接入 CI，隔离 SQLite 走真实 HTTP：建年级/班级 → 改名 → 设/换/清班主任并回读 `teacher_classes.is_head_teacher` 与全局角色 → 分科设置、改科目只保留一行 → 非法学科 400、不存在或已停用教师 404 → 换班主任失败保留现任 → 按班班主任不扩大其它任教班级的可见范围（`getVisibleExamIds` 与成绩侧 `getAccessibleClassIds` 双口径断言））、`npm run typecheck`、`npm run build`、`npm run verify:core-logic`（73 passed）。
复审补充（2026-09-27 / 09-28）：`verify:class-teachers` 增加第 8、9 节存量库回归——第 8 节：模拟未执行迁移 55 的库（全局 `head_teacher` 角色 + 不带科目的班级关联）→ 回填后配置面板可识别出班主任 → 重复执行保持幂等；再让该教师兼任本班学科后被换下班主任，断言其**看不到本班非任教学科考试**、仍保有任教学科范围。第 9 节：同班两名遗留班主任时迁移只标一位，未获标记者不得再被权限认可，且通过 HTTP 替换班主任后获标记者立即失去本班全科可见。反向对照分别精确失败于「回填」、「角色收敛」与「未获标记的遗留关联不再算班主任」三组断言（第三组的对照需保留括号的正确写法，否则 `OR` 优先级会让谓词命中全表，测出的是另一个 bug）。二轮修完遗留班主任读时推导后 `npm run verify:auth` **137 项全过**（一轮提交时为 134 通过 / 3 失败）；三轮的迁移编号合并顺序探针两种部署顺序各 6 项、共 **12 项全过**。`npm run typecheck`、`npm run verify:class-teachers` 全程保持通过。
未覆盖：本机无 MariaDB，`is_head_teacher` 回填与行为断言仅在 SQLite 实跑，MariaDB 侧由 CI 作业覆盖建库与迁移；管理页界面未做浏览器视觉验收。


## 2026-09-26 — PR #303 审查意见修复（分支 `fix/issues-triage`）

- **[P1] 偏科预警在唯一 UI 入口恒不触发**：`SubjectDeviationPanel` 的考试集合取自 `/api/analysis/trends?subject=<当前科目>`（后端 `WHERE e.subject = ?`），提交给偏科分析的 examIds 因此永远只有一个学科，`bySubject.size >= 2` 永不成立，所有人的相对落差恒为 0。新增 `GET /api/analysis/subject-deviation/exam-options`（`AnalysisRepository.getLatestExamPerSubject`，默认每科最近一场、`perSubject` 最多 5）作为跨科数据源，权限与 `/trends` 同口径（可见考试范围 + `can_view_charts`）；面板默认勾选每科一场、学科标签前置，勾选覆盖不足 2 科时禁用分析并给出补充提示。
- **[P2] 合法空分布被误报为加载失败**：`AnalysisOverall` 分布链路改为「仅在有失败且无数据」时进入错误态，大考组无成员考试等全成功但为空的场景回到 `EmptyState`（原先该分支为死代码）。
- **[P3] 三处**：分析页两条请求链接入 `AbortController`（重试/切换考试时取消旧请求，丢弃迟到响应）；`TeacherManagement` 记录班级列表所属年级，年级切换空窗期不再可勾选并提交旧年级班级；校验脚本中 `stdDev` 口径注释由「样本标准差」更正为总体口径（÷ n）。
- **[P2·二轮] `exam-options` 跨科候选未限定年级 / 班级**：`getLatestExamPerSubject` 此前只按「可见考试」收敛，对视全可见的账号（admin / 学年主任 / 无 `teacher_role` 的普通教师，`getVisibleExamIds` 返回 `null`）等于「全校每科最近一场」。他年级更新的数学 / 语文考试会把这些学科的候选整批顶掉，而面板随后带上 `classId` 过滤——所选考试在本班没有成绩，班级维度就静默算成空集（不报错、不给提示，用户无法判断是「本班确无偏科」还是「候选被顶替」）。现新增 `AnalysisRepository.getExamScope(examId)` 取锚点考试的年级 / 班级，`GET /analysis/subject-deviation/exam-options` 接受 `examId`（锚点）与 `classId`（显式优先），仓库侧按「同年级 + 本班或其年级统考」过滤；未标注年级 / 班级的历史考试不参与排除，避免静默丢候选。前端 `SubjectDeviationPanel` 把自身的 `examId` / `classId` 一并下传，并纳入 effect 依赖。

- **[P1·三轮] 全部班级视图被某个班的最新考试顶掉**：锚点是年级统考（`class_id` 为空）时路由算出 `classId: null`，作用域随即失效，某个班的新考试会把统考候选挤掉；他班学生只覆盖到部分学科、相对落差恒 0，预警静默丢失。现区分「具体班级」「全部班级」两种视图：`gradeWideOnly` 时只取年级统考（`class_id IS NULL`），显式选班或锚点是班考时仍按「本班 + 统考」。
- **[P2·三轮] `exam-options` 与提交端权限门不一致**：候选按 `can_view_charts` 收敛，而 `POST /subject-deviation` 要的是 `can_view_students`——「允许看学生名单、禁用图表」的教师会拿到空候选、面板直接不可用。现统一按 `can_view_students`。
- **[P2·三轮] 手动加入的「本场考试」不可见也不可取消**：`toggleExam(examId)` 只把它塞进 `selectedIds`，而渲染源是 `examOptions`，于是它持续参与提交却看不见、删不掉。现为它补一条可勾选条目（标注「本场考试」），并纳入学科覆盖计数。
- **[P2·三轮] 切换考试 / 班级的空窗期用旧 ID 配新 `classId` 提交**：effect 换作用域后仍保留上一轮 `examOptions` / `selectedIds`，期间 `crossSubjectReady` 仍成立、分析按钮可点，提交的是他班考试 ID。现在 effect 起点即清空候选、勾选与旧结果并置 `optionsLoading`，加载期间禁用分析。

验证：`npm run typecheck` 通过；`scripts/verify-analysis-batches-2-4.ts` **76 项全过**（新增 7 项跨科管道回归：exam-options 跨科取数、单科输入恒不触发、可见范围约束；二轮 6 项作用域回归：无作用域时他年级考试确实会顶掉本年级候选（成因复现）、`getExamScope` 取锚点、限定年级后他年级考试不再入列、本年级候选仍在、限定作用域后班级维度偏科分析不再算成空集；三轮 3 项统考回归：年级统考锚点、全部班级视图不取某个班的最新考试、具体班级视图仍可取本班最新考试。反向对照——仅停用作用域应用——精确失败于作用域相关断言）。该脚本在全部断言通过后不主动退出，须由外层超时收尾，属既有行为，非本次改动引入。

## 2026-09-26 — Issues 分诊与修复批次（分支 `fix/issues-triage`）

> 逐个核对 GitHub issues：确认修复 5 条、判定 4 条已被现有代码解决/虚报（待关闭）、其余需硬件或运行时复现。本条只记录已合入代码的改动。

### 已修复
- **#302 创建考试缺学科**：`POST /api/exams` 未显式传 `subject` 时回读答题卡的 `subject_label`（中文名）/`subject` 作为考试学科，避免无学科考试导致偏科、趋势等跨科分析不可用。
- **#264 偏科预警算法**：由「各科各自比年级均分的裸 Z」改为「相对个人跨科基线」——同科多场先求平均年级 Z，个人基线 = 各科平均 Z 的均值，`relativeZ = 本场 Z − 个人基线`，最弱科相对落差 < -threshold 才预警（≥2 科）。整套卷子偏难/偏易不再全员误触发或集体漏报。前端 `SubjectDeviationPanel` 同步展示相对落差（悬浮保留年级 Z/个人基线）。
- **#263 班级对比雷达图**：七个维度量纲差异大，此前共用固定 0-100 半径轴把区分度/离散度压到圆心、及格/优秀率挤在边缘。改为每维度按本班集合内 min/max 独立归一化到 0-100（无差异时取中性中点 50），真实数值移入悬浮 tooltip，并关闭 r 轴刻度。
- **#291 教师关联班级**：单选下拉升级为可勾选班级列表，支持多选批量关联（后端早已接收 `classIds[]`）、一键全选未关联班级、班级名排序（默认/升/降，中文数字感知），已关联班级置灰标注。
- **#275 总体分析多模块 fetch 失败**：分布与指标此前共用一个 `Promise.all`，任一接口失败即整页 `ErrorState` 空白。拆成两条独立链路——分布用 `Promise.allSettled` 容忍单个 mode 失败（全失败才报错、部分失败给警告行），指标独立 loading/error，两区块各自渲染骨架/错误态。

### 判定为已解决/虚报（关闭说明见 PR 描述，代码未改动）
- **#294 / #281 / #289 / #292**：现有代码路径已覆盖所报问题，经复核无对应缺陷，按虚报/已解决关闭。

### 需硬件或运行时复现（暂不处理，附排查入口）
- **#293 / #288 / #262**：依赖扫描仪/TWAIN 现场，排查入口 `GET /api/analysis/ai/status` 与 `twain_controller.cpp`；**#295** 年级按入学年份排序本轮不纳入。

验证：`npm run typecheck` 通过；`scripts/verify-analysis-batches-2-4.ts`（含新增相对 Z 回归断言，60 项全过）、`verify:auth`、`verify:p1-scope`、`verify:p1-readgate` 通过。纯前端图表/交互改动本环境无法跑可视化回归。
## v2.6.0 (2026-09-25) — 原卷展示与逐题正确答案 + 成绩发布微信订阅消息

- **开关（需求 1）**：`exams.show_original_paper`（0/1，默认 0）。考试编辑页「显示原卷」跟随考试保存；成绩公布表单新增「公布后显示原卷」勾选，勾选 → `score_published=1 且 show_original_paper=1`，取消 → `score_published=1 但 show_original_paper=0`。公布接口用 `COALESCE(?, show_original_paper)`，**旧客户端不带该字段时不改写开关**，避免历史调用方误公开含答案的原卷；批量公布对整批统一生效。Web 端重新公布时沿用教师上一次的选择（已公布/撤回过的考试不再默认勾上）。
- **本次正确答案（需求 2）**：新建考试级 `exam_answer_keys(exam_id, question_number, answer_text, page_index, updated_by)` 与 `exam_answer_key_pages(exam_id, page_index, filename, stored_path)`，行形制镜像 `objective_answer_keys`（复用结构不复用表，避免客观题判分逻辑被牵连）。教师端「原卷答案」面板可上传答案页（图片 / PDF / DOCX，≤50MB，多页），本地 tesseract.js OCR 出草稿后**只填空白单元格、不覆盖老师手改**，逐题可改题号/答案文字/归属原卷页；保存是整场全量替换，须点「保存答案」学生才可见。答案只存文字，服务端与客户端都不判对错。
- **迁移 `54 / exam-original-paper-and-answer-keys`**：SQLite（`schema.sql` + `migrations.ts`）与 MariaDB（`schema.mariadb.sql` + `mysql.ts`）同步建表加列；文件落 `dataDir/answer-keys/<safeId(examId)>/answerkey[-N].<ext>`。
- **学生端门与接口（需求 3/4）**：`GET /api/scores/me/exams/:examId/paper`、`.../paper/pages/:pageIndex/image` 与列表逐条 `paper_visible`、详情 `paperVisible` **共用同一道门**（未软删除 ∧ 本人本场有成绩 ∧ `score_published=1` ∧ `show_original_paper=1`），任一不满足 → 404，前端不自行推断可见性。URL 不含文件名，页码只走 DB 解析后 `sendFile`，路径穿越式页码直接 400/404。原卷图片是**答题卡级**资产（`original_paper_pages` 以 `card_id` 为键），经 `exams.card_id` 关联；DB 有记录但磁盘文件已被清理的页不返回，从未上传过原卷则 `hasOriginalPaper=false`，客户端显示「原卷未上传」。
- **小程序**：新增 `pages/exam-paper/exam-paper`，先看卷再看作答——逐题答案列表、每张原卷页图片下方按题号渲染本页答案、末尾本人作答图块。图片走 `wx.downloadFile` + `Authorization: Bearer`（token 不进 URL），并发 3、页面卸载即取消且不再回写；下载失败不留破图，逐题答案仍照常显示。入口两处：成绩列表卡片「查看原卷 ›」（`catchtap` 独立事件，不与整卡跳转混流）与详情页「查看答案解析」。
- **网页学生端**：新增 `StudentExamPaper.tsx`（v2 组件、语义色、无手写 CSS），成绩卡片与逐题明细页各有入口，同样受 `paper_visible` 控制；非图片页给出「打开原文件」而非坏图。
- **学生订阅绑定**：新增 `POST /api/wechat/subscriptions/grade-release`（Bearer 鉴权，学生身份只取自 token，不接受前端传入的 studentId）。小程序 `wx.requestSubscribeMessage` 授权后用 `wx.login` 取 code，服务端 `jscode2session` 换 openid 并写入 `wechat_subscription_bindings`。同一 openid 允许绑定多个学生（共用设备 / 一个家长多个孩子），仅保留 `UNIQUE(student_id, template_id)`。
- **首次正式发布推送**：单场与批量公布的成绩发布事务提交后异步调用 `notifyGradeReleaseSubscribers(examId)`，只通知「已绑定且本场有成绩」的学生；`thing1` = 科目 · 考试名（超 20 字截断），`number2` = 成绩（赋分优先，一位小数）。推送失败绝不回滚成绩发布，只记日志与计数。
- **去重与重推语义**：`wechat_grade_release_notifications.exam_id` 主键 + INSERT IGNORE 认领，保证每场只推一次、成绩修订不重推。新增「失败不占用去重」：该场零送达（无收件人、非公布态、token / 网络故障、流程异常）时删除认领行并记 `slot released for retry`，管理员「撤回 → 重新公布」即可重推；只要有 1 条送达就保留去重位。`sending` 行超过 10 分钟视为进程崩溃遗留并自动重新认领；`40001 / 42001` 时清空 access_token 缓存。
- **迁移 `53 / wechat-grade-release-notifications`**：SQLite（`schema.sql` + `migrations.ts`）与 MariaDB（`schema.mariadb.sql` + `mysql.ts`）同步建表，openid 使用普通索引 `idx_wsb_openid`。
- **迁移编号避让**：本分支原占 `52 / 53`，与并行分支的 `52 / class-head-teacher` 撞号——迁移执行器按 `schema_migrations.version` 判重并**静默跳过**已记版本，同号会让其中一套 DDL 永不执行（与 v25 补记 v23 那次同因）。现改记 `53 / wechat-grade-release-notifications`、`54 / exam-original-paper-and-answer-keys`，`52` 留给班主任分支，两种合并顺序下都不撞号；两套建表/加列语句本身幂等。
- **部署自检**：`GET /api/wechat/subscriptions/diagnostic`（仅管理员）绕过 token 缓存实取一次 access_token，只返回布尔值、微信错误码与绑定人数，不回显 AppSecret、errmsg 原文或 openid；启动日志报告推送是否启用及缺失的变量名。`WECHAT_MINIPROGRAM_APP_ID` / `WECHAT_MINIPROGRAM_APP_SECRET` / `WECHAT_GRADE_RELEASE_TEMPLATE_ID` / `WECHAT_SUBSCRIBE_PAGE` / `WECHAT_MINIPROGRAM_STATE` 仅存在于部署环境，不入库、不入 Git。
- **管理端自检面板**：全局设置新增「微信订阅消息」段（`GlobalSettingsPage.tsx`），把上述 `diagnostic` 渲染成四行只读状态——环境变量（已就绪 / 缺少 N 项并列出变量名）、access_token（未检测 / 可取 / 失败并释义 `40001` `40013` `40164` `42001`，其余错误码原样回显）、推送环境（`miniprogram_state · page`）、已绑定学生人数（为 0 时点明「学生端开关仍会失败」）。**面板不自动拉取**，必须点「开始自检」：诊断接口刻意绕过 token 缓存实取一次 access_token，而 `cgi-bin/token` 有日调用上限，每开一次设置页就烧一次额度不合理。自检返回 HTML 时提示「多半是这一版后端还没部署到本服务器」——SPA 兜底会把未注册的 GET 变成 200 + index.html，这是唯一能看出部署没到位的信号。复用 v2 组件桶与语义色，无新增 CSS、无手写业务样式；密钥与 openid 依然不出服务端。
- **一次性订阅边界**：微信侧不提供长期订阅，小程序每场成绩公布前重新引导订阅；学生未重新授权时该场发送返回 `43101`，属预期行为而非故障。
- **天梯截断不切开同分并列**：天梯仍默认只返回年级前十，但截断线落在某个并列组中间时该组一并返回（`src/shared/ranking.ts` 新增 `takeLadder`，以名次为并列判据），单场 / 大考组 / 跨考累计三条天梯接口统一走该规则。既不会出现「12 人并列第 1 只列 10 人」，也不会把第 9 名的 5 人并列拆成上榜 2 人、落榜 3 人；顺延只覆盖跨线的那一组，后续不同名次照常截断。
- **天梯下发本人标记**：`LadderRow` 新增可选 `isCurrentUser`，三条接口按 token 身份逐条比对 `studentId` 打标。客户端只拿到榜单子集，无法自判哪一条是自己——小程序天梯里「我」的高亮此前因此从不生效。
- **单场天梯名次修复**：`LadderService.fromScoreTableRows` 读的是 `ScoreTableRow.rank`，而 `getScoreTableData` 只产出 `gradeRank`——`rank` 恒为 `undefined`，经 `JSON.stringify` 后 `rows[].rank`、`myRank`、`myScore` 与 `percentile` 一起被丢弃；而 `LadderRow` 从不携带 `isCurrentUser`，客户端无从回退，小程序单场天梯的「我的排名」卡因此一直不显示。现统一以 `gradeRank` 作为天梯名次。
- **网页天梯面板同步**：`GradeLadder` 的前十面板本就整表渲染接口 `rows`、不自行截断，后端放宽截断后它会自动多出条目，故补上榜单上方的「前十 · 同分并列全显（共 N 人）」说明并把「年级前十名」文案改为不承诺恰好十条；同时首次消费 `isCurrentUser`，本人行以 `bg-accent` + `border-accent-border` 高亮——该面板经 `StudentScores` 也面向学生，不只是教师端。

本版同时包含 2026-09-22 条目中的 PDF 字体、教师详情与班级归档修复。

复审修订（2026-09-27）：两处数据安全 / 一致性缺口。
- **[P1] 加载失败后保存可清空既有答案**：面板 `load()` 失败时仍走 `finally setLoading(false)`，保存按钮只由 `loading` 控制而恒恢复可点，且 `handleSave` 没有「已成功加载」前置断言——此时 `rows` 仍是初始空数组，提交 `answers: []` 正好命中服务端「全量替换」语义（先 `DELETE FROM exam_answer_keys` 再 upsert），把该考试既有答案整批清空。现保存入口增加 `!data || loadError` 守卫（按钮同步禁用、页脚给出「加载失败，保存已禁用」文案），并补「重试加载」按钮恢复可用性。
- **[P2] 失败上传遗留文件 + 同页残留遮蔽新件**：`validatePaperFile` 只校验扩展名与体积，损坏 JPG 能进转换环节；转换抛错时该批已写下的文件还没有任何 DB 记录引用，而清理 `try` 只包住了入库语句（转换循环在其之外），于是留下孤儿 `answerkey.jpg`；`resolveAnswerKeyPageFile` 又按扩展名顺序探测、`.jpg` 先于 `.pdf`，孤儿会把已登记的 `answerkey.pdf` 遮蔽掉，列表 / 预览 / 重识别三处一起读到旧图。现将「落盘 + 入库」纳入同一回滚范围、成功后清掉同页其它扩展名残留，解析改为**优先 DB 登记的 `filename`**（磁盘探测仅作兜底），并让预览 / 重识别在无 DB 记录时直接 404——「有文件无记录」的孤儿不再可读。

验证情况：`npm run typecheck` 与 `npm run build:web` 通过（v2.6.0 首稿记录的 `@types/fontkit`、本地缺 `qrcode` 两条既有报错已不复现，`qrcode` 本就在依赖清单中）；新增 `npm run verify:wechat-grade-release`（临时 SQLite + 打桩 fetch，18 项断言通过，不访问微信服务器）；新增 `npm run verify:exam-paper`（临时 SQLite + 真实 HTTP，69 项断言通过，覆盖开关与三种公布情形、四重硬门、入口标记与 `/paper` 同步、答案全量保存与按页归集、答案页上传/删除、OCR 文本解析，接口调用统一带 `?ocr=0` 不打真实 OCR；其中 C2 节 8 项为 2026-09-27 复审新增的残留回归：失败上传不留孤儿且不写记录、重试上传 PDF 登记为 `answerkey.pdf`、同页存在 `.jpg` 残留时预览与列表仍以登记文件为准、无 DB 记录的残留文件预览/重识别一律 404。反向对照——仅撤掉源码修复保留用例——精确失败于其中 5 项，与上报症状逐条对应）；小程序侧 `npm test` 通过（含原卷页归一化、图片下载并发与取消、以及「入口受 `paper_visible` 控制」的接线校验）；`npm run verify:core-logic` 新增「天梯截断不切开同分并列」段，覆盖 `takeLadder` 的边界（恰好 10 人并列不扩表、并列组完全落在前十内不扩表、第 9 / 第 10 名跨线顺延、只覆盖跨线那一组）与单场、跨考天梯服务的 `rank` / `percentile` / `myRank` / `isCurrentUser` 取值；自检面板落地后 `npm run typecheck`、`npm run build:web` 复跑通过，面板只读消费 `diagnostic` 的既有字段，未新增接口。四项**未执行**，需部署前补：① `scripts/verify-mariadb.ts` 的 v53 索引与「一 openid 多学生」、v54 建表加列断言尚未在真实 MariaDB 上跑过，需一次性空的 `projectx_ci` 库执行 `npm run verify:mariadb`；② tesseract.js 真实识别未跑端到端；③ 服务端微信环境变量配置、小程序发布与真机推送验收，含「微信订阅消息」面板对着已部署后端真点一次「开始自检」（本地无凭证，四行状态与 HTML 兜底提示均未走过真实响应）；④ 原卷页在小程序真机与网页端的界面验收，含天梯领奖台的「第 1 名 N 人」分支与「保存天梯卡」海报（小程序侧仅以 `node:test` + 画布代理断言绘制分支写出的文字，未跑真机离屏 Canvas）。部署步骤与错误码对照见 [WECHAT-GRADE-RELEASE-部署与排错](./WECHAT-GRADE-RELEASE-部署与排错.md)，服务器上逐项要做的动作与判据见 [WECHAT-GRADE-RELEASE-开发者上线清单](./WECHAT-GRADE-RELEASE-开发者上线清单.md)，原卷与逐题答案的配置流程、可见性矩阵与接口清单见 [原卷与逐题答案-使用说明](./原卷与逐题答案-使用说明.md)。

## 2026-09-25 — 2026-09-23 问题反馈修复（题块命名 / 作文格 / 客观题横排 / 注记 / 权限 / 图表）

依据 2026-09-23 邮件反馈（含 A3 测试卡 PDF 与 4 张截图）修复，分支 `codex/feedback-260925`：

- **题块标题改不动（第 2 条）**：`autoNameBlocks` 在每次编辑、载入、保存时无条件重算标题，输入框内容被立即覆盖。改为只接管「空标题 / 新建默认名 / 上一轮自动生成标题」，人工标题保留（`cardModel.isAutoBlockTitle`）。
- **解答题横线上方加字与加粗/斜体（第 3 条）**：注记（`subjective_questions.annotation`）此前只在填空题块渲染，现除作文块外的主观题都可填写，并支持 `**加粗**` / `*斜体*`；排版、SVG 预览、PDF 导出共用 `shared/richText` 解析，不新增数据库列。
- **作文格跨栏与 PDF 题块重叠（第 4、5 条）**：作文格此前一次铺满三栏，100 字会排成三竖趟且横线压住其他题块。改为一行只占一栏宽（A3 纸宽三等分），填满一栏再换下一栏 / 下一页；预览与导出 PDF 共用同一几何，同步修正。格子高度超过版心时改为给出排版警告，不再反复新建空页。
- **客观题选项间距（第 6 条）**：排布保持原样（A3 一行 3 题、A4 一行 4 题），仅在题目实际可用宽度装不下时才收紧选项间距，避免选项压到相邻题目（4 选项题目间距与既有卡片完全一致）。
- **教师权限下拉为空（第 7 条）**：`/api/teachers` 返回 `teachers`，前端读 `users`，教师下拉恒为空；修正后列出全部教师账号（不再按 `role_name` 过滤）。
- **深色模式散点图（第 10 条）**：难度-区分度诊断的档位色在暗底上不可辨，深色模式下数据点与疑题描边改用主题危险色（红），亮色模式保持按档位着色。

验证：`npm run typecheck`、`npm run verify:feedback-260923`（新增：题块标题可改名 / 作文格单栏换行 / 客观题一行 4 题 / 解答题注记）、`npm run verify:core-logic`。
未处理：第 1 条（预览窗口内拖动题块，反馈允许与自动分栏冲突时暂缓）、第 8 条（班级改名 + 班主任 / 分科任课教师设置，待单独一轮）。

## 2026-09-22 — PDF 中文字体、教师详情与旧班级归档修复

- **PDF 导出中文字体错误**：确认生产服务器缺少中文字体，安装 `fonts-noto-cjk`、`fontconfig`，并通过 systemd 配置 `PROJECTX_PDF_FONT_PATH` 和 TTC 的 `PROJECTX_PDF_FONT_POSTSCRIPT_NAME`。沿用现有 PDF 逻辑，服务器实际生成文件、文字提取和渲染检查通过；此环境修复已在生产完成。
- **教师关联班级首次不显示**：选中教师时自动请求详情，分离列表与详情状态，取消过期请求；明确加载和失败提示，刷新及关联变更后同步当前详情，避免必须手动刷新才能看到班级。
- **绑定考试的班级无法删除**：将班级和年级删除改为归档，从当前管理列表隐藏并保留历史考试、成绩和关系记录；归档前固化相关应考名单，事务失败回滚，新考试禁止绑定归档范围。新增 SQLite / MariaDB 迁移 `50 / archive-class-and-grade`，同步初始化 schema。

教师及归档代码已包含在 `e25b769`，本轮未部署到生产。验证包含教师页面浏览器交互（隔离 HTTP 夹具）、SQLite 与真实 MariaDB 归档回归、类型检查、相关权限与安全回归，以及 Web、扫描端完整构建。归档修复尚不包含分班、升年级所需的完整历史班级快照，部分历史统计仍受当前班级关系影响。

详细原因、配置、验证边界和部署状态见 [部署问题复现与修复验证](../docs/部署问题复现与修复验证.md)。

## v2.5.7 (2026-09-28) — 扫描链路「扫多张只进一张 / 全员未识别」+ 成绩展示三处错乱

> 分支 `fix-scanner-twain-adf-and-draft-card`（PR #304）。依据现场回传的 QQ 邮箱反馈与 `main.log`（含 `[checkpoint] scan ... pages=1` 全量证据、`Native recognizer exited with code 3221225794`）。共闭合 6 项，全部先在代码层定位到确定成因再改。
>
> **合并调整（2026-09-28 / 2026-10-03 二次顺延）**：本 PR 的基座 PR #282 此前已以 squash 形式并入 main（`b2b8e03`），branch 上仍留有原始三提交，故与 main 产生整片冲突。本次改动已**重放到最新 main（`86256b4`，含 #282/#284/#285/#296/#299）之上**：第 4 条「题组名称改不了」与 #299 的 `isAutoBlockTitle` 启发式实现合并为**两级保护**。迁移号原定 v52/v53/v54，但并行 PR #301 已把 **v52 `class-head-teacher`、v53 `wechat-grade-release-notifications`、v54 `exam-original-paper-and-answer-keys`、v55 `backfill-class-head-teacher`** 带进 main，同号会被执行器静默跳过（按 `schema_migrations` 版本判重），故本 PR 三条**再次顺延为 v56 `block-title-locked` / v57 / v58 `dedupe-class-students`**（下文已按新号标注），SQLite 与 MariaDB 双方言同步。
>
> **评审返修（2026-10-03，针对 PR #304 的 6 条 change request）**：逐条对当前代码复核后全部确认成立并已修复，其中两条是本人此前判断出错——
> ① **v57 已删除并永久空置**：原「以 `score_published` 为准把 `status` 推回 `closed`」把主线允许的合法状态当脏数据改写（阅卷期间可先公布部分成绩，公布接口本就接受 `status IN ('grading','closed')`）。实测升级后再次扫描入库直接报「答题卡未关联可阅卷的考试，成绩未入库」，因为 `scannerExam.ts:9` 的取考试条件会过滤 `closed`。展示层错位早由 `toExamStatus()` 的发布标志优先解决，不需要改数据。
> ② **双面扫描页码被改坏**：原 B13 修法「已有页数 + index + 1」把偏移按**图片**累加，而 native 的 `page` 是**物理纸张号**（`twain_controller.cpp:473`/`:513` 正反写同一个 `pageNum`），两份双面卷的分组从 `[0,0,1,1]` 变成 `[0,1,2,3]`，正反面被拆到相邻两张纸上，学号继承与完整性校验随之失效。现改为「偏移按纸累加」，见 `scanPages.ts:assignScanRecordPageNums`。
> ③ **撤回路径的嵌套事务**：`withdraw()` 收到的恒为调用方事务适配器，再开 `transaction()` 在 SQLite 抛 `cannot start a transaction within a transaction`、在 MariaDB 会对 `PoolConnection` 调用不存在的 `getConnection()`；实测原有 `scripts/scanner-batch-results-smoke.ts` 主线通过、返修前在重复卷接口 **500（本应 409）**。现合并为传入适配器上的单条 UPDATE，原子性由外层事务保证。另更正本人此前的说法：主线 `withdraw()` 开头早已调用 `markScoreMutated()`，不存在「漏撤公布」。
> ④ **「一人一班」的全量删除会抹掉历史班级**：写入路径与 v58 迁移都无条件 `DELETE FROM class_students WHERE student_id = ?`，而归档班级的关联是刻意保留的历史关系（`verify-class-archive.ts:84` 就断言归档后该行仍在）。当时的收窄方案是只清「当前归属」（`clearActiveStudentClassLinks`）；**该方案已被二次评审 ⑦ 进一步推翻**——在读多班关联同样不得清，写入侧改为纯增量、v58 停用删除，函数已移除。
> ⑤ **60 秒默认超时没进安装包**：只改了 `twain_controller.hpp`，而两个随包 `resources/native/win-{ia32,x64}/scanner-bridge.exe` 与主线逐字节相同，打包链路不重编扫描桥且优先使用这些二进制 → 现场仍跑旧 exe 的 15s。现由服务端调用链恒定传 `--page-timeout-ms`（已检出两个 exe 内含该开关字串，故无需重编译即可生效）。
> ⑥ **UCRT 查找路径拼错**：`findUcrtDir()` 把 `Redist\ucrt\DLLs` 的第一层（其实是 `x64`/`x86`/`arm` 架构目录）当 SDK 版本目录，再追加一次架构去找 `DLLs\x86\x86` 这种不存在的路径，返回 null 后只能回退系统目录——而 System32 只有 `ucrtbase.dll`、没有 15 个转发桩，正好补不齐第 2 条要解决的问题。现同时探测 `Redist\<版本>\ucrt\DLLs\<arch>` 与 `Redist\ucrt\DLLs\<arch>` 两种真实布局，并按完整性（`ucrtbase.dll` + 15 个 `api-ms-win-crt-*`）筛目录。
>
> **二次评审返修（2026-10-03，针对 #304/#305/#308 三 PR 复核的 3 条发现）**：
> ⑦ **[P1]「一人一个在读班」与 #308 明确保留多班成员的行为冲突**：v58 迁移与加入班级/重导入/调班写入仍把在读关联收缩成一条，会把合法的多班在读成员当脏数据删除（评审实测：执行 v58 后同一学生的两条在读班级关联变成一条）。现放弃该不变量：v58 **停用删除（号位保留，与 v57 同款占号注释）**；`addStudent`/`addStudents` 与重导入改为**纯增量** INSERT IGNORE，`moveStudent`（显式调班）只移除原班关联；`activeClassScope.ts` 的 `clearActiveStudentClassLinks` 随之删除。多行关联的归班歧义全部由读取侧口径消解（见 ⑧⑨）。
> ⑧ **[P2] 成绩表和导出的去重仍会选中归档旧班**：`getScoreTableData`/`getExportData` 按 `c.id ASC` 取每生首行，已转入新班的学生命中 id 更小的归档旧班，未筛选成绩表与导出显示旧班及其班排（评审实测：旧班班排 2，筛选新班才是 1）。排序键改为 `DISPLAY_CLASS_ORDER`：**在读班级优先**（班级与年级均未归档）→ `joined_at` 最新 → 同刻取 `class_id` 最大；学生关联全部归档时回落最新归档归属，毕业班级的历史导出仍有班级可看。班排仍按各班完整成员计算。修复落在 #308 分支（缺陷由其引入），本分支经合并继承。
> ⑨ **[P2] 「当前班级」查询没有排除归档关系**：`CURRENT_CLASS_SUBQUERY` / `CURRENT_CLASS_JOIN_SUBQUERY`、大考归班两处排序与逐题下钻展示班，原只按 `joined_at DESC, class_id DESC` 选取——加入时间相同且归档班 id 更大时会选中归档班，学生成长曲线的班均分因此取到归档班（评审实测：应为 30 显示 73.3）。现统一为「在读优先（班级与其年级均未归档）→ joined_at 最新 → class_id 最大」，与 ⑧ 的展示班级同优先级。

### 1. 扫进 100 张只显示 1 份（双因叠加）
- **成因 A（页间超时过短）**：`twain_controller.hpp` 的 `pageTimeoutMs` 默认 **15000ms**，而 UI「等纸超时」留 0 时整条链路回落到该值。300/600dpi 的 ADF 页间机械进纸 + 高分辨率传输常超过 15s，第 2 页起 `waitForState(6)` 提前超时 → 每会话恒 `pages=1`（日志中 `pages=` 只出现过 `1`）。**修复（返修后）**：默认值改由**服务端调用链恒定给出**——`scanner/index.ts` 的 `normalizePageTimeoutMs()` 把缺省/非法/越界一律兜底为 `PAGE_TIMEOUT_DEFAULT_MS = 60_000` 并始终传 `--page-timeout-ms`；`twain_controller.hpp` 的 60s 只作为重编译后的同源默认值保留。之所以不能只改头文件：随包的 `resources/native/win-{ia32,x64}/scanner-bridge.exe` 是预编译二进制、打包链路不重编它，而两个 exe 内都检得到 `--page-timeout-ms` 开关，显式传参无需重编译即可生效。仍可经 UI 覆盖。
- **成因 B（归组口径错误，真正让「1 份」可见的原因）**：`scanPages.ts:26` `groupIndex = floor((page_num-1)/sheetsPerStudent)`，而 `page_num` 来自 native **单进程内**递增的 `pageNum`（`twain_controller.cpp` 里 `int pageNum=0` 起），每次重启扫描都是新进程、必然从 1 重来 → 所有页 `groupIndex=0`，100 张塌缩成 1 组。**修复（返修后）**：落库页号 = 本会话已落库的**最大纸张号** + native 的纸张号（`shared/scanPages.ts:assignScanRecordPageNums`，由 `scanner-service.ts` 调用）。累计单位是**纸**而非图片：同一张纸的正反面共享 `page`（`twain_controller.cpp:473` 与 `:513` 写同一个 `pageNum`），按图片下标递增会把双面卷拆散（见上「评审返修」第 ② 条）。native 未给有效纸张号时按 `floor(index/sidesPerSheet)+1` 兜底。用例见 `scripts/verify-scan-page-numbering.ts`。

### 2. 扫描结果全部「未识别」（`0xC0000142`）
- 根因：`main.log` 报 `Native recognizer exited with code 3221225794`，即 **`0xC0000142` STATUS_DLL_INIT_FAILED** —— 识别器是 `/MD` 动态 CRT 原生 exe，加载期因缺 `api-ms-win-crt-*`（UCRT）系列而初始化失败。**进程根本没跑起来，故 stderr 必然为空**，这正是旧错误信息一片空白的原因（`recognition.ts` 旧实现只报裸码）。此前 `stage-vc-runtime.cjs` 明确假设「UCRT 自 Win10 起属 OS 组件，无需 app-local」——该假设在老旧 ia32 扫描工作站上不成立。
- **修复（三层）**：① `stage-vc-runtime.cjs` 增加 UCRT 发现与投放（`api-ms-win-crt-*.dll` 15 个 + `ucrtbase.dll`），x64/ia32 各自从 Windows SDK 取源——**返修后**同时探测 `Redist\<SDK版本>\ucrt\DLLs\<arch>`（当前 SDK 布局，本机 `10.0.26100.0`）与 `Redist\ucrt\DLLs\<arch>`（旧布局），版本号目录降序优先，并按「`ucrtbase.dll` + 15 个转发桩齐全」筛选候选目录，不完整的目录一律不采用；取不到才回退系统目录并**显式告警列出缺失项**（旧实现把架构目录当版本目录再追加一次架构，实际找 `DLLs\x86\x86`，必然落空）；② 已实际投放，PE 导入表复核 `answer-card-recognizer.exe` 与 `opencv_world4130.dll` 的**全部依赖均已由包内文件满足**；③ `recognition.ts` 新增 NTSTATUS 退出码翻译，把 `0xC0000142` / `0xC0000135` / `0xC000007B` 转成带处置建议的中文文案，后续现场可直接自证。

### 3. 已公布成绩仍显示「阅卷中」
- 根因：`score_published`（0 未公布 / 1 已公布）与 `status`（draft/grading/closed）是**两个字段**。`ExamManagePage` 渲染两个徽章故显示正确，而 `ExamSelectPage` 只渲染 `status` 单徽章；更要命的是 `listExamsForSelection` 是显式列清单、**漏选 `score_published`**，导致选择页永远拿不到发布标志 → 已公布仍显示「阅卷中」。另有若干路径单独把 `status` 改回 `grading` 而不同步发布标志。
- **修复**：`listExamsForSelection` 补选 `COALESCE(score_published,0)`；`toExamStatus()` 改为**发布标志优先**（1→已公布，再回落到 status）；`retry-grading` 改为事务内重读而非事务外快照，避免并发公布被漏撤；扫描撤回路径改为**同一事务同时写 `status` 与 `score_published`**（单条 UPDATE 写在调用方传入的事务适配器上，**不再嵌套开事务**），杜绝「只改 status、两字段永久错位」。`score_published` 的取值约定（撤回置 `0`）保持不变，`verify:security-critical` 117 项全绿。**原计划的迁移 v57 已删除并空置**：`grading + score_published = 1` 是主线允许的正常状态（阅卷期间可先公布部分成绩），按发布标志批量改 `status='closed'` 会让这些考试从此不再接受扫描入库，属展示层口径而非数据层错乱。

### 4. 题组名称改不了
- 根因：`App.tsx` 的 `updateCard()` **无条件**调用 `autoNameBlocks(draft)`，按「序号+类型+题数分值」重写 `block.title`，把用户手改的名称覆盖掉（后端与输入框本身无辜）。
- **与 #299 的关系**：#299（2026-09-23 反馈第 2 条）已用 `cardModel.isAutoBlockTitle()` 启发式解决同一问题——「标题不像自动串」就跳过重命名。两者互补：启发式**兜住历史数据**（无需迁移即刻生效），但存在边界——用户若恰好手写成标准格式（如「一、单选（共10题，共50分）」）仍会被覆盖。
- **修复**：在 #299 实现之上叠加**显式 `titleLocked` 标记**（`types.ts`），两个标题输入框 onChange 时置位；`autoNameBlocks` 判定改为 `locked || !isAutoBlockTitle(title)` 即跳过。保留 main 的 `toChineseBlockIndex` / `buildAutoBlockTitle` 单一事实源（不再使用分支自带的本地 `toChinese`）。配套迁移 **v56**（原 v52；SQLite `objective_blocks`/`subjective_blocks` 加 `title_locked`，MariaDB 同步），`CardRepository` 读写贯通。

### 5. 学生名单回到调班前的班级
- 根因：`class_students` 主键是 `(class_id, student_id)`，**一人可多行**。各写入路径（重新导入 / 加入班级）只 `INSERT IGNORE` 新关联、**从不删旧行**，于是调班后旧班关联残留；而成绩分析部分查询按 `MIN(class_id)`（最旧）取班，必然命中旧班。与下钻详情的 `joined_at DESC`（最新）口径不一致，导致同一学生在不同页面显示不同班级。（另已排除「考号重复」：`users.student_number` 为 UNIQUE，且现场确认无多班就读学生。）
- **修复（二次评审后定稿）**：① `AnalysisRepository` 新增 `CURRENT_CLASS_SUBQUERY` / `CURRENT_CLASS_JOIN_SUBQUERY` 统一归班口径，并替换全部 `MIN(class_id)` 站点（含 `ScoreRepository` 成长曲线）；口径为**「在读优先（班级与年级均未归档）→ joined_at 最新 → 同刻取 class_id 最大」**，全部关联归档时回落最新归档归属（见二次评审 ⑨，先前只按 `joined_at DESC` 会在同刻被 id 更大的归档班抢先）；② 写入侧**不再删除任何班级关联**（见二次评审 ⑦）：`ClassRepository.addStudent/addStudents` 与 `UserRepository` 重导入为纯增量 INSERT IGNORE（多班在读合法），`moveStudent` 只移除原班关联，显式退班走 `removeStudent`；③ 原定的清理迁移 **v58 停用删除**（SQLite/MariaDB 双侧均改为占号注释，号位保留）——多班在读成员合法（#308 按学生去重排名、保留各班完整成员），调班残留与有意的多班关联在数据上不可区分，不得按「一人一班」批量删除；成绩表/导出的展示班级去重见二次评审 ⑧（`DISPLAY_CLASS_ORDER`，#308 分支修复、本分支继承）。

### 6. 学校网络传不到服务器
- 判定为**现场网络问题**（非代码缺陷），未改代码。附带发现上传 `413 File too large` 会触发约 40 次**无上限重试**，已记录为后续待办。

### 未决
- 反馈中「科目设置有些逆天，测试是哪一科」信息不足以定位，**保持未动**，待补充具体期望值。

### 验证
- `npm run typecheck` 全绿。
- `CURRENT_CLASS_SUBQUERY` / `DISPLAY_CLASS_ORDER` 两种口径形态均以隔离 x64 better-sqlite3 实测通过；B13 归组用例反向对照确认旧行为复现 bug、新行为修复。（v58 自二次评审起停用删除，见返修 ⑦。）
- 返修新增/扩展的回归（2026-10-03，本机 SQLite 全绿，并已接入 CI `typecheck-and-test`）：
  - `npm run verify:scan-page-numbering`——双面共享纸张号、跨进程按纸累计、单面逐张递增、无效纸张号兜底，并含「按图片下标递增会把分组拆成 `[0,1,2,3]`」的反向对照与调用点静态接线检查。
  - `npm run verify:scanner-page-timeout`——缺省/非法值兜底 60s、合法区间透传、调用链恒定传参，并**直接扫描两个随包 exe 确认内含 `--page-timeout-ms` 开关**（这是「无需重编译也能生效」的证据），同时断言 `twain_controller.hpp` 默认值与服务端同源。
  - `npm run verify:grading-published-exam`——重复执行全部迁移后 `grading + score_published=1` 的考试状态不变、仍被 `resolveScannerExam` 选为入库目标；并静态校验两套方言迁移版本号无重复、v57 在两侧均空置、强制结考语句已彻底移除。
  - `npm run verify:class-archive`（新增 `--mariadb` 变体并接入 CI 的 `mariadb-test` 作业）——归档旧班后把学生加入新班、`moveStudent`、以及重跑 v58 的路径都**必须保留归档班级的历史关联**；同时断言在读多班关联不被清空（加入第二个在读班两条都保留）、`moveStudent` 只移除原班、v58 重跑不删任何行、「当前班级」在归档班 id 更大且同刻时仍选中在读班（二次评审 ⑦⑨）。
  - `npm run verify:stage-vc-runtime`——用临时目录搭出 SDK 的两种真实布局，断言 x64/ia32 分别命中 `DLLs\x64` / `DLLs\x86`（而非旧拼法的 `DLLs\x86\x86`）、多版本取最新、缺转发桩的目录不采用。
  - `scripts/verify-ladder-students.ts`（随 #308 一并进入本分支）改为**双方言**：默认仍是临时 SQLite，`--mariadb` 走与归档套件相同的空库门禁；另加夹具自检（多班学生在库里必须真的落成 5 行关联），避免断言在空场景假绿。
  - `npm run verify:scanner-batch-results`——重复卷/重试撤回路径返修前 **500**、返修后回到 **409**（已做反向对照：把嵌套事务写回去即精确复现 500）。
- **MariaDB 实跑（2026-10-03 追加，更正上一条「本机无 MariaDB」的说法）**：本机装有 MariaDB 12.3.2。已用**独立临时实例**（专用 datadir、`127.0.0.1:13306`、一次性 `projectx_ci` / `projectx_class_archive_test` / `projectx_ladder_test` 三库，跑完销毁；只复用本机已安装的二进制，既有的 MariaDB 服务与其中数据未读取、未写入）把 MariaDB 侧一次补齐：
  - `npm run verify:mariadb` 九段全通过；`schema_migrations` 落库 43 行、`COUNT(*) = COUNT(DISTINCT version)`，50–58 区间实到 50/51/52/53/54/55/56/58——**v57 空置与「不撞号」在真实 MariaDB 上得到确认**。
  - `npm run verify:class-archive:mariadb` 全通过（针对二次评审**前**的「只清当前归属」行为；该行为已被 ⑦ 推翻，MariaDB 侧结论以本轮之后的 CI `mariadb-test` 作业为准）。
  - `npx tsx scripts/verify-ladder-students.ts --mariadb`（#308 评审 P1 新增的双方言变体）全通过。
  - 两条根因取证：在真 MariaDB 的已开启事务里再调 `transaction()` → `TypeError: this.executor.getConnection is not a function`（CR②，与 SQLite 侧的 `cannot start a transaction within a transaction` 各对应一条失败路径）；未设 `dateStrings` 时 `DATETIME` 返回 JS `Date`、`.slice(0,10)` 抛 `v.slice is not a function`，设 `dateStrings: true` 后返回 `'2026-10-03'` 字符串（#305 修复的机制在真库上成立）。
  - **版本差异不可忽略**：本机 12.3.2 比 CI 的 `mariadb:10.11` 新，优化器与部分 SQL 行为不同源，CI 仍是最终裁判。这次实跑排除的是「MariaDB 分支从未执行过」这一档风险，不替代 CI 作业。
- **仍未在本机覆盖**：扫描现场行为（ADF 慢速进纸、双面实际进纸顺序）需实机验收；`verify:student-score-fullscore-examtime` 只有 SQLite 变体，其 E1–E3 在 SQLite 下天然成立，真正的 `dateStrings` 验证目前靠上面的取证与线上抽查。


## v2.5.6 (2026-09-21) — 扫描端「检测失败即无法扫描」解封 + 图片去向常驻 + 服务器地址归一化

> 分支 `fix-scanner-ia32-runtime-diagnostics`（PR #282 续）。现场（ia32 安装包 + 远程上传模式）新反馈三条 P0：① TWAIN ERROR 报错但**实测 DLL 组件正常、设备在厂商软件里能扫**；② 扫描端→主站链路受阻；③ 依旧无法选择「本地阅卷 / 上传服务器」。三条均已在代码层定位到确定成因。

### 1. 检测失败不再阻止扫描（「扫描端阻止我扫」的直接原因）
- 根因：`ScannerPanel` 的「扫描设置」整卡（含图片去向档位与「开始扫描」按钮）被 `sources.length > 0` 门控，且 `detectSources()` 任何非 ok 都置 `error` 态——**扫描仪一旦检测失败，界面连扫描入口都不存在**，而设备本身可用。这与「DLL 正常、能扫码」的现场实测完全吻合。
- 修复：设置卡与「开始扫描」在 `ready / idle / error` 三态**始终渲染**；数据源字段在无枚举结果时退化为**可手工输入**（留空 = 交由桥接请求系统默认数据源 `MSG_GETDEFAULT`），并附「重新检测」；`startScan()` 不再因「未选到数据源」静默 return（服务端 `sourceName` 本就缺省为 `""`）。
- 移除「点击上方按钮检测扫描仪」独立提示块（与新设置卡内入口重复，易误导）。

### 2. 「图片去向」提升为工作台常驻首位
- 此前直扫档位藏在扫描面板的「扫描设置」里（见第 1 条，检测失败即消失），导入档位在「导入阅卷」卡内，两处入口深浅不一、老师找不到。
- 现固定在扫描工作台**左侧首位**新增「图片去向」卡（仅本地 / 本地判分+上传服务器），直扫与导入共用同一 `useScannerMode` 记忆与实时同步；未配置可用服务器时给出明确警示与**「去配置」**按钮（`ServerConfigDialog` 移出皮肤条件块，保证任何情况下都能打开）。
- 「导入阅卷」卡内的重复档位控件改为**只读回显**（同一栏相邻两个同名控件会让人分不清哪个生效）；扫描面板内保留同源镜像控件并统一标题为「图片去向」。

### 3. 服务器地址归一化与校验（「扫描端→主站链路受阻」的根因）
- 根因：服务器地址全程只做 `trim()` + 去尾斜杠，**从不补协议头**。教师按习惯填 `192.168.1.100:5174`（省略 `http://`）时，`fetch("192.168.1.100:5174/api/...")` 的 scheme 以数字开头不是合法 URL，浏览器直接抛 TypeError——**请求根本没发出去，服务端日志零痕迹**；而 `isRemoteServerConfigured()` 只判非空，界面仍显示"已配置"，于是上传永远失败且无从排查。
- 修复：新增 `normalizeServerUrl()` / `isValidServerUrl()` / `readServerUrl()` / `writeServerUrl()`，**四个读取点全部收敛**（`auth/api.ts` 的 `getApiBase`/`getRemoteScannerBase`、`remoteServerStatus.ts` 探活、`scannerUploadManager.ts` 任务快照 base）；配置对话框保存前校验并**回显实际生效地址**，输入缺协议头时实时提示"将按 http://… 使用"。
- `isRemoteServerConfigured()` 改为**要求归一化后是合法 http(s) 地址**，杜绝「填了但发不出去」被判为已配置而静默失败。
- `测试连接`/上传失败文案带上具体 base 与 HTTP 状态；「未启用远程扫描客户端 API」明确指向 `PROJECTX_ENABLE_SCANNER_CLIENT_API=1`。

### 4. 诊断可一键复制 · 错误文案校正
- 检测失败处新增**「复制诊断」**按钮（含时间戳、答题卡 ID、错误信息与全部技术细节；剪贴板不可用时回退隐藏 textarea），老师现场无法翻日志也可直接粘贴反馈。
- `describeBridgeFailure` 的 `0xC0000135` 文案**不再一口断定"缺少 VC++ 运行库"**：v2.5.5 起运行库已随包分发，现场实测 DLL 齐全却仍报此码，故改为并列可能原因（安装不完整 / 被安全软件隔离）并明确「该错误由 Windows 报告，不代表扫描仪或驱动有问题」。
- 文档：`readus/SCANNER-SETUP.md` 更新流程说明与 FAQ（检测失败不阻止扫描、图片去向位置、上传不通三步排查、0xC0000135 新解释），版本号统一为 v2.5.5+。

## v2.5.5 (2026-09-20) — 扫描端 ia32 运行库随包分发 + TWAIN 检测诊断

> 分支 `fix-scanner-ia32-runtime-diagnostics`（PR #282），基于 main（含 #276）。现场（ia32 安装包 + 远程上传模式）反馈「识别失败 / 结果没传到服务器 / 扫描不自动终止 / 检测提示笼统」，其中上传丢页已由 #276 修复，本版本处理其余三项并关闭一项审计发现。

### 1. ia32 包补齐 VC++ 运行库（识别失败根因）
- 根因：`answer-card-recognizer.exe` 与 `opencv_world4130.dll` 为 **/MD 动态 CRT**，而 `resources/native/win-ia32` 此前未随包携带运行库 → 未安装 VC++ 可再发行包的目标机上识别链整体启动失败（`0xC0000135` / `0xC0000142`），表现为「识别失败」（`scanner-bridge.exe` / `TWAINDSM.dll` 是 /MT 静态 CRT，故扫描能起、识别全灭）。
- 新增 `scripts/stage-vc-runtime.cjs`（`npm run native:runtime[:ia32]`）：从本机 VS 安装提取 `msvcp140*` / `vcruntime140*` / `concrt140`，以 **app-local** 方式落位到 `resources/native/<arch>/`，由 `extraResources` 整目录进包。目标机免装可再发行包、免管理员权限，MSI / 目录 / 便携三种形态行为一致；内容未变则跳过复制以避免无谓 diff。
- 全部 `electron:pack / dist / msi` 脚本接入（两架构统一 `native:runtime`）。不改编译配置，无需重编译识别器。

### 2. TWAIN 检测诊断（可定位）
- `scanner-bridge list` 改为结构化输出：`code / message / hint / arch / dsm_loaded / dsm_path / dsm_search / open_dsm_rc / condition_code / window_created`，可区分 **DSM 加载失败 / OPENDSM 失败 / 窗口创建失败 / 无数据源** 四类根因（此前一律「未检测到扫描仪」）。判定顺序复用 OPENDSM 后的枚举结果，避免二次 OPENDSM 触发 SEQERROR。
- `listSources()` 捕获桥接启动失败（`BRIDGE_MISSING` / `BRIDGE_EXIT_NONZERO`）与输出不可解析（`BRIDGE_NO_OUTPUT`），并对旧版 exe 由 stderr 关键字与退出码反推根因；`describeBridgeFailure` 补充 `0xC000007B`（位数不匹配）、`0xC0000142`（DLL 初始化失败），`0xC0000135` 文案改为指向包内运行库文件。
- 前端检测失败展示根因提示 + 可折叠技术细节，便于远程截图反馈。

### 3. 扫描中止与等纸超时
- `setCapability` 接受 `TWRC_CHECKSTATUS`：该值是驱动正常协商结果，旧代码按失败处理 → `setPaperSize` 返回 false → 中止整次扫描（「换台扫描仪就扫不动」的高频根因）。
- `pageTimeoutMs` 端到端打通：前端「扫描设置」→ `POST /scan` → `normalizePageTimeoutMs`（2s–120s，非法值回退 native 默认 15s）→ `scanConfig` → `scanner-bridge --page-timeout-ms`。

### 4. 安全：主观题分值注入（审计编号 03）
- `gradeSubjectiveRecognition` 在题号不在当前答题卡上时不再回退 `recognition.maxScore`（远程上传路径的 `subjectiveQuestions` 由客户端提供且仅做形状校验，回退即等于允许伪造 `questionId` 注入任意主观题成绩并写入 `question_scores`），改为 `score: 0 / maxScore: 0 / status: missing_score_grid / needsReview: true`，交教师订正。

### 打包说明
- `resources/native/win-ia32`、`win-x64` 下的 CRT 运行库 DLL 属**随包资产，必须入库**。
- ia32 打包若遇 Electron 下载超时，可设 `ELECTRON_MIRROR` / `ELECTRON_BUILDER_BINARIES_MIRROR` 镜像变量，或以 `-c.electronDist=<本地 ia32 electron 目录>` 直接复用已解压的 Electron。
- 文档：`readus/SCANNER-SETUP.md` 更新 FAQ（运行库随包 / 检测诊断 / 等纸超时）与打包备忘。

## v2.5.1 (2026-08-25) — 扫描端图片上传修复与进度可视化

> 分支 `feat/scanner-upload-progress`。此前扫描端连接服务器后传图链路形同虚设：直扫自动上传被组件卸载竞态取消（扫描完成即卸载面板，清理逻辑取消了刚排定的上传定时器）、导入阅卷完全没有上传能力、上传过程无任何可见反馈。本版本根治竞态并补齐全套上传可视化与弱网韧性。

### 上传管理器重构（v2.5.1）
- 新增 `client/lib/scannerUploadManager.ts` 纯 TS 单例：上传生命周期完全脱离 React 组件树，根治「面板卸载取消上传」竞态；封装既有服务端三步协议（建会话→逐页 multipart→complete），直扫与导入共用同一实现。
- 直扫路径：SSE done 后交由管理器上传；删除 ScannerPanel 内联 uploadToRemote/定时器/上传状态条；工作台扫完不再立即卸载面板（done 成绩表视图顺带恢复可见）。
- 终态权威取页（审查修复）：SSE 订阅晚到/中途断线重连时服务端只补发 done、不回放 page_done，本地上传前改为以 `GET /api/scanner/scan/:sessionId` 的权威记录重建页列表（权威源不可用才回退本地已知页）；page_done 同步推进本地 ref 消除空窗——杜绝"静默不上传/只传部分页"。
- 导入阅卷新增「上传服务器」档位（与直扫共享 `projectx_scanner_mode` 记忆）：本地判分照旧出成绩，图片同时后台上传，两线互不阻塞。

### 弱网韧性（v2.5.1）
- 单页失败自动重试 2 次（退避 1s/3s，同 token 服务端幂等覆盖）；单页超时 120s。
- 断线暂停/恢复：结合 health 探活与 online 事件，断线置 paused 提示，网络恢复自动续传；存在失败页时不发 complete，服务端会话保持可续传态。
- 彻底失败保留任务并列出失败页码，支持手动「重试失败页」（已成功页不重传）。

### 进度与服务状态可视化（v2.5.1）
- 新增全局右上角下弹上传进度卡（挂 ScannerApp 根部，仅扫描端构建包含）：排队/进度条 x/y 页/已断线/失败明细/完成 3 秒自动收起。
- 新增 `remoteServerStatus.ts` 周期探活远端 `/api/app/health`（正常 20s、异常加速 5s），区分 未配置/在线/离线/扫描API未启用 四态；工作台顶栏常驻状态指示器，探活结果反哺上传暂停判定。

### 其他
- 服务端零改动（协议、token 幂等、鉴权均沿用既有实现）；Web 教师端构建不受影响。
- 设计文档：`docs/superpowers/specs/2026-08-25-scanner-upload-manager-design.md`。

## v2.5.0 (2026-08-25) — 扫描端可随时换肤（登录页 + 工作台双入口）

> 此前扫描端仅在首次进入时强制选肤，一次性标志写入后无任何更改入口，官方指引指向教师端网页设置页（机房场景不可达）。本版本补齐扫描端自身的换肤能力。

### 扫描端换肤入口（v2.5.0）
- **登录页右上角、答题卡选择页与扫描工作台顶栏右侧**共 3 处调色盘按钮，全部由 ScannerApp 受控下发皮肤状态：切换即时生效，自动落盘并 fire-and-forget 同步到账号偏好（`PATCH /api/users/me/settings`，后端照常记录 theme_change_events 审计）。
- **登录瞬态回写护栏**（`lib/skinPatchGuard.ts`）：修复登录前切换皮肤会把账号偏好误写成切换前本机旧皮肤的缺陷——认证完成的那轮 effect 里同步与回写闭包共用陈旧 skin，现改为登录瞬态按「显式选择 ?? 账号偏好」判定，仅显式选择异于账号时恰好回写一次；冷启动恢复会话/重登/换账号同样受保护。回归测试 `npm run verify:scanner-skin-patch`（6 场景 13 断言）。
- 首次选肤引导层文案同步更新：不再指向教师端网页，改为本端入口说明。
- 数据面零改动：皮肤注册表、CSS 令牌、同步语义（会话显式选择优先/登出清除标记/换设备恢复账号偏好）均沿用既有实现。
- 文档：`readus/SKIN-THEME.md` 更新文件职责表与 FAQ（推翻"扫描端不提供切换按钮"的旧决策）。
- CI：Build job 在 web 构建外纳入 `build:scanner:full` 扫描端构建门禁。

## v2.4.1 (2026-08-22) — 扫描端（Electron ia32）打包与使用体验修复

> 分支 `feature/scanner-2.4.1`，基于 main（含 #247 安全更新、#249）整合后开发。

### 1. ia32 打包链路修复（sharp 原生模块）
- 新增自愈脚本 `scripts/ensure-sharp-platform-binaries.cjs`：按已安装的 sharp 版本精确拉取 `@img/sharp-win32-ia32` 到 `node_modules/@img/`（幂等；普通 `npm install` 若将其清除会自动补回），并接入全部 ia32 打包脚本（新 npm script `native:sharp:ia32`）。此前打包产物只含 x64 二进制，扫描端一启动即报「Could not load the 'sharp' module using the win32-ia32 runtime」。
- 打包机建议设置镜像环境变量避免 GitHub 直连超时：`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`、`ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/`。

### 2. 运行时路径修复（快捷方式启动 EPERM）
- 根因：MSI 快捷方式启动时进程 CWD 是 `C:\Windows\System32`，而原卷上传临时目录（multer dest）与入库相对路径基准均按 `process.cwd()` 解析 → `EPERM ... System32\data\answer-card\papers\_tmp` 启动失败。
- 修复：multer 上传目录改用 `storage.papersDir/_tmp`、相对路径基准改用 `storage.dataDir`（两者均遵循 `ANSWER_CARD_DATA_DIR`，dev 行为不变）；Electron 主进程启动时把 CWD 切到 userData（`%APPDATA%\answer-card-designer`），兜底其余遗留的 cwd 相对路径查找。

### 3. 首次进入强制选肤（对齐 web 端）
- 此前皮肤引导层只挂在 web 端登录页，扫描端从未出现。现复用 `SkinOnboarding`（明澈/纸锋大预览二选一、必须选择才能进入登录），复用同一一次性标志 `projectx-skin-onboarded`。
- 补齐与 web 一致的同步语义：会话内显式选择优先于账号偏好；登录后自动 PATCH 同步到账号 `theme_skin`，换设备/重装不再被默认皮肤打回。文案按扫描端场景调整（组件新增可选 props，web 端零改动）。

### 4. 管理员初始密码固定为 admin123（首次登录仍强制改密）
- 初始密码由「随机一次性密码」改为固定值 `admin123`，降低学校现场部署门槛，同时保留防呆：
  - 全新库以 admin/admin123 初始化，**首次登录强制修改密码**；
  - 停留在待改密引导态的存量库下次启动自动重置为 admin123（旧会话全部吊销，改密标记保留）；
  - 已自行修改过密码的在用库完全不受影响。
- bootstrap-admin.txt 仍会生成（内容即 admin123），备份还原与演示数据脚本等下游流程零改动。同步更新 `verify-security-critical` / `bugfix-summary-verification` 断言与 AGENTS.md / README / SERVER-README 文档事实。
- 桥接失败错误码人性化映射（VC++ 缺失/TWAIN 驱动崩溃）与指南补充密钥文件位置亦在本版本一并落地。

## v2.2.10 (2026-08-22) — 合并前审核修复：天梯公布门与软删除收口 + 版本徽章

> 合并前自审发现的两处 P1（均属本 PR 引入面：PR #256 公布 enforcement 的消费端缺口、#246 软删除可见性在天梯的残留）与一处 P3。

**1. [P1] 天梯端点接入成绩公布门（PR #256 v41 消费端补齐）**
- 此前三个天梯端点均不检查 `score_published`：学生可在教师公布前经「我的成绩 → 天梯 → 跨考累计」（周包聚合）看到本人分数与年级前十，单场/大考组路径也可直接调 API 取分——绕过「批改完成后默认不公布，学生端硬过滤」的核心承诺。
- 修复：`ladder.ts` 新增 `checkLadderPublished`（教师/管理员豁免，与天梯开关的管理员预览语义一致）；单场天梯在 `requireExamAccess` 后校验、组天梯对全部成员校验（任一未公布 403）；跨考天梯经 `getCrossExamTotal` 新增 `onlyPublished` 选项在考试集合解析后统一过滤（新增 `filterPublishedExamIds` 助手，保持原顺序）。
**2. [P1] 组天梯与跨考聚合的软删除收口**
- 组天梯成员查询未过滤软删除成员（round-2 已修 `canReadGroup` 的同类残留）：教师侧经 `validateExamIdsAccess` 对含软删除成员的组整体 403；学生侧（可见集合为 null）聚合含已删考试成绩。修复：成员查询补 `GROUP_MEMBER_NOT_SOFT_DELETED_SQL`。
- `getCrossExamTotalExams` 补 `EXAM_NOT_SOFT_DELETED_SQL`（selected 模式可经构造 examIds 触达软删除考试，此处统一收口）。
**3. [P3]** README 版本徽章 2.2.1 → 2.4.0（与 package.json 对齐，仓库惯例）。

**验证**：typecheck 0 错误；`verify:auth` 122/122（新增第 11 节 7 项：公布过滤助手、学生/教师跨考聚合三态、天梯门教师/管理员豁免与学生 403/放行）；security-critical 62、weekly-audit 57、weekly-demo、reliability-filter 21、p1-security 11、demo-safety 23、score-grid 全绿。

## v2.2.9 (2026-08-22) — PR #246 第三轮评审闭环（跨考试查看门 / 恢复解绑策略）

**1. [P1] 跨考试分析端点接入查看权限矩阵**
- 新增 `filterExamIdsByViewPermission`（`middleware.ts`）：批量返回教师按矩阵拥有指定查看标志的考试子集，语义与单场门 `hasViewPermission` 一致（allow-based：admin / 年级主任 / 未配置矩阵全保留；否则仅保留存在 flag=1 且维度匹配授权行的考试）；批量实现（授权行 + 考试维度各查一次）。
- 接入四个跨考试端点（此前仅消费 `can_view_scores` 可见范围或完全不过滤）：
  - `GET /trends`：趋势结果按 `can_view_charts` 收敛；
  - `GET /students/:studentId/trend`：教师读取学生成长曲线按 `can_view_students` 收敛（学生本人不受限）；
  - `POST /subject-deviation`（偏科名单，含姓名/考号/各科分数）：所选考试按 `can_view_students` 整体校验，任一被关即 403（与 `validateExamIdsAccess` 的「任一不可访问即 403」口径一致）；
  - `GET /subject-quality`：补齐教师可见考试范围过滤（此前任何教师可拉全校数据）+ 软删除排除（仓储 `getSubjectQuality` 新增 `examIds` 范围参数与 `EXAM_NOT_SOFT_DELETED_SQL`）+ 结果按 `can_view_charts` 收敛。
**2. [P2] 恢复操作解除保留策略绑定，恢复真正持久**
- `restoreSoftDeletedExam` 此前只重置 `exam_archives.is_deleted`，考试的 `retention_policy_id` 与旧结考时间不变——下一轮清理（含服务启动时的立即执行）会按原策略再次软删除同一场考试。现恢复时同步 `UPDATE exams SET retention_policy_id = NULL`（假设③：未关联策略 = 不归档不删除），恢复即人工豁免；审计与幂等语义不变。

**验证**
- `typecheck` 0 错误；`verify:auth` 115/115（新增第 10 节 12 项：批量过滤三态（管理员/班级禁行/全维度授权/学生门班级维度）、质量趋势范围+软删除过滤、**恢复→解绑→重跑 runCleanup 不再软删除**的端到端断言）。
- 回归：`verify:security-critical` 62/62、`weekly-audit-smoke` 57/57、`verify:weekly-demo`、`verify:reliability-filter` 21/21、`verify:p1-security` 11/11、`verify:demo-safety` 23/23、`verify:score-grid` 全绿；`git diff --check` 干净。

## v2.2.9 (2026-08-22) — 答题卡设计器修复（六项）+ 演示数据对齐新规范（并行分支条目，合并时纳入）
> 该条目由并行分支「答题卡设计器修复」撰写（830c6a7 / 1a99d5f），合并进本 PR 时与上方 #246 条目并存。

**答题卡设计器修复（830c6a7，P0/P1 缺陷族）**
**1. 「适合页面」无限放大（P0）** — `CardPreview` 的 ResizeObserver 观察高度随内容增长的包装层，与 fit-page 的 SVG 高度形成反馈环（每圈 +32px）。改为测量自身内部滚动区并删除 DesignPage 中间包装层；fit-page 宽度同时受宽高约束封顶。GUI 实测切换后 412×582 采样稳定。
**2. 三栏布局重构** — 用 react-resizable-panels（v4：Group/Panel/Separator）重构：右栏默认 380px 可拖拽（300–560），左栏可折叠成 32px 细条（头部按钮 + 拖拽均可触发），布局记忆到 localStorage。
**3. 填空题图片插入回归（#221 重构回归）** — 插图控件被 `!isFillBlankBlock` 条件误包导致填空题永不渲染；已拆出条件，填空题每题都有「插入图片 + 尺寸编辑 + 删除」；修复预览 404（href 缺 `/api` 前缀），恢复丢失的「文字注释」输入与预览渲染。
**4. 得分填涂格开关** — 解答题开关常显，开启自动切到「带分数填涂区」样式；填空题得分格为块级，仅首题显示开关并加「计分题」徽章，非计分题显示说明而非无效开关，配合块级「满分」输入生效。
**5. 作文格仿高考样式** — 新建 `src/shared/essayGrid.ts` 作为几何唯一事实源（排版引擎 layout.ts / SVG 预览 DesignEditors / PDF 导出 pdf.ts 三端行数行缝一致）；预览补齐粗边框、行间虚线、每 100 字刻度（含跨页续号）、题号右对齐；新建作文块默认朱红格线（`ESSAY_DEFAULT_LINE_COLOR=#c00000`，旧卡保留原色），面板新增「格线颜色」。实测 600 格红格 + 刻度 100–500 + 24 条行缝全部渲染。
**6. 客观题「选项竖排」新模式** — 新增第三种排列（A/B/C/D 在题号下方纵向堆叠），行高模型按 span 预留、识别坐标自动跟随；`ObjectiveOptionLayout` 增加 `vertical-options`，服务端 `CardRepository.normalizeOptionLayout` 白名单同步（此前会把 `vertical-options` 静默存成 `horizontal`，实测持久化成功）。同时修复检查器滚动容器 Panel 子项缺 `shrink-0` 导致排版警告面板叠在溢出编辑器控件上的问题。

**演示数据对齐新规范**
- 演示-语文卡（88000001）新增「作文（演示）」块：60 分/目标 600 字/朱红格线 `#c00000`/每 100 字刻度/粗边框，与设计器新建作文块默认配置一致（`demo/essayDemo.ts` 种子）。
- 演示-数学卡（88000002）客观题块 `option_layout='vertical-options'`，验证选项竖排与白名单持久化（其余演示卡保持 `horizontal` 对照）。
- `verify.ts` 新增 5 项校验点（作文块存在/朱红格线/刻度+边框/600 字、数学卡选项竖排）；`manifest.json` 新增 essayCard / objectiveLayoutDemo 用例；`testdata/demo-exams/README.md` 与 `演示数据.md` 同步。

**验证**
- `typecheck` 0 错误；演示数据导入 + `verify.ts` 全绿（含新增设计器校验点）；`projectx-demo.zip` 备份包按新规范重建。


## v2.2.8 (2026-08-22) — PR #246 第二轮评审闭环（4 项：编辑撤销 / 查看门全覆盖 / 软删除组访问 / 恢复通道）

**1. [P1] 编辑权限范围现按记录 ID 原地更新（撤销旧授权）**
- 此前前端保存不携带 `editingId`，后端按新维度 upsert——管理员修改教师/年级/科目/班级/题块后旧记录保留、另增一条，造成权限残留。
- `PUT /api/admin/permissions` 支持可选 `id`：携带时按记录 ID 原地更新全部维度与 5 个标志（`updateTeacherPermissionById`）；编辑撞现有维度组合返回 409（含显式预检查——SQLite/MariaDB 的 UNIQUE 均视 NULL 为互异，纯 NULL 维度的逻辑重复不触发数据库约束，须应用层拦截；DB 约束捕获保留作并发兜底）；记录不存在返回 404。前端 `PermissionManager` 保存时携带 `editingId`。
**2. [P1] 查看开关补齐剩余消费端**
- 单考试：`/exams/:examId/metrics`（难度/区分度）补 `requireViewCharts`；知识点总体 `GET /knowledge-points/:examId` 补图表门；知识点单学生下钻补 `requireViewStudents`。
- 大考组（新增 `hasGroupViewPermission` + `makeGroupViewPermissionGate`，语义与 canReadGroup「全部成员可见」模型一致：组内全部非软删除成员考试的维度均被 flag=1 授权行覆盖才放行）：overview / metrics / question-analysis / distribution / class-comparison / ai-analysis → 图表门；rankings（名单）→ 学生门；export（成绩导出）→ 成绩门。管理员/年级主任放行，未配置矩阵兼容放行。
**3. [P1] 软删除成员不再锁死整个大考组**
- `canReadGroup` 此前读取全部成员（含软删除）并要求 `every(...)` 可见——清理任务只标记 `exam_archives.is_deleted` 不删组成员关系，组内任一成员被软删除后整组对普通教师 403，统计端新加的排除逻辑根本执行不到。现与统计口径一致地过滤软删除成员（`GROUP_MEMBER_NOT_SOFT_DELETED_SQL`）。
**4. [P2] 软删除恢复通道落地**
- `cleanup.ts` 新增 `listSoftDeletedExams()` / `restoreSoftDeletedExam()`（is_deleted 重置 0 + `entity_lifecycle_events('exam',…,'restore')` 审计，幂等）。
- 控制台新增 `GET /api/admin/console/soft-deleted-exams` 与 `POST /api/admin/console/exams/:examId/restore`（均 SYSTEM_MANAGE）；`AdminConsolePage` 新增「已清理考试（可恢复）」区，行内恢复按钮 + 成功提示。
- 顺带修复 `middleware.ts` 一处行尾空格（评审 `git diff --check` 发现）。

**验证**
- `typecheck` 0 错误；`verify:auth` 103/103（新增第 9 节 15 项：upsert/按 ID 编辑维度迁移/409 冲突/组级图表门三态/软删除成员组放行与越权组拒绝/恢复列表-幂等-审计-可见性回归）。
- 回归：`verify:security-critical` 62/62、`weekly-audit-smoke` 57/57、`verify:weekly-demo`、`verify:reliability-filter` 21/21、`verify:p1-security` 11/11、`verify:demo-safety` 23/23 全绿；`git diff --check` 干净。
- 调试注记：`entity_lifecycle_events.entity_id` 为 TEXT 存储，消费方查询需以字符串绑定（数字绑定在 SQLite 不命中）。

## v2.2.7 (2026-08-22) — 合并 PR #256「成绩公布与撤回管理」（特性全量保留）

> 将 `origin/成绩公布更新`（PR #256，包版本 v2.4.0）合入本分支，与既有 #246 权限矩阵/软删除体系融合。PR #256 特性零删减；main 已全量包含（此前合并）；`纸锋` 分支尖端与 main 文件树一致，无增量内容。

**PR #256 特性（全部保留）**
- 成绩公布流程：批改完成后默认不公布；`POST /api/exams/:examId/publish`（单场）/ `POST /api/exams/publish-batch`（批量，含可见性范围校验）/ `POST /api/exams/:examId/unpublish`（撤回，带原因 ≤500 字，状态 `1→2`；重新公布 `2→1`），全部 `GRADE_WRITE` 门控 + 考试可见范围校验。
- 学生端硬过滤：`getStudentScores` / `getStudentTrendData` 增加 `score_published=1`；`/me/exams/:examId` 与学生单场 AI 分析接口公布前置校验（404/403）。教师端查分不受限。
- 审计：`exam_publish_events` 表记录每次公布/撤回的执行人、时间与原因；考试管理页三态徽章（已公布/已撤回/未公布）+ 公布/撤回/重新公布按钮（桌面与移动卡片对齐）；演示数据种子显式 `score_published=1`。

**迁移编号台账（二次撞号处理）**
- PR #256 基于旧 main（迁移止于 v38）新增 **v41**（`exams.score_published` + 存量 closed 回填为已公布）/ **v42**（`exam_publish_events`）；与本分支上一轮重编号的 v41–v43 再次撞号。
- 处理：**PR #256 保留 v41/v42 原号**（其分支已推送、库血统已存在）；本分支三个迁移最终编号 **v43**（track_type 回补）/ **v44**（控制台地基）/ **v45**（权限五维唯一约束）；MariaDB 侧对齐为 v41/v42 + v43/v44。v39/v40 维持作废。编号台账已写入 `migrations.ts` / `mysql.ts` 注释，作废编号请勿复用。
- 四血统临时库端到端冒烟（全新 / main 血统真实库 / 本分支旧编号血统 / PR #256 血统）全部通过：任何存量库升级都不会因版本号已记录而漏掉另一侧内容。

**语义融合点**
- 学生成绩/成长曲线同时满足「未软删除 且 已公布」双条件（`ScoreRepository` 两处 WHERE 均保留两侧过滤）。
- `/me/exams/:examId`：软删除 404 → 无成绩 404 → 未公布 404 三门共存。
- 公布/撤回经 `requireExamAccess` 与 `getVisibleExamIds`——与本分支改造后的可见性体系（矩阵过滤 + 软删除剔除）天然协同，教师无法公布软删除或越权考试。
- `verify-auth` 同时保留两侧适配：PR #256 的考试种子 `score_published=1` + 本分支第 8 节 18 项 #246 断言。

**验证**：typecheck 0 错误（包版本 2.4.0）；verify:auth 88/88、security-critical 62/62、weekly-audit 57/57、weekly-demo 全过、reliability-filter 21/21、p1-security 11/11、demo-safety 23/23、score-grid 全过。

## v2.2.6 (2026-08-22) — PR #246 评审 P1 四项闭环（权限矩阵 / 控制台可达 / 题块授权 / 软删除可见性）

> 针对 PR #246 评审提出的 4 项 P1「功能未闭环」缺陷收尾。其中控制台可达性与题块授权回退两项已在 5db2a2d 修复，本次复核确认并补齐剩余缺口，全部登记永久回归（`verify:auth` 新增第 8 节 18 项断言）。

**1. 权限矩阵查看标志运行时消费（补缺口：普通教师）**
- `getVisibleExamIds`（`middleware.ts`）：普通教师（无 `teacher_role`）此前在函数入口即提前返回 `null`（全可见），使「无 teacher_role 分支的矩阵限制」成为死代码——管理员对该类教师关闭「查看成绩」完全不生效。现删除该提前返回，普通教师同样消费 `can_view_scores=0` 禁止行（可见集合 = 全部考试 − 矩阵禁止，quiz 晨测仍豁免）；无任何矩阵记录 → 仍全可见（旧部署兼容）。班主任/学科教师提前返回问题、`can_view_charts`/`can_view_students` 查看门（`makeViewPermissionGate` → analysis 路由 16 处接线）已由 5db2a2d 落地，本次复核确认。
**2. `/admin-console` 可达性（已由 5db2a2d 修复，复核确认）**：两教师端变体 `allowedModes` 已含 `admin-console`，路由守卫先过变体白名单再过 `canManageGlobal`（SYSTEM_MANAGE），侧栏入口与直达路由均可达。
**3. 题块正向授权不被兼容回退绕过（已由 5db2a2d 修复，复核确认）**：`canGradeBlock` 对已配置矩阵的教师不再享受「题块无分配记录 → 放行」回退（学科/年级/班级不匹配或 `can_grade=0` 一律拒绝）；仅「完全未配置矩阵」的旧部署教师保留回退，避免未分配部署锁死。
**4. `auto_delete` 软删除可见性（补缺口：周审计与大考组链路）**：此前已覆盖考试列表（`listExams`/`listExamsForSelection`）、访问中间件（非管理员 404）、学生成绩/趋势、仪表盘、单科趋势。本次补齐：
- `WeeklyAuditService`：软删除的晨测不再计入周报发布门槛（未出分不再阻塞发布）、不再被自动收进周报组。
- `AnalysisRepository.getGroupMemberTrackMap`（大考组全部统计的成员唯一入口）：软删除成员考试不参与组指标/逐题/分布/班级对比；`exam-groups-analysis.ts` 四处成员查询、`exam-groups.ts` 列表成员数/出分数与详情成员列表、跨场对比组 `hydrateExamGroup`、赋分可用性探测同步过滤。组内残留软删除成员行（先建组后删除的场景）在读取口径统一剔除。
- 新增 `GROUP_MEMBER_NOT_SOFT_DELETED_SQL` 常量（`exam_group_members` 别名 `egm` 场景），与既有 `EXAM_NOT_SOFT_DELETED_SQL` 并列。

**验证**
- `npm run typecheck` 零错误；`verify:auth` 88/88（新增 #246 第 8 节 18 项：普通教师矩阵收敛 / quiz 豁免 / 图表与学生门 / 学科不匹配与 can_grade=0 拒绝 / 兼容回退保留 / 显式分配放行 / 软删除 404 与管理员恢复通道 / 周审计门槛与收录 / 大考组统计剔除）。
- 回归：`verify:security-critical` 62/62、`weekly-audit-smoke` 57/57、`verify:weekly-demo`、`verify:reliability-filter` 21/21、`verify:p1-security` 11/11、`verify:demo-safety` 23/23 全绿。
## v2.2.4 (2026-08-21) — 背景图层级修复与 main 主干整合

### 背景图层级修复（核心变更，分支 fix/background-image-layer）
- 修复自定义背景图覆盖在按钮/卡片之上、破坏 UI 可读性的问题。根因为背景图浮层 `body.has-bg-image::after` 使用 `z-index: var(--z-lightbox)`（600，弹层级别），被绘制在所有内容之上；原作者在 `AppShell` 与页面根容器铺不透明 `bg-background`，导致背景图只能置于最顶层才可见，形成「看得见但压按钮」的矛盾。
- 修复（仅改 CSS 唯一事实源 `src/apps/answer-card/client/theme/backdrop.css`）：
  1. 浮层 `z-index` 由 `600` 降为 `-1`，落到内容之下、viewport canvas 之上，成为真正最底层。
  2. 激活时新增 `body.has-bg-image { --color-background: transparent }`：所有消费 `bg-background` 的画布层（AppShell + 各页面根）随之透明、背景图透出；卡片/按钮使用 `bg-card`/`bg-primary` 等独立令牌，不受影响，依旧不透明、叠在背景图上且清晰可读。
  3. 未设置背景图时令牌仍是 canvas 色，外观零回归。
- 同步更新 `readus/UI-ARCHITECTURE.md`：说明层级决策，并补记早期四次「置于底层」失败的历史背景（当时内容面板硬编码 `background:#fff` 填满视口，v2.x 底色令牌化后该路径才成立）。

### 整合 origin/main 最新
- 本分支自 `codex/latest-score-release` 合并 `origin/main`，吸收其后继功能：周审计发布回补与考试日历视图（#245）、每周考试审计（#245 前序）、知识点分析与标注面板、大考分析路由/服务拆分与 N+1 收敛（#240/#241）、MariaDB 一键测试数据（#243）、首页「最新出分」按角色展示（#238）、学生跨班级/年级迁移（#237）、宣传网站入口（#233/#234）等。
- 合并产生 4 处服务端冲突，均取 `origin/main` 方言无关/超集版本（经 diff 核实无独有功能丢失）：
  - `migrations.ts` / `mysql.ts`：在 v35 基础上新增 v36 复习轮归零 / v37 逐题分析复合索引 / v38 AI 学情分析异步任务表；`mysql.ts` 另含 `SqliteAdapter.logTiming` 慢查询日志、`review_round` 默认值 1→0。
  - `DashboardService.ts`：main 已含「最新出分」块，且三处查询统一应用 `subjectFilter` 角色过滤。
  - `DemoDataService.ts`：改为 `buildInsertIgnore` + `db.run` 方言无关实现，并将 `seedFillBlankDemo` / `reviewDemo` / PNG 占位图生成抽到 `src/server/services/demo/` 子模块（合并自动带入，均为方言无关）。
- 验证：`npm run typecheck` 与 `npx vite build --mode web` 均通过。

### 本次合入「管理员控制台与教师权限细粒度」分支的冲突处理（2026-08-22）
- `package.json`：双方新增 npm scripts 取并集（`migrate:mariadb*` 三条 + `verify:weekly-demo` / `verify:reliability-filter`）。
- `llm-client.ts` / `paper-routes.ts`：import 冲突取并集——main 侧 `getLlmEnv`（llmclient/.env 密钥同源读取）与 `decryptField`（ai_providers.api_key 加密存储透传前解密），本分支侧 `fetchLlmClient` / `recordAiRun` / `finalizeAiRun`（AI 调用双层埋点）；正文两侧逻辑本就共存。
- `migrations.ts` / `mysql.ts`：**v39 编号两侧撞车**（main：knowledge_points.track_type 回补；本分支：控制台观测地基 + v40 权限五维唯一约束）。任一侧已初始化的库都会因 `schema_migrations` 已记录该版本号而整体跳过另一侧内容（main 血统库将缺控制台四表，随后权限重建引用缺失列导致启动失败）。处理：v39/v40 作废不再复用，统一顺延为 v41（track_type 回补）/ v42（控制台地基）/ v43（权限唯一约束），SQLite 与 MariaDB 双侧编号对齐；三个迁移对全部库血统幂等（重复列/表/键自动跳过）。

## v2.2.5 (2026-08-20) — PR #246 检修修复（保留策略消费端 + 明暗账号级回写）

> 针对 PR #246 评审提出的两项「功能未闭环」问题落地修复：数据保留策略此前仅写库不消费（定时清理只认环境变量），明暗方案此前只有读取链路没有回写链路。本次为纯补链路修复，不改变既有业务行为与数据格式。

**修复 1：数据保留策略消费端（`src/server/db/cleanup.ts`）**
- `runCleanup` 事务内新增「步骤 5」：每轮定时清理直接读取 `data_retention_policies`，仅处理 `status='closed'` 且 `retention_policy_id` 非空的考试，按 `COALESCE(closed_at, end_time)` 与策略 `retain_days` 判定到期。
- `auto_archive=1` → 幂等写入 `exam_archives`（`INSERT … WHERE NOT EXISTS`，`scan_count` 取自 `scan_batches`）；`auto_delete=1` → 归档记录标记 `is_deleted=1`。
- `CleanupResult` 新增 `archivedCount` / `markedDeletedCount`（向后兼容）；本轮跳过计数（永久保留 / 保留期内 / 无策略）写入汇总日志。
- 顺带修正步骤 4 注释「超过90天」与实现不符的历史小问题。
- **三条语义假设（经产品确认，均已在代码注释与运行日志标注）**：
  - ① `retain_days=0` = 永久保留，跳过归档/删除；
  - ② `auto_delete=1` = 软删除（仅标记 `is_deleted=1`，不物理销毁数据，可恢复）；
  - ③ 未关联策略的考试维持默认行为（不归档不删除，仅按 `PROJECTX_SCAN_RETENTION_DAYS` 清理扫描原图）。

**修复 2：明暗方案账号级回写链路（`src/apps/answer-card/client/App.tsx`）**
- 新增 `serverColorScheme` 状态（`GET /api/users/me/settings` 时缓存服务端值）。
- 新增写回 effect：`theme` 变更且已登录 → `PATCH /api/users/me/settings` body `{ colorScheme: theme }`（与皮肤同步对称、fire-and-forget；与读取值一致时跳过，成功后更新本地缓存防重复）。
- 语义：设备级优先 + 账号回写——本机切换后账号 `users.color_scheme` 随之更新，跨设备可恢复；`theme_change_events` 审计表与控制台「明暗分布」统计恢复真实。
- 服务端（`validation.ts` / `PATCH` 处理 / 审计写入）原已就绪，本次仅补齐客户端缺口；顺带更新 `App.tsx` 中「明暗为设备级偏好」的过时注释。

**验证**
- 保留策略集成验证（临时 SQLite 库，10/10 断言）：超期归档 / 保留期内跳过 / 永久保留跳过 / 未结考跳过 / 无策略跳过 / 幂等 / 软删除 / 不重复标记 / 其余考试零影响。
- `npx tsc --noEmit` 零错误；`verify:auth` 70/70、`verify:core-logic` 55 PASS、`verify:security-critical` 61/61 全绿。

## v2.2.4 (2026-08-19) — 答题卡设计器实机修复 + 管理员控制台与教师权限细粒度

> 基于 v2.2.3：实机调试 7 项缺陷修复 + PR #242 评审补丁 + 演示数据链路双后端化 + 管理员控制台可观测性与教师权限细粒度等功能更新。
> **含数据库 Schema 变更**：`users` / `teacher_permissions` 加列，新增 `theme_change_events` / `ai_analysis_runs` / `ai_provider_calls` / `entity_lifecycle_events` 四表。SQLite 由迁移 v37 自动执行；已初始化的 MariaDB/MySQL 生产库经服务启动时的运行期迁移自动补齐（零停机）。

**修复（实机调试 7 项）**
- **P0 保存答题卡报错**（`Bind parameters must not contain undefined`）：`CardRepository.ts` 主观题 INSERT 的 `blanks` 相关四列 `?? null`、四处 JSON 列 `undefined→null`——任何含主观题块（填空/解答/作文）的卡保存必崩，且直接拖垮 PDF。
- **P0 PDF 导出完全无法使用**：主因系保存阻断（`flushPendingCardSave` 抛错提前 return），随保存修复打通；附带 `pdf.ts` 得分格绘制显式受 `scoreGrid.enabled` 控制（V1/V2 均生效）。
- **P1 作文格编辑器功能列表混乱**：`DesignEditors.tsx` 对 `blockKind === "essay"` 跳过通用逐题编辑器，仅保留作文专属控件；补全「显示粗边框（showFrame）」「显示字数刻度（showWordScale）」开关。
- **P1 填空题缺少得分栏显隐开关**：填空题分支新增「显示得分填涂格」「显示"得分"标签」开关，与解答题语义一致。
- **P2 右栏「选中块设置」与「基本信息」视觉混淆**：`DesignPage.tsx` 检查器改为标签页（基本信息 / 选中块设置），选中题块自动切换。
- **P2 填空题右侧批注与答题横线齐平**：`DesignEditors.tsx` SVG 左空号标签与右批注上移 1.8mm，与 PDF 端 -2.35mm 视觉对齐。
- **P3 「横线高度（MM）」标签换行**：缩短为「横线高(mm)」。

**评审补丁（PR #242）**
- 抽取共享判定 `src/shared/scoreGrid.ts` 的 `shouldRenderScoreGrid(question, isV2)`，SVG 预览（`SubjectiveSvg`）与 PDF 导出（`pdf.ts`）统一消费，消除口径漂移；`enabled` 缺省视为开启（旧数据向后兼容）；`showLabel=false` 仅隐藏「得分」标签、不影响方格。
- 新增 `npm run verify:score-grid`（`scripts/verify-score-grid.ts`，沿用项目 `verify:*` tsx 冒烟体系，零新增依赖）：判定函数 8 组单元用例 + 3 组布局链路集成 + PDF 冒烟，全部通过。

**1. 管理员控制台（可观测性）**
- 聚合 API `/api/admin/console/{summary,activity,preferences,ai-usage,data-quality}`（`src/server/routes/console.ts`），全部复用 `SYSTEM_MANAGE`、仅聚合值、无 PII；防御式：新表未迁移时返回 `not_available` 而非报错；扫描成功率/人工修改率无 `scans` 表沉淀，如实 `not_available`（不编造）。
- 前端 `/admin-console` 页面（`AdminConsolePage.tsx`，管理菜单「控制台」入口）：平台概览瓦片（现存答题卡 / 当前考试数 / 用户角色分布 / 阅卷完成率）、实体生命周期事件流、用户偏好分布条（成绩显示模式 / 底部导航 / 皮肤 / 明暗 / 文理分科）、AI 调用观测（成功率 / 延迟 / Token 按功能表）、数据质量、数据保留策略行内编辑。零图表依赖、防御式加载。
- 历史累计：新增 `entity_lifecycle_events` 表 + `src/server/services/lifecycleEvents.ts`（`recordLifecycleEvent`，无 PII）；写入点 5 处（答题卡创建/删除含联动删考试、考试创建/删除含联动删答题卡、大考组删除事务内联动）；archive/restore 写入函数已就绪，待归档动作路由落地后接入。
- 数据保留策略：新增 `/api/admin/data-retention-policies` GET 列表 + PUT 更新（`SYSTEM_MANAGE`；`retain_days` 非负整数校验，0=永久保留）。

**2. 教师权限细粒度（科目 / 班级 / 题块维度）**
- `teacher_permissions` 扩展 `subject` / `class_id` / `block_id` / `can_grade` / `can_assign`（NULL=该维度不限），保留原 `UNIQUE(teacher_id, grade_id)`（未做破坏性约束重构，NULL 维度行与唯一索引 NULL 语义兼容）。
- 网阅题块级操作授权（防 IDOR）：新增 `requireGradingScope` / `canGradeBlock` / `isPrivilegedGrader`（`middleware.ts`），覆盖评分提交（submit）、领卷/退卷（claim ×2 / release）、断点续批（session get/put/delete）；题块无分配记录时全员放行（未分配部署不锁死）；crop 图片查看端点因仲裁流程特殊性（仲裁人未必被分配题块）未硬接入，留待权限矩阵统一处理。
- 正向授权查询：`getPermittedBlocks(user, examId)`（综合显式分配 + 细粒度授予，无约束时返回全部）、`isTeacherPermittedForExam(examId, teacherId, perm)`（表不存在或无记录 → 放行，兼容旧部署）。
- 工作量分配与权限矩阵绑定：创建分配前逐一校验目标教师 `can_assign`，被拒 403 明确列出；可分配教师列表仅返回矩阵内教师并加 `requireGradeLeaderOrAdmin` 门控；教师端可见题块列表按矩阵过滤（`getAvailableBlocksForTeacher` 接入 `getPermittedBlocks`）。
- 权限配置面板：`/api/admin/permissions` PUT upsert 扩展至全维度（四维精确匹配 IS NULL/=，撞旧唯一约束返回 409 明确提示）；前端教师权限管理页（`PermissionManager.tsx`）新增科目 / 班级 ID / 题块 ID 输入与「可阅卷」「可分配」开关及对应列表列，支持按科目、班级、阅卷任务维度分配与回收。

**3. AI 调用观测（双层埋点，服务端写入）**
- 新表：`ai_analysis_runs`（逻辑任务层：feature/model/stage/success/latency/tokens/error_code）、`ai_provider_calls`（实际模型调用层，`run_id` 关联）。
- 新模块 `src/server/services/aiTelemetry.ts`（`recordAiRun` / `finalizeAiRun` / `recordProviderCall` / `trackAnalysisCall`）——仅服务端调用，不暴露任何客户端路由；埋点全部 try/catch 兜底，失败绝不影响业务。
- 接入 4 个调用点：考试分析（`exam_analysis`）、大考分析（`exam_group_analysis`）、学生单场分析（`student_analysis`）、原卷知识点分析（`knowledge_points`，一次任务对应多次边车调用）。
- 安全约束：仅记录聚合字段，不保存 API Key / 完整提示词 / 学生姓名 / 完整回答；`/health` 探测不计入。

**4. 账号级主题持久化**
- `users` 新增 `ui_style`（`clarity` / `paper_edge`，与既有 `theme_skin` 双向同步过渡）、`color_scheme`（`light` / `dark`，替代仅存 localStorage 的设备级明暗）。
- `GET/PATCH /api/users/me/settings` 扩展 `uiStyle` / `colorScheme`；主题/明暗实际变化写入 `theme_change_events` 审计表；前端明暗在无本机覆盖时由服务端 `colorScheme` 种子化（设备级优先回退）。

**5. MariaDB 运行期迁移体系（含验证与回滚）**
- 运行期结构迁移：`runMariadbMigrations` 新增 v37（`users` 加 2 列含历史 NULL 回填、`teacher_permissions` 加 5 列、新建 4 张观测表 + 索引），服务启动 `initMariadbSchema()` 自动执行、对比 `schema_migrations` 执行缺失版本——已初始化的生产库重启即自动补齐、零停机；新装库幂等（重复列/表自动忽略）。
- 数据迁移工具 `scripts/migrate-to-mariadb.ts` 重写为 v2：补全 11 张此前缺失的迁移表（`system_settings` / `teacher_permissions` / `original_paper_pages` / 网阅 4 表 / 观测 4 表）；默认先调 `runMariadbMigrations` 自动补齐目标库结构（`--skip-schema` 关闭）；**迁移前自动 mysqldump 完整备份**（`--single-transaction`，找不到 mysqldump 时拒绝继续，可 `--skip-backup` 显式跳过）；迁移后三重验证（逐表行数对比 + 列结构对比 + `--sample=N` 抽样逐字段比对）；验证不通过打印回滚命令（`mysql < backup.sql`）并退出码非 0；新增 `--dry-run` / `--verify-only` / `--help` 与 npm 脚本 `migrate:mariadb` / `migrate:mariadb:dry` / `migrate:mariadb:verify`。

**增强**
- 演示数据链路双后端化（SQLite + MariaDB）：`DemoDataService.ts` 与 `demo/fillBlankDemo.ts`、`demo/reviewDemo.ts` 改造为 `DbAdapter`（`getMysqlDb()`），约 11 处 `INSERT OR IGNORE` → `buildInsertIgnore`、方言化 `tableExists`/事务/`datetime('now')`；`POST /api/db/import-demo`、`POST /api/db/clear-demo` 移除 MariaDB 400 门控，MariaDB 部署可一键导入/清除演示数据。附带修正：`reviewDemo.ts` 演示时间戳改为 MariaDB 可接受的 `2026-06-25 09:30:00`；`clearDemoData()` 异步化并同步调用点。验证：`scripts/verify-demo-safety.ts` 23 项断言全过。

**部署注意事项**
- PDF 中文渲染：`pdf.ts` 内置多平台 CJK 字体候选（Windows `simsun.ttc` / macOS `PingFang` / Linux `Noto Sans CJK`）与系统字体扫描回退；生产环境（浪潮 5220 / Linux）需存在可用 CJK 字体或显式设置 `PROJECTX_PDF_FONT_PATH`。
- MariaDB 生产库：重启服务即自动补 v37 结构（零停机）。全量数据搬迁按序执行 `npm run migrate:mariadb:dry` → `migrate:mariadb:verify` → `migrate:mariadb`（自动备份 + 补结构 + 三重验证；备份落盘 `data/backups/mariadb-pre-migration-<时间戳>.sql`，失败回滚命令见输出）。

**验证**
- 增量 tsc 零新增错误模式（全量 610 = 基线 605 + 新增 5 处与基线同类的 `Button variant` / 回调参数类型缺口，均属既有 ui/v2 组件类型技术债，不阻断 Vite/esbuild 构建）；迁移脚本单文件 tsc 零错误（`--help` 实测 EXIT=0）。
- v37 与 schema 一致性：四张观测表列级比对（7/11/10/6 列 ALL_MATCH）、`users` / `teacher_permissions` 默认值与 `schema.mariadb.sql` 完全一致；`requireGradingScope` 接线完整（review 2 / review-pool 4 / review-session 4）；四端 schema 一致。
- 回归冒烟：`verify:demo-safety` 23 项断言全过、`verify:score-grid` 全过。
- 本机无 MariaDB 实例，真连库 dry-run 未执行（连接失败路径表现正常）；真库验证命令见「部署注意事项」。

## v2.2.3 (2026-08-14) — 巨型文件拆分与大考查询批量化（未发版，基于 #239）

- 路由拆分：`exam-groups.ts`（1204 行）拆为 CRUD 主路由 + `exam-groups-analysis.ts`（概览/指标/逐题/分布/班级对比/AI/排名/导出）+ `exam-groups-helpers.ts`（权限与文理分科公共逻辑），行为不变。
- 服务拆分：`DemoDataService.ts`（859 行）的网阅种子与填空题种子拆到 `services/demo/`，PNG 占位图生成独立为 `demo/png.ts`。
- 前端拆分：`App.tsx` 的 CSV 导出（与扫描端重复实现合并为 `lib/gradingCsv.ts`）、知识点分析面板（`KnowledgeAnalysisInline.tsx`）抽出，删除无引用的 `GradingResults` 死代码。
- N+1 收敛：大考逐题/分布/班级对比的满分、考试元信息、逐科成绩改为一次批量查询；逐科区分度由每科重跑整组分析（O(n²)）改为复用一次结果。
- 修复大考导出 ZIP 中文文件名未编码导致响应头非法、下载 500 的问题（`filename*` 全量百分号编码）。

## v2.2.2 (2026-08-14) — 真实使用评审修复

- 网阅提交两项 P0 回归：新切块 `review_round` 默认 1 导致首评误报「已达到评分上限」（迁移 v36 + 两处插入点显式置 0 + schema 默认值修正）；演示/空卡体切块提交报「题号不在答题卡题目范围内」（种子补全题块 + 提交回退用落库逐题满分）。新增 `verify:review-submit` 回归脚本。
- 扫描原图保留期支持 `PROJECTX_SCAN_RETENTION_DAYS`（默认 30 天）；阅卷中（active/grading）的考试永不参与清理。
- 「导入演示数据」明确提示会重置全部「演示-」前缀数据并更换考试 ID。
- 名册 CSV 与成绩 CSV 统一转义与公式注入防御（新增 `src/shared/csv.ts` 单一实现）。
- 用户首次改密成功后清空明文 `initial_password`（管理员重置密码时仍会重新写入供导出下发）。
- 成绩表桌面端分页（50/100/200 条每页）、移动端仅渲染前 100 条，全年级数据不再一次性渲染；搜索缩小结果时自动回到第 1 页（受控分页 + onPaginationChange），分页栏显隐按数据总量而非当前页行数。
- 首页仪表盘科任老师科目口径统一（最新扫描 / 统计 / 最新出分一致过滤）。
- `MetricBadge` 档位请求改用 `authFetch`：原先裸 `fetch` 不带头且绕过 API 基址，远程服务器地址模式下 401/打错源。
- AI 分析文档补齐依赖安装步骤；README 版本徽章与 `package.json` 对齐。

## v2.2.1 (2026-08-07) — TWAIN 驱动 8 项缺陷修复（PX-COR-009 闭环）

> 修复扫描链路全部 8 项缺陷：消息泵收不到 `MSG_XFERREADY`（扫描卡死 60 秒）、x64 句柄截断、灰度/黑白假彩色、双面/多页丢页抢拍、部分失败被当作成功、中文路径保存失败；TWAIN 2.5.1 SDK 入库（不再依赖 `D:\twain-dsm-2.5.1` 绝对路径）、`win-x64` 原生产物补齐；TS 层扫描会话后台化（立即 202 + SSE 补发终态）与真正可用的取消（杀子进程 + 强杀兜底）。详见 `readus/TWAIN驱动问题研究报告.md` 第六节。

**1. 原生 TWAIN 驱动（ScannerBridge）**
- 事件消息泵：删除自造 `WM_USER+1`，`WndProc` 全量转发真实消息，`processTwainEvent` 传真实 `MSG`（`pEvent`）——`MSG_XFERREADY` 终于可达，扫描不再卡 60 秒超时。
- x64 句柄宽度：`DAT_IMAGENATIVEXFER` 返回值改用指针宽 `TW_HANDLE` 接收（原 4 字节 `TW_UINT32` 截断 `HBITMAP` 并污染栈）。
- 调色板：8bpp/1bpp 保存前用 DIB 颜色表 `SetPalette` 注入 GDI+，灰度/黑白不再假彩色或保存失败。
- 捕获状态机：每次 XFERDONE 后立即 `ENDXFER` 并复位状态，双面/多页由 `DAT_PENDINGXFERS` 查询驱动——不再丢背面、不再干等 30 秒、不抢拍。
- 成功判定：`success = 无中途失败 && 至少一页`，背面捕获失败也记录错误——部分失败批次不再被当作完成。
- 中文路径：`main` 改 `wmain` + `GetCommandLineW` 转 UTF-8。

**2. 构建系统**
- TWAIN 2.5.1 SDK（`twain.h` + 32/64 位预编译 `TWAINDSM.dll`，LGPL 许可说明）入库 `native/ScannerBridge/third_party/twain-dsm-2.5.1/`；vcxproj 与 build 脚本改仓库内相对路径，换机器/CI 可复现。
- `resources/native/win-x64/` 产物补齐（scanner-bridge.exe / TWAINDSM.dll / answer-card-recognizer.exe），64 位 Electron 开箱可用。
- build 脚本修复 vswhere 发现 MSBuild 的两个批处理解析 bug；`.gitignore` 只忽略超大 opencv DLL。

**3. TS 整合层**
- `POST /api/scanner/scan` 先创建会话立即返回 202，扫描 + OCR 后台执行；SSE 订阅时若会话已终态则补发终态事件——进度不再全部丢失、界面不再卡"扫描中"。
- 新增 `POST /api/scanner/scan/:sessionId/cancel`：终止 `scanner-bridge.exe` 子进程（kill + `taskkill /F /T` 强杀兜底），前端取消按钮接入；会话支持 `cancelled` 状态。

**验证**
- 双架构编译（x64 + ia32）成功，exe 冒烟（list/help）正常；typecheck 0 错误；`verify:auth` 54 项、`verify:security-critical` 42 项、`verify:scanner-cancel` 7 项全绿。
- 评审修复（P0/P1/PR 224 反馈）：`toUtf8` 修复 `WideCharToMultiByte` 1 字节缓冲区越界（按含 NUL 的 len 分配后 `pop_back`）；`MSG_PROCESSEVENT` 的 `pDest` 改传 `&m_sourceId`（DSM 对 NULL pDest 校验失败）+ WndProc 加 `m_state>=2` 守卫；取消竞态——`cancelRequested` 集合让"202 后立即取消"在子进程注册前被 `runBridge` 拦截，`runScanSession` 写 `scanning`/`completed` 前各加取消检查且取消不 rethrow；`completed` 移到 OCR 全部完成后（OCR 阶段取消不再被拒、SSE 补发不再提前 done）；ENDXFER 失败写 `errorMessage`；DSM 运行时加载删除 `D:\` 绝对路径（改 exe 目录 + fallback）；调色板补 4bpp/32bpp 分支并尊重 `biClrUsed`；SSE 路由 try/catch + 终态主动移除 handler；build 脚本 VS 安装根改用 vswhere `installationPath`、临时文件随机名；`maxPages=0` 直传（0=不限）。
- 未验证项（需真实扫描仪）：消息泵收事件、双面/多页 ADF、灰度图输出的真机行为待实测。
## v2.3.0 (2026-08-07) — 纸锋 Paper Edge 第二套皮肤（#纸锋）

> 落地 v2.1.0 皮肤扩展机制下的第二套皮肤「纸锋 Paper Edge」（设计来源 `demo-brutalist.html` / editorial-brutalist 技能）：纸面米底 + 墨色文字 + 品牌亮蓝 #2E44FF，直角 + 胶囊圆角纪律，全文件唯一硬偏移阴影 `8px 8px 0`。纯令牌覆盖 + 9 组已评审作用域规则（详见 [SKIN-THEME.md](./SKIN-THEME.md) §五豁免登记），组件零改动，默认皮肤零影响。

- `tokens.css`（theme 与 design 双份同步）追加 `[data-skin="paper-edge"]` L2 覆盖块：圆角归 0、纸面米色表面、墨阶文字、亮蓝 accent、状态语义重映射（已完成→蓝软族 / 阅卷中→墨描边族 / 异常→绯红族 / 信息→实蓝族）、阴影 1-3 级归零 + 4 级硬偏移、图表单色纪律（chart-1 蓝 = 当前主体）；`[data-skin="paper-edge"][data-theme="dark"]` 暗色组合（#141413 系推导，对比度 ≥4.5:1）。
- 9 组作用域规则（按钮胶囊 + 字重 700 / 主按钮墨底纸字 hover 转蓝 / 描边与次要按钮精调 / 选项卡独立描边胶囊组 / 分段控件无槽描边胶囊 / 进度条直角 / 徽章胶囊 / 统计大数字 800 重）——全部限定 `[data-skin="paper-edge"]` 作用域，`[class~=]` 整词匹配防 variant 前缀误伤。
- `SkinSwitcher` 注册表登记 `paper-edge`（移除「更多皮肤 · 开发中」禁用占位）；账号设置页「外观 / 皮肤」当前皮肤名跟随注册表动态显示。
- `app.css` @layer base：原生 range 滑块 `accent-color: var(--px-accent-bg)`（修复 WebView2 默认紫蓝渲染与两套皮肤不协调）。
- 文档：`DESIGN-SYSTEM.md` 皮肤清单（现有两套）、`SKIN-THEME.md` 皮肤清单与豁免案例登记更新。

**验证**
- `npm run typecheck` — 0 错误；`npm run verify:auth` 54/54（服务端未变，回归通过）。

## v2.1.0 (2026-08-07) — 皮肤切换：扩展接口 + 前端按钮 + 账号级持久化

> 搭建前端「皮肤」扩展机制（皮肤 = 与明暗正交的风格维度，`data-skin` 属性预留，当前仅默认「明澈 Flat 2.0」一套）+ 登录页 / 侧栏 / 页头 / 设置页四处切换入口 + 皮肤偏好账号级持久化（换设备自动恢复）。完整说明见 [SKIN-THEME.md](./SKIN-THEME.md)。（注：第二套皮肤「纸锋 Paper Edge」于 v2.3.0 落地，见上。）

**1. 前端**
- 新增 `components/SkinSwitcher.tsx`：皮肤切换器（`SKIN_OPTIONS` 皮肤注册表 + 默认 `flat`；菜单含「皮肤」组（当前勾选 + 「更多皮肤 · 开发中」禁用占位）与「明暗」组（亮/暗，复用既有 theme 状态）；支持受控（App/设置页）与自管（登录页）双模式）。
- `App.tsx`：新增 `skin` state（localStorage `projectx-skin`，默认 `flat` 不设 `data-skin` 属性，零污染零迁移）；登录后同步 effect（本地显式选择优先并回写后端，无本地记录则应用账号偏好）；皮肤变更自动 `PATCH /api/users/me/settings`（fire-and-forget）；侧栏底部与页头原 Sun/Moon 按钮升级为 SkinSwitcher。
- 入口：登录页卡片右上角（自管模式，未登录即可切换）、账号设置「客户端设置」Tab →「外观 / 皮肤」区（明暗 SegmentedControl + 皮肤按钮，即时生效）。
- 机制预留：`WorkspaceContext` 暴露 `skin`/`setSkin`；`AuthUser.themeSkin`；`main.tsx` / `main-scanner.tsx` 渲染前预置 `data-skin`（防未来皮肤白闪）；`chart.tsx` MutationObserver `attributeFilter` 增加 `data-skin`（未来皮肤切换图表自动重绘）；`tokens.css` 头部注释区新增「皮肤扩展规约」（`[data-skin="xxx"]` L2 覆盖块 + 暗色组合选择器写法）。
- 扫描端（ScannerApp）：登录后应用账号皮肤偏好（不提供切换按钮）。

**2. 后端**
- `users.theme_skin` 列（TEXT 默认 `'flat'`，皮肤 ID 字符串不枚举）：SQLite 迁移 **v33 `user-theme-skin`** + 三套 schema（sql / mariadb / mysql）+ MariaDB `mariadbMigrations` v33。
- `GET /api/auth/me` 与 `GET/PATCH /api/users/me/settings` 增加 `themeSkin` 字段（校验：`z.string().min(1).max(32)`，空串/超长 400 拒绝）；登录响应 `user` 经 `SELECT u.*` 自动携带。

**3. 修复（存量库升级路径）**
- `schema.sql` 移除 `idx_answer_block_crops_pool` 索引（其列 `claimed_by` 属 v32 迁移新增，写在 schema.sql 会导致存量库（迁移未到 v32）启动崩溃 `no such column: claimed_by`；该索引由 v32 迁移幂等创建，全新库不受影响）。

**4. 文档**
- 新增 `readus/SKIN-THEME.md`（完整说明：入口、数据流、前后端实现、API、新增皮肤 5 步扩展指南、FAQ）；README 功能特性 / UI 现状 / 文档表更新；`readus/UI-ARCHITECTURE.md` 新增 §三.7 皮肤扩展机制；`user guide` 4.14 更新为「外观 / 皮肤」。

**验证**
- `npm run typecheck` — 0 错误（顺带修复了 node_modules 缺失导致的 655 个基线类型错误，`npm install --ignore-scripts` 后恢复）。
- 存量库 `data/projectx.db`（v31）启动自动补齐 v32/v33 迁移，`theme_skin` 列落库实测通过。
- API 冒烟：`/api/auth/me` 与 settings GET 返回 `themeSkin`；PATCH 更新成功；空串/超长 400 拒绝。

## v2.1.1 (2026-08-08) — 首次登录前皮肤引导层 + 入口收敛 + 暗色按钮恢复

> 皮肤切换体验收敛：新增**首次进入登录页前的强制皮肤引导层**（明澈 / 纸锋两张大预览卡并排、带简介、必须二选一，确认后才进入登录）；将 v2.1.0 的四处入口收敛为「登录页 + 账号设置」两处，侧栏底部与页头恢复为原先的暗色模式一键按钮（Sun/Moon）。全程 Tailwind 语义令牌，未新建 CSS、未违反 UI 设计规范。完整说明见 [SKIN-THEME.md](./SKIN-THEME.md) §一。

**1. 前端**
- 新增 `components/SkinOnboarding.tsx`：全屏引导层（`role="radiogroup"` + 两个 `role="radio"` 卡片）。首次进入（`localStorage["projectx-skin-onboarded"]` 缺失）弹出；初始无预选、确认按钮禁用（文案「请先选择一种风格」），必须点选其一；确认时写入 sessionStorage `projectx-skin-chosen`（登录同步本地优先）+ 自管落盘 `projectx-skin` / `data-skin`（复用 `writeLocalSkin`）+ 一次性 `onboarded` 标志，随后卸载引导层显示登录页。
- `components/LoginPage.tsx`：用 `shouldShowSkinOnboarding()` 初始化 `showOnboarding` state，条件渲染引导层（`<>` 包裹）；确认后置 false 显示登录页。登录页右上角 `SkinSwitcher` 自管入口保留（登录前备用切换）。
- `components/SkinSwitcher.tsx`：导出既有 `writeLocalSkin`（引导层复用，避免重复逻辑）。
- `App.tsx`：侧栏底部（`AppRailFooter`）与页头（`PageHeader` actions）的 `SkinSwitcher` 移除，原地恢复**暗色模式一键按钮（Sun/Moon）**——点击切换 `theme`，复用既有 `data-theme` + `projectx-theme` 持久化 effect（设备级，无后端改动）；严格沿用现 UI 系统 Tailwind 工具类（`h-control-md` / `size-8` / `text-secondary-foreground` / `hover:bg-secondary` / `duration-(--px-dur-1)` 等），未引入 legacy CSS。
- `public/skin-onboarding-assets/`：复制 `flat-preview.png` / `paper-edge-preview.png`，构建以 `/skin-onboarding-assets/...` 根路径引用（已验证进入 `dist/web/`）。

**2. 文档**
- `readus/SKIN-THEME.md`：入口表由「4 处」更正为「2 处」+ 收敛说明、新增「首次强制引导层」段、前端实现表与 FAQ 同步。
- `README.md` 功能特性「皮肤切换」条目同步收敛描述。

**验证**
- `npm run typecheck` — 0 错误；`npm run build`（web + server）双绿，预览图确认进入 `dist/web/skin-onboarding-assets/`。
- 真机闭环（Playwright，独立 QA agent + 主理人接管复测）：明澈 / 纸锋 × 亮 / 暗 全组合 PASS——初始禁用、点选启用、落盘 `projectx-skin`/`chosen`/`onboarded`/`data-skin` 全中、确认后进入登录页、预览图 HTTP 200、防重复弹窗、零非 401 浏览器报错；暗色标题对比度 14.68:1。原 QA 脚本曾标记「选中边框与未选同色」，经静置复测确认为 150ms 边框过渡的采样假阳性（非选中态缺陷），非源码 bug。

## v2.2.0 (2026-08-07) — 知识点难度/区分度 + 考试模式切换（#176 #178）

> 双权限模式落地：晨测（quiz）对教师全量可见，大考（formal）继续走 teacher_role / teacher_permissions 精细权限；成绩分析的知识点面板补齐难度系数 P 与区分度 D，并修复知识点接口响应解包 bug。typecheck / verify:auth / verify:security-critical / 新增 verify:176-178 / build 全绿。

**1. 考试模式切换（Issue #178）**
- `exams.exam_mode` 列（迁移 v34 + 三套 schema 同步）：`quiz`=晨测（全量权限）、`formal`=大考（精细权限，默认）。
- 创建考试可选择考试模式；考试管理列表显示晨测/大考徽章；考试详情页管理员可随时切换。
- `getVisibleExamIds` 双模式：quiz 考试对所有教师放开精细限制，formal 考试保持原有 teacher_role + teacher_permissions 过滤；考试组可见性随之保持一致。
- 修复：未配置学科的 `subject_teacher` 也能看到晨测考试（回归测试覆盖）。
- 默认 `formal`，保证存量库与既有权限语义不扩大（晨测需显式选择）。

**2. 知识点难度/区分度（Issue #176）**
- `KnowledgePointRepository.getWeaknessesForExam` 重构为单查询聚合：每个知识点返回 `difficulty`（得分率/100）与 `discrimination`（极端组法逐题 D 均值），学生总分作为分组基准。
- 成绩分析「题目分析 → 知识点薄弱环节」每行新增难度 P / 区分度 D 徽章（复用可配置档位）。
- 顺带修复：知识点接口返回 `{ weaknesses }` 而前端按数组解析导致面板恒空的 bug（与 #213 高度相关，待云端复验）。

**验证**
- `npm run verify:176-178` — 10 项断言全绿（模式写入/默认值/可见性切换/难度区分度数值）。
- `npm run verify:auth` 54/54；`npm run verify:security-critical` 42/42；typecheck + build 全绿。

## v2.0.0 (2026-08-06) — UI 全面重构：Flat 2.0 设计系统落地

> 全部页面完成 Flat 2.0 设计系统迁移（Tailwind v4 + shadcn/ui 组件基座 + 三层令牌化），旧 `styles.css`（6048 行）与 `theme/legacy-bridge.css`（108 行）删除、遗留类归零；同期完成 P6 死代码清除、AccountMenu 侧栏化、天梯榜恢复接线与多项体验修复。typecheck / build:web / build:scanner 全绿。

**1. 设计系统（Flat 2.0）落地**
- **令牌化三处同步**：`design/tokens/tokens.css`（设计层事实源）↔ `client/theme/app.css`（`@theme` 块）↔ `client/theme.ts`（JS/图表取色），由 `scripts/sync-tokens.mjs` 同步；手改 app.css 视为漂移事故。
- **组件库唯一事实源** `components/ui/v2/`（桶导出，禁止直指实现文件）；语义类（`bg-card` / `border-border` / `text-primary` 品牌红 `#C00F28` / `rounded-lg` 12px / `rounded-md` 9px / `tabular-nums` 等），字体阶梯最大 `text-5xl`。
- **设计锚点**：`design/demo.html`（8 视图 × 亮暗双主题）、`design/designer-sandbox.html`（设计器）、`design/DESIGN-SYSTEM.md`（规格）、`design/EXECUTION-PLAN.md`（T1–T8 / P0–P5 计划）。

**2. 页面迁移（T1–T8）**
- 主题层 / 组件基座 / 应用外壳（AppRail 可收起）/ 答题卡设计器 / 成绩分析 / 扫描链路 / 学生端 / 首页+登录 / 考试管理 / 账号 / 权限 / 设置 / 信息页 / 兜底 404（NotFound）+ ErrorBoundary。

**3. P5 清理**
- 删除 9 个 legacy ui 组件（Button / Modal / SegmentedControl / Input / Panel / Table / DataCard / Spinner / LoadingScreen），旧桶仅 re-export v2；新增 v2 `DataCard` / `DataCardList`。
- `App.tsx` 弹层 → v2 `Dialog`、auth 加载态 → v2、硬编码 hex → 语义令牌、ESC 守卫补 Radix 弹层识别。

**4. P6 清理收尾（大项）**
- **死代码清除**：BFS 可达性分析删除 10 个不可达文件（OnlineReviewPanel / UserManagement / StudentManagement / MobileDrawer / DragDropZone / AnalysisOverview / AnalysisRanking / ExamManagementPage / CropImageViewer / ui-index.ts，共 1986 行；双基线验证非回归）。
- **AccountMenu 侧栏化**：个人设置入口从头像下拉迁至侧栏；账号设置升级为独立路由页 `/account-settings`（原 Dialog 抽为 `pages/AccountSettingsPage.tsx`，布局重写为横向 Tab，解决 vertical Tabs 压扁）。
- **天梯榜恢复接线**：成绩天梯 Tab 恢复至「我的成绩」页（StudentScores，接入点 A；此前 commit 95c0c63 曾下线），GradeLadder 系列 v2 化；可达性 3→0 全可达。
- **样式归零**：删除 `client/styles.css`（6048 行）+ `theme/legacy-bridge.css`（108 行）；最小 reset 接管进 `app.css @layer base`（box-sizing / 尺寸 / margin+overflow / color-scheme；**Preflight 未启用，另立 P7**）；背景图 `has-bg-image` 活功能迁至新建 `theme/backdrop.css`；遗留类归零（审计脚本输出「P6 目标达成」）。
- 其余：KnowledgeTagList 迁移（17 hex → 确定性散列）、叶子件语义化、`App.tsx` 残留清零、文档关闭 UI-1~7。

**5. 修复与体验**
- Radio 选中指示器 → 品牌红底白 ✓（根因 = P6 reset 未清 button UA padding，app.css 补 `padding: 0`）。
- 设置页布局重写（横向 Tab，不再压扁）。

**6. 破坏性 / 注意**
- 样式事实源变更：CSS 仅剩 `app.css` / `backdrop.css` / `tokens.css`；**禁止新建 CSS 文件、禁止硬编码 hex**。
- Preflight 待 P7。
- 死代码删除清单可从 git 历史恢复。

**验证**
- `npm run typecheck` / `npm run build:web` / `npm run build:scanner` — 全绿。
- Playwright 亮暗双主题截图走查（ui-visual-verification）。
- `npm run verify:auth` — 54/54、`npm run verify:security-critical` — 42/42（基线）。

## v1.10.2 (2026-08-04) — 网阅试卷池 + 成绩分析增强（Issue #174 #175）

> 网阅改为「试卷池」领卷模型，杜绝两位教师同时批阅同一份卷子；成绩分析新增雷达图、全部班级对比、选择题选项统计与更多对比维度。

### Issue #174 网阅试卷池
- `answer_block_crops` 新增 `claimed_by` / `claimed_at` / `claim_count`（迁移 v32 + 三套 schema），`ready/pending/disputed` 且未被领取的切块进入试卷池。
- 新增 `/api/review-pool/*`：池汇总、领下一份（支持按班级）、指定领取、释放/强制释放；领取为原子更新，并发下同一份卷只会被一位教师拿到。
- 提交后自动清空领取标记：待复核回到池中等待下一轮，已阅/争议离开池子；已领取试卷仅领取人可提交（管理员例外），非领取人提交返回冲突提示。
- 前端：逐题网阅面板与题块总分面板均改为「从试卷池领卷 → 批阅 → 提交」；阅卷分配页新增试卷池管理（汇总统计、条目列表、强制释放）。
- 验证：`scripts/review-pool-smoke.ts` 19 项断言全绿（互斥领取/冲突/释放/累计次数/提交归属）。

### Issue #175 成绩分析优化
- 跨班对比支持「全部班级」（`all=1`）与最多 30 个班级手工选择；每班新增难度系数 P、区分度 D（与考试级口径一致），响应带 `fullScore`。
- 班级对比页新增多维度雷达图（平均分率/中位分率/及格率/优秀率/难度/区分度/离散度）与选择题选项对比表（各班每选项人数与比例）。
- 题目分析 Tab 新增「选择题选项分析」面板：每道客观题各选项选择人数/比例、作答/未答人数、满分率，正确选项高亮。

### 修改文件清单
| 文件 | 改动 | 内容 |
|------|------|------|
| `src/server/db/migrations.ts` / `mysql.ts` / 三套 schema | +v32 | 试卷池三列 + 池查询索引 |
| `src/server/services/ReviewPoolService.ts` | 新增 | 汇总/领卷/释放/条目查询（原子互斥） |
| `src/server/routes/review-pool.ts` | 新增 | `/api/review-pool/*` |
| `src/server/services/ReviewService.ts` | +12 行 | 提交后清空领取标记 + 领取人归属校验 |
| `src/apps/answer-card/client/components/OnlineReviewPanel.tsx` | 重写队列 | 试卷池领卷/汇总/释放 |
| `src/apps/answer-card/client/components/GradePanel.tsx` | +40 行 | 题块总分面板池领卷 |
| `src/apps/answer-card/client/components/ReviewAssignPage.tsx` | +90 行 | 试卷池管理区 |
| `src/server/repositories/AnalysisRepository.ts` | +10 行 | 跨班对比每班 P/D、fullScore |
| `src/apps/answer-card/server/routes/analysis.ts` | +10 行 | `all=1` 全部班级、上限 30 |
| `src/apps/answer-card/client/components/AnalysisCharts.tsx` | +55 行 | `ClassRadar` 雷达图 |
| `src/apps/answer-card/client/components/OptionAnalysisPanel.tsx` | 新增 | 选项统计面板 |
| `src/apps/answer-card/client/components/ScoreDetailPage.tsx` | +120 行 | 全部班级/雷达/选项对比/难度区分度列 |
| `scripts/review-pool-smoke.ts` | 新增 | 试卷池冒烟测试（19 断言） |


## v1.10.1 (2026-08-03) — 填空题升级：自定义横线 / 插入图片 / 文字注释

> 填空题块支持逐空自定义横线（宽度、高度），支持插入题干图片，支持添加文字注释（自动折行）。

### 自定义横线
- 填空题块编辑器：每个空可单独设置横线宽（mm）与高（mm），支持逐空删除与「添加空」；块级「默认横线宽/高」作为新增空的默认值。
- 布局引擎：填空题紧凑网格按逐空自定义宽度排线，整列放不下时按比例整体缩小且不低于最小线宽；横线高度逐空生效。

### 插入图片
- 填空题块每题支持「插入图片」，沿用现有 `subjective_question_images` 存储；编辑器可调整宽/高、对齐方式（靠左/居中/靠右）并删除图片。
- 布局引擎：单元格内图片自动缩放至列宽以内，排在横线下方并计入行高；SVG 预览与 PDF 输出同步渲染。

### 文字注释
- `SubjectiveQuestion` 新增 `annotation`（文字注释/题干说明），`subjective_questions` 新增 `annotation` 列（迁移 v30）。
- 编辑器提供「文字注释」输入框；布局按单元格宽度自动折行，SVG/PDF 同步绘制。

### 修改文件清单
| 文件 | 改动 | 内容 |
|------|------|------|
| `src/shared/types.ts` | +4 行 | `SubjectiveQuestion.annotation` / `SubjectiveRenderItem.annotationLines` |
| `src/shared/layout.ts` | +150 行 | 填空单元格布局：逐空宽度、注释折行、图片排版、动态行高 |
| `src/apps/answer-card/client/pages/DesignEditors.tsx` | +100 行 | 逐空横线编辑、文字注释、图片管理、SVG 注释渲染 |
| `src/apps/answer-card/server/pdf.ts` | +4 行 | PDF 注释行绘制 |
| `src/server/repositories/CardRepository.ts` | +4 行 | annotation 持久化 |
| `src/server/db/migrations.ts` / `mysql.ts` | +8 行 | 迁移 v30 `subjective_questions.annotation` |
| `scripts/fill-blank-upgrade-smoke.ts` | 新增 | 填空题升级冒烟测试 |

## v1.10.0.4 (2026-08-03) — 统计口径统一（评审整改 PR-A）

> 统一 P/D 计算口径，修正正态性检验实现与展示，小样本不再展示区分度 D。

- 统一考试级区分度 D 口径：Python AI 工具 `get_exam_overview` 由「总分极端组差 / 满分」改为「各题 D 的算术平均」，与 Web 端 `getExamMetrics` 一致；逐题 D 复用同一实现（`_question_discriminations`），难度 P 也按「均分保留 1 位再除以满分」对齐。
- KS 正态性检验 p 值改用 Lilliefors 修正（Dallal & Wilkinson 1986 解析近似），n<5 不再给出 p 值；`normality()` 注释与实现对齐（综合判定以 Shapiro-Francia 为主判）。
- 小样本（&lt;4 人）时前端区分度 D 徽章显示「样本不足」：覆盖题目分析表、普通考试概况、大考概况整体/分科、大考逐题分析整体/分科、总体分析分布卡（`GroupMetrics.participantCount`、`GroupQuestionAnalysisResponse.overall/subjects.sampleSize`）。
- 文档：`readus/ARCHITECTURE.md` 新增 §13 成绩分析指标定义；总体分析正态性表补充 KS 参考值说明。
- 验证：`npm run typecheck` 通过；`scripts/bugfix-analysis-verification.ts` 新增考试级 D 均值与 KS 小样本断言（38/38）；TS/Python 合成数据 D 对比一致。

## v1.10.0.3 (2026-08-02) — 评审修复（大考参与口径 / 正态性 / 直方图 / 阈值）

> 修复 4 项 P0/P1 bug + 3 项非阻断观察，保证大考统计与总体分析数据准确。

**1. 大考参与口径（Bug 1，高严重）**
- `AnalysisRepository.getGroupTotalsMap` 之前无视 `exam_groups.only_full_participants` 与 `total_score_mode` 策略；缺考学生只要单科有成绩就被纳入大考总分，拉低均分与难度系数。
- 现读取 `exam_groups` 策略：
  - `only_full_participants=1` → `HAVING COUNT(DISTINCT exam_id) = member_count` 排除缺科者；
  - `total_score_mode='assigned'` → 对设有 `assigned_formula` 的考试使用 `assigned_score`（无则回退 `total_score`）。
- 全部大考相关方法（`getGroupMetrics` / `getGroupQuestionAnalysis` / `getGroupDistribution` / `getGroupClassComparison`）统一参与者口径；`getGroupMetrics.subjects[]` 不再硬编码 `gradedCount/maxScore/minScore/stdDev=0`（passRate/excellentRate 见 §6 跟进修复）。
- 测试：`scripts/bugfix-analysis-verification.ts` Bug 1 段（10 用例，全绿）。

**2. 正态性检验实现（Bug 2，高严重）**
- `shapiroFrancia`：原 W 计算未将期望正态分位数居中（den 含 `m²n` 误差），n=12 数据 W 被压至 0.014；Royston p 值近似公式含 `ln·ln·0` 笔误。
  - 修：W 改用 `[(v-v̄)·(e-ē)]² / [Σ(v-v̄)² · Σ(e-ē)²]`，p 值采用 Royston 1992 标准渐近 `μ = -1.5861 - 0.31082·ln(n) - 0.083751·ln²(n) + 0.0038915·ln³(n)`。
- `kolmogorovSmirnov`：原 D 计算两次 `Math.abs((i+1)/n - fExp)` 实际为同一值，未区分 D⁺/D⁻。
  - 修：D⁺ = max(i/n - F(x_i))、D⁻ = max(F(x_i) - (i-1)/n)。
- `normality` 综合判定：原"任一 p≥0.05 即通过"过于宽松，路径 0（10 个 0 + 1 个 100）被错判为正态。
  - 修：以 Shapiro-Francia 为主判（n<5 不可靠直接 false，n≥5 且 p≥0.05 视为正态）。
- 测试：极端偏态 isNormal=false (SF p<0.001)、正态数据 W>0.9、KS N(0,1) 50 样本不拒绝。

**3. 大考班级对比遵守阈值（Bug 3，中严重）**
- `getGroupClassComparison` 之前硬编码 `0.6` / `0.9` 算 passRate/excellentRate，与普通考试口径不一致。
- 修：改用 `thresholds.passRate` / `thresholds.excellentRate`（已 `await getAnalysisThresholds()`，变量就在上下文里）。
- 测试：调阈 0.5/0.85 后 passRate 50%→50%、excellentRate 0%→25%（之前会被 0.9 硬钉死为 0%）。

**4. 直方图区间标签（Bug 4，中低严重）**
- `histogram()`（`src/shared/stats.ts`）和 `generateDistributionRanges()`（`AnalysisRepository.ts`）之前用 "0-9"、"10-19"… 闭区间标签；归类用 `Math.floor(v/step)` 实际是半开区间 [min, min+step)。
  - 9.5 → bin 1 但标签 "0-9" 易让小数成绩（如 0.5 分档）误读为"被归到 0-9 段而不是 0-10 段"。
  - 修：标签改为 "0-<10"、"10-<20"… 末段 "90-100"；`min/max` 字段前 N-1 段仍为 `min+step-1`（兼容 SQL `BETWEEN r.min AND r.max`），末段 `max=fullScore`（闭区间，含满分；修复之前 100 不被 SQL 计入的隐藏缺口）。

**5. 非阻断观察**
- `routes/analysis.ts` `GET /exams/:examId/question-students` 之前只校验 `questionNumber`，`examId`/`classId` 无校验；补齐有限正整数校验，无效值 400。
- `getGroupMetrics.subjects[]` 中 `gradedCount/maxScore/minScore/stdDev` 之前硬编码 0；现按参与者集合实际聚合（passRate/excellentRate 见 §6 跟进修复）。

**6. 跟进修复：subjects[] 及格率/优秀率仍硬编码 0（评审遗留，2026-08-02 夜间）**
- 独立 agent 评审指出 `getGroupMetrics.subjects[]` 的 `passRate/excellentRate` 仍是硬编码 0（§5 原描述与实际不符，已更正）。
- 修：在逐科聚合 SQL 中按「该科满分 × 全局阈值」计算 `passRate = 及格线以上人数 / 实考人数`、`excellentRate = 优秀线以上人数 / 实考人数`，口径与 `getGroupClassComparison` 对总分用 `totalFull × thresholds` 一致；阈值经 `getAnalysisThresholds()` 读取（默认 0.6/0.9，管理员可配）。
- 注册永久回归：`scripts/bugfix-analysis-verification.ts` 新增断言——数学(60/60/90) passRate=100% excellentRate=33%、语文(70/50/80) passRate=67% excellentRate=0%。

**7. 跟进：逐题下钻 classId 过滤触发 `cs` 别名重复 → 500（Codex 在 PR #206 评审指出，2026-08-03）**
- 根因：`AnalysisRepository.getQuestionStudentScores()` 在 `question_scores qs` 上先 `LEFT JOIN class_students cs`（显示班级名），又插入 `classFilterQs(classId)` 返回的 `JOIN class_students cs`（按班级过滤）——同名别名 `cs` 重复；一旦传入正 `classId` 即报 `duplicate alias` / `no such column: cs.class_id`，HTTP 500。
- git blame 显示该 `cs` JOIN 来自 `f04b2e8e`（火箭，2026-08-01），**早于 PR #206**，属历史存量 bug，非 PR #206 引入；Codex 在评审 PR #206 时顺带发现。
- **冲突处理**：将本地 `cs2`/`cl` 标量子查询修复 `git stash pop` 到本分支时，与分支已合入的修复冲突——分支 `f158bce` 已用 `cs_scope`（过滤 `EXISTS`）+ `cs_display`（显示标量子查询）两个**不同别名**重写该方法，且额外覆盖 `classId===0`（无班级学生）与 `classId>0` 时显示班级名对齐过滤班级。分支方案更完整且无编译依赖（`c.join` 在该方法内已不存在），故冲突取**分支侧**，本地改动被取代；该 bug 在 PR #206 上本已修好。
- 注册永久回归：`scripts/bugfix-question-students-alias.ts` — **10 用例 全绿**（覆盖无 classId / 正 classId / classId=0（无班级）/ 双班学生不重复行 四场景，均不抛异常）。

**验证**
- `npx tsx scripts/bugfix-analysis-verification.ts` — **31 用例 全绿**（覆盖四项修复 + 阈值变更回测 + subjects 及格/优秀率）
- `npm run typecheck` / `npm run build` — 全绿
- `npm run verify:auth` — 54/54 全绿
- `npm run verify:security-critical` — 42/42 全绿
- `npx tsx scripts/grading-rules-smoke.ts` — ok
- `npx tsx scripts/bugfix-question-students-alias.ts` — **10 用例 全绿**（逐题下钻 classId 过滤 / cs 别名冲突回归）
- 真实数据回归：演示大考（6 科 16 人）`getGroupMetrics.subjects[].gradedCount/maxScore/minScore/stdDev` 现全部为真实值（非 0），分布 isNormal=true（p=0.38），班级对比 passRate=100%/excellentRate=38% 正确反映配置阈值。

## v1.10.0 — 成绩分析增强（难度 P / 区分度 D / 总体分析 / 大考 6-Tab）

> 分析模块重构：普通考试与大考统一为 6-Tab 结构，新增难度系数 P、区分度 D 双指标（考试/大考/科目/题目四级）、题目分析排序与逐生下钻、总体分析分布可视化，以及大考 AI 分析。

**1. 难度 P / 区分度 D 双指标**
- 后端 `AnalysisRepository` 经 `discriminationByExtremeGroup`（`src/shared/stats.ts`，极端组法 27%）在考试、大考、科目、题目四级统一产出 P/D；分布结果 `DistributionResult` 新增 `qq`（Q-Q 图坐标）。
- 前端 `DifficultyBadge` / `DiscriminationBadge` 彩色档位徽章；档位阈值由管理员在 Home「全局设置」配置，持久化于 `system_settings.analysis_difficulty_bands` / `analysis_discrimination_bands`，前端经 `useBands()` 读取。

**2. 题目分析：可排序 + 逐生下钻**
- `AnalysisQuestions` 表头可点击排序（题号/类型/得分率/正确率/平均分/满分/错误率/P/D）。
- 点击行打开 `QuestionStudentScoresModal` 查看该题每个学生的得分明细（学号/姓名/班级/得分率/知识点）；大考下钻复用 per-exam 的 `/api/analysis/exams/:examId/question-students` 端点。

**3. 总体分析 Tab（整合 score_distribution_viewer）**
- 新增 `AnalysisOverall`（普通考试与大考共用）：直方图（叠加正态曲线）+ Q-Q 图 + 正态性检验（Shapiro-Wilk / KS / AD / 偏度 / 峰度）；普通考试按全卷与各班、大考按总分/各科/各班切换；样本量 < 30 给出小样本提示。

**4. 双 6-Tab 结构**
- 普通考试（`ScoreDetailPage`）与大考（`ExamGroupDetailPage`）均为：概况/成绩/题目分析/班级对比/总体分析/AI 分析。大考的「成绩/题目分析/班级对比」支持「合并 ↔ 分科」视图切换（SubjectViewMode）。「班级对比」与「题目分析」共存，不互相替代。

**5. 大考 AI 分析**
- 新增 `POST /api/exam-groups/:groupId/ai-analysis`；Node 仅传 `groupId`，`llmclient /analysis/run` 经 `get_group_exam_ids` 解析成员考试集合下传工具层，模型按成员考试逐科汇总。工具返回体新增 P/D（`get_exam_overview` / `get_question_analysis`），工具层强制校验 `examId` 属于大考成员。

**验证**：`npm run typecheck` 与 `npm run build`（web + server）通过；仓库分析数据（考试 26、大考 8）冒烟验证指标、分布（含 Q-Q）、逐生下钻、大考聚合、班级对比均返回结构正确；区分度算法经合成数据单测确认（清晰梯度 D≈0.8）。

## v1.10.0.1 (2026-08-01) — 区分度 D 全为 0 修正

修复 v1.10.0 引入的区分度计算缺陷：题目分析在组装逐生小题得分时，聚合查询列别名为 `question_type`，但下钻取 `byQuestion` 映射时误用了 `r.score_type`（在聚合结果中为 `undefined`），导致每个题的 `byQuestion.get(key)` 均返回 `undefined`、区分度极端组法被跳过，前端所有题目的区分度 D 恒为 0（难度 P 正常）。

- `src/server/repositories/AnalysisRepository.ts`：`computeQuestionAnalysis` 的查表键由 `${r.question_number}:${r.score_type}` 改为 `${r.question_number}:${r.question_type}`，与 `byQuestion` 的键对齐。
- 验证：`getQuestionAnalysis(26)` 从「11 题 D 全 0」恢复为「9/11 非 0」；大考 `getGroupQuestionAnalysis(8)` 逐题区分度经同一修复路径恢复正常。区分度算法本身经合成数据单测确认正确（清晰梯度 D≈0.8），与 Python `llmclient` 工具层 `_extreme_group_discrimination` 结果一致；修复后 TS 与 Python 两侧 P/D 输出对齐。

## v1.10.0.2 (2026-08-01) — 班级筛选下题目分析崩溃修复

修复 v1.10.0 引入的第二个回归：`getQuestionAnalysis` 在**带 classId 筛选**时抛出 `SqliteError: no such column: qs.student_id`。

- 根因：`getQuestionAnalysis` 把 `classFilterQs(classId)`（其 JOIN 条件为 `cs.student_id = qs.student_id`，引用 `question_scores` 别名 `qs`）同时用于 `getExamTotalsMap`；而 `getExamTotalsMap` 查询的是 `student_scores ss`，该语句内并无 `qs` 表，故带 classId 时 JOIN 引用了不存在的 `qs.student_id`。无 classId 时 `classFilterQs` 返回空 JOIN，故此前全量（未筛选班级）冒烟未暴露此问题。
- 修复：`getQuestionAnalysis` 对 `getExamTotalsMap` 改用 `classFilter(classId)`（JOIN 条件 `cs.student_id = ss.student_id`，与 `student_scores ss` 对齐）；题目聚合查询与逐生小题得分查询仍用 `classFilterQs`（作用于 `question_scores qs`）。两者按同一班级筛选，学生集合一致，区分度极端组法对齐无误。
- 影响面：班级筛选下的题目分析、概况（P/D 以外的统计）、逐生下钻等路径此前在选班级时 500；大考逐题下钻复用 per-exam 端点，同样受益。无班级筛选的主路径不受影响。
- 验证：`npm run verify:auth` 由「54 项中 1 项异常」恢复为 **54/54**（`getExamOverview(examId, classId)` 用例）；`getQuestionAnalysis(26, 62)` 返回 11 题（9 非 0 D）无异常；`verify:security-critical` 42/42、`grading-rules-smoke` 通过、`npm run build` 通过。

## v1.9.6 (2026-07-31) — 在 #201 基线上合入 #193，修复填涂号区回归（PR #202）

> 基于 #201 基线（fix/pr193-on-201）合入 #193（作文格修复、移动端适配、受控资源路由等），并修复 #193 引入的填涂号区回归。
> 验证：`tsc --noEmit` 0 错误；默认配置布局输出与 #201 逐字节一致。

**1. 填涂号区回归修复（P0）**
- #193 曾将学生信息区重构为「标准表格形态」（顶部 0-9 表头行 + 左侧空框列），与 PDF/SVG/识别器坐标不一致导致格子错位。
- 已回退到 #201 实现：`layout.ts`（colGap 自适应格子）、`pdf.ts drawStudentArea`、`DesignEditors StudentAreaSvg`、`types.ts StudentAreaLayout` 四处保持一致，默认输出与 #201 逐字节一致。

**2. 学生信息区字段开关生效（P1）**
- `DesignPage` 的「基本信息字段」开关（姓名/班级/座位号/考号）与「显示注意事项」此前只写入 `studentInfo`、布局引擎不读取，勾选无效果。
- 现在 `layoutStudentArea` 按开关生成 `fieldRows` 与 `notesLines`（复用自动换行），PDF/SVG 渲染层同步按 `fieldRows`/`notesLines` 绘制；三处渲染共用同一数据源，从架构上消除「三处不一致」的回归根因。
- 新增「学号（填涂号区）」开关支持：关闭后不生成涂写格（识别器对空 `student_digits` 返回 `not_present`，不判失败）。

**3. 移动端抽屉版本号修复（P2）**
- `MobileDrawer.tsx` 曾硬编码 v1.9.2，现恢复为动态 `import.meta.env.VITE_APP_VERSION`（与桌面端一致）。

**4. README 补回爱发电地址行（P2）**
- #201 直推 main 的爱发电地址在冲突解决时被丢弃，已按 main 原样补回。

**5. 清理合并痕迹（P3）**
- `server/index.ts` 一行双 import 拆分；`GlobalSettingsRoutePage` 类名对齐 main（`global-settings-grid`）；`layout.ts`/`types.ts` 死代码（`DEFAULT_STUDENT_NOTES`/`measureTextWidthMm`/`wrapNotesLines`/`StudentAreaFieldRow`）随本次改造转为被使用或被清理。## v1.9.6 (2026-07-24) — 实机问题修复（5 项）

> 基于 1.9.4 实机测试发现的 5 个小问题，全部经 `npm run build`（typecheck + web + server）验证通过，无 TS 错误。
> 分支：1.9.5 基线（井号191）。与 1.9.6 答题卡设计器（学生信息区/作文格）改动相互独立，可叠加。

**1. 刷新网页重置背景图透明度（P1）**
- `AccountMenu.tsx`：背景图透明度滑杆原本只改本地状态与 `--bg-opacity` CSS 变量、未持久化；现改为防抖（400ms）PATCH `/api/users/me/settings` 的 `backgroundOpacity`。
- 后端 `users.background_opacity` 早已支持 GET/PUT，`App.tsx` 登录即加载并应用，刷新后恢复。

**2. 上传原卷只能上传一张图片（P1，新增多页支持）**
- 新增数据表 `original_paper_pages`（card_id, page_index, filename, stored_path），三份 schema（SQLite/MySQL/MariaDB）均 `CREATE TABLE IF NOT EXISTS`，服务启动自动建表。
- 上传路由 `paperUpload.single("file")` → `paperUpload.array("files", 40)`，逐页入库；首页（page 1）仍写 `original.<ext>` 以向后兼容预览/导出/AI 读取。
- `GET /paper` 支持 `?page=N`；`/paper/info` 返回 `pages` 列表；新增 `DELETE /paper/page/:pageIndex` 单页删除；`DELETE /paper` 清空全部页与文件。
- `getPaperFiles`（AI 知识点分析）改为读取全部页。
- 前端 `DragDropZone` 支持 `multiple` + `onFiles`；`PaperUploadPanel` 改为多文件选择与「第 N 页」列表（查看/单页删除/删除全部）。

**3. 「返回首页」按钮位置调整（已回滚，P2）**
- `App.tsx`：曾将顶栏左侧的「← 返回首页」按钮改为 `position: fixed` 视口左下角浮动按钮（bottom:40px, left:16px），但该按钮位于带 transform 的顶栏祖先内，`fixed` 定位被该祖先包含，最终渲染到左上方并与文字重叠。
- 已回滚为原始内联按钮（顶栏左侧、`marginRight:12`，仅 `!showTabBar && mode!=="home"` 时显示），消除重叠。原「位于正上方」的体感问题暂不处理，待后续统一评估导航布局。

**4. 「全局设置」按钮彻底失效（P1）**
- 根因：`App.tsx` 的 `<Routes>` 缺少 `/global-settings` 路由，点击后落到 `path="*"` 重定向回 `/home`。
- 新增 `pages/GlobalSettingsRoutePage.tsx` 包裹 `GlobalSettingsPage`（提供 `onBack`），并补上 `<Route path="/global-settings">`。

**5. 「最新扫描」被「考试管理」负优化（P2）**
- `HomePage.tsx` 首页快捷入口原为三元互斥（继续阅卷 > 最新扫描 > 考试管理），导致「最新扫描」被「考试管理」取代。
- 改为多卡并列：有未完成阅卷则显示「继续阅卷」、有最新扫描则显示「最新扫描」，且「考试管理」始终显示（无动态卡时至少保留入口）。

**6. 「全局设置」页面前端美化（P3）**
- `GlobalSettingsPage.tsx`：原左对齐、`maxWidth:640`、无容器包裹，观感简陋。
- 改为整页居中布局（`minHeight: calc(100vh - 96px)` + flex 纵向留白 + 横向 `alignItems: center`），内容包入 `maxWidth: 560` 的圆角卡片（边框 + 阴影）；标题升级为 18px/600 并加「仅管理员」徽标，整体居于页面中央。
- 注：路由补全（item 4 的 `GlobalSettingsRoutePage`）保留不变。

**7. 暗色模式首页快捷入口卡「糊掉」配色修复（P2）**
- 现象：`home-quick-card-*`（琥珀/蓝/紫/灰）使用高饱和浅色硬编码背景（`#FFF8E1`、`#E6F1FB`、`#EEEDFE`、`#F1EFE8`），在 `[data-theme="dark"]` 下与浅色文字（`--text-primary`）对比度极低，形成一块「糊掉」的亮块（实测「考试管理」紫卡最严重）。
- 修复：`styles.css` 新增暗色模式覆盖——将四色背景改为半透明低饱和色（`rgba(255,160,0,0.12)` / `rgba(55,138,221,0.12)` / `rgba(127,119,221,0.15)` / `rgba(139,148,158,0.12)`），左边界色改为对应高明度色；hover 阴影加深以适配暗底。
- 保持浅色模式原有 pastel 配色不变。

## v1.9.5 (2026-07-23) — 移动端 Web UI/UX 适配

> 在冻结技术栈（React 19 + TS + Vite 7，不引入新依赖、不引入第三方状态库、不改后端/DB schema、延续 Context 模式）前提下，完成移动端功能与界面适配。三项决策：**App.tsx 适度拆分**（抽离 6 个 mode 页面为独立路由组件，不引入状态库）；**优化重心=功能可用性优先**；**断点收敛为 3 级**（480 手机 / 768 平板 / 1024 桌面）。全部改动经 `npx vite build --mode web` 验证通过，无 TS 错误。

**基础设施（断点单一事实源）**
- 新建 `client/breakpoints.ts`：导出 `BP = { phone: 480, tablet: 768, desktop: 1024 }` 及 `maxWidthQuery()` / `minWidthQuery()` 辅助函数，作为全仓响应式断点唯一真相源。
- 新建 `client/hooks/useMediaQuery.ts`：`matchMedia` hook + `useIsMobile()` / `useIsTablet()` / `useIsDesktop()` 派生 hook（SSR 安全，避免水合不匹配）。
- `client/theme.ts`：re-export `breakpoints` 镜像，供 JS 侧一致引用。

**Modal 规范化（止血）**
- `styles.css`：修复 480px 块 `.modal-backdrop` → `.modal-overlay` 断链（旧类名无样式导致遮罩失效）；`.modal-card` 新增抓手条（`::before` 36×4px）+ 安全区 `padding-bottom: env(safe-area-inset-bottom)`；`:root` 新增 `--bp-phone/--bp-tablet/--bp-desktop`。
- 删除 `styles.css` 尾部重复段（6554–6746 行），消除样式覆盖冲突。
- `components/ui/Modal.tsx`：移除内联 `maxHeight:"85vh"` 与 `width:"92vw"`（由 CSS 类统一控制），保留 `cardStyle` 逃生门。

**App.tsx 拆分 + 移动抽屉导航**
- 抽离路由页：`pages/HomeRoutePage.tsx` / `AnalysisRoutePage.tsx` / `ScoresRoutePage.tsx` / `AccountRoutePage.tsx` / `InfoRoutePages.tsx`（sponsor/permissions/guide 三合一，统一 `navigateBackFromInfo()` 返回）。`App.tsx` 由 2398 行降至 2325 行。
- 新建 `components/MobileDrawer.tsx`：承载 9 个 mode 导航 + 设计模式操作 + 主题切换，ESC / 遮罩关闭。
- `WorkspaceContext.tsx`：`WorkspaceValue` 增加 `drawerOpen` / `setDrawerOpen`。
- `App.tsx`：新增 `drawerOpen` 状态；顶栏左侧加汉堡按钮（仅 480px 显示）；渲染 `MobileDrawer`。`styles.css` 新增 `.mobile-menu-button` / `.mobile-drawer-overlay` / `.mobile-drawer` / `.drawer-nav-item` 及暗色覆盖。

**表格卡片化（零 JS，480px 自动）**
- `styles.css`：新增 `.data-card-list` / `.data-card` / `.data-card-row` / `.data-card-actions`；新增 `.table-cards`（480px 块内，依据 `td[data-label]` 将表格转为卡片，无需 JS）。移除三处强制 `min-width`（`.analysis-ranking-table` 560px / `.student-subject-table` 500px / `.account-table` 600px）。
- 新建 `components/ui/DataCard.tsx`：通用卡片组件，支持 `rows` / `actions` / `onClick`。
- 应用：`AnalysisRanking`、`ExamManagePage`、`ExamSelectPage`、`CardSelectPage`、`ScoreTable`、`UserManagement`、`StudentManagement` 均加 `useIsMobile` 条件渲染（移动端 `DataCard`，桌面保留原表格）。

**HomePage 响应式 + 输入控件清理**
- 重写 `components/HomePage.tsx`：内联样式全替换为 CSS 类（`.home-container` / `.home-welcome*` / `.home-quick-grid` / `.home-quick-card` 等 4 色变体 / `.home-module-grid` / `.home-card*`）。
- `styles.css`：新增 `.home-*` 基础类（约 100 行）+ 480px 块响应式（padding 16px、title 18px、单列、44px 触摸区）。
- 清理输入控件 `fontSize:13` 内联（`ExamSelectPage:628` / `AnalysisAiPanel:200` / `ScoreDetailPage:257`），避免 iOS Safari 触发 300ms 缩放与字号跳变。

**指标**
- 新增文件 9 个；`styles.css` 6746 → 6930 行；`@media` 13 → 12 处；`App.tsx` 2398 → 2325 行；`package.json` 版本号 v1.9.5。
- 全部改动 `npx vite build --mode web` 通过，无 TS 错误。

**遗留（后续迭代）**
- 断点归并（1300/1060→1024，860/760/700→768，横屏保留方向）——风险较高，待截图对比 1100/800/720px 后实施。
- 暗色模式扩展覆盖 `.data-card`。
- 阶段 5 手势增强（`useSwipeClose` / `usePullToRefresh` 原生 touch，可选）。
- 真机验证：iOS Safari + Android Chrome，480px 全功能可达、无横向溢出、输入框不缩放。


---

## v1.9.2 (2026-07-21) — 网页化改造 / 启动台模式 + 前端风格统一 + BUG 修复

本版本是「审计 → 修复 → 统一 → 网页化」一揽子改造，分三阶段落地（前情见内部工作文档 `.workbuddy/plans/AUDIT-2026-07-20.md` / `PLAN-2026-07-20.md` / `SMOKE-2026-07-20.md`，不进仓库）。

### 阶段 0：BUG 修复（运行时已验证，见 `.workbuddy/plans/SMOKE-2026-07-20.md`）

- **赋分公式路由缺失（P0，功能性 404）**：前端 `AssignedFormulaModal` 调用 `GET/PUT /api/exams/:examId/assigned-formula`，后端从未注册该路由。新增路由（`requireExamAccess` 保护），经 `AssignedScoreService` 暴露。SMOKE 实测：GET 返回 `{formula,isAssignedSubject,presets}`，PUT 保存生效，不再 404。
- **Express 5 async 未捕获拒绝（P1，防请求挂死）**：新增 `server/lib/asyncHandler.ts` + `wrapRouter`，`createApp()` 内对全部 router/handler 统一包裹；async handler 抛错 → 转发错误中间件返回 500 JSON，不再永久转圈。
- **鉴权语义不统一（P1）**：`authMiddleware` 现读 `PROJECTX_AUTH_ENFORCE`（与 `makeGate` 一致）；默认开启，关闭且无 token 时放行（保留「无登录可用」兼容），开启时要求有效令牌。
- **其他小修**：删除 `index.ts` 重复的 `/api/app/health`（保留一处并加 try/catch）；`backup.ts` 的 `VACUUM INTO '[object Object]'` 增加单引号转义（防 Windows 用户名含单引号导致的语法错误/注入）；`score-editing.ts` 对 `scores` 数组元素与 answers 题号键做校验（非法即 400）。

### 阶段 1：前端统一（设计令牌 + 组件库 + 硬编码色收敛）

> 审计发现：存在完整设计系统（`styles.css` 6601 行 / 829 个类 + 暗色主题），但 84% 组件在写内联 `style`（1015 处内联 / 206 处硬编码色），同一语义多种硬编码色（成功绿 `#2E7D32`×15 等）。根因是「基类已写好、后续开发全 inline」。本阶段以「回流」为主。

- **设计令牌 / 组件库地基**：新建 `client/theme.ts` 镜像 `styles.css` 的 `:root` 变量为 TS 对象（供 JS 侧图表/状态点引用，杜绝「同文件混用 `var(--brand)` 与 `#2E7D32`」）；`styles.css` 新增语义色 `--success:#2E7D32; --warning:#E65100; --info:#1565C0` + `--z-*` z-index 阶梯（`--z-modal:1000` / `--z-toast:1100` / `--z-lightbox:1200` / `--z-dropdown:900`），为收敛 `100→100000→999999` 的 z-index 通胀打底；补全 ScannerApp 缺失的 `.loading-screen` / `.loading-spinner` 等类（修复扫描端加载屏无样式）。
- **共享 UI 组件库** `components/ui/*`：`Button` / `Modal`(Portal + 统一层级) / `SegmentedControl` / `Input` / `Panel` / `Table` / `Spinner` / `LoadingScreen`，封装 5 种模态实现 + 4 套分段控件 + 裸 `<table>` 等不一致。
- **重复硬编码色收敛（批 1）**：全仓散落的「成功绿」 `#2E7D32`（15 处）统一替换为 `var(--success)`（AccountMenu / AssignedFormulaModal / LoginPageScanner / ScannerPanel / StudentScoreDetail / ScoreFixPage 共 6 文件，`replace_all` 完成），消除同一语义多种硬编码色。

### 阶段 2：网页化改造 / 启动台模式（每功能独立 URL）

- **URL 路由化**：引入 `react-router-dom` v7，`main.tsx` 改用 `createBrowserRouter`（数据路由，`useBlocker` 方可生效）；新增 `modeRoutes.ts`（`MODE_PATH` 模式↔路径映射 + `pathToMode()`）；`mode` 改为 URL 驱动（初始从 `pathToMode(location.pathname)` 派生，地址栏↔mode 双向同步）；顶栏改为 6 个 `<NavLink>`（首页 / 设计 / 考试管理 / 分析 / 我的成绩 / 账号）。
- **根因修复（关键）**：登录初始化 effect 原先无条件 `setMode(defaultModeForUser)`（=home），会把深链 / 新标签打回 home → 打开 `/design` 新标签仍显示 home、「新窗口打开」看似无效。改为「地址栏已是功能路径则尊重之，否则回退默认首页」。
- **启动台模式（每功能新开界面）**：首页所有模块卡（设计 / 考试管理 / 分析 / 账号）改为 `onOpenNewTab`，点击在**新前台标签**打开该功能 URL，首页保留为常驻启动台；子页面「← 返回首页」按钮仅在关闭顶栏导航（紧凑模式 `!showTabBar`）时显示，避免与顶栏「首页」NavLink 重复；删除冗余的顶栏「在新窗口打开当前功能」按钮。
- **未保存离开确认**：`useBlocker` 拦截离开 `/design` 时的未保存改动，弹确认 Modal。
- **页面组件抽取（props 透传范式，零行为风险）**：`pages/DesignPage.tsx`（答题卡设计）、`pages/ExamManagePage.tsx`（考试管理）、`pages/GradingPage.tsx`（阅卷面板，原 `grading-grid` 为常驻隐藏的状态容器，实际阅卷 UI 由 `GradePanel` 弹层承载）从 `App.tsx` 巨石抽出；`WorkspaceContext.tsx` 声明 `WorkspaceValue` 类型骨架（含 `addEssayBlock`），为后续 `useWorkspace()` 全量接线铺路；三个编辑器（`CardPreview` / `ObjectiveEditor` / `SubjectiveEditor`）与全部 handler 以 props 原样传入，函数引用不变 → 交互行为完全一致。

### 阶段 2 续：领域模型抽取 + 状态外置 + 真实路由化（tsc + web 构建均 EXIT 0）

- **领域模型抽取（B1，解环瘦身）**：把设计器相关的纯函数从 `App.tsx` 收编到 `client/cardModel.ts`（`modeLabels` / `optionLayoutLabels` / `styleLabels` / `kindLabels` / `blankLabelStyleLabels` / `subjectiveBlockKind` / `subjectiveBlockKindLabel` / `answerBlankItems` / `cloneCard` / `answerText` / `defaultObjective` / `defaultSubjective` / `defaultBlankBlock` / `defaultEssayBlock` / `defaultAnswerBlankQuestion` / `answerLineCount` / `heightForAnswerLines` / `numericQuestionValue` / `findNextQuestionNumber` / `defaultBlankQuestion` 等 20+ helper，以及 `PreviewMode` / `PREVIEW_SETTINGS_KEY` / `PREVIEW_MIN_PERCENT` / `PREVIEW_MAX_PERCENT` 预览设置常量）；把三个编辑器及其 SVG 预览从 `App.tsx` 抽到 `client/pages/DesignEditors.tsx`（`ObjectiveEditor` / `SubjectiveEditor` / `CardPreview` / `StudentAreaSvg` / `ObjectiveSvg` / `SubjectiveSvg`）。`App.tsx` 体积由 ~3700 行降为 ~2290 行，仅保留状态与 handlers。
- **状态外置（B2，全量接线 WorkspaceProvider）**：`WorkspaceContext.tsx` 的 `WorkspaceValue` 由骨架升级为完整值对象（~119 字段，含 `selectedExamId` / `setSelectedExamId` / `onStartReview`，`subjectiveBlockKindLabel` 收敛为 `(SubjectiveBlock) => string`，`PdfWarningState.validation` 对齐为 `CardScoreValidationResult`），`App.tsx` 用 `<WorkspaceProvider value={workspace}>` 包裹整个 `<main>` 壳层；`pages/DesignPage.tsx` / `pages/ExamManagePage.tsx` 改为 `useWorkspace()` 消费共享状态（`teacherId` / `teacherRole` / `userRole` 由 `user` 派生），去掉逐层 props 透传；`DesignPage` 直接从 `./DesignEditors` 导入编辑器，`App.tsx` 删除对 DesignEditors 的失效 import。`GradingPage` 按计划仍保留 props 范式（未切 `useWorkspace()`）。
- **真实路由化（C，阶段 2 收官）**：`App.tsx` 由「`mode` 状态 + CSS `hidden-panel` 全挂载切换」改为由 URL 真实驱动渲染——`<Routes>` 路由表：`/home`(默认) 、`/design/*` 、`/exam-manage` 、`/analysis` 、`/scores` 、`/account` 、`/sponsor` 、`/permissions` 、`/guide` ，`*` → `<Navigate to="/home" />` ；`gradingPanel` 浮层与 statusbar 保持在 `<Routes>` 之外（阅卷功能由 `GradePanel` 弹层承载）。`mode` 状态早已由登录初始化 effect 与 URL 实时同步，顶栏标题 / `showCardSidebar` / `useBlocker` 等全部自动正确（拆而不改行为）。回归点修复：账号菜单 `onOpenGuide` / `onOpenPermissions` 原先只 `setMode` 不 `navigate`，路由化后 URL 不变会导致页面不切换，已改为先 `previousModeRef.current = mode` 再 `switchMode(x)`，与 `onOpenSponsor` 一致。（注：`/grading` 孤儿路由已于后续「阶段 2 续 2」BUG-4 修复中移除。）

### 阶段 2 续 2：安全与路由 bug 修复（来自审计清单 BUG-1 / BUG-4，tsc + web 构建均 EXIT 0）

- **BUG-1 鉴权强制判定语义相反（安全隐患）**：修复前 `authMiddleware`（`src/server/middleware/auth.ts`）用模块级常量 `ENFORCE_AUTH = PROJECTX_AUTH_ENFORCE === "1" || === "true"`（默认放行），而 `createApp`（`src/apps/answer-card/server/index.ts`）用 `enforceAuth = PROJECTX_AUTH_ENFORCE !== "0" && !== "false"`（默认强制）——两者语义相反。后果：当 `PROJECTX_AUTH_ENFORCE` 未设置或设为 `yes` / `on` 等非字面值时，`createApp` 认为强制开启，但 `authMiddleware` 退化为 `optionalAuth`，对它**直接保护**的路由无 token 也放行。修复：新建 `src/server/auth/enforce.ts` 导出唯一真相源 `resolveEnforceAuth()`（未设置 / 非 `0`/`false` → 强制，仅 `0`/`false` → 关闭）；`authMiddleware`、`makeGate` 依赖的 `authEnforced`（`src/apps/answer-card/server/middleware.ts`）、`createApp` 的 `enforceAuth` 三处统一调用该函数。运行时验证判定矩阵：`(unset)` / `yes` / `on` / `1` / `true` → **强制**，`0` / `false` → 关闭。
- **BUG-4 `/grading` 孤儿路由 + 永久隐藏（功能死链）**：修复前 `App.tsx` 的 `<Routes>` 含 `<Route path="/grading" element={<GradingPage active={false} .../>} />`，但 `ProjectXAppMode`（`src/shared/appVariant.ts`）联合类型与 `MODE_PATH`（`modeRoutes.ts`）均不含 `grading`，顶栏也无入口，且 `active={false}` 使页面被 `hidden-panel` 永久隐藏——是「可达但不可见」的死链。修复：移除该孤儿路由与 `GradingPage` 的 import。实际阅卷功能由 `GradePanel` 弹层承载（`exam-manage` 的「网阅」按钮触发 `onStartReview` → `setGradingPanel`），与本路由无关，功能不受影响。`src/apps/answer-card/client/pages/GradingPage.tsx` 文件保留（合法组件，未来若启用独立阅卷页可直接复用），不再是死链。

### 新增依赖
`react-router-dom` v7、`express-rate-limit`（登录限速，阶段 0 已用）。

### 修改文件清单（节选）

| 文件 | 阶段 | 内容 |
|------|------|------|
| `src/apps/answer-card/server/index.ts` | 0 | assigned-formula 路由 + async 包装 + 删重复 health |
| `src/server/lib/asyncHandler.ts` | 0 | 新增 async 错误包装 |
| `src/server/middleware/auth.ts` | 0 | 鉴权读 enforceAuth |
| `src/server/routes/backup.ts` / `score-editing.ts` | 0 | 单引号转义 / 入参校验 |
| `src/apps/answer-card/client/theme.ts` | 1 | 新增令牌镜像 |
| `src/apps/answer-card/client/styles.css` | 1 | `--success/--warning/--info` + `--z-*` + 补 loading 类 |
| `src/apps/answer-card/client/components/ui/*` | 1 | Button/Modal/SegmentedControl/Input/Panel/Table/Spinner/LoadingScreen |
| `src/apps/answer-card/client/main.tsx` | 2 | createBrowserRouter |
| `src/apps/answer-card/client/modeRoutes.ts` | 2 | 新增路由映射 |
| `src/apps/answer-card/client/App.tsx` | 2 / 2续 | URL 驱动 + NavLink + 抽 DesignPage/ExamManagePage/GradingPage；2续：cardModel 导入 + WorkspaceProvider 包裹 + 真实 `<Routes>` + guide/permissions 导航修复 |
| `src/apps/answer-card/client/cardModel.ts` | 2续(B1) | 新增：收编 20+ 设计 helper + PreviewMode/PREVIEW_* 预览常量 |
| `src/apps/answer-card/client/pages/DesignEditors.tsx` | 2续(B1) | 新增：ObjectiveEditor/SubjectiveEditor/CardPreview/StudentAreaSvg/ObjectiveSvg/SubjectiveSvg |
| `src/apps/answer-card/client/pages/DesignPage.tsx` / `ExamManagePage.tsx` | 2 / 2续(B2) | 新增页面组件；2续：改 `useWorkspace()` 消费，去掉 props 透传 |
| `src/apps/answer-card/client/pages/GradingPage.tsx` | 2 | 新增页面组件（props 范式，未切 useWorkspace） |
| `src/apps/answer-card/client/WorkspaceContext.tsx` | 2 / 2续(B2) | WorkspaceValue 骨架 → 完整值对象（~119 字段） |
| `src/apps/answer-card/client/components/HomePage.tsx` | 2 | 模块卡全部单开新标签 |
| `src/apps/answer-card/server/validation.ts` | 3 | `UpdateUserSettingsSchema` 补 requireOriginalPaper/highlightMissingPaper/showTabBar |
| `src/apps/answer-card/server/index.ts` | 3 | GET settings 补 showTabBar 返回 + 删重复 assigned-formula 路由 |
| `readus/ARCHITECTURE.md` | 3 | 前端架构重写（路由化/页面抽取/设计令牌/UI 组件库）+ v1.9.2 摘要 |
| `readus/DATABASE.md` | 3 | 版本号 v1.9.0 → v1.9.2 |
| `readus/KNOWN-ISSUES.md` | 3 | 审查版本号 + 最后更新日期 |
| `README.md` | 3 | CHANGELOG 描述更新 |

### 验证
- `npx tsc --noEmit` → EXIT 0（阶段 3 修复后仍通过）
- `npx vite build --mode web` → 1919 模块通过（阶段 3 修复后仍通过）
- SPA 深链（vite preview 实测）：`/` `/design` `/exam-manage` `/analysis` `/scores` `/account` `/sponsor` `/guide` `/permissions` 及未知路径 `/totally-unknown` 均 HTTP 200（SPA fallback 正常），`<Routes>` 由 URL 真实驱动渲染。
- B1/B2/C 收尾验证：`npx tsc --noEmit` 与 `npx vite build --mode web` 在 cardModel/DesignEditors 抽取、WorkspaceProvider 全量接线、真实 `<Routes>` 路由化后均 EXIT 0（`/api/app/background` 构建期未解析为良性提示，chunk >500kB 为既有告警，均非错误）。
- 阶段 0 四项修复经 `.workbuddy/plans/SMOKE-2026-07-20.md` 运行时验证通过（赋分公式复活、async→500、鉴权统一、score-editing 校验）
- 阶段 3 经全量代码审查：Grep 确认 assigned-formula 路由无重复、settings schema 字段与前端的 payload 对齐、GET/PUT settings 两端字段一致、文档版本号全部同步
- ⚠️ 无浏览器运行时 QA：抽取页（设计 / 考试管理 / 阅卷）需本地 `npm run dev` 实点冒烟。

### 阶段 3：发布后验证修复（2026-07-21 下午）

以上三阶段完成后经全量代码审查 + `tsc --noEmit` + `vite build --mode web` 验证，发现并修复 3 项回归问题：

- **🔴 assigned-formula 路由双重注册（P0，合并冲突残留）**：`index.ts` 中 `GET/PUT /api/exams/:examId/assigned-formula` 各出现两次（1554+1637、1581+1659），第二组为死代码（Express 只匹配第一组）。根因为合并时两版实现均被保留。已删除 1636–1680 行重复块，保留第一组。
- **🔴 保存用户设置静默失败（P0，Zod schema 滞后）**：`validation.ts` 的 `UpdateUserSettingsSchema` 仅定义 4 字段（scoreDisplayMode / reviewConfidenceThreshold / aiApiKey / backgroundOpacity），但前端 `AccountMenu.saveSettings()` 发送 6 字段（多了 requireOriginalPaper / highlightMissingPaper / showTabBar）。Zod `z.object()` 默认**静默剥离未知键**，`validateBody` 又以 `req.body = result.data` 覆盖原始 body → PATCH handler 收到的 req.body 缺失后三字段 → UPDATE 跳过 → 设置从未写入数据库、前端却显示"已保存"。根因为火箭在 7/4（加 requireOriginalPaper+highlightMissingPaper）和 7/19（加 showTabBar）两次往前端扩展字段时均忘记同步更新 schema。已补全 `requireOriginalPaper` / `highlightMissingPaper` / `showTabBar`（`z.coerce.boolean().optional()`）。
- **🟡 架构/数据库/已知问题文档版本滞后（P1/P2）**：`ARCHITECTURE.md` 仅描述到 v1.9.0，缺失路由化/页面抽取/设计令牌/UI 组件库等 v1.9.2 关键变更；`DATABASE.md` 与 `KNOWN-ISSUES.md` 版本标记停留在 v1.9.0；`README.md` CHANGELOG 描述仍写"v1.9.0 网上阅卷重构"。已全部同步更新到 v1.9.2，`ARCHITECTURE.md` 前端架构章节重写。
- **🔴 GET settings 缺失 showTabBar（P1，与上一项同源）**：`GET /api/users/me/settings` 未返回 `showTabBar` 字段，但前端 `AccountMenu` 的 `setShowTabBar(s.showTabBar === 1)` 依赖该字段，导致设置面板的「显示底部 Tab 导航栏」开关永远加载为关闭状态（`undefined === 1` → `false`），与数据库实际值不一致。PATCH 端已能正确写入，但读取端漏了。根因同上：火箭 7/19 加 `showTabBar` 时只改了 PATCH handler 和前端 saveSettings，忘记同步改 GET handler。已补 `showTabBar: (user as any).show_tab_bar ?? 0`。

---

## v1.9.1 (2026-07-19) — 答题卡设计器全面增强

### 作文块（essay block）

新增作文格答题卡设计功能，支持 A3 三栏标准作文纸渲染。

- **类型 `EssayGridConfig`**：columns / rows / cellWidthMm / cellHeightMm / targetChars / showTitle / lineColor / lineWidthMm（8 字段）
- **布局引擎**（`layout.ts`）：`layoutEssayBlock()` 函数生成 A3 三栏网格，支持跨页续排
- **设计器 UI**：新增「作文块」按钮 + inspector 面板（目标字数、格子尺寸、题号开关）
- **SVG 预览**：实时渲染作文格，「题：（000）」题号
- **PDF 导出**：完整格子网输出，黑色 `#222` 0.15mm 细线
- **语文模板**：`essayBlock()` 默认 60 分 / 600 字

### 解答题横格划线增强

`lineGrid` 字段从 2 字段扩展为完整的 `LineGridConfig`（7 字段）。

- **新增可配置项**：`lineColor`（默认 `#222`）、`lineWidthMm`（默认 0.15）、`fixedLineCount`（固定行数，自动算高度）、`insetLeftMm` / `insetRightMm`（边距）
- **默认启用**：新建解答题 `kind: "lined_answer"` + 5 行横线，无需手动勾选
- **inspector 面板**：行数 / 间距 / 颜色 / 线宽 / 边距均可调，自动联动高度
- **SVG / PDF 渲染**：全部参数可配置，不再硬编码 `#888` / `#777`

### 得分划线栏美化

新增 `ScoreGridConfig`（8 字段），保持格子外框尺寸不变，优化内部视觉。

- **新增可配置项**：`enabled`（独立开关）、`strokeColor`（默认 `#999`）、`dividerColor`（默认 `#ccc`）、`dividerWidthMm`（默认 0.1）、`fontSize`（默认 2.8，原 2.2）、`showLabel`（"得分"标签开关）
- **SVG / PDF**：颜色和字号均从配置读取，不再硬编码
- **inspector**：格线色 / 分隔线 / "得分"标签独立控制

### 填空右侧批注

`BlankItem` 新增 `rightAnnotation?: string` 字段，支持在填空横线右侧添加批注文字。

- **类型扩展**：`BlankItem.rightAnnotation` + `SubjectiveRenderItem.blankRightAnnotations`
- **inspector**：空白项列表新增「右侧批注」输入框（如 `(填＞或＜）`）
- **SVG**：灰色 `#888` 3px 文字，横线右侧 1.2mm
- **PDF**：对应位置绘制批注文字

### 移动端底部导航更新

- 新增 `home` 模式到 `mobileNavItems`（首页首选项），移除已删除的 `grading` 模式

### 修改文件清单

| 文件 | 改动 | 内容 |
|------|------|------|
| `src/shared/types.ts` | +50 行 | `EssayGridConfig` / `LineGridConfig` / `ScoreGridConfig` / `BlankItem.rightAnnotation` / `PageRenderBlock.panelIndex` |
| `src/shared/layout.ts` | +130 行 | `layoutEssayBlock()` + lineGrid 固定行数 + scoreGrid 开关 |
| `src/apps/answer-card/client/App.tsx` | +380 行 | 作文块按钮+inspector+SVG + 横线枪inspector+SVG + 得分栏inspector+SVG + 填空批注 |
| `src/apps/answer-card/server/pdf.ts` | +90 行 | `drawEssayGrid()` + lineGrid 可配置 + scoreGrid 可配置 + 填空批注 |
| `src/shared/cardTemplates.ts` | +50 行 | `essayBlock()` + `linedQuestion()` 新格式 + 语文模板集成 |

**总计**：+700 行新增代码，0 个删除，0 个新依赖。


### 版本
- v1.9.0 → v1.9.1

---

## v1.9.0 (2026-07-18) — 网上阅卷系统全面重构

### 概述
网上阅卷系统从独立模块重构为考试管理的核心子功能，新增 Home 仪表盘、任务分配引擎、2P/3P 多评机制、争议仲裁、PAD 优先阅卷 UI、批注系统（文字+手写）和断点续批能力。累计新建 30+ 文件，修改 15+ 文件。

---

### 架构变更
- **Home 仪表盘**：登录后进入图形化首页，模块卡片（答题卡设计 / 考试管理 / 成绩分析 / 账号管理）+ 快捷入口（继续阅卷 / 最新考试 / 考试管理引导卡片，始终可见）
- **考试管理重构**：保留原有新建/删除/赋分等功能；每条考试新增「网阅」按钮进入 ExamDetailPage（5 个 Tab：阅卷 / 阅卷分配 / 争议管理 / 阅卷溯源 / 网阅设置）
- **移除了独立阅卷模式**：`grading` mode 删除；新增 `home` mode
- **Tab 栏可开关**：`show_tab_bar` 用户设置，默认关闭。关闭后各页面顶部栏显示"← 返回首页"按钮（44px），开启后桌面模式栏和底栏均含「首页」首选项。设置即时生效
- **登录默认首页**：不再进答题卡设计器

---

### 阅卷任务分配引擎
- 年级组长/管理员为每个题块指定教师 + 份数，系统随机分配（Fisher-Yates + djb2 hash seed，确定性可重现）
- 教师进入考试后可自选已分配的题块，进度条显示实际待批/总数
- 仲裁人下拉：同科同年级教师列表，已分配本题块的教师置顶（标记"批卷教师"），冲突自动跳过
- `ReviewAssignPage` 完整界面：教师下拉选择 + 份数分配 + "🎲 随机分配"按钮

---

### 2P/3P 多评系统
- 考试级 `review_mode`：1P / 2P / 3P
- 2P：两教师独立打分 → 分差 ≤ 阈值取平均 → 分差 > 阈值进入争议
- 3P：三教师独立打分 → 一致取平均；两评接近取接近分平均（排除异常分）；三评分散进入争议
- 默认分差阈值：作文 3 分 / ≥10 分题 2 分 / <10 分题 1 分（可逐题块覆盖）
- 取整方式 5 种：`ceil` 向上 / `floor` 向下 / `round` 四舍五入 / `half` 保留 0.5 / `none` 保留小数。非作文默认 `ceil`，作文默认 `half`
- 仲裁：最终分以仲裁人判定为准；无指定仲裁人 → 搁置争议池待年级组长处理

---

### 新阅卷 UI（PAD 优先）
- **布局**：左图右分（≤900px 自动上下分栏）
- **图片操作**：滚轮缩放（25%~400%）、按钮旋转 90° CW/CCW
- **打分面板**：大按钮（56px+ 触控目标），根据满分自动生成列：<10 分 = 个位 + 0.5，≥10 分 = 十位 + 个位 + 0.5
- **工具栏**：上一份/下一份、缩放百分比、旋转、批注模式切换
- **快捷键**：Enter = 保存并下一份，← → = 翻页，滚轮 = 缩放

---

### 批注系统
- **文字批注（桌面端）**：点击答题卡 → 弹出输入框 → 半透明红色浮层叠加
- **手写批注（PAD/移动端）**：Canvas 渲染，PointerEvent 笔触追踪，palm rejection（忽略大面积触摸），笔迹保存为 JSON 路径数据
- **自动模式检测**：触摸设备默认手写，桌面端默认文字批注
- **API**：`GET/POST/DELETE /api/review-annotations`，批注可正常保存和读取
- **学生端可见**：新增 `CropImageViewer` 组件，学生在成绩详情可看到教师批注浮层

---

### 断点续批
- `review_sessions` 表持久化：当前批改位置 + 缩放/平移状态 + 未提交草稿分数
- 退出时自动保存，重新进入时恢复。草稿自动回填，已提交分数不回滚

---

### 争议管理与仲裁
- 争议自动检测：分差超阈值 → 自动交给指定仲裁人（冲突跳过 → 搁置争议池）
- 争议管理 Tab：年级组长/管理员查看搁置争议列表，手动判分或指派仲裁人
- 仲裁人冲突检测：若指定仲裁人已是该卷评审人 → 保留争议池，待人工处理

---

### 阅卷溯源
- `answer_block_crops` 追踪字段：`reviewer_id`、`reviewed_at`、`review_round`、`final_score`、`final_score_by`、`score_breakdown`
- 溯源 Tab：表格展示每学生每轮评审人+分数+状态

---

### 数据库新增 (v18 迁移，双库双轨)
- `review_assignments` — 阅卷任务分配
- `review_sessions` — 断点续批会话
- `review_annotations` — 批注存储
- `block_grading_config` — 逐题块网阅设置（阈值/取整/仲裁人）
- `answer_block_crops` 加列：reviewer_id, reviewed_at, review_round, final_score, final_score_by, score_breakdown
- `users` 加列：show_tab_bar
- `exams` 加列：review_mode, review_enabled

### 类型新增
- `SubjectiveBlockKind` + `"essay"`（作文标签，预留给语文/英语作文）
- 18+ 个新类型：ReviewMode, RoundingMode, BlockGradingConfig, ReviewAssignment, ReviewSession, ReviewAnnotation, ReviewTraceItem, DisputeItem, DashboardData, TeacherBlockAssignment, ExamReviewSettings, ArbitratorCandidate, BatchGradingConfigUpdate, ReviewProgress, ReviewRoundDetail, DisputeCheckResult

### API 新增
| 端点 | 说明 |
|------|------|
| `GET /api/dashboard` | 首页仪表盘数据 |
| `GET /api/review/my-exams` | 教师待阅考试列表 |
| `GET /api/review/exams/:id/trace` | 阅卷溯源 |
| `GET/POST /api/review-assign/...` | 任务分配 CRUD |
| `GET/PUT/DELETE /api/review-session/...` | 断点续批会话 |
| `GET /api/review-arbitration/...` | 争议列表 + 仲裁人候选 + 仲裁裁决 |
| `GET/PUT/POST /api/block-grading-config/...` | 题块网阅设置 + 批量覆盖 |
| `GET/POST/DELETE /api/review-annotations` | 批注 CRUD |

### 修复
- 并发 CAS 检测：`submitReviewCropScores` 用 `WHERE review_round = ?` 防止后写覆盖先写，冲突时前端提示
- Express 5 `req.params` 类型安全修复（`String(req.params.x ?? "")`）
- 双数据库迁移双轨制（SQLite 用 `hasTable`/`addColumnIfMissing`，MariaDB 用 `try/catch` + `sqls[]`）
- 成绩分析页移除旧的「网上阅卷」Tab（网阅统一在考试管理入口）
- 快捷入口无数据时不空白，fallback 到最新考试或考试管理引导卡片

### 大型二次修复
基于全面代码审查（14 个文件、45 个问题），修复 4 个致命 bug + 10 个严重 bug。

#### 致命修复（4 项）
- **P0-1 文件 I/O 在 DB 事务内** (`cleanup.ts`)：文件删除移到事务外，避免事务回滚导致数据不一致
- **P0-2 争议状态更新在事务外** (`ReviewService.ts`)：争议检测 + 状态写入全部移入事务内
- **P0-3 仲裁无 CAS 并发保护** (`review-arbitration.ts`)：CAS 乐观锁 `WHERE review_round = ? AND status = 'disputed'` + 事务统一化
- **P0-4 reviewMode 从未强制** (`ReviewService.ts`)：提交前检查 `已完成轮次 >= reviewMode`，防止无限提交

#### 严重修复（10 项）
- **P1-5 重复提交检测**：同一评审人不可对同一题块二次提交（从 `score_breakdown` 解析）
- **P1-6 偏差值统计错误** (`AnalysisRepository.ts`)：🇯🇵 偏差值 / Z 值的均值与标准差改用全体考生数据，不再按班级筛选
- **P1-7 假性标记** (`score-editing.ts`)：分数未变时不设 `manually_modified = 1`
- **P1-8 排名事务一致性** (`score-editing.ts` 两处)：排名重算从事务外移到事务内
- **P1-9 仲裁 max_score=0** (`review-arbitration.ts`)：从已有 question_scores 读取正确的 max_score
- **P1-10 仲裁 score_type 硬编码** (`review-arbitration.ts`)：从已有 question_scores 读取正确的 score_type
- **P1-11 评审人查询不可靠** (`ArbitrationService.ts`)：改用 score_breakdown JSON 解析，不再单查 reviewer_id
- **P1-12 通用化争议检测** (`ArbitrationService.ts`)：`computeMultiReviewResult` 支持 4+ 次评审，聚类判断替代硬编码 3P
- **P1-14 Token 暴露**：新增 `mediaUrl()`，同源图片/iframe 依靠 httpOnly cookie 认证，不再在 URL 中暴露 JWT
- **仲裁人冲突检查** (`ReviewService.ts`)：仲裁人已参与评审时提前抛出明确错误

#### 修改文件
| 文件 | 改动 |
|------|------|
| `src/server/db/cleanup.ts` | 文件 IO 移出事务 |
| `src/server/services/ReviewService.ts` | reviewMode 强制 + 争议事务内 + 重复/仲裁检查 |
| `src/server/routes/review-arbitration.ts` | CAS 保护 + 事务统一 + max_score/score_type 修复 |
| `src/server/routes/score-editing.ts` | manually_modified 条件 + 排名事务内 (2 处) |
| `src/server/services/ArbitrationService.ts` | 通用化争议检测 + 评审人检查修复 |
| `src/server/repositories/AnalysisRepository.ts` | 偏差值全体数据 |
| `src/apps/answer-card/client/auth/api.ts` | mediaUrl() 新增 |
| 前端 6 组件 | 图片 URL 改用 mediaUrl (cookie 认证) |

## v1.8.2 (2026-07-09) — 暗色模式全面修复

基于 v1.6.3 暗色模式基线进行系统性修复，解决 v1.7.0+ 新增组件在暗色下的灰底灰字、可读性差、与背景融为一体等问题。

### 问题根因
- v1.6.3 暗色模式已稳定（GitHub Dark 风格，#C0392B / #E6EDF3 / #161B22），但组件级暗色覆盖不完整
- v1.7.0/v1.8.0 大量新增组件使用 `var(--brand)` / `var(--text)` 等变量，但未覆写背景色
- 亮色模式下 `rgba(255,255,255,0.55~0.78)` 半透明毛玻璃在暗色底上呈现灰色、文字难以阅读

### 修复方案
**统一原则**：所有亮色半透明/毛玻璃背景在暗色下覆写为 `var(--surface)` / `var(--surface-raised)`，移除 `backdrop-filter`，添加清晰 `var(--line)` / `var(--line-strong)` 边框。

#### 核心变量（保持 v1.6.3 不变）
| 变量 | 暗色值 |
|------|--------|
| `--brand` | `#C0392B` |
| `--text` | `#E6EDF3` |
| `--surface` | `#161B22` |
| `--surface-raised` | `#21262D` |
| `--background` | `#0D1117` |

#### 修复的组件（`styles.css` ~250 行新增暗色覆盖）
- **通用按钮** `.ghost-button` / `.primary-button`：背景 `var(--surface-raised)` + 边框，hover 品牌色
- **通用面板** `.panel`：背景 `var(--surface)`，hover `var(--surface-raised)` + 品牌色边框
- **答题卡列表** `.card-list-item` / `.card-list-actions button`：移除半透明白，激活态品牌红渐变
- **底部状态栏** `.statusbar`：背景 `var(--surface-raised)`
- **顶部导航** `.mode-toggle button`：未激活用 `var(--surface-raised)` 与背景区分，激活保留红渐变
- **题块卡片** `.block-chip`：背景 `var(--surface-raised)`，hover/active 品牌红渐变
- **题块操作按钮** `.chip-actions button` / `.question-editor-title button`：背景 `var(--surface)`
- **上传按钮** `.upload-button`：背景 `var(--surface-raised)` + 品牌色虚线边框
- **答案键按钮** `.answer-key-row button`：背景 `var(--surface-raised)`，激活态品牌红
- **分值检查** `.score-warning-summary`：去掉亮色黄底，改为深色品牌黄调

#### 阅卷表格暗色适配
- `.score-table` / `.score-table-head` / `.question-grade-list` / `.question-grade`：覆写半透明白背景
- `.question-grade.needs-review`：深色黄调
- `.status-ok`：深色绿 `#6EE7B7`，`.status-warn`：深色黄 `#FCD34D`
- `.file-queue` / `.queued-files span`：覆写半透明白，移除 backdrop-filter

#### AI 分析面板暗色适配
- `.ai-analysis-panel`：背景 `var(--surface)`
- `.icon-button`：背景 `var(--surface-raised)`，hover 品牌色
- `.ai-status-warning`：深色黄调 + `#FCD34D` 文字
- `.ai-report-summary` / `.ai-caveats span` / `.ai-tool-trace span`：深色背景
- `.ai-question-action em`：`var(--muted)` 文字色

### 修改文件
| 文件 | 改动 |
| --- | --- |
| `src/apps/answer-card/client/styles.css` | 暗色覆盖段新增 ~250 行组件级暗色适配 |

---

## v1.8.1 (2026-07-06) — 代码审查 bug 修复与一致性收敛

基于 PR161 代码审查报告（`readus/CODE-REVIEW.md`），修复安全漏洞、崩溃 bug、排名/百分位不一致及若干前端问题。

### 安全修复
- **MariaDB 恢复命令注入（C-S1）**：`backup.ts` restore 改用 `execFile` 参数数组 + stdin，消除 shell 注入
- **扫描上传路径遍历（H-S12）**：`side` 白名单、`sessionId` basename 兜底、扩展名白名单
- **ZIP 解压前缀绕过（M-S18）**：路径检查改用 `path.relative`，防止 `destDir-evil` 类前缀攻击

### 数据一致性
- **排名算法统一（H-L2）**：`score-editing.ts` 与 `ReviewService.ts` 两份重复 `recomputeRankings` 收敛为共享模块 `rankingUpdate.ts`，改用 `competitionRank`（同分并列）
- **百分位公式统一（M-L4）**：写入 DB 时统一使用公式 A `(total - rank) / (total - 1) * 100`（末名 0）
- **分数舍入（H-L3）**：成绩编辑/复核路径 `total_score` 统一 `roundScore`（3 位小数）

### 阅卷逻辑
- **复核置信度阈值生效（H-L1）**：Web 阅卷链路读取用户 `reviewConfidenceThreshold` 并传入 `gradeObjectiveQuestion`
- **主观题负分裁剪（M-L6）**：`Math.max(0, Math.min(score, maxScore))`
- **多页阅卷择优（M-L2/M-L3）**：跨页去重纳入置信度；学号优先取 `status=ok` 的识别结果

### 前端修复
- **GradingResults 崩溃（C-F1）**：`useState` 移到早返回之前，修复 Hook 数量变化崩溃
- **ScannerPanel 闭包陷阱（C-F2/C-F3）**：用 ref 追踪 `pages`/`sessionId`/`scannerMode`，修复 done 回传页数 0 与远程上传空循环
- **网上阅卷前进（H-F2）**：「保存并下一份」真正前进到下一份
- **SSE 健壮性（H-F5/M-F4）**：`JSON.parse` 加 try/catch；扫描 SSE 断连反馈错误状态
- **图片压缩内存泄漏（H-F6）**：`URL.revokeObjectURL` 释放 blob URL

### 小修复
- `generateTeacherUsername` 异步检查存在性，避免用户名碰撞（L-S2）
- `englishTemplate` 移除无意义三元（L-L4）
- `ClassManagement` CSV 表头正则去重（L-F8）

### 测试与文档
- 新增 `readus/CODE-REVIEW.md`（含修复状态总表）
- 新增 `scripts/bugfix-verification.ts`（14 项单元断言）
- 新增 `scripts/ranking-integration-check.ts`（真实 SQLite 排名集成测试）

### 回归验证
- `npm run typecheck` ✓
- `npm run verify:auth` — 54 通过 / 0 失败
- `npx tsx scripts/grading-rules-smoke.ts` ✓
- `npx tsx scripts/bugfix-verification.ts` — 14 通过
- `npx tsx scripts/ranking-integration-check.ts` ✓
- `npm run build` ✓
- GUI 冒烟：登录、设计/考试/阅卷/分析四页正常渲染

### 第二轮修复（对照 PR161 + debug 审查）
- **H-S4**：`ExamRepository` / 扫描器持久化改用 `ON CONFLICT DO UPDATE`，重扫保留 rank/percentile/手动改分
- **H-S1**：成绩修改 PUT 路由增加 `requireExamAccess`
- **H-S11**：`getVisibleExamIds` 异步化 + `getMysqlDb()`，MariaDB 模式考试可见性正确
- **M-L4 显示层**：`AnalysisRepository` 百分位显示统一公式 A
- **backup**：MariaDB 默认端口 `3306`（原误 `443`）
- **ScannerPanel**：`sessionIdRef` 在 `startScan` 同步赋值
- **score-editing**：答案 `updateCard` 持久化、同步 `subjective_score`、传入复核阈值
- **PR161**：`COUNT(ss.exam_id)` 修复 JOIN 重复计数

### 修改文件

| 文件 | 改动 |
| --- | --- |
| `src/server/routes/backup.ts` | execFile 防注入、ZIP 路径检查 |
| `src/server/routes/scanner-upload.ts` | side/ext/sessionId 安全校验 |
| `src/server/services/rankingUpdate.ts` | **新增** 统一排名/百分位重算 |
| `src/server/routes/score-editing.ts` | 使用共享排名模块 + roundScore |
| `src/server/services/ReviewService.ts` | 同上 |
| `src/shared/grading.ts` | 阈值参数、跨页择优、主观分裁剪 |
| `src/apps/answer-card/server/index.ts` | 读取用户复核阈值传入阅卷 |
| `src/apps/answer-card/client/App.tsx` | GradingResults Hook 修复、SSE try/catch |
| `src/apps/answer-card/client/components/ScannerPanel.tsx` | ref 闭包修复 |
| `src/apps/answer-card/client/components/OnlineReviewPanel.tsx` | 保存并下一份前进 |
| `src/apps/answer-card/client/components/PaperUploadPanel.tsx` | objectURL 释放 |
| `src/server/repositories/UserRepository.ts` | 教师用户名生成重试 |
| `src/shared/cardTemplates.ts` | 移除冗余三元 |
| `scripts/bugfix-verification.ts` | **新增** 回归测试 |
| `scripts/ranking-integration-check.ts` | **新增** 排名集成测试 |
| `readus/CODE-REVIEW.md` | **新增** 代码审查报告 + 修复状态 |
| `src/server/services/userSettings.ts` | **新增** 共享复核阈值读取 |
| `src/server/repositories/ExamRepository.ts` | H-S4 upsert + COUNT 修复 |
| `src/apps/answer-card/server/middleware.ts` | H-S11 异步 getMysqlDb |
| `src/apps/answer-card/server/scanner/index.ts` | H-S4 扫描持久化 upsert |
| `src/server/repositories/AnalysisRepository.ts` | M-L4 百分位显示 + COUNT |
| `src/server/routes/exam-groups.ts` | COUNT(ss.exam_id) |

### Ubuntu 生产环境与 AI 知识点分析热修
- PDF 导出按环境变量、常见 Linux/Windows/macOS CJK 字体路径和系统字体目录自动发现字体；缺失时降级到 PDFKit 内置字体，并支持 `PROJECTX_PDF_FONT_PATH` / `PROJECTX_PDF_FONT_POSTSCRIPT_NAME` 覆盖。
- MariaDB 考试可见性统一走 `getMysqlDb()`；考试选择、分析和考试组统计不再依赖可能缺失的 `student_scores.id`，统一使用 `COUNT(ss.exam_id)`。
- Ubuntu 包启动脚本和 systemd 模板显式使用包内 `dist/web`，并补齐 `mammoth`、`pdfjs-dist`、`sharp`、`tesseract.js` 等服务端依赖。
- 新增 `llmclient` Python sidecar 生产部署与 MariaDB 读取支持；知识点分析优先使用系统级服务商，失败时将具体错误透传到前端。

---

## v1.8.0 (2026-07-04) — 原卷上传与 AI 知识点分析

### 数据库 schema 完善
- `schema.sql` 初始建表补充 v1.8.0 新增字段：
  - `answer_cards`: `has_original_paper`, `original_paper_filename`, `original_paper_path`, `question_range`, `extra_notes`, `knowledge_points_text`
  - `users`: `require_original_paper`, `highlight_missing_paper`
- `schema.mysql.sql` 同步补充上述字段（之前仅 `schema.mariadb.sql` 完整）
- MariaDB 增量迁移新增 `v17 original-paper-and-knowledge-points`，确保已有 MariaDB 生产库自动补齐原卷相关列和 `knowledge_points` 表

### SQL 兼容性
- `KnowledgePointRepository.getWeaknessesForExam / getWeaknessesForStudent` 的 `GROUP_CONCAT(DISTINCT ... ORDER BY ...)` 改为按 `(point_text, question_number)` 分组，然后在 JS 层聚合题号，兼容 SQLite 和 MySQL

### 版本号
- `package.json` / README badge / UI 侧栏版本号统一为 `1.8.0`

### 原卷上传
- 答题卡创建后自动弹出原卷上传面板（可由教师在设置中关闭）
- 支持 DOCX / PDF / 图片（JPG/PNG/BMP/TIFF/WebP）上传，最大 50MB
- 拒绝 .doc 格式，引导转为 .docx
- 图片自动前端压缩（max 2048px, JPEG 80%）+ 后端 sharp 兜底压缩
- 图片格式自动转为 PDF 存储；DOCX/PDF 保留原文件
- 题目范围填写（全部 / 自定义文字）+ 特别描述备注
- 原卷文件存储在 `data/answer-card/papers/:cardId/`

### AI 知识点分析
- 智能路由：多模态（Gemini/GPT）直传图片，一次调用；纯文本（DeepSeek）自动检测文字层
- DeepSeek 三模式：自动（文字层→mammoth/pdf-parse，无文字层→Tesseract.js OCR）/ 视觉接力（视觉模型转写→DeepSeek分析）
- 三层格式保障：JSON Schema 硬约束 + System Prompt 软约束 + Node 后端校验兜底
- 知识点存储在 `knowledge_points` 表，独立于答题卡，与成绩数据关联
- 前端编辑：彩色标签、双击编辑、长按编辑（移动端）、删除/添加知识点
- 分析结果持久化，后续可重新分析或手动修改

### 成绩分析联动
- 新增 `GET /api/analysis/knowledge-points/:examId` — 按知识点聚合全班得分率
- 新增 `GET /api/analysis/knowledge-points/:examId/students/:studentId` — 单个学生知识点弱项
- llmclient 新增 `get_knowledge_point_weaknesses` 工具，AI 能指出具体知识点的薄弱环节

### 原卷导出增强
- 答题卡导出 `.projectx-card.json` 包含原卷 base64 + 知识点数据
- PDF 导出前统一检查卡片：分值 → 原卷（内联渲染：图片/img可缩放、PDF/iframe翻页、DOCX/Office链接）→ 知识点（内联分析+编辑），三步进度条，含「← 上一步」回退
- 原卷预览按文件类型智能渲染：`?format=image` 获取图片，默认 PDF，互不干扰
- 原卷放大预览 Modal 支持 ± 缩放（25%~300%），按钮实时显示当前倍率
- 修复图片原卷上传后不被识别：`/api/cards/:cardId/paper/info` 双检查（DB + 文件实际存在），自动修复不一致
- 上传原卷后自动刷新侧栏状态
- 导出卡片内知识点分析面板与上传面板 UI 统一（单选框 `.radio-label` 对齐）

### 侧边栏标识
- 左侧答题卡列表新增橙色竖条标识未上传原卷的考试
- 可在教师设置中关闭高亮

### 系统 AI 配置（Admin Only）
- `ai_providers` 表新增 `is_system` 列，全校统一 AI 提供商
- 知识分析仅使用系统级 AI 提供商，教师无法自行配置
- AccountMenu「AI 设置」Tab 仅 admin 可见
- 教师设置新增「强制上传原卷」「侧边栏高亮」双开关

### 移动端适配
- 文件上传：移动端大按钮组（拍照/选文件）
- 面板全屏化（<760px），sticky 底部按钮
- 知识点编辑长按触发
- 输入框 16px 字体防 iOS 缩放

### 数据库
- migration v16：`ai_providers.is_system` (SQLite + MariaDB)
- schema.sql / schema.mariadb.sql / schema.mysql.sql 三份同步
- 新建 `knowledge_points` 表（card_id, question_number, point_text, category）

### 新增依赖
- `sharp` — 图片压缩与格式转换
- `mammoth` — DOCX 文本提取
- `pdfjs-dist` — PDF 文字层检测与文本提取（替代 pdf-parse）
- `tesseract.js` — OCR 引擎（扫描件兜底）

### 新增文件
- `src/apps/answer-card/server/paper-converter.ts` — 文件校验、压缩、图片→PDF
- `src/apps/answer-card/server/paper-ocr.ts` — 文本提取 + OCR
- `src/apps/answer-card/server/routes/paper-routes.ts` — 原卷/knowledge-points CRUD
- `src/server/repositories/KnowledgePointRepository.ts` — 知识点 CRUD + 成绩联动查询
- `src/apps/answer-card/client/components/DragDropZone.tsx` — 拖拽上传
- `src/apps/answer-card/client/components/KnowledgeTagList.tsx` — 可编辑知识点标签
- `src/apps/answer-card/client/components/PaperUploadPanel.tsx` — 原卷上传主面板
---

---


---

## v1.7.3 (2026-07-04) — 移动端网页适配

### 移动端全面适配

系统从桌面端专用布局升级为桌面/移动端双适配架构。新增 480px 手机断点，通过底部导航栏替代桌面端 Tab 切换，实现手机端原生体验。

- **底部导航栏（Bottom Navigation Bar）**：
  - 固定屏幕底部，毛玻璃背景 + 品牌色激活项
  - 根据用户权限动态生成导航项（设计/考试/阅卷/分析/成绩/账号），最多 5 个 Tab
  - 图标 + 短标签（2-3字），触摸目标 44px，iPhone 安全区适配（`env(safe-area-inset-bottom)`）
  - 桌面端 `display: none`，仅 480px 以下显示
- **Topbar 移动端精简**：
  - 隐藏副标题、隐藏桌面端 `mode-toggle`（由底部导航替代）
  - 标题省略号截断，操作按钮紧凑排列
  - `position: sticky` 固定顶部
- **480px 移动端主断点**（~300 行新增 CSS）：
  - 全局重置：`body` 可滚动、`app-shell` 取消固定高度、底部 padding 为导航栏留空间
  - 8 个 mode 页面逐一适配：
    - **design**：预览区 + 属性面板纵向排列，答题卡页面自适应宽度
    - **exam-manage**：考试列表表格改卡片布局，表头隐藏
    - **grading**：扫描面板 padding 缩减，扫描结果网格紧凑化
    - **analysis**：分析卡片 2 列，排名表横向滚动，箱型图 2 列
    - **scores**：概览卡片紧凑排列，Tab 横向滚动，图表高度缩减
    - **account**：三栏班级布局改单列，表单单列，表格横向滚动
    - **sponsor**：收款码卡片全宽，二维码缩至 140px
    - **guide**：正文 13px、表格横向滚动、代码块紧凑
- **Modal 底部弹出（Bottom Sheet）**：
  - 所有弹窗从屏幕底部滑出，全宽圆角顶部（`border-radius: 20px 20px 0 0`）
  - 底部按钮纵向全宽排列
  - PDF 查看弹窗全屏化
  - 账号菜单下拉改为底部弹出
- **触摸优化**：
  - 输入框 `font-size: 16px`（防止 iOS Safari 自动缩放）
  - 触摸目标最小 44px
  - `-webkit-overflow-scrolling: touch` + `overscroll-behavior: contain`
- **横屏适配**（iPad 等）：
  - 1024px landscape：主内容 + 属性面板 320px 双列
  - 768px landscape：单列 + 底部导航缩小至 48px
- **暗色模式配套**：底部导航栏、Topbar、Modal 全部适配 `[data-theme="dark"]`
- **HTML Meta 标签**：viewport 添加 `viewport-fit=cover`，新增 `apple-mobile-web-app-capable`、`theme-color`

### 技术实现

- **纯 CSS 适配策略**：不修改任何子组件文件，全部通过 `styles.css` 中的 `@media (max-width: 480px)` 规则覆盖
- **App.tsx 最小改动**：仅新增 `mobileNavItems` useMemo（权限驱动的导航项数组）+ 底部导航 JSX
- **CSS 变量扩展**：新增 `--mobile-bottom-nav-height`、`--mobile-safe-area-bottom/top`、`--touch-target-min`、`--mobile-content-padding`

### 修改文件

| 文件 | 改动 |


## v1.7.2 (2026-07-01) — 统计图表 + 教师权限管理

### 统计图表系统
- 新增 `AnalysisCharts` 可复用图表组件：`ScoreDoughnut`（饼图）、`ComparisonBar`（柱状图）、`TrendLine`（折线图）。
- `AnalysisOverview` 嵌入「图表可视化」区域：分数段分布饼图 + 关键指标面板。
- 学生端 `StudentScores` 成绩列表顶部嵌入总分趋势折线图（≥2 场考试显示，时间正序排列）。
- Chart.js 颜色处理：新增 `resolveColor()` CSS 变量解析 + `withAlpha()` 安全 alpha 拼接，避免 Canvas API 下 `var(--brand)15` 非法颜色。

### 教师权限管理系统
- 新增 `teacher_permissions` 表（v16 migration）：`teacher_id`/`grade_id` + `can_view_scores`/`can_view_charts`/`can_view_students` 三个开关。
- 新增 `GET/PUT/DELETE /api/admin/permissions` 路由（admin-only）。
- 新增 `PermissionManager` 前端组件：管理员可视化管理各教师/年级的查看权限。
- RBAC 集成：`getVisibleExamIds` 检查 `teacher_permissions` 表，关闭权限的教师看不到受限年级的全部数据。
- `AccountMenu` 新增「权限管理」入口（仅 admin 可见）。

### 暗色主题持续打磨
- 品牌色调优：珊瑚红 `#F77866` → 低亮红 `#D94040` → 最终 `#C0392B` 暗沉红（Tim 版）。
- 文字亮度：`#C9D1D9` → `#EAEAEA`（亮白），`--muted` → `#888888`。
- 顶部栏 `rgba(22,27,34,0.75)` 暗色毛玻璃，mode-toggle 容器可见暗底。
- 答题卡预览强制白纸黑字（`.page` `#fafafa` + `color:#333`）。
- SVG 文字全系列 `fill:#111 !important`。
- 侧边栏 hover：黑遮罩 → 品牌红微光 `rgba(217,64,64,0.08)`。
- 按钮 hover：黑块 → 微光白 `rgba(255,255,255,0.08)`。
- Kimi 补全 1460 行组件级暗色覆盖（`.panel`/`.block-chip`/`.answer-key-editor` 等）。

### Bug 修复
- `CreateExamGroupModal`：修复重复 `error`/`setError` 声明导致 tsc 编译失败。
- 学生端趋势图：修复 `/api/scores/me` 返回 DESC 排序导致折线图时间倒序（改为 `[...data].reverse()`）。
- Chart.js 颜色：修复 `var(--brand)15` 拼接为非法 Canvas 颜色。
- `update.sh` 重写：Node 自动探测 + 分支安全 + 跨平台进程管理。

### 工程化改进
- 后端路由拆分：14 条分析路由提取为 `routes/analysis.ts` + 3 个共享模块。
- Zod 请求校验：`POST /api/cards`、`POST /api/exams`、`PATCH /api/users/me/settings`、`POST /api/analysis/cross-exam/groups`。
- 文件上传魔数校验（PNG/JPEG/BMP/TIFF）+ MIME 预过滤。
- DB 性能索引 v12：`student_scores` 复合索引 + `question_scores` 复合索引。
- SQL 动态 UPDATE 白名单校验。
- 统一错误码 `ApiError` 枚举 + 中文提示。
- GitHub Actions CI 工作流（typecheck + test + build）。
- `AutoBackup`：考试关闭后自动拷贝 DB 到 `data/backups/`。

### 答题卡模板
- 新增辽宁新高考政治/历史/地理模板（16 单选 × 3 分 + 主观题 52 分，满分 100）。

## v1.7.1 (2026-06-30) — 网上阅卷能力补全

### 网上阅卷队列

- 新增 `GET /api/review/exams/:examId/blocks`：按大题块汇总待阅/已阅数量。
- 增强 `GET /api/review/exams/:examId/block-crops`：返回学生姓名，供阅卷队列展示。
- 新增 `POST /api/review/exams/:examId/block-crops/:cropId/submit`：提交题块分数、更新切块状态、重算总分与排名。
- 新增 `ReviewService`：题块汇总、分数 upsert、排名重算。
- 教师成绩详情页新增 **网上阅卷** Tab（`OnlineReviewPanel`）：左侧题块列表 + 右侧切块图片与逐题打分。

### 状态流转

- 切块默认 `ready`（待阅）→ 提交后 `reviewed`；可标记 `disputed`（争议）。

### 暗色模式视觉升级

- **答题卡预览**：暗色 UI 下 `.page` 保持白纸黑字（`#ffffff` 背景 + `color-scheme: only light`），不再继承深色表面色。
- **SVG 文字**：将全局浅色 `fill: #EAEAEA` 改为仅作用于 `.page` 内的 `#111` 黑字，修复预览文字几乎不可见的问题。
- **对比度**：`--text-secondary` / `--muted` 调亮，次要文字在暗色背景下更易读。
- **网上阅卷**：`OnlineReviewPanel` 侧栏、题块列表、图片区与打分输入框暗色适配。
- **工程清理**：删除 `styles.css` 末尾约 1000 行重复的暗色规则块。

### 分数统计图修复

- **箱线图交互**：分数统计分布 图中班级柱形可点击，联动顶栏班级筛选；补传 `selectedClassId` 修复高亮不更新。
- **图例与可读性**：新增极值/四分位/中位/均值图例，加粗坐标与柱形对比度，暗色模式下提升箱线图与分数段分布可视性。
- **成绩变化曲线**：分析页考试列表下方恢复 `AnalysisTrend`（重构后曾丢失未渲染）。
- **演示校验脚本**：修正上次考试对比用例（应对「演示-数学」而非「数学月考」发起请求）。

### 合并 main（v1.6.4 / v1.6.5）

- **背景图 API**：恢复 `GET /api/app/background` 与 `POST /api/users/me/background`。
- **设置保存崩溃**：`PATCH /api/users/me/settings` 改为读取 `req.body`（非 `validatedBody`）。
- **exam_groups 列补齐**：SQLite / MariaDB 新增 migration v15，补齐 `source` 等缺失列。
- **前端防御性加固**：`ScoreDetailPage`、`AccountMenu`、`App` 对设置返回值增加 null-safe guard。

## v1.7.0 (2026-06-30) — 成绩分析补全与学生学期对比

### 成绩分析补全

- 实现 `GET /api/analysis/exams/:examId/previous`：对比上一场同科目考试，返回均分/及格率变化。
- 修复 `findPreviousExam`：`grade_id` 为 NULL 时正确匹配；日期回退使用 `exam_date → start_time → created_at`。
- 教师成绩详情「概况」Tab 展示上次考试对比条（均分变化、及格率变化）。

### 学生端分析增强

- 新增 `GET /api/scores/me/semester-comparison`：按学年学期（8月~1月为第一学期，2月~7月为第二学期）汇总成绩。
- 学生成绩页新增学期对比 Tab，柱状图展示各学期/各科均分。
- 学生端雷达图与排名趋势可下拉切换考试/大考组/学期三种维度。

### iOS 15 Safari 兼容（基于 #141）

- Vite web 构建目标设为 `es2020 + safari15`，确保 JS 在 iOS 15 / macOS Safari 15+ 上可解析运行。
- 修复 `Array.prototype.at` 在 iOS 15 上不可用导致 白屏 的问题。
- `src/components/WebCompat.tsx`：Safari 专用兼容检测与提示横幅。

### 工程清理

- 删除 `.tsbuildinfo` 缓存，确保类型检查从零开始。



## v1.6.5 (2026-07-01) — iOS 15 Safari 兼容与错误边界 (#141)

### Web SPA 兼容性

- **iOS 15 / Safari 15 降级编译**：Vite web 构建目标设为 `es2020 + safari15`（`vite.config.ts`），搭配 `package.json` 中 `browserslist: "iOS >= 15, Safari >= 15"`，确保产出 JS 在 iOS 15 Safari 上可解析运行。
- **Runtime polyfills**：新增 `src/apps/answer-card/client/polyfills.ts`，在 `main.tsx` 最顶部加载，补丁 `Object.hasOwn` 和 `structuredClone`（iOS 15.0-15.3 缺失这两个 API）。
- **无痕浏览 localStorage 容错**：`App.tsx` 中主题读写的 `localStorage.getItem/setItem` 包裹 `try/catch`，避免 iOS Safari 隐私模式下抛出 `SecurityError` 导致白屏。

### ErrorBoundary

- **新增 `ErrorBoundary.tsx`**：React class 组件包裹 `<AuthProvider>` + `<App />`。任意组件渲染异常时展示「页面加载失败」恢复界面，含错误信息和「刷新页面」按钮，替代原有空白页。

### 依赖清理

- `package-lock.json` 轻量化：移除 `@electron/windows-sign`、`electron-winstaller`、`postject` 等不必要 peer 依赖，标记 `@types/node` / `@types/react` / `csstype` / `react` 等为 `devDependencies`。

## v1.6.4 (2026-07-01) — 背景图恢复与设置保存崩溃修复

### Bug 修复

- **背景图不显示**：`GET /api/app/background` 和 `POST /api/users/me/background` 路由在 v1.6.0 数据库重构中被意外删除，导致 CSS `body.has-bg-image::after` 请求 404 JSON 而非图片数据。现已恢复两个路由。
- **保存设置时服务端崩溃**：`PATCH /api/users/me/settings` 在 v1.6.3 修复时写入了 bug — handler 从 `(_req as any).validatedBody` 读取请求体，但 `validateBody` 中间件将校验后数据写入 `req.body`（而非 `validatedBody`），导致 `body` 始终为 `undefined`，访问 `body.scoreDisplayMode` 时报 `TypeError: Cannot read properties of undefined`。成绩详情页切换显示模式（偏差值/Z值/百分位）或账号设置保存时均会触发此崩溃。**修复**：改为读取 `(_req as any).body`。
- **SQLite / MariaDB `no such column: source`**：老数据库（v1.6.0 初期创建的）`exam_groups` 表缺少 `source`、`description`、`start_date` 等列（schema 已更新含这些列，但 `CREATE TABLE IF NOT EXISTS` 不会重建已存在的表；migration v8 若在列补齐逻辑加入前已被标记为"已应用"则跳过补齐）。双数据库均新增 migration v15（SQLite: `migrations.ts` + MariaDB: `mysql.ts`）确保所有缺失列在启动时补齐。
- **前端防御性加固**：`ScoreDetailPage.tsx`、`AccountMenu.tsx`、`App.tsx` 中对 `/api/users/me/settings` 返回值的访问增加了 null-safe guard。

## v1.6.3 (2026-06-29) — 暗色主题完善与登录页隔离

### 暗色模式按钮修正

暗色模式下按钮颜色从与亮色一致的亮粉红修正为沉稳暗红色，移除高光效果。

- `[data-theme="dark"]` Brand 色板：
  - `--brand`: `#F05060` → `#C0392B`（深暗红）
  - `--brand-light`: `#FF7080` → `#D44637`
  - `--brand-dark`: `#D03040` → `#96281B`
  - `--brand-glow / --brand-soft / --brand-tint`：对应调暗
  - `--shadow-brand / --shadow-brand-lg`：减弱发光（opacity 从 0.30/0.35 降至 0.15/0.18）
- 移除按钮高光：
  - `.primary-button::after` → `background: none`
  - `.mode-toggle button.active::after` → `background: none`
  - `.answer-key-row button.active::after` → `background: none`
- `.primary-button:hover:not(:disabled)` 不再 `filter: brightness(1.05)`

### 账号区域暗色背景适配

暗色模式下账号菜单和账号管理面板的背景从灰色残余修正为深色。

- `.account-menu-trigger`：暗色下 `background: var(--surface-raised)`（原 `rgba(255,255,255,0.65)` 在暗色下显示为灰白块）
- `.account-form-grid / .account-import-box / .class-column / .score-card`：暗色下 `background: var(--surface)`
- `.account-search`：暗色下 `background: var(--surface-raised)`
- `.class-list-item / .roster-item / .student-search-item`：暗色下适配背景、文字和 hover 边框色

### Web / Scanner 登录页隔离

Web 教师/学生端登录页错误地包含了扫描端的「服务器连接」和「API Key」输入框。

- **`LoginPage.tsx`**：恢复为老版本，仅含用户名 + 密码 + 记住我 + 使用说明，用于 Web 端
- **`LoginPageScanner.tsx`**（新建）：含远端服务器配置（URL + API Key + 测试连接），标题改为「答题卡扫描端」，仅扫描端使用
- **`ScannerApp.tsx`**：登录页改为 `import { LoginPageScanner }`

### 删除夜间模式可控开关

夜间模式已工作稳定，无需再通过账号设置中的「实验性」复选框来隐藏主题切换按钮。

- **App.tsx**：删除 `darkModeEnabled` state 与 `{darkModeEnabled && (...)}` 条件包裹，主题切换按钮常驻 Tab 栏
- **AccountMenu.tsx**：删除 `darkModeEnabled` / `setDarkModeEnabled` props，删除「夜间模式（实验性）」复选框和 ⚠ 警告文字
- `theme` useEffect 简化：直接 `setAttribute("data-theme", theme)`

### Bug 修复

- **保存设置报 「API route not found」**：`PATCH /api/users/me/settings` 路由在服务端缺失，现已添加 `GET`/`PATCH` 两个处理函数，使用 `UpdateUserSettingsSchema` 校验，直接更新 users 表
- **新建答题卡后列表不刷新**：`createCard` 中 `refreshCards()` 移到 `finally` 块确保总被执行，同时给 `examAction === "link"` 路径加 try-catch 防止关联失败中断刷新
- 与 main 分支的 `styles.css` 合并冲突已自动解决

## v1.6.2 (2026-06-29) — 大题切块与扫描端打包修复

### 大题作答图片切块

- native `answer-card-recognizer` 新增 `--crops-dir <dir>`，识别成功后复用 marker 匹配与透视校正结果，在 warped A4 图上按 `layout.pages[].blocks[]` 裁剪大题图片。
- 裁剪区域优先使用 `frameRect`，没有时退回 `rect`，默认扩展 2.5mm padding，并 clamp 到页面范围内；同一大题跨页时生成多张续页图片，不做跨页拼接。
- 识别 JSON 新增 `blockCrops` manifest，包含 `blockId/blockTitle/blockType/pageNumber/segmentIndex/questionNumbers/rect/path/widthPx/heightPx/dpi`。
- 服务端新增 `AnswerBlockCropService` 与 `answer_block_crops` 表，统一索引普通阅卷 `scan_records` 与扫描仪 `twain_scan_records`。
- 批量阅卷在 `ExamRepository.addScanRecord()` 返回记录 ID 后持久化切块；扫描仪 OCR 以 `twain_scan_record` 为 source 写入切块。
- 学生成绩详情与教师个别改分页新增“大题作答图片”区域，点击题目可按 `questionNumbers` 定位到对应大题块；缺少切块时沿用整页答题卡预览。
- 新增 `GET /api/answer-block-crops/:cropId/image`，并预留 `GET /api/review/exams/:examId/block-crops` 供网上阅卷队列读取题块、学生、分数和状态。

### 扫描端打包修复

- 修复 Electron 扫描端启动时报 `ENOENT, dist\scanner\index.html not found in app.asar`：scanner 构建完成后将 `index-scanner.html` 规范化为 `dist/scanner/index.html`。
- 移除未使用的 `localtunnel` 运行依赖，消除 electron-builder 的 `localtunnel@undefined` 依赖路径警告。
- x64 打包脚本继续通过 `-c.electronDist=node_modules/electron/dist` 复用本机 Electron；ia32 打包不再复用 x64 Electron，改为下载/使用真正的 32 位 Electron 运行时。
- 已验证 `release/win-unpacked/答题卡扫描端.exe` 为 x64，`release/win-ia32-unpacked/答题卡扫描端.exe` 与 ia32 `better_sqlite3.node` 为 x86。
- ia32 Electron 打包后建议执行 `npm run native:rebuild:node` 恢复开发环境 Node 版 `better-sqlite3`。

### 版本号

- `package.json` / `package-lock.json` 更新为 1.6.2，README 发布文件名同步更新。

## v1.6.1 (2026-06-28) — Web/Scanner 构建分离

### 构建拆分

代码库拆分为两个独立的 Vite 构建目标：

```
v1.6.0:  dist/client/ (全在一起)
v1.6.1:  dist/web/ (教师+学生) + dist/scanner/ (扫描端)
```

- **Web 构建** (`vite build --mode web` → `dist/web/`)：教师 + 学生页面，**不含 ScannerPanel 代码**，部署到服务器
- **Scanner 构建** (`vite build --mode scanner` → `dist/scanner/`)：仅 ScannerPanel，打包进 Electron 桌面端
- **入口文件**：`index.html` (Web) / `index-scanner.html` (Scanner)，各含独立 `main.tsx` / `main-scanner.tsx`
- **ScannerApp.tsx**：新建独立扫描端组件，含答题卡选择 + 扫描面板 + 结果预览，无设计/分析/账号等 Tab
- **App.tsx**：移除 ScannerPanel 导入和使用（web 模式不需要）

### 扫描端重构：答题卡选择 + 工作台

- **双屏路由**：`CardSelectPage`（选卡）→ `ScannerWorkspace`（扫描）
- **CardSelectPage.tsx**：对齐 ExamSelectPage 风格
  - 单科/大考双 Tab 切换
  - 搜索框（按 ID 或名称搜索）
  - 学科下拉筛选
  - 表格列表（答题卡名称 / 科目 / 日期）
  - 大考 Tab：展开显示下辖考试列表，点击选择对应答题卡
- **ScannerWorkspace.tsx**：扫描工作台
  - TWAIN 扫描仪直扫（复用 ScannerPanel）
  - 文件/目录导入阅卷（复用 grading API，含 GradingResults 展示）
  - 顶栏返回按钮

### 学生端 Bug 修复

- **成绩天梯无法显示**：`/api/ladder/*` 路由已定义但未在 `server/index.ts` 中 mount，所有请求落入 SPA fallback 返回 HTML
  - 修复：添加 `import ladderRoutes` 并 `app.use("/api/ladder", ladderRoutes)`
- **跨考累计 JSON 报错**：同上根因，修复后天梯三种维度（单科/大考/跨考）均可正常查询

### 废弃：学生端 / 教师端 Electron 打包

- 删除 `electron:pack:student`、`:teacher` 以及所有 ia32 变体脚本
- 教师/学生功能统一通过 Web 构建访问，Electron 只保留扫描端
- 删除 `scripts/package-variant.ts` 引用（v1.7.0 已删除该文件）
- 删除 `VITE_PROJECTX_VARIANT` 编译时变量，改用 `VITE_BUILD_TARGET`

### Electron 精简

- `electron/main.cjs`：移除 variant 体系，固定为扫描端
- 只加载 `dist/scanner/`，固定 `PROJECTX_ENABLE_SCANNER=1`
- 包名改为「答题卡扫描端」

### 后端适配

- 默认客户端目录从 `dist/client` 改为 `dist/web`
- Ubuntu 服务器打包脚本同步更新
- 移除 `PROJECTX_VARIANT` 配置项

### Persona 简化

- 管理员在 Web 端可切换「教师」/「学生」身份
- 移除「教师扫描端」persona（扫描端独立使用，无需切换）
- `AuthContext.tsx` 使用 `VITE_BUILD_TARGET` 判断 persona 可用性

## v1.6.0 (2026-06-27) — 客户端拆分 + 运行时身份切换

### 架构：从单体 Electron 到独立客户端

教师扫描端、教师端、学生端各自独立，统一通过 HTTP API 通信。

```
v1.5.5:  单一 Electron 进程（设计+扫描+阅卷 全在一起）
v1.6.0:  扫描端(Electron) ←→ 服务端(API) ←→ 教师端(WEB) / 学生端(WEB)
```

### 运行时 Persona（AuthContext 扩展）

- **管理员可在账户下拉菜单切换身份视图**：扫描端 / 教师端(学科老师/班主任/学年主任) / 学生端
- 切换即时生效，无需重启
- persona 存 localStorage，登录恢复
- 教师/学生固定身份，不可切换

**文件**：`AuthContext.tsx`（新增 type `AppPersona` / `TeacherRoleOverride` / `setPersona` / `availablePersonas`）
**文件**：`AccountMenu.tsx`（新增「查看身份」区域，仅管理员可见）

### 登录页：远端配置 + 本地模式

- 新增折叠面板「服务器连接（可选）」：输入服务器地址、API Key、测试连接
- 不填 = 纯本地模式（所有数据存本地 SQLite）
- 填了 = 教师/学生功能走远程 API
- 服务器地址和 API Key 存 localStorage
- `api.ts` 中 `getApiBase()` 改为运行时读取 localStorage

**文件**：`LoginPage.tsx`（重构，新增 Globe + 连接测试）
**文件**：`api.ts`（`API_BASE` 常量 → `getApiBase()` 函数，同时自动附带 X-Api-Key 头）

### API Key 认证体系

**新建表**（migration v11）：

```sql
CREATE TABLE api_keys (
  id, name, api_key UNIQUE, scope DEFAULT 'scanner', is_active, created_by, created_at
);
```

- `ensureDefaultAdmin()` 时自动生成一条 scanner key
- 管理 API：`GET/POST/PUT/DELETE /api/admin/api-keys`
- 中间件：`src/server/middleware/api-key.ts`（从 `X-Api-Key` header 校验）
- scope `scanner` 的 key 仅能访问 `/api/scanner/*`

### 扫描上传端点

**文件**：`src/server/routes/scanner-upload.ts`

| 方法 | 路径 | 说明 |
|------|------|------|
| `POST` | `/api/scanner/upload/sessions` | 创建扫描会话 |
| `POST` | `/api/scanner/upload/sessions/:id/pages` | 上传扫描页（multipart） |
| `POST` | `/api/scanner/upload/sessions/:id/complete` | 标记完成 |
| `GET` | `/api/scanner/upload/sessions/:id/status` | 查询状态 |

双鉴权：`apiKeyAuth`（高优先级）+ `authMiddleware`（低优先级，任一通过即可）

### ScannerPanel：本地/远程双模

- 新增「本地存储」←→「上传服务器」切换按钮
- 本地模式：行为不变，扫描结果存本地 SQLite
- 远程模式：扫描完成后自动逐页上传到服务端
- 上传进度实时显示（上传中/完成/失败状态）
- 模式选择存 localStorage（`projectx_scanner_mode`）

**文件**：`ScannerPanel.tsx`（新增 `Upload`/`Database` 图标，`scannerMode` 状态，`uploadToRemote()` 函数，上传状态指示器）
**文件**：`twain_scan_records` 表新增 `uploaded INTEGER DEFAULT 0` 字段

### App.tsx 运行时 Variant

- `appVariant` 从 compile-time `import.meta.env.VITE_PROJECTX_VARIANT` → runtime `useAuth().persona`
- `hasNativeScanner` 通过 `navigator.userAgent` 检测 Electron 环境
- 扫描 TAB 可见性 = persona 允许 + grading 权限 + 本地有扫描硬件
- WEB 模式（浏览器）自动隐藏扫描 Tab

### 数据库

- 新增 `api_keys` 表（v11 migration）
- `twain_scan_records` 新增 `uploaded` 列
- 两份 schema 同步更新：`schema.sql` + `schema.mariadb.sql`

### 端口默认值改为 443

所有默认 MariaDB 端口 3306 → 443（适配仅开放 22/80/443 的防火墙场景）

### 版本号

- `package.json` 1.5.5 → 1.6.0

## v1.5.5 (2026-06-27)数据库重构
### 新增文件

| 文件 | 说明 |
|------|------|
| `src/apps/answer-card/client/styles.css` | 新增 ~300 行：CSS 变量、底部导航样式、480px 断点全部规则、横屏适配、暗色模式配套 |
| `src/apps/answer-card/client/App.tsx` | 新增 `mobileNavItems` useMemo + 底部导航 `<nav>` JSX + `ReactElement` 类型导入 |
| `index.html` | viewport meta 升级 + 3 个新 meta 标签 |

### 版本
- v1.5.2 → v1.7.3

## v1.5.2 (2026-06-26) — 数据库双后端架构

### SQLite → MySQL 双后端迁移

本项目从单机桌面端向 B/S 服务端架构演进的第一步：所有 Repository / Service / Route / Middleware 已全面异步化，支持通过环境变量切换 SQLite 或 MySQL 后端。

- **双后端适配器**（`db/mysql.ts`）：统一 `DbAdapter` 异步接口——`get()` / `all()` / `run()` / `exec()` / `transaction()`
  - MySQL 模式：`mysql2` 连接池（连接数上限 20）、事务通过 `PoolConnection` 实现
  - SQLite 模式：内部 better-sqlite3 同步调用，对外暴露 async 接口，**完全兼容原有行为**
  - 环境变量控制：不设 `PROJECTX_MYSQL_HOST` → 自动回退 SQLite，零配置零影响
- **新增 `db/schema.mysql.sql`**：完整 MySQL 建表脚本，InnoDB 引擎、utf8mb4、AUTO_INCREMENT、外键约束、30+ 索引，与 SQLite schema 一一对应
- **6 个 Repository 全量异步化**：
  - `UserRepository`（39 方法）、`AnalysisRepository`（34 方法）、`CardRepository`（22 方法）、`ClassRepository`（17 方法）、`ExamRepository`（15 方法）、`ScoreRepository`（4 方法）
  - SQL 从 `db.prepare().get()` 迁移为 `await db.get()`，事务从 sync callback 迁移为 async `db.transaction(async (tx) => {...})`
  - `INSERT OR REPLACE` 在 MySQL 端自动转换为 `ON DUPLICATE KEY UPDATE`（adapter 内透明处理）
- **6 个 Route 文件异步化**：`classes.ts`、`scores.ts`、`teachers.ts`、`users.ts`、`export.ts`、`score-editing.ts`——Express handler 全部改为 `async (req, res)`，内部调用 `await repo.xxx()`
- **2 个 Service 异步化**：`AuthService.ts`（`getUserByToken`、`login` 等核心方法）、`AssignedScoreService.ts`（赋分公式管理）
- **1 个 Middleware 异步化**：`middleware/auth.ts`——`attachUser()`、`authMiddleware()`、`getCurrentUserHandler()`、`optionalAuth()` 全部改为 async
- **App Server 局部迁移**：`app server/index.ts` 中全部 Repository 调用加 `await`，3 处 `db.transaction()` 拆为顺序 async 调���，`card-layout.ts` 中 `findCardForLayout` → async
- **Scanner DB 保持 SQLite**：`scan-store.ts`（19 处 `.prepare()`）和 grading pipeline 中的 `INSERT OR REPLACE` 保持 SQLite 原样，扫描流水线独立运行

### 依赖
- 新增 `mysql2: ^3.14.0`
- 保留 `better-sqlite3: ^12.11.1`（SQLite 回退 + scanner.db）

### 前端性能优化

- **`transition: all` 替换**：~30 处全局 `transition: all 0.3s` 替换为精确属性列表（`background`、`color`、`border-color`、`box-shadow`），消除 backdrop-filter 无效重算，减少帧间重排开销
- **毛玻璃 GPU 优化**：`.liquid-glass` 和 `.liquid-glass-strong` 增加 `will-change: backdrop-filter`，让浏览器预分配 GPU 资源；`.sidebar` 增加 `contain: paint layout style`，隔离渲染区域
- **CSS 变量别名**：新增 `--primary: var(--brand)`、`--bg-secondary: var(--surface-raised)`、`--bg-accent: var(--brand-soft)`、`--border: var(--line-strong)`，解决多个组件引用未定义变量导致的暗色模式渲染异常

### Bug 修复

| 修复项 | 文件 | 说明 |
|--------|------|------|
| 表名不一 | `AnalysisRepository.ts` ×2 | `exam_group_items` → `exam_group_members`（与 schema v8 对齐） |
| 列名错位 | `app server/index.ts` | 主观题 `question_id` 误写入 `block_id` 列 → INSERT 列宣言改为 `question_id` |
| 默认值不一致 | `migrations.ts` ×2 | `score_display_mode`: `'deviation'` → `'zscore'`；`export_templates.name`: `'Untitled'` → `'未命名'` |
| localStorage 写错值 | `App.tsx:529` | 关闭夜间模式后仍写入 `"dark"` → 改为写入 `effectiveTheme` |
| 组件白色硬编码 | `CreateExamGroupModal.tsx` ×4、`GroupExportModal.tsx` ×2 | `#fff` 背景改为 `var(--surface)`，品牌按钮色改为 `var(--brand)` |
| 合并冲突冗余 | `CreateExamGroupModal.tsx`、`GroupExportModal.tsx` | 清除 `<<<<<<<`/`>>>>>>>` git 冲突标记 |

### 版本
- v1.5.1 → v1.5.2

## v1.5.1 (2026-06-25) — 学生端升级

### 学生端全面升级

- **个人成绩趋势分析（纵向）**：新增折线图展示学生各科历次考试成绩变化趋势，支持多学科同时对比、班级均分/年级均分参照线开关。使用 Chart.js 渲染，学科标签可交互筛选
- **学科横向对比（薄弱学科识别）**：雷达图 + 详情表格，聚合本学期全部考试数据，按各科平均分与班级均分差距自动标注薄弱学科。支持趋势方向（进步/退步/稳定）图标标识
- **AI 个人分析**：两种模式
  - **单场分析**：在成绩列表展开某场考试后，点击「AI 分析」按钮调用教师端现有 AI 接口
  - **整体分析**：综合学生全部考试成绩，生成个性化学习建议和薄弱点分析
- **学生自配 AI 服务商**：复用已有 `ai_providers` 系统，学生可在 AI 分析 Tab 中自行填写 API Key 和模型配置（支持 DeepSeek / OpenAI 兼容 / Gemini），费用由学生个人承担
- **综合仪表盘 UI**：从单一成绩列表重构为混合式布局——顶部统计概览卡片（考试数/平均分/学科数/最佳/待提升），Tab 导航切换四个功能模块

### 新增后端 API

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/api/scores/me/trends` | 学生成绩趋势数据（含班级/年级均分） |
| `GET` | `/api/scores/me/subject-comparison` | 学科横向对比分析（含薄弱学科标注） |
| `POST` | `/api/scores/me/ai-analysis` | 学生个人 AI 整体分析 |

### 新增类型
- `StudentTrendPoint`：趋势数据点（总分、班级均分、年级均分、排名、百分位）
- `SubjectWeaknessItem`：学科薄弱分析结果（考试次数、平均分、班级均分差距、趋势方向）
- `StudentAiAnalysisRequest`：学生 AI 分析请求

### 数据库
- 无新增表，复用已有 `ai_providers` 表

### 依赖
- 新增 `chart.js` + `react-chartjs-2`

### Bug 修复
- **折线图数据对齐**：不同学科的考试名不一致时，之前按数组索引对齐导致数据点错位，现改为按考试名映射到共享 labels
- **新路由认证缺失**：`POST /api/scores/me/ai-analysis` 移入 `scores.ts` 路由器，自动享受 `authMiddleware` 保护
- **SQL 列不存在导致 500**：`ScoreRepository.getStudentTrendData()` 引用了 `class_students.is_active` 列，该列不存在；修复为移除虚假列引用、`JOIN` 改为 `LEFT JOIN` 子查询处理多班级、学生无班级时 classAvg 返回 NULL
- **学生可越权访问教师分析接口**：`getVisibleExamIds()` 对学生返回 `null`（全部可见），导致学生可调用任意考试的 AI 分析接口。修复：`requireExamAccess` 中增加学生分支，仅放行 `hasScore()` 为 true 的考试
- **学生通过 hasScore 可越权删除考试/查看全班数据**：`requireExamAccess` 的学生分支对所有方法（GET/DELETE/...）通行。修复：学生分支仅允许 `POST /.../ai-analysis`，其余方法返回 403
- **AI 单场分析按钮在 auth 强制模式下永久 403**：`POST /api/analysis/exams/:examId/ai-analysis` 经过 `analysisGate` 要求 `grade:read`，学生只有 `score:read`。修复：新增 `POST /api/scores/me/exams/:examId/ai-analysis`（挂载在 scores router 下，无 analysisGate），前端 `AiAnalysisForExam` 改为调用该端点
- **整体 AI 分析后端对接错误**：`POST /api/scores/me/ai-analysis` 原设计向 llmclient 发送 `examId: 0` + `studentAnalysis: true`，但 llmclient 仅支持 exam-scoped 请求。修复为直接用服务端已有的趋势数据生成文本分析报告，不再调用 llmclient；待 llmclient 支持学生分析后可切换回
- 清理未使用的 import

### 新增后端 API
| 方法 | 路径 | 说明 |
|------|------|------|
| `POST` | `/api/scores/me/exams/:examId/ai-analysis` | 学生单场考试 AI 分析（绕过教师端 RBAC gate） |

### 版本
- v1.5.0 → v1.5.1

## v1.5.0 (2026-06-24) — 稳定版

### 跨考入口 & 排名修复
- **三选一紧凑切换**：考试选择页右上角 toggle 改为 [单科 | 大考 | 跨考]，跨考不再单独占一个按钮
- **跨考内联化**：跨考试总分统计直接嵌入 ExamSelectPage，不再跳出独立页面，无需「返回」操作
- **按周预览**：跨考「按日期打包」模式新增实时考试预览，切换日期即刻看到该周包含哪些考试
- **日期/按钮对齐**：跨考面板日期输入框与统计按钮统一基线对齐
- **全局并列排名修复**：所有排名从顺序排名改为同分并列排名（1,2,2,4,5...），覆盖跨考总分、大考排名、单科排名、导出表格等全部场景
- **competitionRank 提取**：排名工具函数从 `denseRank` 重命名为 `competitionRank`（更准确），提取到 `src/shared/ranking.ts` 避免 AnalysisRepository 与 exam-groups 代码重复
- **表名统一**：AnalysisRepository 从 `exam_group_items` 改为 `exam_group_members`，消除迁移后新装环境表缺失导致的跨考功能不可用
- **列表隔离**：按 `source` 列隔离大考列表（`NULL`/`'manual'`）与跨考已存组列表（`'cross-manual'`/`'week'`），避免互相泄漏
- **删除确认**：跨考已存组删除增加确认弹窗（显示关联考试数），考试管理大考删除支持级联考试选项
- **周预览口径对齐**：前端周预览日期取值与后端 `COALESCE(exam_date, created_at)` 对齐，无答题卡日期考试不再遗漏
- **名次变化修复**：上次考试排名（preRankMap）改用并列排名，消除同分场景下名次变化计算偏差
- **死代码清理**：删除已内联但未删除的 CrossExamTotalPage.tsx (424行) 和 migrations.ts 中未调用的 createExamGroupsIfMissing
- **暗色主题**：跨考删除确认弹窗改用 CSS 变量，暗色模式下不再白框刺眼

### 大考（Exam Group）功能

- **大考组 CRUD**：支持创建「大考合集」将多场单科考试组织为一个逻辑大考（如"2026高考摸底大考"包含语数英物化生）
- **关联考试管理**：创建时可选择关联已有考试，创建后也可增删成员考试，支持拖拽排序
- **大考内新建考试**：可直接在大考合集中快速创建新考试并自动关联
- **大考分析视图**：概览 Tab 展示各科参数卡片网格（人数/均分/最高/最低/标准差/及格率/优秀率），成绩 Tab 提供跨科横向排名表
- **跨科排名**：按总分排名显示校排/班排，每科单独显示原始分/赋分/校排/班排，支持班级筛选和「仅全科参加」开关
- **总分模式**：可按原始分或赋分计算总分排名
- **大考标签**：支持月考/期中/期末/模考/统考标签分类
- **考试选择页大考入口**：新增「单科考试」/「大考」分类切换
- **考试管理页大考入口**：考试管理 Tab 新增单科/大考模式切换，支持大考列表管理

#### 数据库
- 新增 `exam_groups` 表（name, description, grade_id, tag, status, is_official, total_score_mode, only_full_participants）
- 新增 `exam_group_members` 表（group_id, exam_id, sort_order）
- Migration v8 幂等创建

#### API
| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/api/exam-groups` | 大考列表 |
| `POST` | `/api/exam-groups` | 创建大考 + 关联考试 |
| `GET` | `/api/exam-groups/:groupId` | 大考详情含成员列表 |
| `PUT` | `/api/exam-groups/:groupId` | 更新大考信息 |
| `DELETE` | `/api/exam-groups/:groupId` | 删除大考（级联，不删考试） |
| `POST` | `/api/exam-groups/:groupId/exams` | 批量关联考试 |
| `DELETE` | `/api/exam-groups/:groupId/exams/:examId` | 移除关联 |
| `PUT` | `/api/exam-groups/:groupId/exams/sort` | 批量更新排序 |
| `GET` | `/api/exam-groups/:groupId/overview` | 大考概览（各科参数） |
| `GET` | `/api/exam-groups/:groupId/rankings` | 跨科总分排名 |
| `POST` | `/api/exam-groups/:groupId/export` | 导出 ZIP（总览+各科小分） |

### 导出增强

- **单科导出新增可选胶囊**：`客观题小分` 和 `主观题小分`，可选加入导出列
- 客观题小分：拉展该科所有客观题得分（Q1/Q2/...），含每题满分标注
- 主观题小分：拉展该科所有主观题得分（S1/S2/...），含每题满分标注
- 胶囊颜色分类：基础(蓝)/分数(绿)/排名(橙)/题目(紫)
- **大考导出（ZIP）**：总览表（跨科排名+各科原始分/年排/班排）+ 各科详细小分 Excel 文件
- 导出可选：是否包含客观题小分、主观题小分、选择导出哪些科目

### 前端组件
- `CreateExamGroupModal`：创建/编辑大考弹窗，含考试搜索选择器
- `ExamGroupDetailPage`：大考分析视图（概览+成绩 Tab）
- `GroupExportModal`：大考 ZIP 导出配置弹窗
- `ExamSelectPage` 更新：新增单科/大考分类切换
- `ExportModal` 更新：新增客观题小分/主观题小分胶囊列
- `App.tsx` 集成：大考创建模态框、大考分析视图、考试管理双模式

### 跨考试总分分析（合并自 main）

- **CrossExamTotalPage**：三种模式（按周自动打包 / 手动选考试 / 选择已存大考组）计算跨考总分排名
- 按日期范围自动关联一周内的考试，快速生成一周考试包总分
- 支持仅全科参加、仅部分参加等出席模式筛选
- 考试选择页新增「跨考总分」快捷入口
- API: `GET/POST/DELETE /api/analysis/cross-exam/groups`, `POST /api/analysis/cross-exam/total`
- DB: `exam_groups` 表新增 `source`/`start_date`/`end_date` 字段兼容两种用途

### 备案合规
- **ICP 备案信息**：登录页底部新增备案号展示（辽ICP备2026013340号 + 辽公网安备21020402001085号），`BeianFooter.tsx` 组件含工信部/公安备案双链接

### 性能优化
- **毛玻璃性能修复**：大量 `backdrop-filter: blur()` 改为 `opacity` 叠加，消除滚动/切换页面时的明显卡顿感（#115）

### Bug 修复
- **暗色主题残余硬编码**：CreateExamGroupModal、GroupExportModal 内联白色背景改为 CSS 变量，修复暗色模式下弹窗白块（#113）

### 开发者工具
- **Demo 测试数据集**：新增 `testdata/demo-exams/`，含可导入备份 ZIP、CSV 片段、种子脚本和验证脚本，覆盖单科/大考/跨考/并列排名/缺考/名次变化/小分导出等全场景（#116）

### 教师角色细化
- **组长/科任/班主任严格区分**：后端数据范围过滤逻辑完善，真正实现 `subject_teacher`（本科目本班）、`head_teacher`（本班全科）、`grade_leader`（全年全科）三级隔离；修复相关数据库查询值名问题（#114）
### 版本
- v1.4.7 → v1.5.0

## v1.4.7 (2026-06-20)

### 教师细分角色（权限数据范围）

- **教师三种细分角色**：管理员可在「教师管理」中设置三种角色，登录后自动限定数据可见范围
  - **学科老师**（`subject_teacher`）：仅限本学科本人所教班级的考试与成绩
  - **班主任**（`head_teacher`）：仅限所管班级全部科目考试与成绩（限本年级）
  - **学年主任**（`grade_leader`）：全年级全科目，不受限制
  - 未设置细分角色的教师保持原全权限，向后兼容
- **后端数据范围过滤**：所有 `/api/exams`、`/api/analysis/exams/:id/*`、`/api/exams/:id` 端点自动根据 `teacher_role` 过滤可见考试
- **数据库**：`users` 表新增 `teacher_role TEXT` 列；自动 migration
- **管理员 UI**：用户管理列表新增「教师细分」列；新建/编辑表单增加角色下拉；教师管理面板增加角色选择

### 暗色模式全面修复
- 15 处硬编码 `background: #fff` 改为 CSS 变量 `var(--surface)`
- 所有 TSX 组件内联 `#fff` 背景统一替换为 `var(--surface)`
- 表单元素（input/select/textarea/checkbox）暗色适配
- 模态卡片、面板、编辑区暗色适配
- SVG 答题卡预览页暗色适配（CSS 变量 + style 双保险）
- 侧栏渐变、badge 标签、下拉菜单暗色适配
- 背景图在暗色模式下叠加 `brightness(0.45)` 遮罩
- 追加 ~90 行 `[data-theme="dark"]` 集中覆盖规则

### 账号设置重构
- 左侧分类导航栏：阅卷设置 / 客户端设置 / AI 设置
- 选中项品牌色高亮 + 左边框指示
- 右侧内容面板按 Tab 切换，独立保存按钮
- 默认展开"阅卷设置"

### Gemini SDK 完整修复
- `providers.py`: 修复用户配置 Gemini 时走错 OpenAI 路径的致命 Bug
- `ai-providers.ts`: Gemini 不再强制要求 Base URL
- 前端 Gemini 选中时隐藏 Base URL 输入框，显示提示文案
- "如何填写？"帮助卡片更新：Gemini 标注为"无需填写"
- 新增 Google AI Studio 获取 API Key 指引

### Bug 修复
- **Markdown 链接解码错误**：`UserGuidePage.tsx` 处理本地 .md 相对链接，阻止 Electron file:// 协议下的乱码
- **学生导入去年级列**：CSV 模板从 `年级,班级,学号,姓名` → `班级,学号,姓名`，后端自动从"几年几班"解析年级
- **学生管理滚动容器**：年级/班级/花名册三栏添加 `max-height` 内滚动，不再拉伸整个页面
- **ESC 全局退出**：ESC 关闭成绩分析 detail / 赞助页 / 使用说明页，聚焦输入框时跳过
- **自动保存提示圆角容器**：`.autosave-status` 改为圆角 pill 样式

### 答题卡设计增强
- **题块自动命名**："一、单选（10题 50分）"实时生成，`toChinese(n)` 算法支持 1-100，增删块/改题型/改题数/改分值时自动刷新
- **块级编辑同步**：修改块级题型/选项数时自动同步到所有逐题配置
- **每题配置默认折叠**：按需展开/收起，减少设计器面板高度

### 夜间模式开关
- 账号设置 → 客户端设置 → 新增「夜间模式（实验性）」复选框
- 默认不启用，标注"⚠ 实验性功能，存在严重视觉问题"
- 不启用时顶部栏隐藏主题切换按钮
- localStorage 持久化存储

### 版本
- v1.4.6 → v1.4.7

### 日间/夜间模式
- 新增主题切换按钮：位于顶部栏右侧，☀️/🌙 SVG 图标即按钮，点击即时切换
- 完整深色色板：品牌色、中性色阶、阴影、毛玻璃效果全部适配暗色背景
- `data-theme="dark"` 属性挂载 html，`color-scheme` 同步，系统表单元素自动暗色
- 设置持久化：localStorage 保存选择，刷新后保持

### Bug 修复
- **答题卡放大控件无效**：`width` 百分比在 flex 容器中仍被约束 → 改用 `transform: scale()` 缩放图片
- **背景图被遮挡（四次修复）**：`body::before{z:-1}` → `body.style.background` → `insertBefore+#root z-index` → 最终 `body::after` 浮层覆盖（内容面板 15+ 处 `background:#fff` 把视口填满，背景放哪层都没用，必须浮在最上面用半透明穿透）
- **背景图透明度可调**：checkbox 开/关 → range 滑块 0%~50%，滑块拖动即时生效无需保存
- **上传自定义背景图**：设置面板新增上传按钮，`POST /api/users/me/background`，存储到 `data/answer-card/backgrounds/`
- **手动改分后赋分自动重算**：`recomputeRankings()` 末尾追加 `AssignedScoreService.recalculateAll()`

### 数据库 & API
- 新增 `users.background_opacity REAL DEFAULT 0`（旧 `show_background` 列自动迁移）
- `GET /api/app/background` 优先返回用户自定义背景
- `POST /api/users/me/background` multipart 上传（5MB, image/*）
- settings API 新增 `backgroundOpacity` 字段

## v1.4.5 (2026-06-19)

### AI 服务商配置优化
- 账号设置中 AI 服务商「如何填写？」改为独立卡片弹窗（createPortal），不再叠在设置上
- 移除旧 AI API Key 输入框（已被 AI 服务商完全替代）
- Base URL 保存时自动补齐 `/v1` 路径
- 哈基米合并为 Gemini，下拉选项简化为 GPT/DeepSeek/Gemini
- 修复保存 Gemini 时报错 `NOT NULL constraint failed: ai_providers.user_id`
- AI 分析接口错误信息中文化：区分连接失败/超时/404

### 成绩修改 + 逐题明细
- 数据库新增 `answer_overrides` 表 + 成绩表新增手动修改追踪字段
- API: 学生搜索、逐题改分、修改答案批量重算、班级均分统计
- `ScoreFixPage`: 双模式→搜索→逐题改分/答案编辑，内嵌答题卡（点击放大）
- `StudentScoreDetail`: 点击成绩表行→子页面，逐题得分+班级均分率+答题卡
- 成绩 Tab 栏右侧「分数有问题？」按钮（仅教师/管理员）

### 弹窗遮挡修复
- `ScoreFixPage` 图片放大、`ScanPreviewModal`、`ImportCardModal`、`StudentScoreDetail` 全部 `createPortal`
### 分数段动态化
- 硬编码 0-59/60-69/... 改为按 10 分一段自动生成，末段截止满分
- 0 人分段自动隐藏，颜色按位置（首段红/末段绿）

### 弹窗遮挡修复
- `ScoreFixPage` 图片放大、`ScanPreviewModal`、`ImportCardModal`、`StudentScoreDetail` 全部 `createPortal`
- 修改答案后自动调用评分引擎重算全部分数+排名

## v1.4.0 (2026-06-18)

### 缺陷修复 (2026-06-19)
- 导入答题卡创建考试时科目存为拼音（如 wuli）→ 改为优先用 `subjectLabel`（中文名）
- 新建考试默认状态从 `draft` 改为 `active`，避免阅卷后状态异常
- 阅卷流程 `prepareLayoutForCard` 增加 `normalizeCard` 调用，旧卡阅卷自动修复 null 数值

### 答题卡预览改造 (2026-06-19)
- 答题卡预览从新窗口打开改为页内叠加弹窗：半透明背景蒙层(z-index:99999)，支持多页纵向滚动
- 新建公共组件 `ScanPreviewModal.tsx`：PDF 风格预览，缩略图导航，PgUp/PgDn/ESC 快捷键
- ScannerPanel 和设计模式阅卷结果均迁移到新组件，删除旧 `StudentDetailModal` 内联代码
- 分析-成绩表格新增「答题卡」列：每行显示蓝色「预览」链接，点击弹出答题卡图片
- 按学生过滤：API 通过 scan_records 插入顺序与上传文件时间排序对齐，只返回该学生的答题卡页
- 新增 API: `GET /api/scanner/exam/:examId/student/:studentId/scans` + `GET /api/scanner/grading-image/:cardId/:fileName`
- 修复: 原查 scanner.db（空库），现从 recognition/uploads/:cardId/ 读取实际文件
- 修复: grading 持久化 file_path 改为存 multer 实际路径（新阅卷生效）
- 单面答题卡不显示"正面/反面"标识

### 导入答题卡模板增强 (2026-06-19)
- 导入 `.projectx-card.json` 后弹出 `ImportCardModal` 确认卡片
- 可修改：科目、考试名称、考试日期（内联日历选择器）
- 考试关联三选一：不创建 / 创建考试（留空默认同答题卡名）/ 关联已有考试
- 后端 import 端点支持 override 字段 + 自动创建/关联考试

### 成绩查看大改造
- 新增「考试选择页」：按学年、年级、学科三级筛选，卡片网格展示考试，含人数/均分/状态预览
- 考试管理从分析子Tab独立为顶层「考试管理」Tab，位于设计右侧
- 成绩查看页新增班级选择器（右上角），5个子Tab：概况、成绩、考试分析、AI分析、得分率
- 概况Tab重写：信息卡片 + 分数段水平条形图 + 箱型图 + 上次考试对比条

### 成绩表格增强
- 成绩表格支持排序：全年级按校排，单班级按班排
- 新增「名次变化」列：对比上次同科考试，↑进步/↓退步箭头 + 颜色
- 新增「偏差值/Z值/百分位排名」三选一（账户设置切换）
- 新增 API: `/api/analysis/exams/:id/score-table`

### 赋分引擎
- 新增三种赋分公式：等比例转换、线性公式(raw×0.7+30)、自定义表达式
- 赋分科目自动识别：化学、生物、地理、政治
- 赋分配置可在考试创建时和考后修改，实时批量重新计算
- DB: `student_scores.assigned_score`, `exams.assigned_formula`

### 导出系统扩展
- 导出模板系统：4个自定义模板槽，每个模板可命名并保存列配置
- 胶囊拖拽排序列：每列以胶囊形式展示，支持拖拽更换列序
- 数据预览：导出前预览前3行真实数据
- 侧表：可附加年级前N名参照表，N可手动输入，与主表间有空隙
- A4竖版适配：超出1页时警告提示
- 新增表: `export_templates`

### 账户设置
- 偏差值/Z值/百分位排名三选一
- 复核置信度阈值滑块 (0~1)
- DB: `users.score_display_mode`, `users.review_confidence_threshold`

### 数据库迁移
- student_scores 新增 assigned_score 列
- exams 新增 assigned_formula 列
- users 新增 score_display_mode, review_confidence_threshold 列
- 新增 export_templates 表
- 新增 ai_providers 表（多服务商配置）

### AI 多服务商扩展
- 支持 GPT / DeepSeek / 哈基米 / Gemini 四条AI分析线路，可自定义 Base URL
- 账号设置新增「AI 服务商」管理：添加/编辑/删除服务商配置
- AI 分析面板新增服务商下拉选择 + 模型输
- 数据库：ai_providers 表 (name, provider_type, base_url, api_key, models)
- API: GET/POST/PUT/DELETE /api/ai/providers

### 班级对比增强
- 考试分析Tab班级对比新增「对比基准班级」下拉，选择班级后显示均分差值
- 班级按年级分组展示（optgroup），未分配年级自动归入「无年级」
- 班级对比表支持行间均分差异着色（↑绿/↓红）

### 成绩表格增强
- 成绩表格新增「年级」列（通过 LEFT JOIN grades 获取）
- 概况Tab新增「年级前五/后五」排名（按分数排序）
- 概况Tab新增「进步前五/退步前五」排名（按名次变化排序）

### UX 修复
- 账号设置 Modal 使用 Portal 渲染到 body，修复 backdrop-filter 遮挡问题
- Z值/班级下拉框垂直对齐统一（padding + flex 居中）
- 考试管理表格样式统一为列表式（exam-list-table div 布局）
- 子Tab 文字与标题栏左右对齐
- 平均分卡片移除红色高亮框
- 导出按钮文字横向排列（whiteSpace: nowrap）

### Bug 修复
- **答题卡竖向排列修复**：客观题「竖向（4题一组）」不再将每道题的 A/B/C/D 选项完全纵向堆叠并独占整行，改为高考 AB 卡式 4 题一组纵向排布，每题选项仍保持横向小组选项
- **预览/PDF 坐标一致**：竖向模式继续由 `src/shared/layout.ts` 统一生成坐标，SVG 预览、PDF 导出和识别布局 JSON 共享同一排版结果
- **答题卡创建日期校验**：移除新建弹窗中 `new Date()` 的宽松失焦解析，避免 `777-01-01` 被自动规范为 `0777-01-01`；前端、保存接口和导入接口均校验真实日期与年份范围

### UX 交互一致性改进
- 客观题属性面板中「选项排列」的竖向选项更新为「竖向（4题一组）」，底部提示同步说明 AB 卡式小组排布规则
- 新建答题卡日期输入框在外部值变化时同步日历月份，非法手输日期失焦后回退到当前有效值，避免右侧预览/检查器显示异常年份

### 开发者
- `ObjectiveBlock`、`ObjectiveQuestionConfig` 新增可选字段 `optionLayout: "horizontal" | "vertical"`，缺省按 `"horizontal"`，旧答题卡 JSON 与数据库无需迁移
- `ObjectiveQuestionDefinition` 同步增加 `optionLayout`，由 `normalizeQuestionConfig` 按块级 → 单题级 → 默认值顺序解析；评分逻辑不受影响
- `layout.ts` 新增 `vertical-grid` 排列模式与 `isVerticalQuestion` 判定，竖向题走 4 题一组纵向排布路径

---

## v1.3.0 (2026-06-17)

### 学科答题卡模板
- 新增 `src/shared/cardTemplates.ts`，新建答题卡时可按科目自动生成语文、英语、数学、物理、化学、生物的常用题块结构
- 英语模板支持在新建弹窗中选择是否包含听力题 1-20
- 语文模板支持选择题统一置于卷首，或按原题号分散插入到主观题块之间
- 化学、生物等模板内置"解答题中的小空"样式，减少手动搭建填空线的重复操作

### 客观题题级配置与评分规则
- 客观题块新增 `questions` 明细，可为同一题块内的每道题独立设置题号、题型、选项数、分值、标准答案和评分规则
- 多选/不定项评分规则扩展为三类：按选对项数给分、按正确答案总数分档给分、固定部分分
- 评分规则支持"允许夹杂错误选项但按选对项数给分"的特殊口径，用于语文等题型
- 新增 `scripts/grading-rules-smoke.ts`，覆盖语文、数学、物理、生物典型部分得分规则

### 填空题与版式
- 主观题块新增 `blockKind`，区分"填空题"和"解答题"，避免仅靠标题猜测布局
- 填空题支持每个空单独保存标签、宽度和高度，布局与 PDF 预览会显示对应空号
- 布局引擎支持非连续客观题号、混合选项数和跨页续排，`layout.ts`、`pdf.ts`、前端 SVG 预览共用同一结构

### 删除保护与数据一致性
- 答题卡被考试引用时，直接删除会返回 409，并给出引用考试名称
- 删除答题卡时可选择"解绑考试并删除答题卡"或"连同引用考试一起删除"
- 删除考试时可选择仅删除考试并解除答题卡关联，或同时删除关联答题卡
- `exams.card_id` 改为可空，支持先保留考试记录再解除答题卡引用

### 数据库与文档
- 新增 `objective_questions` 表，保存题级客观题配置和 `scoring_rule_json`
- `subjective_blocks` 新增 `block_kind`，`subjective_questions` 新增 `blanks_label_style`、`blanks_items_json`
- README、架构、数据库、管理员、多端、账号和项目胶囊文档同步到 v1.3.0

---

## v1.2.1 (2026-06-17)

### Bug 修复

- **Electron 后端启动增强**：探活重试从 20 次（3s）延长至 30 次（4.5s）；新增原生模块加载失败的明确错误诊断，区分 native 模块 ABI 不匹配错误
- **低分辨率/DPI 缩放 UI 修复**：CSS 响应式设计改为三级断点（1300px / 1060px / 760px），解决 125%/150% DPI 缩放时侧栏与主内容区、检查器面板重叠问题；窄屏下侧栏宽度自适应收缩
- **答题卡创建考试时间校验**：前端与后端均强制要求考试时间（YYYY-MM-DD），不再允许留空
- **数据库导入导出多项热修复**：修复认证 token 键名不匹配（`auth_token` → `projectx_auth_token`）导致 401；修复 archiver v8 ESM API 变更（`archiver("zip")` → `new ZipArchive({})`）；修复 unzipper 流式解析 FILE_ENDED；最终改用 adm-zip 同步全内存解压 + express.raw() 直传二进制绕过 multipart/form-data corrupt 问题

### 新功能

- **数据库全量备份/恢复**：管理员可从账号菜单「导出数据」打包全部数据（projectx.db + scanner.db + data/answer-card/）为 ZIP 下载；支持通过「导入数据」上传 ZIP 恢复，恢复后建议重启应用
- **答题卡创建记录教师信息**：`POST /api/cards` 现已将 `created_by`（创建答题卡的教师账号 ID）持久化写入 `answer_cards` 表，支持后续审计追溯
- **导入模板升级为 Excel**：学生/教师导入的示例模板从纯文本 CSV 改为正式 .xlsx 文件（通过 SheetJS 生成）

### 新增 API

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/api/db/backup` | 导出全量数据 ZIP（需管理员权限） |
| `POST` | `/api/db/restore` | 上传 ZIP 恢复数据库（raw binary, 需管理员权限） |

### 依赖变更
- 新增 `archiver` v8（ESM, ZIP 打包）、`adm-zip`（ZIP 解压）
- 移除 `@types/archiver`（v8 ESM 无兼容类型），自建 `src/types/archiver.d.ts`、`src/types/adm-zip.d.ts`

---

## v1.2.0 (2026-06-17)

### AI 成绩分析
- 在「分析 → 成绩分析」中新增 AI 成绩分析卡片，位置位于「分数统计分布」之后、「学生排名」之前
- 新增 `llmclient` Python 中转服务，提供 `GET /health`、`GET /models`、`POST /analysis/run`
- 支持 `gemini-3.1-flash-lite`、`gemini-3.5-flash`、`deepseek-v4-flash`、`deepseek-v4-pro`
- Gemini 与 DeepSeek 默认开启 thinking；DeepSeek V4 thinking 请求保留 `reasoning_content` 续轮，但不返回前端展示
- 新增成绩工具白名单：考试概览、分数分布、班级摘要、题目分析、排名分段、错误率高题目
- 成绩分析中的教学关注口径改为错误/低分率分档：30%-49% 低档、50%-69% 中档、70%+ 高档，避免把普通错题误标为复核风险
- Node 新增 `/api/analysis/ai/status` 和 `/api/analysis/exams/:examId/ai-analysis`

### 桌面启动与本地服务
- Electron 本地 Express 启动改为等待真实 `listening` 事件后再返回，避免端口绑定失败时误判成功
- `127.0.0.1:5174` 遇到 `EADDRINUSE` 或 `EACCES` 时自动 fallback 到随机端口
- 新增 `/api/app/health`，Electron 通过真实 HTTP 探活后才加载窗口，避免空壳窗口

### 文档
- 新增 [`AI成绩分析.md`](./AI成绩分析.md)
- README、管理员手册、架构文档、多端说明同步补充 AI 分析与本地端口探活说明

---

## v1.1.5 (2026-06-16)

### UX 交互一致性改进

- **阅卷流程重构**：考试选择器提升为主入口，选择考试后答题卡自动关联（可手动覆盖），无需重复选择答题卡
- **考试创建自动回填**：选择答题卡后自动填充考试名称和科目，消除重复输入
- **教师关联班级即时生效**：关联/解除班级后详情即时更新，无需手动刷新
- **学生创建交互统一**：花名册栏新增「学号+姓名+加号」快捷创建，与年级/班级的输入+加号模式一致；原独立弹窗改为标题栏「新建学生」按钮触发
- **标题栏按钮统一**：学生管理标题栏加入「新建学生」按钮，所有管理页统一为 [刷新] [新建] [导入] [导出] 布局
- **导入/导出图标一致**：统一使用 Download 表示导入、Upload 表示导出
- **新建答题卡时可同步创建/关联考试**：NewCardModal 新增「考试关联」区块，支持同时创建同名考试（名称可编辑）或关联已有考试，省去考试管理页面单独操作；三选一采用紧凑胶囊按钮
- **新增 PATCH /api/exams/:examId**：支持更新考试的答题卡关联、名称和科目

### Windows x64 / ia32 打包
- 学生端、教师普通端、教师扫描端均支持 `x64` 与 `ia32` 打包；默认命令保持 `x64` 行为不变
- 新增 `electron:pack:*:ia32`、`electron:dist:*:ia32`、`electron:msi:*:ia32` 脚本
- 新增 `npm run electron:msi:all`，一次生成三端 x64/ia32 共 6 个 MSI
- 32 位原生资源统一放在 `resources/native/win-ia32/`，运行时按 `process.arch` 自动选择 `win-x64` 或 `win-ia32`
- 32 位打包会先重建 Electron ia32 的 `better-sqlite3`，打包结束后恢复开发环境的 Node 原生模块

### 依赖变更

- 密码哈希依赖由原生 `bcrypt` 调整为纯 JS `bcryptjs`；Electron 原生重建范围收敛为 `better-sqlite3`

---

## v1.1.0 (2026-06-14~15)

### 多端产品变体（学生端 / 教师普通端 / 教师扫描端）
- 同一代码库打包为三个独立 Electron 包：`student`、`teacher`、`teacher-scanner`
- 学生端仅「我的成绩」；教师普通端设计/阅卷/分析/账号（无扫描）；教师扫描端全功能
- 三端共用 `%APPDATA%\answer-card-designer` 数据目录，账号/考试/成绩互通
- 变体配置定义于 `src/shared/appVariant.ts`，前端先按产品端限功能，再按角色限功能
- 学生默认密码允许 5 位学号（自改密码仍要求 ≥6 位）；`src/server/auth/passwordPolicy.ts`
- 学生登录支持用户名或学号两种方式
- 打包脚本：`electron:pack/dist/msi:student/teacher/scanner`
- 新增多端说明文档 `readus/多端使用说明.md`

### CSV/Excel 批量导入师生
- **学生**：`年级,班级,学号,姓名` → 自动建年级/班级，账号=`P`+学号，密码=账号
- **教师**：`科目,姓名` → 自动生成 T+6位随机数账号、6位随机数字密码
- 支持 CSV / Excel (.xlsx/.xls) 上传、粘贴、预览、模板下载

### 教师管理面板
- 顶栏常驻「新建教师」「导入教师」「导出教师账密」
- 左侧列表按创建时间排序+搜索；右侧编辑姓名、科目(9科下拉)、关联/解除班级
- 手动创建教师弹窗（科目+姓名 → 自动生成账号密码）

### 学生管理面板（原班级管理改名）
- Tab「班级管理」→「学生管理」；2 Tab（教师管理/学生管理）
- 顶栏常驻「导入学生」「导出学生账密」
- 三栏：年级 → 班级(含人数) → 花名册(学号/姓名/账号)

### 账密导出统一 Excel
- 学生/教师/成绩导出全部统一为 .xlsx，fetch+blob 下载
- 导出前安全警告；旧 CSV 端点 301 重定向

### 赞助页面（Issue #11）
- 账号菜单「支持项目」低调入口，顶栏不增加 Tab
- `GET /api/sponsor` + `GET /api/sponsor/qr/:channelId` 预留收款码接口
- JSON 配置 `server/data/sponsor.json` + 图片目录 `data/sponsor/qr/`
- 无收款码时展示占位 UI；部署时放置 PNG 并更新配置即可启用
- 详见 [`readus/SPONSOR-PAGE.md`](./SPONSOR-PAGE.md)

### Bug 修复
- Express 5 `router.use()` 单回调限制 → 拆为两行独立调用
- 导入/导出图标方向统一（导入=Download、导出=Upload）
- UI 版本号 `v1.0.1` → `v1.1.0`

### 数据库
- `users` 新增 `subject`(教师科目)、`initial_password`(导出明文密码)
- 新建 `teacher_classes` 表(教师↔班级多对多)
- 自动 migration

### 新增 API
| 方法 | 路径 | 说明 |
|------|------|------|
| `POST` | `/api/users/import-csv` | 批量导入学生/教师 |
| `GET` | `/api/teachers` | 教师列表(创建时间排序) |
| `GET/PUT` | `/api/teachers/:id` | 教师详情/更新 |
| `POST/DELETE` | `/api/teachers/:id/classes` | 教师关联/解除班级 |
| `GET` | `/api/export/students` | 导出学生账密 .xlsx |
| `GET` | `/api/export/teachers` | 导出教师账密 .xlsx |
| `GET` | `/api/analysis/exams/:id/export-csv` | 成绩导出改为 .xlsx |
| `GET` | `/api/sponsor` | 赞助页配置（各渠道收款码 URL） |
| `GET` | `/api/sponsor/qr/:channelId` | 收款码图片 |

### 依赖变更
- 新增 `xlsx` (SheetJS)

---

## v1.0.x — 答题卡系统 UX 增强 & 卡片管理 (2026-06-14)

### 侧栏 & 品牌
- 侧栏仅设计 Tab 显示，阅卷/分析/账号全屏
- 标题→「答题卡设计阅卷系统」，图标→`resources/icon.png`

### 答题卡 ID 与管理
- ID 改为确定性 8 位纯数字(基于科目+时间戳 hash)
- 导出 `.projectx-card.json`(含答案+配图base64+布局)、导入、级联删除
- 设计器基本信息面板新增科目、考试日期

### 新建答题卡 Modal
- `NewCardModal`：科目选择(9科预设+自定义)、考试名称、日期选择器
- `src/shared/pinyin.ts`：中文科目名→拼音 key 转换

### 登录 & 持久化
- 「记住密码」6个月免登录(180天持久化 token)
- Token 磁盘持久化到 `~/.projectx/tokens.json`(重启不丢失)
- 默认单面答题卡(sided 默认 single)

### Topbar 布局修复
- Tab 栏固定右侧，按钮组移到中间，切换 Tab 位置不跳动

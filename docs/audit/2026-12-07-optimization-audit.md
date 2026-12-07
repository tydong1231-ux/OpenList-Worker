# drive.botly.cc（OpenList-Worker）架构与代码优化审计

日期：2026-12-07 · 范围：仓库 `claude/adoring-feynman-d9y963`（HEAD `11b73d5`）+ 线上 Worker `openlist-drive` 与 D1 `openlist-drive-db`（只读查询）
约束：不突破 Cloudflare 免费额度（Workers Free：10 万请求/天、每次调用 10 ms CPU；D1 Free：500 万读行/天、10 万写行/天、单库 500 MB、账户 5 GB）。

> 标注约定：**[实测]** 来自线上分析数据或本地复现；**[推算]** 由实测数字计算；**[读码]** 只基于代码阅读、尚未复现。

---

## 0. 一页结论

1. **最紧迫的是 D1 容量，不是速度。** 库已 175 MB / 500 MB，近 7 天每天 +8.7 MB，首轮全量索引只完成 41% 的目录（907/2202）。按现在的速度，**约 2027-01 中旬触顶**。触顶后所有写入都会失败，其中包括夸克 token 轮换后的落库：isolate 回收后会拿已作废的 refresh token 去刷新，网盘访问可能整体失效，不只是相册停更。[实测+推算]
2. **根因是“每张照片太贵”**：每张照片约 2.4 KB（其中约 950 B 是 hex 编码的加密缩略图 URL；64 字节的 scope 哈希在表和 5 个索引里重复 6 次），每次写入约 **5.8 行**（5 个二级索引），并且**没有任何删除/回收路径**（已删文件、旧 epoch 队列、ACL 变更后的旧 scope 都永久留存）。[实测+读码]
3. **读行数 75% 来自两条 SQL**：月份统计刷新（7 天 37 次调用读了 467 万行，占 55%）和“下一个增量任务”选择（全表扫队列，占 20%）。两者都随索引规模线性增长。[实测]
4. **cron 的 CPU 有约 80% 花在给缩略图 URL 逐条加密**（其中一半是一个 `Array.map` 版 hex 编码器）。线上每次 cron 30 ms（P50）/70 ms（P99），300 次里 299 次超过免费计划的 10 ms。[实测]
5. **找到并复现一个活性缺陷**：一个持续报错的目录（例如发现后被删除的文件夹）会被每 5 分钟重试，每次扣 1,600 预算且失败时不退还，约 3 小时耗尽当天 4 万写预算，并且一直排在全量队列最前面，其他目录全天得不到全量扫描。[实测，用真实代码复现]
6. **Worker 包 4.6 MB，冷启动 98 ms。** 78 个网盘驱动全部打进包里，实际只用到夸克 TV（642 行）。实测只改构建配置（不用的驱动替换为桩、UI 移到静态资源、压缩）即可让包体 −80%、导入耗时约 −60%，当前在用的功能不变；代价是后台不能再新建其它类型的网盘。按“本部署永远用不到”的口径，源码里约 **64%** 可删；如果要保留全部上游功能，只能删约 **12%**。[实测]
7. **测试有 650+ 个，CI 只跑其中 4 个文件；本地全量跑有 9 个失败**（8 个是首页改为相册后过期的断言，1 个是上游 #142 的回归测试）。[实测]

---

## 1. 线上现状快照（2026-11-24 ~ 12-07）

| 指标 | 当前值 | 免费上限 | 占用 / 趋势 |
|---|---|---|---|
| D1 库大小 | 175 MB（`file_size` 174,657,536） | 500 MB/库 | **35%，+8.7~10.6 MB/天，约 37 天触顶** |
| D1 读行/天 | 0.67M ~ 1.69M（11-24 首日 6.78M，**超过 5M**） | 5M/天（账户共享） | 随索引规模上升 |
| D1 写行/天 | 21k ~ 35k（首日 93k） | 100k/天（账户共享） | 约 30%，92% 来自照片 upsert |
| 每张照片写入行数 | ≈5.8 行（166,692 行 / 4,784 条 upsert 语句，每条 ≤6 张） | — | 5 个二级索引放大 |
| 每张照片存储 | ≈2.4 KB（含索引） | — | `thumb_enc` 平均 949 字符 |
| Worker 请求/天 | openlist 200~1,700；账户合计 3.5k~20.7k | 100k/天 | ≤21% |
| cron CPU | P10 23 ms / P50 30 ms / P99 70 ms（299/300 次 >10 ms） | 10 ms/次 | 若为免费计划则持续超限 |
| HTTP CPU | P50 1.4~1.6 ms（以浏览为主的日子） | 10 ms/次 | 正常 |
| 冷启动 `startup_time_ms` | 98 ms（v35），历史 65~136 ms | 1 s | 包体驱动 |
| Worker 包 | 4,586 KiB / gzip 974 KiB | 3 MB gzip | 32% |

说明：账户里还有 20+ 个其它 Worker 和 5 个 D1 库，**读写行额度是账户共享的**。无法通过 API 确认账户是免费还是付费计划（订阅接口 403）；cron 持续 >10 ms 却没有 `exceededCpu`，说明要么是付费计划，要么平台对偶发超限有宽限。以下建议都按“免费计划”约束设计。

D1 读行构成（12-01 ~ 12-07，`d1QueriesAdaptiveGroups`）：

| SQL | 调用 | 读行 | 每次 | 占比 |
|---|---|---|---|---|
| `INSERT INTO private_gallery_stats … GROUP BY month,kind`（统计刷新） | 37 | 4,672,041 | 126,271 | **55%** |
| `WITH hot AS … candidates AS …`（选下一个增量任务，扫全队列） | 540 | 1,657,723 | 3,070 | **20%** |
| `SELECT * FROM x_setting_items`（每次加载配置） | 1,925 | 219,450 | 114 | 2.6% |
| `SELECT fid,page,done FROM private_gallery_queue WHERE … path=?`（缩略图刷新找父目录，无索引） | 129 | 109,331 | 848 | 1.3% |

---

## 2. 架构速览

```
浏览器（相册 PWA：/ 与 /@gallery；原 OpenList SPA：静态资源）
   │  缩略图/原图：浏览器直连夸克 CDN 签名 URL（不经 Worker）；HEIC/TIFF 兼容路径例外（≤32 MB 流式转发）
   ▼
Cloudflare Worker  openlist-drive（Hono，Smart Placement，自定义域 drive.botly.cc）
   ├─ /api/*：auth / fs / admin / public / share / task / media / mcp / sso / authn / me …（上游 OpenList 全量功能）
   ├─ /api/admin/gallery-memory/*：feed / timeline / memory-items / media-link / live-pair / thumbnail-page / step / rescan
   ├─ /d /p /sd、/dav、/s3、/@emby、/@rest：上游协议端点
   ├─ /@gallery.js|css、/@gallery-sw.js、/@quark-tv：内联在 Worker 包里的 UI 字符串（约 300 KB）
   └─ scheduled（*/5 1-16 * * *，每天 192 次）→ runGalleryCron → scanStep（租约 + 写预算 + 两条通道）
   │
   ├─ D1 openlist-drive-db
   │    ├─ 配置：x_users / x_storages / x_setting_items / x_metas / …（每个请求最多 1 秒缓存，加载 = 8 次串行查询）
   │    └─ 相册：private_gallery_items（7.3 万行，5 个二级索引）/ queue（2,202 目录）/ state / budget / stats / thumbnail_plan / mount_identity
   └─ 夸克 TV 开放接口（列目录、取直链、token 刷新）
```

关键设计（来自 `docs/private-gallery.md` 与 `src/backend/server/gallery-memory.ts`）：单写者租约 + 所有写入带 `EXISTS(lease=?)` 栅栏；每日 40,000 写预算，每页预留 1,600、按 D1 `meta.rows_written` 对账；全量通道按 `(depth,fid)` BFS，增量通道优先最近目录；每周一次全量对账，靠 `epoch` 标记“本轮见过”的文件。

---

## 3. 为本项目重定的激进目标

| 原方向 | 原目标 | 本项目的激进目标（可度量、免费额度内） |
|---|---|---|
| 极致性能 | 运行速度 ×100 | **同等免费额度下，相册索引效率 ×100**：每张照片写入 5.8 行 → ≤0.06 行；每张照片存储 2.4 KB → ≤100 B；500 MB 可容纳照片数 ~20 万 → ≥500 万；首轮全量 ~5 周 → ≤1 天；每日读行 ÷10；cron CPU <5 ms；冷启动 98 ms → ≤25 ms |
| 代码精简 | 删除 50% 代码，不破坏功能 | **部署产物 −80%（实测 4.63 → 0.90 MB），当前在用功能零变化**；源码层面：本部署用不到的代码约 64%（口径 A），保留全部上游功能时约 12%（口径 B），见 §4.2 |
| 缺陷治理 | 每个修过的 bug → 属性测试 | **每个修复提交对应一条在 CI 里运行的属性/模型测试，全量测试进 CI 且全绿**；相册协议用“真实代码 + node:sqlite 假 D1 + 假夸克”做模型测试（原型已写好） |
| 正确性 | 找出全部隐式不变量，证明或反例 | **列出 12 条不变量，每条给出状态：已用穷举/属性测试验证、已复现反例、或读码反例待复现**（§4.4） |

---

## 4. 发现与建议

### 4.1 性能与免费额度（目标：索引效率 ×100）

**P-1【最高优先】索引改成“打包行”存储。**
D1 计费按行，不按字节：按官方文档，行的大小不影响计费行数，而每写一个索引都额外计 1 行写入。当前一行一张照片、5 个二级索引，正好落在最贵的用法上。建议：

- `g_folder_page(scope_id INTEGER, folder_fid TEXT, page INTEGER, rev INTEGER, items BLOB, PRIMARY KEY(...)) WITHOUT ROWID`：每个夸克目录页（100 项）一行，紧凑编码（`[fid,name,kind,dayNumber,size,duration]`），可用 `CompressionStream('gzip')`。这一行是该页的权威快照。
- `g_month(scope_id INTEGER, month INTEGER, rev INTEGER, items BLOB, PRIMARY KEY(...)) WITHOUT ROWID`：按月的时间线桶（已按 `day DESC, fid` 排好），超大月份再切子桶（单行上限按 D1 约 2 MB 预留余量）。
- 统计（月份 × 类型计数）在重写月桶时顺手更新，不再全表聚合。
- **删除检测改为“读快照做差”**：新列表与旧页快照比较即可得到删除/移动，不再给每个未变文件写 epoch 标记。免费额度里读是写的 50 倍，这个交换很划算。

预期（[推算]）：一页 100 张新照片 = 1 行目录页 + 1~3 行月桶 ≈ 0.02~0.04 行/张（**约 150~290 倍**）；存储约 40~100 B/张；时间线首屏读 1~2 行；`/feed` 读几行。并发沿用现有租约栅栏或 `rev` CAS。代价：按名搜索需要遍历月桶，建议放到客户端（浏览器缓存的月桶上做），或单独维护一个名字前缀桶。

**P-2 统计刷新改增量（读行 −55%）。** 现在每 2 小时对全部照片做一次 `GROUP BY`，每次 12.6 万行，照片到 18 万时每次约 30 万行。改为写入时维护计数（P-1 落地前也可以：在 upsert 同一个 batch 里 `UPDATE stats SET n=n±1`），或只在全量完成时刷新。

**P-3 增量任务选择别扫全队列（读行 −20%）。** `galleryRecentTaskSql` 每次扫 2,202 行队列再排序。给 `(scope,epoch,recent_due)` 建索引并把“热点目录优先”拆成两次有界探测；或者在 state 里存“下一个增量目标”。缩略图刷新查父目录的 `path=?` 同理补索引，或在条目里直接存父目录 fid。

**P-4 cron CPU：去掉逐条缩略图加密（CPU −80%）。**
本地用真实 `runGalleryCron` 模拟（`docs/audit/probes/cron-cpu.test.ts`），每次索引 100 张时 Worker 侧 JS CPU 约 17~33 ms（不含 SQLite），与线上 P50 30 ms 吻合；CPU 剖析显示 `encryptConfigValue` 占 `scanStep` 的 80%，其中 `hexEncode` 占一半。微基准（100 条、462 字节密文）：

| 编码方式 | 每 100 条 |
|---|---|
| 现在的 `Array.from().map(toString(16)).join()` | 2.44 ms |
| 查表 | 0.20 ms（×12） |
| 原生 base64 | 0.03 ms（×70） |

做法，按改动从小到大：

1. 编码换成查表或原生 base64，并以 `BLOB` 存原始字节：`scanStep` CPU 约 −40%，`thumb_enc` 体积减半，行为不变。
2. P-1 落地后改为“每个桶整体加密一次”：一页 100 条只调用 1 次 AES-GCM，逐条加密的开销基本消失。
3. 可选：完全不落库缩略图 URL。隐私更好，D1 再省约 40%，也省掉“满 7 天刷新缩略图”的整行重写。但时间线首屏现在直接用库里的缩略图（读路径逐条解密后返回），不落库就要按目录页向夸克现取（`/thumbnail-page`），一屏照片可能跨多个目录、触发多次上游请求，要先实测首屏延迟再决定。

**P-5 冷启动与包体：只打包用得到的驱动 + UI 移到静态资源 + 压缩。** 用 esbuild 复现了 Wrangler 的单文件打包，再用 esbuild 插件把未使用的驱动替换为桩，测 Node 下 `import()` 整个包的耗时（5 个变体交替运行 11 轮，取中位数）：

| 变体 | 体积 / gzip | 导入耗时 |
|---|---|---|
| 现状 | 4.63 MB / 985 KB | 118 ms |
| 仅压缩（minify） | 2.58 MB / 743 KB | 132 ms |
| 保留全部驱动，相册 UI 改为静态资源 + 压缩 | 2.28 MB / 683 KB | 128 ms |
| 只打包夸克 TV 驱动（其余 77 个构建时替换为桩） | 2.10 MB / 444 KB | 49 ms |
| 只打包夸克 TV + 相册 UI 改为静态资源 + 压缩 | **0.90 MB / 278 KB** | **46 ms** |

结论：压缩和移走 UI 能让包体减半，但**启动耗时只取决于打进包里的驱动代码**，其它手段的差别在测量噪声以内。做法：

- **驱动**：`wrangler.jsonc` 已经用 `alias` 把 iconv-lite 指向空桩，同样的机制可以做一套“本部署构建配置”，把不用的驱动指向桩。代价是 `/@manage` 不能再新建其它类型的网盘，需要时换回完整构建再部署。注意：只把 `internal/op/storage.ts` 里约 75 个静态 `import` 改成 `() => import(...)` **不会缩小包体**，因为 Wrangler 会把字面量 `import()` 的目标内联进同一个脚本，只能推迟模块求值，解析成本还在（这一项未单独实测）。`instanceof` 只用于保留下来的 `DriverQuarkUcTv`，驱动模块也没有导入时副作用，改动是机械的。openpgp（554 KB）、bcryptjs、parse5/@xmldom/xpath、hash-wasm 只被未使用的驱动引用，会随之出包。
- **UI**：`gallery-ui.ts`（183 KB）、`gallery-pwa.ts`（122 KB，其中 3 张 base64 PNG 每次请求都 `atob()` 解码）、`quark-tv-setup-page.ts`（7 KB）放进 `dist/`，由 Workers Static Assets 直接返回（静态资源请求免费，不计 Worker 请求数）。CSP、`no-store`、`Service-Worker-Allowed: /` 等响应头写进 `dist/_headers`；依赖 `?v=` 查询参数的长期缓存改为带版本号的文件名。`/` 在 `run_worker_first` 里，相册 HTML 仍由 Worker 返回（可以 `env.ASSETS.fetch` 取到再加头）。`dist/gallery-codecs/*` 已经是这么做的。
- **压缩**：`wrangler.jsonc` 加 `"minify": true`。

**P-6 每个请求的配置加载：8 次串行 D1 → 1 次。** `sqlFormat.load` 逐表 `await` 查询，缓存只有 1 秒，7 天里加载了 1,925 次。改成一次 `db.batch([...])`，并在 `schema_info` 存一个版本号：缓存命中时只查 1 行版本号，变了才全量加载。

**P-7 每周对账在当前设计下跑不完。** [推算] 对账时未变文件也要 `UPDATE epoch`（表 + 2 个含 epoch 的索引 = 3 行），缩略图满 7 天的还要整行重写（≈5.8 行）。全量通道每天 3.6 万行预算，能在 7 天内完成对账的照片上限约 **4.3 万~8.4 万张**；现在已有 7.3 万张，预计最终 18 万张。也就是说首轮完成后，对账会永远处于“进行中”，已删除文件永远不会从界面消失。P-1 的“快照做差”能消除这个上限。

**P-8 客户端本地优先（体感 ×100）。** P-1 之后，月桶本身就是可缓存的不可变对象（以 `rev` 作版本）。浏览器用 IndexedDB/Service Worker 缓存月桶，再次打开直接本地渲染，只按 `state.revision` 拉增量；Worker 侧也可先鉴权、再用 Cache API 按 `(scope, bucket, rev)` 返回，读行接近 0。

### 4.2 代码精简（目标：部署产物 −80%，在用功能零变化）

分母：`src/` 下非测试的 `.ts/.js` 共 **98,853 行**（另有测试 18,572 行）。从 `src/backend/worker.ts` 出发，沿静态 `import` 和字面量 `import()` 追踪，98.1% 的代码都会进入 Worker 包。“删 50% 而不破坏功能”能不能做到，取决于“功能”怎么算：

- **口径 A，本部署永远用不到的代码：≈63.7k 行，约 64%。** 单是其它 77 个网盘驱动及配套就占 58%。
- **口径 B，保留全部上游功能，只删死代码、合并重复：≈11.8k 行，约 12%（区间 10%~15%）。** 这个口径下达不到 50%。

| 类别 | 行数 | 计入口径 A | 本部署能否删除 |
|---|---|---|---|
| 其它 77 个网盘驱动（驱动目录 51,768 行）及配套：后台表单 schema（`admin.ts` 3,967 行）、`createDriver` 分支、27 个“保存 token”回调 | ≈57,300 | 是 | 能；代价是 `/@manage` 不能再新建其它类型的网盘。夸克 TV 驱动本身只有 642 行 |
| 非 D1 的配置存储后端：KV/Blob/DO/MySQL/内存，map/key 两种格式，自动探测 | ≈3,300 | 是 | 能；`DB_DRIVER=d1` 是显式配置，也没有 DO 绑定 |
| 只读驱动下注定失败的写路径：新建目录、上传、分片上传、解压 | ≈1,100 | 是 | 能；夸克 TV 驱动的 6 个写方法都直接抛“read-only” |
| 旧加密格式 v1、v3~v6（ChaCha20、DES/3DES 等） | ≈600 | 是 | 能。**已在线上核实**：D1 里的密文只有 `enc:v2:`（1 个存储配置、1 个用户密码），`kv` 表为空，其余敏感字段为空。v2 必须保留（相册直接调用） |
| 没有任何引用的文件：`internal/seed/hashers.ts` 468、`pkg/validators.ts` 254、`pkg/secure-log.ts` 154、`pkg/cron.ts` 43、`server/ldap.ts`（空文件） | 919 | 是 | 能，零风险（已核实无引用） |
| 驱动和媒体库以外的死导出 | ≈480 | 是 | 能 |
| `src` 内其它平台的代码：EdgeOne KV 代理路由、SPA 兜底 HTML | ≈90 | 是 | 能 |
| 相册用不到的上游功能：媒体库 7.2k、Emby/Subsonic 3.2k、种子 3.1k，以及 WebAuthn、WebDAV、SSO、分享、S3 网关、MCP、任务 | 16,422 | 否 | 看需要。这些端点今天能用，删掉会缩小 `/@manage` 和协议端点的功能；如果也删，口径 A 可到 81% |
| 其它平台的入口和构建脚本（EdgeOne、ESA、Vercel、Netlify 等，在 `src/` 之外） | 1,544 | 否 | 能；要同时改 CI 和 `package.json` 脚本 |
| 内联在 Worker 里的 UI 字符串 | 10 行 / 312 KB | 否 | 移到静态资源（P-5） |

死代码合计约 2,450 行：没有引用的文件 1,668 行（含上表 5 个文件和从未注册的 `189pc` 驱动 663 行）、98 个死导出约 600 行、未使用的工具函数约 180 行。另有 208 个导出只在自身文件内使用。

重复代码是口径 B 的主体，约 9.3k 行（估算，±25%，各项有重叠）：

- 后台驱动表单 schema 3,967 行（55 个驱动、419 个字段对象，`order_by` 重复 38 次）→ 字段工厂，约 −1,800 行。
- 33 个驱动各写一个 HTTP 包装，另有 82 处 `!res.ok`、44 处 `code!==0` 判断；`pkg/http.ts` 里现成的通用客户端却没人用（只有 URL 安全检查函数被引用）→ 约 −1,500 行。
- 37 个驱动各自实现“路径 → ID”查找，29 个 `get()` 都是“列出父目录再查找” → 放进 `base.ts`，约 −1,500 行。
- `createDriver` 里 27 段复制粘贴的“找到存储 → 改 addition → saveDb”回调 → 查表加一个通用的 `persistQuarkState()`，约 −800 行。
- 118 个只会抛“只读”的写方法 → 只读基类，约 −600 行。
- `alist_v3` 和 `openlist` 两个驱动调用同一套 API → 合并，约 −250 行。

建议：**部署产物按口径 A 瘦身，源码按口径 B 清理。** 用构建配置（`alias` 指向桩）把不用的驱动和存储后端排除在包外，就能拿到口径 A 在线上的全部收益（包体 −80%、启动 −60%），源码仍保留；以后如果还想合并上游更新，也不会有大量冲突，需要别的网盘时换一套构建配置即可。源码层面先删零风险的死文件和旧加密格式，再按上面的清单逐项合并重复代码，每一步都有现有测试兜底（删驱动时约 7.3k 行驱动测试随之删除）。

### 4.3 缺陷治理（目标：每个修过的 bug 都有一条在 CI 里跑的属性）

现状 [实测]：

- `src/` 下约 650+ 个测试（`node:test` + `tsx`）。本地全量（server + drivers + internal + pkg）：**9 个失败**。
  - 8 个 `index_cdn.test.ts`：断言 `/` 返回 OpenList SPA，而 fork 把 `/` 改成了相册，属于过期断言，应改测 `/@manage` 等路径或删除。
  - 1 个 `storage_update_guangyapan.test.ts`（上游 #142 的回归测试）：驱动回写的 `captcha_token` 没有落库。在引入该测试的提交 `d75a5ab` 上同样失败（同样 Node 22，与 CI 一致）。读码推测原因：驱动回调 `getDb()` 不带 env、在测试里找不到存储就提前 `return`，没走到同步 in-flight 配置的分支；线上靠 AsyncLocalStorage 可能掩盖了它。无论如何，这是“整份快照覆盖写”这一类问题的实例（见 I-9/I-10）。
- CI（`.github/workflows/build-verify.yml`）只跑 4 个测试文件 + 3 个浏览器脚本，`test:all` 没有进 CI，所以上面 9 个失败没人发现。
- 相册最复杂的有状态逻辑（租约、预算、两条通道、epoch）只有 SQL 计划级别的单测，没有协议级测试。

> 历史修复提交 → 属性测试的逐条清单还在整理，完成后补在这里。

测试基础设施（原型已在 `docs/audit/probes/`）：

- `fast-check` + `node:sqlite`：直接执行 `gallery-memory.ts` 导出的真实 SQL 字符串（现有测试已经这么做）。
- 假 D1：约 30 行，把 `prepare/bind/all/first/run/batch` 映射到 `node:sqlite`，`batch` 用事务模拟原子性。
- 假夸克：拦截 `fetch`，按 `parent_fid` 返回列表或错误。
- `t.mock.timers` 控制 `Date`，按 cron 节拍推进时间。
- 并发交错：`fc.scheduler()` 可以把两个 cron/HTTP 请求的 `await` 点任意交错，用来检验租约与预算不变量。

### 4.4 正确性：隐式不变量清单

| # | 不变量 | 状态 | 证据 |
|---|---|---|---|
| I-1 | 同一 scope 任意时刻至多一个 `scanStep` 能提交写入（租约 + 栅栏） | 成立（读码） | 所有写入都在同一个 D1 batch（事务）里带 `EXISTS(lease=?)`；过期持有者的写入变成空操作。建议用 `fc.scheduler()` 模型测试固化 |
| I-2 | 当天相册写入 ≤ 预算 + 单页超额 | 成立（偏保守） | 先预留 1,600 再对账；失败不退还，偏安全但导致 I-5 |
| I-3 | 对账期间，上一轮可见的照片不会闪退 | 成立（读码） | `visibleEpoch = epoch - (done?0:1)`，照片只会被移到更新的 epoch |
| I-4 | 一轮全量完成后，盘里所有媒体都在索引里 | **反例（读码）** | 根目录往下第 25 层及更深的目录永远不入队（只有 `task.depth<24` 才把子目录入队）；文件名含 `%`、以 `.` 开头或超过 512 字符的被静默跳过；对账期间跨目录移动的文件两边都扫不到 |
| I-5 | 全量通道最终完成（活性） | **反例（已复现）** | `probes/poison-folder.test.ts`：一个持续报错的目录被重试 24 次，预算 38,454/40,000 耗尽，排在它后面的目录全天得不到全量扫描。修复：失败时按实际写入对账、按目录指数退避并计数、退避中的目录不阻塞排序（如 `ORDER BY next_check>0, depth, fid`）、N 次后核实是否仍存在 |
| I-6 | D1 行数 = O(当前文件数)（存储有界） | **反例（读码）** | 全库没有任何 `DELETE FROM private_gallery_*`：已删文件、每轮 epoch 复制一份的队列、ACL/挂载变化后整套旧 scope 都永久保留。线上目前只有 1 个 scope、epoch 1，尚未触发；一次 ACL 变更就会让库翻倍并超过 500 MB |
| I-7 | 相册接口不返回受保护/隐藏路径下的条目 | 成立（读码） | 入库与输出两次 `allowed()` 过滤，scope 哈希包含排除列表。与上游一样依赖路径字符串完全一致（Unicode NFC/NFD、大小写不做归一） |
| I-8 | 时间线游标分页：拼接所有页 = 过滤后有序全集，无重复无遗漏 | **成立（属性测试 3,000 例）** | `probes/timeline.property.test.ts`：4 种排序 × 类型/月份/搜索 × 大小写同名、同日、无日期、跨 epoch |
| I-9 | 夸克 refresh token 不会丢 | **风险（读码）** | 去重只在单个 isolate 内（`refreshInFlight`）；cron 与 HTTP 在不同 isolate 同时刷新时，`saveDb` 整份快照“后写者赢”，可能把已作废的 refresh token 写回。建议：D1 租约做跨 isolate 单飞 + `UPDATE x_storages SET addition=? WHERE id=? AND addition=?` 比较并交换 |
| I-10 | `saveDb` 不会回滚别人的并发修改 | **反例（读码）+ 失败测试** | `saveDb` 用 ≤1 秒旧的快照 UPSERT 全部配置行；#142 回归测试当前失败 |
| I-11 | `live` 标记与打开时的配对结果一致 | 成立（读码） | SQL `COLLATE NOCASE` 只折叠 ASCII，JS `toLowerCase` 折叠更多，但候选集由 SQL 先过滤，两边结论一致 |
| I-12 | 免费计划下 cron 每次 CPU ≤10 ms | **反例（实测）** | 线上 299/300 次 >10 ms；P-4 两步做完后预计能降到 10 ms 以内（待实测） |

---

## 5. 路线图（按“不突破免费额度”的紧迫度排序）

**P0：两周内（在 D1 触顶前）**
1. 存储减肥（不改架构也能先做）：缩略图密文改为 `BLOB` + 原生编码，或移出主表（是否完全不落库，先实测首屏，见 P-4）；`scope` 改为整数 `scope_id`；删除冗余索引（`private_gallery_date` 与 `private_gallery_stream` 在单 epoch 下等价，`stream_kind` 可用 `stream` + 残差过滤代替）。预计单张 2.4 KB → 约 0.6~0.8 KB。注意：要先确认 D1 在删列/删表后是否回收空间（无法从 API 读 `freelist_count`），先在库的副本上验证。
2. 修 I-5：失败退预算、指数退避、退避中的目录不挡队首。
3. 加 GC：删除旧 epoch 队列、旧 scope、超过一轮对账仍未见到的条目（分批，限写行）。
4. 统计刷新改增量（P-2），增量任务选择加索引（P-3）。

**P1：一个月内**
5. 打包行索引 v2（P-1）+ 快照做差删除检测（P-7）+ 客户端月桶缓存（P-8）。
6. 本部署构建配置（不用的驱动替换为桩）、UI 进静态资源、`minify`（P-5）；配置加载合并为一次 batch + 版本号缓存（P-6）。
7. 全量测试进 CI；修 9 个失败；为相册协议加模型测试（基于 `docs/audit/probes`）。

**P2：持续**
8. 配置写入改字段级 CAS，token 刷新跨 isolate 单飞（I-9/I-10）。
9. 历史修复逐条补属性测试（§4.3 清单）。
10. 源码清理：先删零风险的死文件和旧加密格式（线上只有 `enc:v2:`），再逐项合并重复代码（§4.2 口径 B）。

---

## 6. 复现与数据来源

- 线上数据：Cloudflare GraphQL `workersInvocationsAdaptive`、`workersInvocationsScheduled`、`d1AnalyticsAdaptiveGroups`、`d1StorageAdaptiveGroups`、`d1QueriesAdaptiveGroups`；Worker 版本 `startup_time_ms`；D1 只读查询（`max(rowid)`、`LIMIT 300` 抽样、索引跳跃取 scope、敏感字段的 `enc:vN:` 前缀分类计数；均为低成本查询，只返回前缀类别和计数，未读取任何照片内容、密文或明文配置值）。
- 代码量：`git ls-files` + `wc -l`；从 `worker.ts` 出发追踪 import 图；“无引用”用 `grep` 在 `src/`、`scripts/`、`api/`、`esa-entry.ts` 中核实。
- 打包：`wrangler deploy --dry-run --outdir`（4,585.58 KiB / gzip 973.99 KiB）+ esbuild metafile；变体用 esbuild 插件把未用驱动/内联 UI 替换为桩。
- 复现脚本（需要先 `pnpm add -D fast-check`）：

```bash
pnpm exec tsx --test docs/audit/probes/timeline.property.test.ts
```

```bash
pnpm exec tsx --test docs/audit/probes/poison-folder.test.ts
```

```bash
pnpm exec tsx --test docs/audit/probes/cron-cpu.test.ts
```

`poison-folder.test.ts` 断言的是“期望的不变量”，在修复前会失败（`write_units=38454`）。

已知局限：Node 的 `import()` 耗时只是 workerd 冷启动的近似；无法确认账户计划；未在 workerd 内做 CPU 剖析（可用 `wrangler dev` + DevTools 或 Workers Profiling 进一步确认）。

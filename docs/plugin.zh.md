# dsh-boot-checkup 开机体检（详情）

## 定位

这是一个**开机体检与瘦身顾问**插件：测量启动耗时、枚举挂载组合、体检所有已知的启动开销开关，并把可执行的加速改动准备成可直接粘贴的 YAML 补丁片段。它本身不做任何配置变更。

## 工具：boot_report

无参数。调用时机：用户问「开机快慢 / 启动优化 / 哪些东西拖慢启动」时。

### 耗时口径

| 字段 | 含义 |
| --- | --- |
| `boot.processUptimeAtApplyMs` | 从 Node 进程启动到本插件激活。激活时宿主服务树已基本就绪，可作为「开机到可用」的近似值 |
| `boot.loaderElapsedAtApplyMs` | 从插件加载器构造到本插件激活（纯插件装载段） |
| `boot.loaderStartIso` | 加载器记录的启动时刻（loader envData.startTime） |
| `trend.deltaMs` | 与上一次**冷启动**记录的 `processUptimeAtApplyMs` 差值（trend 只对比 `freshBoot=true` 的记录） |
| `trend.pluginChange` | 两次冷启动之间用户插件数变化 `{from, to, delta}`，把耗时涨落与插件增减关联起来 |

历史记录在每次启动时由插件自动追加（同进程 HMR 重载去重），存 `%DSH_HOME%\cache\boot-checkup\history.json`，上限 `historyLimit`（默认 20）条。

### 体检项与判定

1. **会话全文搜索（@deepseek-ai/dsh-session-query-sqlite `openAt`）**
   - `startup`：每次启动打开 SQLite 索引、导入 node:sqlite、对账 schema → 判定 `actionable`，给出改 `first-search` 的补丁（开销推迟到首次搜索，功能不变）。
   - `first-search` / `never`：零启动开销 → 判定 `ok`（`never` 附带以后想启用时的安全片段）。
2. **HMR 模块监听（@deepseek-ai/dsh-hmr `root`）**
   - 非空：启动期建立 chokidar 文件监听 → `actionable`，给出 `root: []` 片段（profile 配置热重载不受影响）。
   - 空（官方默认）：`ok`。
3. **持久化存储后端（dsh-storage-domain `backend`）**：仅报告 `json`/`sqlite`，不给迁移建议（风险大于收益）。
4. **插件装载规模**：官方行 / 用户行 / 已禁用数量；用户插件 ≥12 → `actionable`，建议在插件管理器停用不用的插件，优先停用带 `./client` 前端包的（`clientHalfPlugins` 列出，**按前端产物实测体积降序**，`bytes` 即该插件 client 入口路径的文件/目录体积，`missing:true` 表示产物不存在）。

### profile 规模扫描

`scanProfileFiles: true`（默认）时对 `DSH_PROFILE_DIR\node_modules` 做预算扫描（≤30000 文件 / ≤6000 目录 / 8 秒，深度 2），统计文件数与近似字节；结果缓存 24 小时（`scan-cache.json`）。

## 使用补丁片段

体检项判定为 `actionable` 且给出 `patchSnippet` 时，报告顶层合并出 `pasteReadyPatch`（可整段粘贴的行动项补丁；可选启用类片段不算行动项，不进入该字段）。片段为 `cordis.patch.yml` 增量行，追加到 `DSH_PROFILE_DIR\cordis.patch.yml` 末尾即可（后层覆盖前层同 id 行；覆盖语义是整行替换，片段已含全部必需字段）。改完重启 DSH 生效，再用 `boot_report` 对比 `trend.deltaMs` 验证。

## 配置

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `scanProfileFiles` | `true` | 体检时扫描 profile node_modules 规模（首次较慢，之后读缓存） |
| `historyLimit` | `20` | 保留的历史启动记录条数 |

## 边界

- 只读诊断 + 本地小文件写入（cache 目录），无网络请求，不改任何组合配置。
- 数据统一在 `%DSH_HOME%\cache\boot-checkup\`。

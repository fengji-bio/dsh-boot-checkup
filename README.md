# dsh-boot-checkup — DSH 开机体检

一个只做诊断、不做危险改动的 DSH 插件。它回答一个问题：**我的 DSH 启动到底慢在哪，能怎么加速？**

## 它做什么

安装后每次 DSH 启动，插件会安静地记录一次启动时钟（写一行历史）；之后你在对话里说「看看开机快慢」「DSH 启动怎么优化」，模型会调用 `boot_report` 工具，返回：

- **boot**：本次启动到达插件激活的耗时
  - `processUptimeAtApplyMs`：从 Node 进程启动到本插件激活（宿主服务树基本就绪的近似值）
  - `loaderElapsedAtApplyMs`：从插件加载器构造到本插件激活
- **trend / history**：与上次启动的差值 + 最近 5 次记录，判断是变快了还是变慢了
- **composition**：当前挂载的组合行数量（官方 / 社区用户插件 / 已禁用）
- **audit**：逐项体检启动开销开关，每项给出结论与建议：
  - 会话全文搜索 `openAt`（`startup` 会拖慢启动 → 给出改 `first-search` 的补丁片段；`never`/`first-search` 均为零启动开销）
  - HMR 模块监听 `root`（非空时启动期要建文件监听 → 给出清空的补丁片段）
  - 持久化存储后端（仅报告状态，不给迁移建议）
  - 插件数量与瘦身建议（用户插件 ≥12 个时提醒在插件管理器停用不用的）
- **profileScale / clientHalfPlugins**：profile `node_modules` 规模（文件数/字节，预算扫描 + 24h 缓存）、哪些用户插件带 `./client` 前端包（它们还会加重 Web 端启动）

## 补丁片段怎么用

`audit` 里 `verdict: "actionable"` 的条目带 `patchSnippet`（YAML）。把它追加到 profile 的 `cordis.patch.yml` 末尾即可（后层覆盖前层同 id 行）。**也可以直接问模型「帮我贴上去」**。注意：覆盖语义是整行替换，片段已按官方基础行的 id 写好，不需要你再补字段。

## 数据位置与隐私

- 历史/缓存：`%DSH_HOME%\cache\boot-checkup\`（`history.json`、`scan-cache.json`），全部本地，无网络请求。
- 配置：`scanProfileFiles`（默认开，关掉可跳过 profile 扫描）、`historyLimit`（默认 20 条）。

## FAQ

**装了它会变慢吗？** 不会。激活时只记一次时钟 + 追加一行历史 JSON，微秒级。
**能直接改配置加速吗？** 本插件刻意不改任何配置——本机实测官方默认（搜索 `never`、HMR `root: []`）已是零启动开销形态，真正可动的只有插件数量本身。它负责证明这一点，并把可粘贴的改动准备好。

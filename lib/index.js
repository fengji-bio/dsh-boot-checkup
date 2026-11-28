import { readdir, readFile, stat, writeFile, mkdir } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";

//#region 常量
const name = "dsh-boot-checkup";
/** 官方基础层包前缀；非此前缀的挂载行按用户/社区插件统计。 */
const OFFICIAL_PREFIX = "@deepseek-ai/";
/** 体检扫描的预算上限，防止大目录拖慢工具调用。 */
const SCAN_BUDGET = { maxFiles: 30000, maxDirs: 6000, msBudget: 8000 };
/** 缓存有效期：24 小时。 */
const SCAN_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
//#endregion

//#region 配置
export const Config = z.object({
  scanProfileFiles: z.boolean().default(true).description("体检时扫描 profile node_modules 的规模（首次较慢，结果缓存 24 小时）"),
  historyLimit: z.number().default(20).description("保留的历史启动记录条数")
}).description("dsh-boot-checkup 配置");
//#endregion

export const inject = ["loader", "tools"];

//#region 工具输出声明
const REPORT_OUTPUT = {
  schema: {
    type: "object",
    additionalProperties: true,
    properties: {}
  },
  render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }]
};
//#endregion

//#region 数据目录
function dataDirs() {
  const dshHome = process.env.DSH_HOME || "";
  const profileDir = process.env.DSH_PROFILE_DIR
    || (dshHome ? join(dshHome, "profiles", process.env.DSH_PROFILE || "desktop") : "");
  const nodeModules = profileDir ? join(profileDir, "node_modules") : "";
  const dataDir = dshHome ? join(dshHome, "cache", "boot-checkup") : "";
  return { dshHome, profileDir, nodeModules, dataDir };
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

async function writeJson(path, value) {
  try {
    await mkdir(resolve(path, ".."), { recursive: true });
    await writeFile(path, JSON.stringify(value), "utf8");
    return true;
  } catch {
    return false;
  }
}
//#endregion

//#region 启动时钟（apply 时一次性捕获）
let recordedBootKey = null;
let bootFacts = null;

/** 冷启动判定阈值：进程 uptime 小于 60 秒视为真实开机（HMR 热激活会产生巨大的 uptime）。 */
const FRESH_BOOT_THRESHOLD_MS = 60000;

function captureBootFacts(ctx) {
  const loaderStart = ctx.loader?.envData?.startTime;
  const now = Date.now();
  const processUptimeAtApplyMs = Math.round(process.uptime() * 1000);
  const facts = {
    applyAtIso: new Date(now).toISOString(),
    processUptimeAtApplyMs,
    loaderElapsedAtApplyMs: typeof loaderStart === "number" ? Math.max(0, now - loaderStart) : null,
    freshBoot: processUptimeAtApplyMs < FRESH_BOOT_THRESHOLD_MS
  };
  bootFacts = facts;
  return facts;
}
//#endregion

//#region 组合快照
/**
 * 根条目判定：排除 cordis: 组合基础设施行与 "X/…" 形式的子条目
 * （例如 dsh-zotero/library、billion-context/dsh-compaction-gate），
 * 只统计真正顶层挂载的插件。
 */
function classifyEntries(entries) {
  const names = entries.map((e) => e.name).filter(Boolean);
  const isRoot = (n) => Boolean(n)
    && !n.startsWith("cordis:")
    && !names.some((other) => other !== n && other.startsWith(n + "/"));
  const roots = entries.filter((e) => isRoot(e.name));
  return { roots, officialRoots: roots.filter((e) => e.name.startsWith(OFFICIAL_PREFIX)) };
}

function snapshotComposition(loader) {
  const entries = [];
  try {
    for (const entry of loader.entries()) {
      const options = entry?.options ?? {};
      entries.push({
        id: String(options.id ?? ""),
        name: String(options.name ?? ""),
        disabled: entry?.disabled === true
      });
    }
  } catch {
    // loader 不可枚举时降级为空表
  }
  const { roots, officialRoots } = classifyEntries(entries);
  const userPlugins = roots.filter((e) => !e.name.startsWith(OFFICIAL_PREFIX));
  return {
    entries,
    totalEntries: entries.length,
    rootEntries: roots.length,
    officialRoots: officialRoots.length,
    disabledEntries: entries.filter((e) => e.disabled).length,
    userPlugins,
    userPluginCount: userPlugins.length
  };
}

function findEntry(entries, packageName) {
  return entries.find((e) => e.name === packageName) ?? null;
}
//#endregion

//#region 关键开关体检
function auditSessionQuery(entries) {
  const row = findEntry(entries, "@deepseek-ai/dsh-session-query-sqlite");
  if (!row) return { name: "@deepseek-ai/dsh-session-query-sqlite", verdict: "info", finding: "未挂载会话全文搜索后端。", advice: "无需处理。" };
  const openAt = row?.options?.config?.openAt ?? "never";
  const dbPath = row?.options?.config?.path ?? "(未配置)";
  if (openAt === "startup") {
    return {
      name: row.name,
      verdict: "actionable",
      finding: `会话全文搜索配置为 openAt: startup：每次启动都会打开 SQLite 索引（当前索引路径 ${dbPath}），导入 node:sqlite 并对账 schema，这部分开销落在开机阶段。`,
      advice: "把 openAt 改为 first-search：服务激活时不再导入 node:sqlite、不打开索引，开销推迟到第一次真正搜索；启动即时受益，搜索功能不变。",
      patchSnippet: `- insert:\n    - id: session-query-sqlite\n      name: '@deepseek-ai/dsh-session-query-sqlite'\n      config:\n        path: '${dbPath}'\n        openAt: first-search`
    };
  }
  if (openAt === "first-search") {
    return { name: row.name, verdict: "ok", finding: `openAt: first-search（索引路径 ${dbPath}）：启动时零 SQLite 开销，已是该开关的最优值。`, advice: "无需处理。" };
  }
  return {
    name: row.name,
    verdict: "ok",
    finding: `openAt: never（官方默认）：全文搜索完全关闭，启动时零开销；精确读取、过滤、追踪仍可用。`,
    advice: "无需处理。若以后想启用会话全文搜索，用下面片段（first-search 不影响启动速度）。",
    patchSnippet: `- insert:\n    - id: session-query-sqlite\n      name: '@deepseek-ai/dsh-session-query-sqlite'\n      config:\n        path: '<固定索引路径，例如 D:/DSH/cache/session-search.db>'\n        openAt: first-search`
  };
}

function auditHmr(entries) {
  const row = findEntry(entries, "@deepseek-ai/dsh-hmr");
  if (!row) return { name: "@deepseek-ai/dsh-hmr", verdict: "info", finding: "未挂载 HMR 服务。", advice: "无需处理。" };
  const roots = Array.isArray(row?.options?.config?.root) ? row.options.config.root : [];
  if (roots.length === 0) {
    return { name: row.name, verdict: "ok", finding: "模块监听 root 为空（官方默认）：不做插件目录文件监听，只有 profile 配置热重载，已是启动最省形态。", advice: "无需处理。" };
  }
  return {
    name: row.name,
    verdict: "actionable",
    finding: `HMR 配置了 ${roots.length} 个模块监听根目录，启动时要建立 chokidar 文件监听。`,
    advice: "若不需要插件模块热更新，把 root 清空可减少启动期文件监听开销（profile 配置热重载不受影响）。",
    patchSnippet: `- insert:\n    - id: hmr\n      name: '@deepseek-ai/dsh-hmr'\n      config:\n        root: []`
  };
}

function auditStorage(entries) {
  const row = findEntry(entries, "@deepseek-ai/dsh-storage-domain");
  const backend = row?.options?.config?.backend ?? "(默认)";
  return {
    name: row.name ?? "@deepseek-ai/dsh-storage-domain",
    verdict: "info",
    finding: `持久化存储后端：${backend}。`,
    advice: "仅供参考；不同后端影响运行期读写特征，本工具不就存储迁移给建议（涉及数据位置变更，风险大于收益）。"
  };
}

function auditPluginLoad(snapshot) {
  const { userPluginCount, disabledEntries } = snapshot;
  return {
    name: "plugin-load",
    verdict: userPluginCount >= 12 ? "actionable" : "info",
    finding: `挂载行共 ${snapshot.totalEntries} 条（含子条目），顶层插件 ${snapshot.rootEntries} 个（官方 ${snapshot.officialRoots} / 社区与用户 ${userPluginCount}），其中已禁用行 ${disabledEntries} 条。每个启用的插件都在启动期完成模块加载与激活。`,
    advice: userPluginCount >= 12
      ? "用户插件较多时，启动耗时主要来自逐个加载。在「设置 → 插件管理」里停用最近不用的插件（尤其带 client 前端包的，它们还会增加 Web 端启动时的模块拉取），是本机最直接的开机提速手段。"
      : "插件数量不多，加载开销可控；保持现状即可。"
  };
}
//#endregion

//#region profile 规模扫描（带缓存）
async function scanProfileScale(nodeModules, dataDir) {
  if (!nodeModules || !existsSync(nodeModules)) return { scanned: false, reason: "profile node_modules 不存在" };
  const cachePath = dataDir ? join(dataDir, "scan-cache.json") : null;
  if (cachePath) {
    const cached = await readJson(cachePath);
    if (cached && typeof cached.at === "number" && Date.now() - cached.at < SCAN_CACHE_TTL_MS && cached.root === nodeModules) {
      return { ...cached, cached: true, scanned: true };
    }
  }
  const result = { scanned: true, root: nodeModules, topLevelPackages: 0, fileCount: 0, totalBytesApprox: 0, truncated: false, cached: false };
  const started = Date.now();
  try {
    const tops = await readdir(nodeModules, { withFileTypes: true });
    const dirs = [];
    for (const top of tops) {
      if (top.isDirectory()) dirs.push(top.name);
      else if (top.isSymbolicLink()) {
        // pnpm 布局：顶层多为符号链接，指向 .pnpm 内真实目录
        try { if (statSync(join(nodeModules, top.name)).isDirectory()) dirs.push(top.name); } catch { /* 忽略坏链接 */ }
      }
    }
    result.topLevelPackages = dirs.length;
    const queue = dirs.map((d) => ({ path: join(nodeModules, d), depth: 0 }));
    while (queue.length > 0) {
      if (Date.now() - started > SCAN_BUDGET.msBudget || result.fileCount >= SCAN_BUDGET.maxFiles || queue.length > SCAN_BUDGET.maxDirs) {
        result.truncated = true;
        break;
      }
      const { path, depth } = queue.pop();
      let items;
      try {
        items = await readdir(path, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const item of items) {
        const full = join(path, item.name);
        if (item.isDirectory()) {
          if (depth < 2) queue.push({ path: full, depth: depth + 1 });
        } else if (item.isFile()) {
          result.fileCount += 1;
          try {
            result.totalBytesApprox += (await stat(full)).size;
          } catch { /* 忽略消失的文件 */ }
        }
      }
    }
  } catch (error) {
    return { scanned: false, reason: `扫描失败：${error?.message ?? error}` };
  }
  result.at = Date.now();
  result.elapsedMs = Date.now() - started;
  if (cachePath) await writeJson(cachePath, result);
  return result;
}

/** 测量路径体积：文件直接 stat；目录浅层递归（预算 maxFiles 防失控）。返回 null 表示路径不存在。 */
async function measurePath(target, maxFiles = 500) {
  let st;
  try { st = await stat(target); } catch { return null; }
  if (!st.isDirectory()) return { files: 1, bytes: st.size };
  let files = 0, bytes = 0;
  const queue = [target];
  while (queue.length > 0 && files < maxFiles) {
    const dir = queue.shift();
    let items;
    try { items = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const item of items) {
      const full = join(dir, item.name);
      if (item.isDirectory()) queue.push(full);
      else if (item.isFile()) {
        files += 1;
        try { bytes += (await stat(full)).size; } catch { /* 忽略消失的文件 */ }
      }
    }
  }
  return { files, bytes };
}

/** 读每个用户插件 package.json，找 "./client" 导出并测量其产物体积（前端包加重 Web 启动），按体积降序。 */
async function findClientHalfPlugins(userPlugins, nodeModules) {
  const out = [];
  if (!nodeModules) return out;
  for (const plugin of userPlugins) {
    if (plugin.disabled) continue;
    try {
      const pkg = JSON.parse(await readFile(join(nodeModules, plugin.name, "package.json"), "utf8"));
      const entry = pkg?.exports?.["./client"] ?? pkg?.dsh?.client;
      const rel = typeof entry === "string" ? entry : (typeof entry?.default === "string" ? entry.default : null);
      if (!rel) continue;
      const size = await measurePath(resolve(nodeModules, plugin.name, rel));
      out.push(size ? { name: plugin.name, ...size } : { name: plugin.name, files: 0, bytes: 0, missing: true });
    } catch { /* 读不到就跳过 */ }
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}
//#endregion

//#region 历史记录
async function readHistory(dataDir) {
  const path = dataDir ? join(dataDir, "history.json") : null;
  if (!path) return [];
  return (await readJson(path)) ?? [];
}

async function appendHistory(dataDir, facts, snapshot, limit) {
  const path = dataDir ? join(dataDir, "history.json") : null;
  if (!path) return [];
  const history = (await readJson(path)) ?? [];
  history.push({
    at: facts.applyAtIso,
    processUptimeAtApplyMs: facts.processUptimeAtApplyMs,
    loaderElapsedAtApplyMs: facts.loaderElapsedAtApplyMs,
    freshBoot: facts.freshBoot,
    userPluginCount: snapshot.userPluginCount
  });
  while (history.length > limit) history.shift();
  await writeJson(path, history);
  return history;
}
//#endregion

//#region apply
export function apply(ctx, config) {
  const resolved = {
    scanProfileFiles: config?.scanProfileFiles ?? true,
    historyLimit: Number.isFinite(config?.historyLimit) && config.historyLimit > 0 ? Math.floor(config.historyLimit) : 20
  };
  const facts = captureBootFacts(ctx);
  const { nodeModules, dataDir } = dataDirs();
  const snapshotAtApply = snapshotComposition(ctx.loader);
  // 同一进程内（HMR 重载）不重复记历史
  const loaderStart = ctx.loader?.envData?.startTime;
  const bootKey = `${loaderStart ?? "unknown"}:${process.pid}`;
  if (bootKey !== recordedBootKey) {
    recordedBootKey = bootKey;
    appendHistory(dataDir, facts, snapshotAtApply, resolved.historyLimit).catch(() => {});
  }

  ctx.tools.register(defineTool({
    name: "boot_report",
    description: "DSH 开机体检：报告本次启动到达插件激活的耗时与历史趋势，枚举当前挂载的组合行，体检会话搜索 openAt、HMR 监听等启动开销开关，并给出可直接粘贴的加速补丁片段。需要回答「DSH 启动/开机快慢」「哪些东西拖慢启动」「怎么加速」类问题时使用。",
    parameters: {},
    output: REPORT_OUTPUT,
    execute() {
      return (async () => {
        const snapshot = snapshotComposition(ctx.loader);
        // 只读历史：execute 不得重复追加（追加只在 apply 时发生一次）
        const history = await readHistory(dataDir);
        // 趋势只对比真实冷启动记录（排除当前这条与 HMR 热激活记录）
        const previousFresh = [...history]
          .reverse()
          .find((h) => h.freshBoot === true && h.at !== facts.applyAtIso) ?? null;
        // 两次冷启动之间插件数变化：把耗时涨落与插件增减关联起来
        const pluginChange = previousFresh && Number.isFinite(previousFresh.userPluginCount)
          ? { from: previousFresh.userPluginCount, to: snapshot.userPluginCount, delta: snapshot.userPluginCount - previousFresh.userPluginCount }
          : null;
        const audit = [
          auditSessionQuery(snapshot.entries),
          auditHmr(snapshot.entries),
          auditStorage(snapshot.entries),
          auditPluginLoad(snapshot)
        ];
        let profileScale = { scanned: false, reason: "未启用扫描（scanProfileFiles=false）" };
        let clientHalfPlugins = [];
        if (resolved.scanProfileFiles) {
          profileScale = await scanProfileScale(nodeModules, dataDir);
          if (profileScale.scanned !== false) {
            clientHalfPlugins = await findClientHalfPlugins(snapshot.userPlugins, nodeModules);
          }
        }
        // 仅 actionable 行动项合并为一段可直接追加到 cordis.patch.yml 的补丁（可选启用片段不算行动项）
        const pasteReadyPatch = audit
          .filter((a) => a.verdict === "actionable" && a.patchSnippet)
          .map((a) => a.patchSnippet)
          .join("\n") || null;
        return {
          boot: { ...facts, nowProcessUptimeMs: Math.round(process.uptime() * 1000), loaderStartIso: typeof loaderStart === "number" ? new Date(loaderStart).toISOString() : null },
          trend: {
            previousAt: previousFresh?.at ?? null,
            previousProcessUptimeMs: previousFresh?.processUptimeAtApplyMs ?? null,
            deltaMs: previousFresh ? facts.processUptimeAtApplyMs - previousFresh.processUptimeAtApplyMs : null,
            pluginChange
          },
          history: history.slice(-5),
          composition: {
            totalEntries: snapshot.totalEntries,
            rootEntries: snapshot.rootEntries,
            officialRoots: snapshot.officialRoots,
            userPluginEntries: snapshot.userPluginCount,
            disabledEntries: snapshot.disabledEntries
          },
          userPlugins: snapshot.userPlugins.map((p) => ({ name: p.name, disabled: p.disabled })),
          clientHalfPlugins,
          profileScale,
          audit,
          pasteReadyPatch,
          note: "耗时口径：processUptimeAtApplyMs = 从 Node 进程启动到本插件激活（宿主服务树基本就绪的近似值）；freshBoot=true 表示真实冷启动（uptime<60s），HMR 热激活记录 freshBoot=false，trend 只对比冷启动记录。clientHalfPlugins 按前端产物体积降序（bytes 为 exports['./client'] 指向路径的实测体积，missing=true 表示产物不存在）。pasteReadyPatch 非空时可直接整段追加到 profile 的 cordis.patch.yml（覆盖 patch 会替换整行 config，本片段已含全部字段）。"
        };
      })();
    },
    presentCall: () => ({ card: "generic", title: "开机体检", kind: "read" })
  }));
}
//#endregion

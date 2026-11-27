#!/usr/bin/env bash
# dsh-boot-checkup 迭代发布脚本：语法/JSON/版本检查 → 打包到 D:\DSH\downloads
# 用法：bash dev.sh        （安装仍走 plugin_manager install_bundle，或插件管理器 UI 选 tgz）
set -euo pipefail
cd "$(dirname "$0")"

# 1. 语法检查
node --check lib/index.js

# 2. JSON 校验
node -e "JSON.parse(require('fs').readFileSync('package.json','utf8'));JSON.parse(require('fs').readFileSync('dsh.plugin.json','utf8'))"

# 3. 两处版本号一致性
V1=$(node -p "require('./package.json').version")
V2=$(node -e "console.log(JSON.parse(require('fs').readFileSync('dsh.plugin.json','utf8')).version)")
if [ "$V1" != "$V2" ]; then
  echo "✗ 版本不一致: package.json=$V1, dsh.plugin.json=$V2 — 先改齐再打包" >&2
  exit 1
fi

# 4. 打包
mkdir -p /d/DSH/downloads
npm pack --pack-destination /d/DSH/downloads >/dev/null
echo "✓ 语法/JSON 通过，已打包: D:\\DSH\\downloads\\dsh-boot-checkup-$V1.tgz (v$V1)"
echo "→ 下一步：让 agent 用 plugin_manager install_bundle 安装这个 tgz（改动 lib/index.js 时 HMR 即时生效）"

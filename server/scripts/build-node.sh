#!/bin/sh
# 构建 Node / Docker 用的单文件产物
#
# 用法：server/scripts/build-node.sh（任意目录可跑）
# 产物：altbridge.mjs（约 90KB，依赖已全部内联，只有这一个文件）
#
set -e
cd "$(dirname "$0")/.."

# 先重新生成 src/admin.mjs（含内容哈希版本号）
node gen-admin.mjs

ESBUILD="${ESBUILD:-esbuild}"
if ! command -v "$ESBUILD" >/dev/null 2>&1; then
  ESBUILD="./node_modules/.bin/esbuild"
fi

"$ESBUILD" node/node-server.mjs \
  --bundle \
  --format=esm \
  --platform=node \
  --target=node22 \
  --main-fields=module,main \
  --banner:js="import{createRequire}from'node:module';const require=createRequire(import.meta.url);" \
  --outfile=altbridge.mjs \
  --define:__BUILD_TIME__="\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"" \
  --log-level=warning

node --check altbridge.mjs
echo "altbridge.mjs $(wc -c < altbridge.mjs) 字节"

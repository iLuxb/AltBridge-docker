#!/bin/sh
# 容器入口脚本
#
# 干三件事：
#   1) 不依赖 PATH 找到 node（群晖 GUI 创建容器时可能把 PATH 覆盖成空）
#   2) 修 /data 权限：宿主挂载进来的目录常属于 root，而我们要用 node(1000) 去写
#   3) 降权到 node 用户运行 node
set -e

# ---------- 1. 找 node ----------
NODE=/usr/local/bin/node
if [ ! -x "$NODE" ]; then
  for p in /usr/local/bin/node /usr/bin/node /bin/node; do
    [ -x "$p" ] && NODE="$p" && break
  done
fi
if [ ! -x "$NODE" ]; then
  echo "找不到 node 可执行文件，尝试位置：/usr/local/bin/node" >&2
  exit 127
fi

# ---------- 2. 修 /data 权限 ----------
# 群晖/其他 NAS 挂载卷时，目录通常属于 root:root（755），
# 而容器以 node(1000) 运行，写 /data/admin.key 会 EACCES。
# 这里在启动时（以 root 身份）把数据目录改成 node 能写。
DATA_DIR="${DATA_DIR:-/data}"
NODE_UID=$(id -u node 2>/dev/null || echo 1000)
NODE_GID=$(id -g node 2>/dev/null || echo 1000)

if [ "$(id -u)" = "0" ]; then
  for d in "$DATA_DIR" "${CACHE_DIR:-$DATA_DIR/cache}"; do
    if [ -d "$d" ]; then
      # 只改属主，不动权限位（避免把 600 的密钥文件放开）
      chown "$NODE_UID:$NODE_GID" "$d" 2>/dev/null || true
    else
      mkdir -p "$d" 2>/dev/null || true
      chown "$NODE_UID:$NODE_GID" "$d" 2>/dev/null || true
    fi
  done
  # 已有文件（之前 root 跑过留下的）也一并修正
  chown -R "$NODE_UID:$NODE_GID" "$DATA_DIR" 2>/dev/null || true
fi

# ---------- 3. 降权运行 ----------
# 有 su-exec 就用它（alpine 自带），没有就用 setpriv / su
if [ "$(id -u)" = "0" ]; then
  # su-exec 是 alpine 装的（Dockerfile 里 apk add su-exec），首选
  if command -v su-exec >/dev/null 2>&1; then
    exec su-exec "$NODE_UID:$NODE_GID" "$NODE" /app/altbridge.mjs "$@"
  fi
  # 退一步试 setpriv（不同 busybox 实现参数不一样，先跑一下 --reuid 能不能用）
  if command -v setpriv >/dev/null 2>&1 && setpriv --reuid=0 --regid=0 true 2>/dev/null; then
    exec setpriv --reuid="$NODE_UID" --regid="$NODE_GID" --clear-groups "$NODE" /app/altbridge.mjs "$@"
  fi
  # 兜底：降权不了就以 root 跑（能跑起来比跑不起来强）
  echo "提示：无法降权，以 root 运行" >&2
  exec "$NODE" /app/altbridge.mjs "$@"
fi

# 已经非 root（比如用户自己指定了 --user），直接跑
exec "$NODE" /app/altbridge.mjs "$@"

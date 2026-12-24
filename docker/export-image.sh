#!/bin/sh
# 构建并导出镜像 tar，供离线导入到别的机器（群晖 / NAS / 无网环境）
#
# 用法：
#   docker/export-image.sh              # 构建 amd64 并导出 alxa-server-<版本>-linux-amd64.tar
#   docker/export-image.sh arm64        # 构建 arm64（树莓派 / M 系列 Mac）
#   docker/export-image.sh both         # 两个架构都导出
#
# 群晖导入：套件中心 → Docker → 映像 → 新增 → 从文件添加 → 选 tar
# 命令行导入：docker load -i alxa-server-<版本>-linux-amd64.tar

set -e
cd "$(dirname "$0")/.."

TARGET="${1:-amd64}"
NAME="alxa-server"
# 版本取服务端 package.json，与 Release 命名保持一致
VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' server/package.json | head -1)"
VERSION="${VERSION:-latest}"

build() {
  arch="$1"
  echo "==> 构建 linux/$arch ..."
  docker buildx build --platform "linux/$arch" -f docker/Dockerfile -t "$NAME:$VERSION" -t "$NAME:latest" --load .
  tar="${NAME}-${VERSION}-linux-${arch}.tar"
  echo "==> 导出 $tar"
  docker save "$NAME:$VERSION" "$NAME:latest" -o "$tar"
  ls -lh "$tar"
}

case "$TARGET" in
  both)
    build amd64
    build arm64
    ;;
  amd64|arm64)
    build "$TARGET"
    ;;
  *)
    echo "未知架构：$TARGET（可选 amd64 / arm64 / both）" >&2
    exit 1
    ;;
esac

echo
echo "完成。导入方法："
echo "  群晖 Docker 套件 → 映像 → 新增 → 从文件添加"
echo "  或命令行：docker load -i ${NAME}-${VERSION}-linux-${TARGET}.tar"
echo "  然后：docker run -d --name alxa -p 8080:8080 -v alxa-data:/data ${NAME}:latest"

# Dockerfile — Alxa 自托管版
#
# 单容器、纯 Node，无需数据库和外部缓存。
# 构建（在仓库根目录）：docker build -f docker/Dockerfile -t alxa .
# 运行：docker run -d -p 8080:8080 -v alxa-data:/data alxa
#
# 采用多阶段构建：先装依赖并打包，最终镜像只留运行时文件。

# ---------- 构建阶段 ----------
FROM node:22-alpine AS build
WORKDIR /app

# bplist-parser（纯 JS）会被 esbuild 整个内联，最终镜像不需要 node_modules；
# 但 esbuild 自己要装到构建阶段（它不进最终镜像）
COPY server/package.json ./
RUN npm install --no-audit --no-fund \
 && npm install --no-save --no-audit --no-fund esbuild

COPY server/app.mjs server/admin.html server/gen-admin.mjs ./
COPY server/src ./src
COPY server/node ./node
COPY server/scripts ./scripts

# 用 build-node.sh 打单文件，构建参数只在一处定义。
RUN ESBUILD=$PWD/node_modules/.bin/esbuild ./scripts/build-node.sh

# ---------- 运行阶段 ----------
FROM node:22-alpine
WORKDIR /app

# 时区，日志时间更直观
ENV TZ=Asia/Shanghai \
    NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data

# /data 预先建好并授权；su-exec 用于启动时降权到 node
RUN mkdir -p /data && chown -R node:node /data \
 && apk add --no-cache su-exec rsvg-convert
# rsvg-convert 包（alpine 里是单独一个包，不是 librsvg）：
# 把 iOS18 的 .icon（SVG 图层）合成成 PNG 图标

COPY --from=build --chown=node:node /app/altbridge.mjs /app/altbridge.mjs
# 入口脚本：不依赖 PATH（群晖 GUI 创建容器时可能把 PATH 覆盖掉）
COPY --chown=node:node docker/start.sh /app/start.sh
RUN chmod +x /app/start.sh

# 注意：这里**不写 USER node**，容器以 root 启动。
# 原因：群晖/其他 NAS 挂载进来的 /data 通常属于 root，用 node(1000) 写会 EACCES。
# 改为由 start.sh 在启动时把 /data 属主改成 node，再用 su-exec 降权运行 node。
VOLUME ["/data"]
EXPOSE 8080

# 健康检查：管理页返回 200 即视为存活
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD /usr/local/bin/node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/admin').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# 入口用脚本而不是直接调 node：脚本里走绝对路径，不依赖 PATH。
# 这样即使群晖把 PATH 覆盖掉、或者 GUI 清了 CMD，也能正常起来。
ENTRYPOINT ["/app/start.sh"]

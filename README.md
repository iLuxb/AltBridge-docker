# Alxa-docker

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://github.com/iLuxb/Alxa-docker/blob/main/LICENSE)

**常开自动管理你的应用订阅源。**

Alxa-docker 是 Alxa 的 Docker 服务端：部署在一台常开的机器
（NAS、家庭服务器、VPS）上，把你收录的 GitHub 仓库 Release 自动转成
AltStore / SideStore 应用源，定时重建、自动更新，订阅地址长期有效。

它和 iOS 客户端 [Alxa](https://github.com/iLuxb/Alxa) 是并行的
两种造源方式，源格式一致、可以互通：

- **Alxa（App）**：全程在手机上造源、发布到自己的仓库，不需要部署服务。
- **Alxa-docker（本项目）**：常开自动管理，适合想要自动重建、
  IPA 备份、镜像加速的人。

官方源（维护者用 Alxa 客户端发布，可直接订阅）：

官网：https://alxa-store.pages.dev

```
https://raw.githubusercontent.com/iLuxb/Alxa/main/source.json
```

## 快速开始

镜像在 Docker Hub：[`iluxb/alxa-server`](https://hub.docker.com/r/iluxb/alxa-server)

### Docker Compose（推荐）

```yaml
services:
  alxa:
    image: iluxb/alxa-server:latest
    container_name: alxa
    restart: unless-stopped
    ports:
      - "8080:8080"
    environment:
      TZ: Asia/Shanghai
      # 管理页密钥；不设则首次启动自动生成并打印在日志里（存在 /data/admin.key）
      # ADMIN_KEY: 改成你自己的密钥
    volumes:
      - alxa-data:/data

volumes:
  alxa-data:
```

```bash
docker compose up -d
```

### Docker Run

```bash
docker run -d --name alxa \
  -p 8080:8080 \
  -e TZ=Asia/Shanghai \
  -v alxa-data:/data \
  --restart unless-stopped \
  iluxb/alxa-server:latest
```

启动后打开 `http://<你的IP>:8080/admin`，用容器日志里打印的管理密钥
（或你设置的 `ADMIN_KEY`）登录，添加仓库后，把 `http://<你的IP>:8080/`
作为源地址添加到 SideStore / AltStore 即可。

更新：

```bash
docker compose pull
docker compose up -d
```

配置与缓存都在 `/data` 卷里，删容器不丢。架构：linux/amd64。

## 功能

- **自动造源**：收录 GitHub 仓库，读取带 `.ipa` 的 Release，生成带真实
  应用名 / Bundle ID、图标（可从 IPA 本体提取、合成 Icon Composer 图标）、
  版本历史、大小、SHA256、更新日志的标准源 JSON；缓存过期自动重建。
- **外部源合并**：订阅第三方 AltStore 源并合并进你的源；批量导入 / 导出。
- **网页管理页**（`/admin`）：源名称 / 图标（链接或本地上传）、排序、
  prerelease、缓存时长、GitHub Token、镜像测速与自动选择、描述本地化
  （可选 LLM 翻译）、隐藏 / 排除等都在页面里配。
- **IPA 备份**：把收录应用的 IPA 备份到服务端，源里应用下架也能装。
- **镜像加速**：下载链接可走 GitHub 镜像前缀，自动测速选最快的。
- **官方源自动发布**（可选，默认关）：每次重建后检查内容变化，清洗掉
  局域网地址和镜像链接，自动推送到你的 GitHub 仓库 `source.json`
  或 Gist，生成可公开订阅的源地址。管理页「官方源发布」一节有
  Token 获取分步指引（仓库方式用只授权目标仓库 Contents 读写的细粒度
  Token，Gist 方式用只勾 `gist` 权限的经典 Token）。

## 配置

环境变量只保留启动必需的，其余都在管理页里改：

| 变量 | 说明 |
| --- | --- |
| `ADMIN_KEY` | 管理页密钥；不设则首次启动自动生成并打印在日志里（存 `/data/admin.key`） |
| `TZ` | 时区，默认 `Asia/Shanghai` |
| `PORT` | 监听端口，默认 `8080` |
| `DATA_DIR` | 数据目录，默认 `/data` |
| `GH_TOKEN` | GitHub Token 初始值（也可在管理页里填，只存服务端不回显） |

## 仓库结构

```
server/              服务端源码（Node，单文件打包）
docker/              Dockerfile / compose / Docker Hub 描述
.github/workflows/   Docker 镜像构建推送（手动触发）
docs/                开发笔记
```

镜像由 GitHub Actions 手动触发构建：先本地构建并冒烟测试，通过后推
`iluxb/alxa-server:<version>` / `:latest` 到 Docker Hub，
并同步 Docker Hub 描述。

## 相关项目

- [Alxa](https://github.com/iLuxb/Alxa) — iOS 客户端：
  手机上造源 + 应用源商店，不需要部署服务。
- [Alxa 官网](https://alxa-store.pages.dev) — 下载与订阅入口。

## 许可证

本项目以 [GNU Affero General Public License v3.0](LICENSE) 开源。

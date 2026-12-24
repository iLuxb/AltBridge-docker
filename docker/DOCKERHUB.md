# Alxa 服务端

制作你自己的应用订阅源，也是一个应用源商店。

Alxa 把 GitHub Release 转成 AltStore / SideStore 应用源：收录你关心的 GitHub 仓库，自动生成订阅源地址，粘贴到 SideStore / AltStore 即可安装和更新。服务端常开自动管理源——自动重建、IPA 备份、镜像加速，并可把自建源自动发布到 GitHub 仓库或 Gist 分享给别人。

项目主页：https://github.com/iLuxb/Alxa-docker

官网：https://alxa-store.pages.dev

并行项目（iOS 客户端，手机造源 + 应用源商店）：https://github.com/iLuxb/Alxa

官方源（可直接订阅）：

```
https://raw.githubusercontent.com/iLuxb/Alxa/main/source.json
```

## 快速开始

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

启动后打开 `http://<你的IP>:8080/admin`，用容器日志里打印的管理密钥登录（或你设置的 `ADMIN_KEY`），添加仓库后，把 `http://<你的IP>:8080/` 作为源地址添加到 SideStore / AltStore。

配置与缓存都在 `/data` 卷里，删容器不丢。

## 更新

```bash
docker compose pull
docker compose up -d
```

镜像标签：`latest` 为最新版，也可固定版本号如 `iluxb/alxa-server:1.0.12`。

## 说明

- 架构：linux/amd64
- 源码与问题反馈：https://github.com/iLuxb/Alxa-docker

# Pixiv Vault

> 一款基于 Node.js (Fastify) + SQLite + React 打造的私人 Pixiv 收藏归档与防失联备份系统。
>
> Built with **[Antigravity](https://antigravity.google/)** · Powered by **Gemini 4 Hydrogen**

---

## ✨ 核心特性

- **多账号 & OAuth2 PKCE 授权登录**
  - 内置 Pixiv OAuth2 PKCE 引导登录流程，也支持手动填入 `refresh_token` 或 `Cookie (PHPSESSID)`。
  - 启动时自动生成根目录 `.env` 与随机 `APP_SECRET`（Hex），所有账号凭据均经 AES-256-GCM 加密落库。
- **Baseline 收藏夹快照 & 已删除作品抢救**
  - 每个账号可独立设置 Baseline 同步周期（默认 `12` 小时），按收藏时间从早到晚依次收录。
  - 当已归档作品在 Pixiv 上被作者删除或设为不可见时，自动标记为 **`已删除`**，完整保留本地/远端备份内容。
  - 支持随时输入 Pixiv 链接或作品/小说 ID 手动立即拉取保存。
- **全媒体格式归档**
  - **插画 / 多 P 漫画**：按 `/{artistId}/{artworkId}/{artworkId}_p1.ext`、`{artworkId}_p2.ext` 结构存储。
  - **动图 (Ugoira)**：原生 `.zip` + `frames.json` 存至 `/{artistId}/{artworkId}/ugoira/`，同时自动通过 FFmpeg 转码为 **HEVC (`libx265` + `hvc1`)** `.mp4` 存至 `/{artistId}/{artworkId}/`；详情页支持 HEVC 与原生 Canvas 逐帧播放自由切换。
  - **小说**：自动解析 Pixiv 小说标记并转换为带 YAML Frontmatter 的 `.md` 文档，连同封面一并归档。
- **抽象存储后端 & 分块 AES-256-GCM 加密**
  - 统一抽象 `StorageProvider`，原生支持 **Local**、**WebDAV**、**S3 兼容存储**、**Cloudreve V4 (OAuth2)**。
  - 每个存储后端创建时即生成并锁定永久随机 Hex 密钥（前端不可查看/修改）；可随时按存储独立开启/关闭加密，并在每个文件的 `meta_data` JSON 中记录加密状态。
  - 采用 `PVENC1` 分块 AES-256-GCM 加密，支持 HTTP `Range` 局部流式解密（HEVC 视频可流畅拖动进度条）。
  - 支持 **存储优先级 (`priority`)** 与 **跨存储迁移**（自动解密源存储并按目标存储策略重新上传）。
- **画师关注、复合检索 & 默认 SFW 保护**
  - 支持维护关注画师列表并定期自动更新画师资料（可选自动同步新作）。
  - 首页画廊采用 `#121212` / `#212121` / `#e06e87` 暗黑玫瑰粉侧边栏 UI，**默认开启 SFW 全年龄模式**（可手动切换 `ALL`），支持 Tag、画师、状态、类型、仅看已收藏及多种排序方式。
- **失败重试 & 自定义 Webhook**
  - 支持配置最大重试次数与退避间隔，耗尽后触发可自定义 **HTTP Method / Headers / Body 变量模板** 的 Webhook 告警。
- **OpenAPI / Swagger 文档**
  - 访问 `/docs` 即可查看并在线调试全部 REST API。

---

## 🚀 快速开始

### 环境要求
- **Node.js** `>= 22.5`（使用内置 `node:sqlite`，无需 C++ 编译环境）
- **FFmpeg**（用于将 Pixiv Ugoira 动图转码为 HEVC MP4）

### 安装与构建

```bash
# 安装后端与前端依赖
npm --prefix server install
npm --prefix web install

# 构建前端静态资源与后端 TypeScript
npm run build

# 启动服务（默认端口 3721）
npm start
```

### Docker Compose 部署（内置 FFmpeg）

```bash
docker compose up -d --build
```

> 建议在 `docker-compose.yml` 中配置固定的 `APP_SECRET` 环境变量，并持久化挂载 `./data:/app/data`。

启动后访问：
- **Web 控制台**：`http://localhost:3721`
- **API 文档 (Swagger)**：`http://localhost:3721/docs`

---

## 🛠️ 技术栈

- **Backend**: Node.js, TypeScript, Fastify, `@fastify/swagger`, `node:sqlite`, Sharp, AdmZip, `@aws-sdk/client-s3`, `webdav`
- **Frontend**: React 19, TypeScript, Vite, Tailwind CSS v4, Lucide Icons, JSZip, `react-markdown`
- **Development**: Created with **Antigravity** using **Gemini 4 Hydrogen**

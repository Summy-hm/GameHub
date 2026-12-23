# 部署到各个平台

GameHub 是**零第三方依赖的 Node 常驻进程**：只用一个 `node server.js`，数据存在自己目录下的 `data/`（JSON + 上传文件）。

所以判断一个平台能不能"完整部署"，只看两件事：

1. 能不能跑一个**常驻的 `node server.js` 进程**（不是一次性函数）
2. 能不能给这个进程一块**可写的持久盘**（重启不丢数据）

两条都满足 = 注册、登录、发信、上传全部可用；只满足第一条 = 能用但重启丢数据；都不满足 = 只能看界面。

---

## 一、完整可用的平台

| 平台 | 入口文件 | 持久盘挂载点 | 一句话步骤 |
|---|---|---|---|
| 帽子云（现用） | 仓库 main | 平台内置 | 控制台 → 部署 → 选分支 main → 立即部署 |
| Render | `render.yaml` | `/var/data` | New → Blueprint → 选仓库；免费档无盘，需 Starter |
| Railway | `Procfile` / `Dockerfile` | `/data` | New Project → Deploy from GitHub → 加 Volume 挂 `/data` → 环境变量 `DATA_DIR=/data` |
| Fly.io | `fly.toml` | `/data` | `fly launch --no-deploy` → `fly volumes create gamehub_data -s 1` → `fly deploy` |
| Koyeb | `Dockerfile` | `/app/data` | Create Service → Dockerfile → 加 Volume 挂 `/app/data` |
| Zeabur | `Dockerfile` | 自选 | 导入仓库 → 自动识别 Dockerfile → 加 Volume → 变量 `DATA_DIR=/mnt/data` |
| Sealos / ClawCloud | `Dockerfile` | 自选 | 应用启动 → 镜像构建 from Repo → 挂存储卷 |
| 自己的 VPS | `docker-compose.yml` | `./data` | `docker compose up -d`，反代到 3000 |
| NAS / 群晖 Docker | `Dockerfile` | 映射 `/app/data` | 建容器，端口 3000，目录映射到本地文件夹 |
| Hugging Face Spaces | `Dockerfile` | `/data` | 新建 Docker Space → 上传仓库 → 变量 `DATA_DIR=/data` |

> 数据目录统一用环境变量 **`DATA_DIR`** 指定，代码不用改。平台把持久盘挂到哪个路径，`DATA_DIR` 就填哪个。

### Render 补充

`render.yaml` 已经写好 Blueprint。注意：**Render 免费 Web Service 没有持久盘**，`data/` 会随重启/重新部署清空（表现为账号、作品全没了）。要留住数据只能升 Starter 并保留 `disk` 段；不想花钱就用 Fly.io / Railway 的免费卷，或者自己的机器。

### Fly.io 补充

```bash
fly launch --no-deploy          # 认出仓库里的 fly.toml
fly volumes create gamehub_data -s 1
fly deploy
```

`fly.toml` 里已经配了 `DATA_DIR=/data`、`internal_port=3000`、`auto_stop_machines`（无人访问时停机省钱，有请求自动拉起）。

### Railway 补充

仓库里有 `Procfile`（`web: node server.js`），Railway 会自动用它启动。**必须手动加一个 Volume 挂到 `/data`，并把环境变量 `DATA_DIR` 设为 `/data`**，否则每次部署数据归零。

---

## 二、只能看界面、不能真用的平台

这几类平台跑不了"常驻进程 + 本地盘"，硬要部署只能得到静态页面：

| 平台 | 为什么不行 | 能得到什么 |
|---|---|---|
| GitHub Pages | 纯静态托管 | 已有：https://summy-hm.github.io/GameHub/ （页面能开，接口全空，底部有提示） |
| Vercel | Serverless 函数，无持久盘；SMTP 长连接易超时 | 页面能开，注册/发信不可用 |
| Netlify | 同上 | 同上 |
| Cloudflare Pages | 静态 + Workers，无文件系统 | 同上 |
| Replit / Glitch | 无常驻盘（Replit 需付费 Reserved VM） | 演示用 |
| Google Cloud Run | 容器可跑，但文件系统是内存盘，需改造成 Cloud Storage | 能跑，实例重启数据丢 |

如果只是想让别人看界面，用 GitHub Pages 那份就够；要能注册登录，走第一张表里的任意一家。

---

## 三、环境变量

| 变量 | 必填 | 作用 |
|---|---|---|
| `PORT` | 否 | 监听端口，默认 3000。平台一般会自动注入 |
| `DATA_DIR` | 建议 | 数据目录。挂盘后指过去，例如 `/data` |
| `SESSION_SECRET` | 建议 | 会话签名密钥；不填会自动生成并存到 `data/secret.key`（多实例部署必须显式设） |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | 否 | 站点级发信兜底。不填就在站内"账号与安全"里按人配置（推荐，服务授权码=SMTP 授权码） |
| `SMS_WEBHOOK` / `SMS_SIGN` | 否 | 短信验证码通道 |
| `GH_SMTP_DEV` | 否 | 设 `1` 时只回显验证码不发信，本地调试用 |

---

## 四、部署后自检（三条）

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://你的域名/          # 期望 200
curl -s https://你的域名/api/games | head -c 120                     # 期望 JSON
curl -s -o /dev/null -w '%{http_code}\n' https://你的域名/api/me     # 期望 401（未登录）
```

`200 / JSON / 401` 三条对上，说明后端真在跑。如果 `/api/games` 返回 HTML 或空数组提示，说明你落在静态托管（Pages/Vercel）上了，后端没起来。

---

## 五、迁移已有数据

线上站的 `data/` 目录（`db.json`、`uploads/`、`files/`、`blob/`）就是全部数据：

1. 老站管理后台导出 `db.json`
2. 新平台起来后，登录管理员 → 导入
3. 上传类文件（作品 zip、截图）如果要保留，直接把 `data/uploads`、`data/files`、`data/blob` 拷到新盘的 `DATA_DIR` 下

>`data/` 里有 SMTP 授权码和密码哈希，**永远不要提交到 Git**（`.gitignore` 已排除）。

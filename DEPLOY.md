# 部署到任意平台

**代码源只有一个：Gitee `https://gitee.com/tot130/oh`（`main` 分支）。全程不经过 GitHub。**

GameHub 是零第三方依赖的 Node 常驻进程：只跑 `node server.js`，数据写在自己目录的 `data/`（JSON + 上传文件）。所以一个平台能不能"完整部署"，只看两条：

1. 能跑**常驻**的 `node server.js` 进程（不是一次性函数）
2. 能给这块进程一块**可写持久盘**（重启不丢数据）

两条都满足 = 注册、登录、发信、上传全部可用；只满足第一条 = 能用但重启清零；都不满足 = 只能看界面。

---

## 拿代码的三种方式（任选，都不用 GitHub）

| 方式 | 适用于 | 命令 / 填什么 |
|---|---|---|
| A. 公开 Git URL | 平台能填「公开仓库地址」 | `https://gitee.com/tot130/oh.git`，分支 `main` |
| B. 本地目录直传 | 有 CLI 的平台 | `fly deploy` / `railway up` / `gcloud run deploy --source .` / `caprover deploy` |
| C. Docker 镜像 | 任何支持镜像的平台 | `docker build -t 你的用户名/gamehub:2.11 .` 然后 push 到任意镜像仓库 |

数据目录统一用环境变量 **`DATA_DIR`** 指向挂载点，代码不用改。

---

## 一、逐平台清单

| 平台 | 拿代码 | 持久盘 | 关键步骤 | 成本 |
|---|---|---|---|---|
| **帽子云**（现用） | Gitee 绑定 | 平台内置 | 控制台 → 部署 → 选 `main` → 立即部署 | 免费档可用 |
| **Render** | A（公开 Git URL） | `/var/data` | New → Web Service → Public Git Repository 填 Gitee 地址 → 加 Disk 挂 `/var/data` → 变量 `DATA_DIR=/var/data` | 免费档无盘，Starter 起 |
| **Railway** | B 或 A | `/data` | `railway login` → `railway init` → `railway up`；再在面板加 Volume 挂 `/data`，变量 `DATA_DIR=/data` | 有试用额度 |
| **Fly.io** | B | `/data` | `fly launch --no-deploy` → `fly volumes create gamehub_data -s 1` → `fly deploy`（`fly.toml` 已写好） | 小机器近免费 |
| **Koyeb** | C 或 A | `/app/data` | Create Service → 镜像或 Git → 加 Volume 挂 `/app/data` | 有免费小实例 |
| **Zeabur** | C 或 A | 自选 | 导入仓库/镜像 → 加 Volume → 变量 `DATA_DIR=/mnt/data` | 按量计费 |
| **Sealos / ClawCloud Run** | C | 自选 | 应用管理 → 从 Git 或镜像创建 → 挂存储卷 | 有免费额度 |
| **Google Cloud Run** | B | 需额外挂载 | `gcloud run deploy --source .`；默认内存盘，要持久得挂 Filestore/GCS，否则重启清零 | 按量 |
| **阿里云 / 腾讯云 容器服务** | C | 云盘 | 用镜像创建服务，挂 NAS/云盘到 `DATA_DIR` | 按量 |
| **宝塔 / 1Panel** | C 或源码 | 本地目录 | 装 Docker → `docker compose up -d`（仓库自带 `docker-compose.yml`） | 服务器成本 |
| **群晖 / 威联通 NAS** | C | 目录映射 | Docker 套件里建容器，端口 3000，映射 `/app/data` 到本地文件夹 | 自有设备 |
| **任意 VPS** | B 或 C | 本地目录 | `git clone https://gitee.com/tot130/oh.git && docker compose up -d`，Nginx 反代 3000 | 服务器成本 |
| **Hugging Face Spaces** | C | `/data` | 新建 Docker Space → 上传仓库 → 变量 `DATA_DIR=/data` | 免费 |

---

## 二、三家最省事的详细步骤

### 帽子云（当前线上，改完直接重新部署即可）

1. 控制台 → 选应用 `gamehub` → 部署
2. 分支填 `main` → Create → 立即部署
3. 等构建完成（约 1–2 分钟），用 `?v=构建号` 访问确认

### Render

1. 注册后 New → **Web Service** → 选 **Public Git Repository**
2. 填 `https://gitee.com/tot130/oh.git`，分支 `main`
3. Build Command 留空或 `echo ok`（零依赖，不需要 install）；Start Command 填 `node server.js`
4. 高级里加 **Disk**：名称随意，Mount Path `/var/data`，1 GB
5. 环境变量：`DATA_DIR=/var/data`、`SESSION_SECRET=随便一串随机字符`
6. 部署完成后是 `https://xxx.onrender.com`

### Fly.io

```bash
fly launch --no-deploy          # 认出仓库里的 fly.toml，不立刻部署
fly volumes create gamehub_data -s 1
fly deploy
fly open
```

`fly.toml` 里已经配好 `DATA_DIR=/data`、`internal_port=3000`、无访问自动停机省钱。

### Railway（完全不用 Git 托管）

```bash
npm i -g @railway/cli
railway login
railway init
railway up                      # 把当前目录打包上传
```

然后在面板里加 Volume 挂 `/data`，环境变量 `DATA_DIR=/data`。

---

## 三、静态托管为什么不行

GitHub Pages、Vercel、Netlify、Cloudflare Pages 这类只能托管静态文件或跑一次性函数：没有常驻进程、没有可写本地盘。GameHub 的账号、作品、上传文件都写磁盘，邮箱验证码还要和 SMTP 服务器维持长连接，硬放上去只有界面能用、接口全空。**这类平台不作为部署目标。**

---

## 四、环境变量

| 变量 | 必填 | 作用 |
|---|---|---|
| `PORT` | 否 | 监听端口，默认 3000；平台一般会自动注入 |
| `DATA_DIR` | 建议 | 数据目录，挂盘后指过去，例如 `/data`、`/var/data` |
| `SESSION_SECRET` | 建议 | 会话签名密钥；不填会自动生成到 `data/secret.key`（多实例必须显式设） |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | 否 | 站点级发信兜底；不填就在站内按人配置（服务授权码 = 该邮箱的 SMTP 授权码） |
| `SMS_WEBHOOK` / `SMS_SIGN` | 否 | 短信验证码通道 |
| `GH_SMTP_DEV` | 否 | 设 `1` 时只回显验证码不发信，本地调试用 |

---

## 五、部署后自检（三条）

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://你的域名/          # 期望 200
curl -s https://你的域名/api/games | head -c 120                     # 期望 JSON
curl -s -o /dev/null -w '%{http_code}\n' https://你的域名/api/me     # 期望 401（未登录）
```

`200 / JSON / 401` 三条对上，说明后端真在跑。若 `/api/games` 返回 HTML 或"暂无数据"的假数据，说明你落在静态托管上了。

---

## 六、迁移已有数据

`data/` 目录就是全部数据：`db.json`、`uploads/`、`files/`、`blob/`。

1. 老站管理后台导出 `db.json`
2. 新平台起来后，管理员登录 → 导入
3. 需要保留作品压缩包与截图，就把 `uploads/`、`files/`、`blob/` 整目录拷到新盘的 `DATA_DIR` 下

> `data/` 里有 SMTP 授权码和密码哈希，**永远不要提交到 Git**（`.gitignore`、`.dockerignore` 都已排除）。

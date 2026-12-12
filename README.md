# GameHub · 游戏发布平台

一个可以直接跑起来的 Node.js 网站：账号登录 / 注册 → 用户中心 → 发布游戏（游戏名 + 简介 + 多个网址）。

零第三方依赖，只用 Node 内置模块，不需要 `npm install`。

## 运行

```bash
cd 项目目录
node server.js
```

浏览器打开 http://localhost:3000

- 默认端口 3000，可用环境变量改：`PORT=8080 node server.js`
- Node 版本要求：>= 18

## 目录结构

```
├── server.js          # HTTP 服务、接口、静态资源、数据读写（约 400 行，全部逻辑在这）
├── package.json       # 项目信息与启动脚本（npm start）
├── public/
│   └── index.html     # 前端单页：登录 / 注册、用户中心、全部游戏、发布 / 编辑表单
└── data/
    └── db.json        # 运行时自动生成，保存用户、游戏、会话
```

## 功能

- **注册**：账号名 3-20 位（中英文 / 数字 / 下划线），密码 6-64 位，scrypt 加盐哈希存储
- **登录**：账号名 + 密码，HttpOnly Cookie 会话，7 天有效；刷新页面保持登录
- **用户中心**：显示账号信息、我的游戏数、发布网址数，列出自己的作品，可编辑 / 下架
- **发布游戏**：
  - 游戏名（1-40 字）
  - 简介（1-500 字）
  - 游戏网址：1-8 个，每个可单独命名（如「官网」「试玩版」「下载页」），只接受 http/https
- **全部游戏**：所有用户发布的作品，卡片上点「开始游戏」进入启动页
- **启动页（`/play.html?id=…`）**：新标签页打开，按「网站标题」列出各入口（不展示完整链接），选好入口后点右侧「开始游戏」才真正跳转；标题由服务端抓取并缓存 24 小时，抓不到时退回填写时的链接名称
- **权限**：编辑 / 下架仅作者本人可用，接口层同样校验归属
- **退出登录**：销毁服务端会话并清除 Cookie

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/register` | 注册，body: `{username, password}` |
| POST | `/api/login` | 登录，body: `{username, password}` |
| POST | `/api/logout` | 退出 |
| GET | `/api/me` | 当前登录用户 + 游戏数量 |
| GET | `/api/games` | 全部游戏；加 `?mine=1` 只看自己的（需登录） |
| GET | `/api/games/:id` | 单个游戏详情，含各入口的站点标题（启动页使用） |
| POST | `/api/games` | 发布，body: `{title, intro, urls:[{label,url}]}` |
| PUT | `/api/games/:id` | 编辑，仅作者本人 |
| DELETE | `/api/games/:id` | 下架，仅作者本人 |

## 上线前建议

- 会话使用 HMAC 签名的无状态 Cookie（密钥自动生成在 `data/secret.key`，也可用环境变量 `SESSION_SECRET` 指定），多实例、滚动重启都不会掉登录
- 数据存在 `data/db.json`（原子写入，并按文件 mtime 自动同步到其他实例），容器重建会丢失，**部署到云平台时务必把持久卷挂到 `/app/data`**
- 多实例部署时 `data/` 需要共享存储（NFS / 云盘）；只挂单机卷时请保持实例数为 1，否则各实例的数据不互通
- 生产环境用 HTTPS，HTTPS 下会自动给 Cookie 加 `Secure`
- 需要反向代理时（Nginx），把 80/443 转发到 3000 端口，静态资源可交给 Nginx；注意透传 `X-Forwarded-Proto`
- 长期运行建议用 `pm2 start server.js --name gamehub` 或 systemd 托管
- 目前无 CSRF token 与请求限流，公网部署且用户量变大时应补上
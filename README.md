# GameHub v2 · 独立游戏发布平台


**线上地址**：https://gamehub-10g3r3iy.maozi.io/　｜　**GitHub Pages 静态预览**：https://summy-hm.github.io/GameHub/

> 想部署到别的平台（Render / Railway / Fly.io / Koyeb / Zeabur / Sealos / 自己的 VPS / NAS…）：见 **[DEPLOY.md](DEPLOY.md)**，一行命令或一个 Blueprint 就能起来。判断标准只有两条——能跑常驻 `node server.js`、能给一块可写持久盘。

> Pages 只能托管静态文件：页面可以打开看，但登录、发布、评论这些都要 `server.js` 后端，预览页底部有提示。真要跑起来用 `node server.js` 或上面的完整站点。

Node.js 原生服务，零第三方依赖（只用内置模块），不需要 `npm install`。

```bash
node server.js        # 默认 http://localhost:3000，PORT 可覆盖
```

## 在 GitHub 云端跑起来（Codespaces）

代码在 GitHub 上，用 Codespaces 就能直接在云端把后端也跑起来（不是 Pages 那种静态壳）：

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/Summy-hm/GameHub?quickstart=1)

- 容器起来后会自动执行 `node server.js`（`PORT=3000`），日志在 `/tmp/gamehub.log`
- 端口 3000 会自动转发，但默认**只有你自己能开**；要分享给别人：PORTS 面板里右键该端口 → Port Visibility → Public，然后复制 `https://<name>-3000.app.github.dev/`
- 免费额度：个人账号每月约 120 核·时 + 15 GB 存储；空闲 30 分钟自动停，停掉期间链接不通
- 想要 7×24 常驻，还是用容器平台（帽子云 / Fly.io / Render）或自己的服务器

## 这一版修掉的 24 个问题

| # | 原来的问题 | v2 的做法 |
|---|---|---|
| 1 | 首页只有“最新”一种排序 | 首页分 5 个板块（今日新作 / 最近更新 / 评分榜 / 冷门佳作 / 随机逛逛），发现页支持 6 种排序 |
| 2 | 作品曝光寿命只有一周 | 随机推荐每小时轮换、冷门佳作专门给低评分人数作品曝光、最近更新进首页 |
| 3 | 评分高度集中 | 排序用贝叶斯加权分（先验 4.0 / 5 票），样本少于 3 人标注“样本少”，不污染榜单 |
| 4 | 首月发布潮自我稀释 | 发布频控：10 分钟最多 2 个、每人每天最多 6 个 |
| 5 | 新用户留存低 | 收藏、关注作者、更新通知形成回访理由 |
| 6 | 无审核无举报 | 敏感词过滤 + 举报接口 + 管理员处理（首个注册账号自动成为管理员） |
| 7 | 平台不存本体 | 仍为外链，但每个入口有健康状态 |
| 8 | 死链率高 | 后台每 6 小时探测入口（并发 4、5 秒超时），连续 2 次失败才判定失效 |
| 9 | 死链继续占位 | 入口全部失效的作品自动从列表、首页、搜索中剔除 |
| 10 | 编辑更新没信号 | 记录 `revisions`，首页“最近更新”按 `updatedAt` 排序，详情显示修订次数 |
| 11 | 没有收藏/关注/通知 | 收藏、点赞、关注作者、站内通知（评论 / 回复 / 关注 / 新作 / 收藏作品更新） |
| 12 | 没有作者主页 | `/#/u/:id` 作者页：作品、关注者、关注按钮 |
| 13 | 没有状态标记 | 正式版 / 试玩版 / 开发中 / 已停更，卡片和详情都有徽章 |
| 14 | 评分可重复刷 | 一人一票，改分覆盖原票；作者不能给自己作品评分 |
| 15 | 冷门作品均分不稳 | 贝叶斯平滑 + 样本量提示，榜单只收 3 票以上 |
| 16 | 评论没有结构与排序 | 一层回复、@对象、点赞、删除，按最新 / 最早 / 点赞最多排序 |
| 17 | 数据单点无备份 | 原子写入 + 每日快照 `data/backups/db-YYYY-MM-DD.json`（留 14 份），主库损坏自动从备份恢复 |
| 18 | 封闭后产出衰减 | 关注 / 收藏 / 通知构成召回链路，首页“关注动态” |
| 19 | 裂变后长尾更差 | 搜索、分类、标签、同类作品、作者其他作品五条发现路径 |
| 20 | 首日假峰值 | 通知中心与关注动态提供持续回访理由 |
| 21 | 作品只增不减 | 120 天无更新、无评分、无评论自动归档，列表默认隐藏，可勾选查看 |
| 22 | 没有曝光数据 | 详情浏览记曝光（同人同日去重）、每个入口单独记点击，作者看板给 CTR |
| 23 | 列表没有封面 | 第一张截图为封面，卡片 16:9 大图，无图走渐变占位 |
| 24 | 没有同类聚合 | 详情页“同类作品”“作者的其他作品” |

另加：注册/登录/发布/评论/评分/举报限流，写接口同源校验，静态资源 `nosniff`，`/api/health` 健康检查。

## 目录

```
server.js            # HTTP 服务、接口、数据、健康检查、维护任务
public/index.html    # 首页 / 发现 / 我的 / 发布 / 作者页 / 通知（hash 路由）
public/play.html     # 作品详情：入口、评分、评论、同类推荐
data/                # 运行时生成：db.json、uploads/、backups/、secret.key
Dockerfile           # node:22-alpine，PORT=3000
```

## 接口一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/register` `/api/login` `/api/logout` | 账号 |
| GET | `/api/me` `/api/me/stats` `/api/me/notifications` | 我的信息 / 作者看板 / 通知 |
| POST | `/api/me/notifications/read` | 全部已读 |
| GET | `/api/meta` | 分类、状态、热标签 |
| GET | `/api/discover` | 首页板块 + 关注动态 |
| GET | `/api/games` | `q / category / tag / status / sort / page / archived / favorites / mine` |
| GET | `/api/games/:id` | 详情（计曝光，`?noview=1` 跳过） |
| POST/PUT/DELETE | `/api/games` `/api/games/:id` | 发布 / 编辑 / 下架 |
| POST | `/api/games/:id/rate` | 1-5 星，一人一票 |
| GET/POST | `/api/games/:id/comments` | 评论列表 / 发表（`parentId` 回复） |
| POST/DELETE | `/api/games/:id/comments/:cid(/like)` | 点赞 / 删除 |
| POST | `/api/games/:id/favorite` `/like` `/click` `/report` `/check` | 收藏 / 点赞 / 点击统计 / 举报 / 手动查链接 |
| GET/POST | `/api/users/:id` `/follow` | 作者主页 / 关注 |
| GET/POST | `/api/admin/reports` `/api/admin/games/:id/hide` | 管理员 |
| GET | `/api/health` | 健康检查 |
| GET | `/api/oauth/providers` | 三个平台是否已配置 / 当前账号是否已绑定 |
| GET | `/api/oauth/:provider/start` | 跳转授权页（gitee / github / wechat） |
| GET | `/api/oauth/:provider/callback` | 授权回调：登录或绑定，成功后回首页 |
| POST | `/api/phone/code` `/api/phone/login` | 手机号验证码 / 手机号登录（首次带 username） |
| GET/POST | `/api/account/links` `/unlink` `/phone/code` `/phone/bind` | 账号绑定管理 |
| GET | `/api/oauth/wechat/qr` `/poll` | 微信扫码二维码 / 扫码状态轮询 |
| POST | `/api/auth/token` | 用 Gitee / GitHub 令牌直读账号登录或绑定 |
| POST | `/api/admin/oauth` | 管理员保存微信 AppID / AppSecret |
| POST | `/api/blob/upload?name=<文件名>` | 代码工作台把文件存成直链，返回 `{id, ext, path, url}` |
| GET | `/blob/<8位ID>.<后缀>` | 上传文件的永久直链（可直接当作品入口） |

## 部署提醒

- 数据在 `data/`，容器重建会丢，**务必给 `/app/data` 挂持久卷**，并且只跑 1 个实例（多实例下 `db.json` 不共享）。
- 会话密钥在 `data/secret.key`，也可用环境变量 `SESSION_SECRET`；HTTPS 下自动给 Cookie 加 `Secure`。
- 首个注册的账号自动获得 `admin` 角色，用于处理举报与隐藏作品。
- 外链健康检查需要出网；若平台限制出网，入口会保留最后一次检测结果。

## 第三方登录

**Gitee / GitHub：令牌直读，不需要 OAuth 跳转、不需要站长配密钥。**
用户在登录页点「Gitee 令牌 / GitHub 令牌」，粘贴自己的 Personal Access Token，
服务端用它调 `api/v5/user`（Gitee）或 `api.github.com/user`（GitHub）读昵称和头像，
拿到 UID 后登录或绑定。令牌只在这一次请求里使用，不写库。

- Gitee 令牌：`https://gitee.com/profile/personal_access_tokens`，勾 `user_info`。
- GitHub 令牌：`https://github.com/settings/tokens`，经典令牌勾 `read:user`；
  细粒度令牌至少给 Metadata 读权限。
- 权限不足时接口返回 `code: "no_scope"`，前端会把缺失的权限和当前 scope 提示出来；
  令牌失效返回 `code: "invalid_token"`。

**微信：站内二维码扫码**，需要开放平台「网站应用」的 AppID / AppSecret（企业主体 + 已备案域名），
回调地址填 `https://<域名>/api/oauth/wechat/callback`，该域名还要加进开放平台的授权回调域。
点「微信」按钮后站内弹层直接出码（优先 `WxLogin` SDK，失败自动退回 iframe 内嵌 `qrconnect` 页面），
扫码确认后前端轮询 `/api/oauth/wechat/poll` 自动完成登录或绑定。

- 微信的 AppID / AppSecret 可用环境变量 `WECHAT_APP_ID / WECHAT_APP_SECRET`，
  或由管理员在「我的 → 账号与安全」里填（存 `db.json`）。
- 手机号：默认没有短信通道，验证码直接返回给页面并自动填入（方便自测）。
  接短信服务时设置环境变量 `SMS_WEBHOOK`（POST `{phone, code, sign}`）即可走真实短信。

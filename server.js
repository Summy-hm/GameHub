/**
 * GameHub —— 游戏发布平台（零依赖）
 * 启动：node server.js   默认端口 3000（可用 PORT 环境变量覆盖）
 * 数据：data/db.json；上传截图：data/uploads/
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const CATEGORIES = ['动作', '射击', '角色扮演', '策略', '休闲', '冒险', '模拟', '竞速', '解谜', '体育', '其他'];
const MAX_SCREENSHOTS = 6;

/* ---------------- 数据层 ---------------- */

let db = { users: [], games: [] };

function normalizeGame(g) {
  return Object.assign(
    {
      category: '其他',
      urls: [],
      screenshots: [],
      videoUrl: '',
      ratings: [],
      comments: []
    },
    g
  );
}

function loadDB() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      db = { users: parsed.users || [], games: (parsed.games || []).map(normalizeGame) };
    }
  } catch (err) {
    console.error('[db] 读取失败，使用空数据库：', err.message);
  }
}

let saveTimer = null;
let dbMtime = 0;

// 多实例滚动更新时，另一台容器写入的数据要及时可见：按文件 mtime 重载
function refreshDB() {
  try {
    const st = fs.statSync(DB_FILE);
    if (st.mtimeMs !== dbMtime) {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      db = { users: parsed.users || [], games: (parsed.games || []).map(normalizeGame) };
      dbMtime = st.mtimeMs;
    }
  } catch (err) {
    /* 文件尚未创建或瞬时读取失败时，保持内存中的数据 */
  }
}

function saveDB() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = DB_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
      fs.renameSync(tmp, DB_FILE);
      dbMtime = fs.statSync(DB_FILE).mtimeMs;
    } catch (err) {
      console.error('[db] 写入失败：', err.message);
    }
  }, 50);
}

function uid() {
  return crypto.randomBytes(9).toString('hex');
}

/* ---------------- 会话：无状态签名 Cookie ---------------- */

const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;

function loadSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const file = path.join(DATA_DIR, 'secret.key');
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(file)) {
      const s = fs.readFileSync(file, 'utf8').trim();
      if (s.length >= 32) return s;
    }
    const s = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, s, { mode: 0o600 });
    return s;
  } catch (err) {
    console.error('[session] 密钥读写失败，使用临时密钥：', err.message);
    return crypto.randomBytes(32).toString('hex');
  }
}

const SESSION_SECRET = loadSecret();

function b64url(input) {
  return Buffer.from(input).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  return Buffer.from(String(str).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

function sign(value) {
  return b64url(crypto.createHmac('sha256', SESSION_SECRET).update(value).digest());
}

function createSessionToken(userId) {
  const payload = b64url(JSON.stringify({ u: userId, e: Date.now() + SESSION_TTL }));
  return payload + '.' + sign(payload);
}

function verifySessionToken(token) {
  if (!token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expect = sign(payload);
  if (sig.length !== expect.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try {
    const data = JSON.parse(b64urlDecode(payload));
    if (!data || !data.u || !data.e || data.e < Date.now()) return null;
    return data.u;
  } catch (err) {
    return null;
  }
}

function sessionCookie(req, token, maxAgeSeconds) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const secure = proto === 'https' ? '; Secure' : '';
  return `sid=${token}; HttpOnly; Path=/; SameSite=Lax${secure}; Max-Age=${maxAgeSeconds}`;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach((pair) => {
    const i = pair.indexOf('=');
    if (i < 0) return;
    out[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1).trim());
  });
  return out;
}

function getSessionUser(req) {
  const userId = verifySessionToken(parseCookies(req).sid);
  if (!userId) return null;
  return db.users.find((u) => u.id === userId) || null;
}

function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, s, 64).toString('hex');
  return { salt: s, hash };
}

function verifyPassword(password, user) {
  const { hash } = hashPassword(password, user.salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(user.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ---------------- 网址标题抓取 ---------------- */

const TITLE_TTL = 24 * 60 * 60 * 1000;
const BLOCKED_HOST = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1\]?$)/i;

function decodeEntities(str) {
  return String(str)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
}

async function fetchSiteTitle(url) {
  try {
    const u = new URL(url);
    if (BLOCKED_HOST.test(u.hostname)) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(u.toString(), {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; GameHubBot/1.0)',
        Accept: 'text/html,application/xhtml+xml'
      }
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const type = res.headers.get('content-type') || '';
    if (type && !/text\/html|application\/xhtml/i.test(type)) return null;
    const text = (await res.text()).slice(0, 200000);
    const m = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (!m) return null;
    const title = decodeEntities(m[1]).replace(/\s+/g, ' ').trim();
    return title ? title.slice(0, 80) : null;
  } catch (err) {
    return null;
  }
}

async function ensureTitles(game) {
  let changed = false;
  await Promise.all(game.urls.map(async (item) => {
    const fresh = item.titleAt && Date.now() - item.titleAt < TITLE_TTL;
    if (fresh) return;
    const title = await fetchSiteTitle(item.url);
    item.title = title || item.title || '';
    item.titleAt = Date.now();
    changed = true;
  }));
  if (changed) saveDB();
}

function urlView(item) {
  return {
    label: item.label || '链接',
    url: item.url,
    title: item.title || item.label || hostOf(item.url) || '游戏入口',
    hasTitle: !!item.title
  };
}

/* ---------------- 上传截图 ---------------- */

function saveScreenshot(dataUrl) {
  const m = /^data:(image\/(png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!m) return { error: '仅支持 PNG / JPG / WEBP 图片' };
  const ext = m[2] === 'jpeg' ? 'jpg' : m[2];
  const buf = Buffer.from(m[3].replace(/\s/g, ''), 'base64');
  if (!buf.length) return { error: '图片内容为空' };
  if (buf.length > 1.8 * 1024 * 1024) return { error: '单张截图需小于 1.8MB，请压缩后再试' };
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const name = crypto.randomBytes(8).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return { url: '/uploads/' + name };
}

function removeScreenshot(url) {
  if (!/^\/uploads\/[a-f0-9]+\.(png|jpg|webp)$/.test(String(url || ''))) return;
  try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(url))); } catch (e) {}
}

/* ---------------- 工具 ---------------- */

function sendJSON(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, Object.assign(
    {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store'
    },
    headers
  ));
  res.end(body);
}

function readBody(req, limit = 1024 * 512) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error('请求格式错误'));
      }
    });
    req.on('error', reject);
  });
}

function publicUser(user) {
  return { id: user.id, username: user.username, createdAt: user.createdAt };
}

function isValidUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (err) {
    return false;
  }
}

function ratingOf(game) {
  const list = game.ratings || [];
  if (!list.length) return { avg: 0, count: 0 };
  const avg = list.reduce((sum, r) => sum + r.score, 0) / list.length;
  return { avg: Math.round(avg * 10) / 10, count: list.length };
}

function decorateGame(game, viewer, opts) {
  const options = opts || {};
  const rating = ratingOf(game);
  const mine = viewer ? (game.ratings || []).find((r) => r.userId === viewer.id) : null;
  return {
    id: game.id,
    title: game.title,
    intro: game.intro,
    category: game.category || '其他',
    urls: options.withUrls === false ? undefined : (game.urls || []).map(urlView),
    entryCount: (game.urls || []).length,
    screenshots: game.screenshots || [],
    cover: (game.screenshots || [])[0] || '',
    videoUrl: game.videoUrl || '',
    rating: { avg: rating.avg, count: rating.count, mine: mine ? mine.score : 0 },
    commentCount: (game.comments || []).length,
    comments: options.withComments ? (game.comments || []).slice(-60).reverse().map((c) => ({
      id: c.id,
      username: c.username,
      content: c.content,
      createdAt: c.createdAt,
      canDelete: !!(viewer && (viewer.id === c.userId || viewer.id === game.ownerId))
    })) : undefined,
    ownerName: game.ownerName,
    createdAt: game.createdAt,
    updatedAt: game.updatedAt,
    canManage: !!(viewer && viewer.id === game.ownerId)
  };
}

function parseGamePayload(body, oldGame) {
  const title = String(body.title || '').trim();
  const intro = String(body.intro || '').trim();
  const category = String(body.category || '').trim();
  const videoUrl = String(body.videoUrl || '').trim();
  const rawUrls = Array.isArray(body.urls) ? body.urls : [];
  const rawShots = Array.isArray(body.screenshots) ? body.screenshots : [];

  if (title.length < 1 || title.length > 40) return { error: '游戏名需为 1-40 个字符' };
  if (intro.length < 1 || intro.length > 500) return { error: '简介需为 1-500 个字符' };
  if (!CATEGORIES.includes(category)) return { error: '请选择一个分类' };
  if (videoUrl && !isValidUrl(videoUrl)) return { error: '视频链接需以 http:// 或 https:// 开头' };

  const urls = [];
  const oldTitles = {};
  if (oldGame) {
    (oldGame.urls || []).forEach((u) => { if (u.title) oldTitles[u.url] = { title: u.title, titleAt: u.titleAt }; });
  }
  for (const item of rawUrls) {
    const value = String((item && item.url) || '').trim();
    const label = String((item && item.label) || '').trim().slice(0, 20);
    if (!value) continue;
    if (!isValidUrl(value)) return { error: `网址格式不正确：${value}` };
    urls.push(Object.assign({ label: label || '链接', url: value, title: '', titleAt: 0 }, oldTitles[value] || {}));
  }
  if (urls.length === 0) return { error: '至少填写一个游戏网址' };
  if (urls.length > 8) return { error: '最多添加 8 个网址' };

  const screenshots = rawShots
    .map((s) => String(s || '').trim())
    .filter((s) => /^\/uploads\/[a-f0-9]+\.(png|jpg|webp)$/.test(s))
    .slice(0, MAX_SCREENSHOTS);
  if (screenshots.length !== Math.min(rawShots.filter((s) => String(s || '').trim()).length, MAX_SCREENSHOTS)) {
    return { error: '截图地址无效，请重新上传' };
  }

  return { value: { title, intro, category, videoUrl, urls, screenshots } };
}

/* ---------------- 业务接口 ---------------- */

async function handleApi(req, res, pathname) {
  const method = req.method.toUpperCase();
  refreshDB();

  /* --- 注册 --- */
  if (pathname === '/api/register' && method === 'POST') {
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');

    if (!/^[a-zA-Z0-9_\u4e00-\u9fa5]{3,20}$/.test(username)) {
      return sendJSON(res, 400, { ok: false, message: '账号名为 3-20 位，支持中英文、数字、下划线' });
    }
    if (password.length < 6 || password.length > 64) {
      return sendJSON(res, 400, { ok: false, message: '密码长度需在 6-64 位之间' });
    }
    if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      return sendJSON(res, 409, { ok: false, message: '该账号名已被注册' });
    }

    const { salt, hash } = hashPassword(password);
    const user = { id: uid(), username, salt, hash, createdAt: new Date().toISOString() };
    db.users.push(user);
    saveDB();
    return sendJSON(res, 200, { ok: true, user: publicUser(user) }, {
      'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
    });
  }

  /* --- 登录 --- */
  if (pathname === '/api/login' && method === 'POST') {
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const user = db.users.find((u) => u.username.toLowerCase() === username.toLowerCase());

    if (!user || !verifyPassword(password, user)) {
      return sendJSON(res, 401, { ok: false, message: '账号名或密码不正确' });
    }
    return sendJSON(res, 200, { ok: true, user: publicUser(user) }, {
      'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
    });
  }

  /* --- 退出 --- */
  if (pathname === '/api/logout' && method === 'POST') {
    return sendJSON(res, 200, { ok: true }, {
      'Set-Cookie': sessionCookie(req, '', 0)
    });
  }

  /* --- 当前用户 --- */
  if (pathname === '/api/me' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '未登录' });
    const count = db.games.filter((g) => g.ownerId === user.id).length;
    return sendJSON(res, 200, { ok: true, user: publicUser(user), gameCount: count });
  }

  /* --- 分类 --- */
  if (pathname === '/api/meta' && method === 'GET') {
    return sendJSON(res, 200, { ok: true, categories: CATEGORIES, maxScreenshots: MAX_SCREENSHOTS });
  }

  /* --- 截图上传 --- */
  if (pathname === '/api/upload' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const body = await readBody(req, 4 * 1024 * 1024);
    const saved = saveScreenshot(body.data);
    if (saved.error) return sendJSON(res, 400, { ok: false, message: saved.error });
    return sendJSON(res, 200, { ok: true, url: saved.url });
  }

  /* --- 游戏列表 / 搜索 --- */
  if (pathname === '/api/games' && method === 'GET') {
    const url = new URL(req.url, 'http://localhost');
    const mine = url.searchParams.get('mine') === '1';
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const category = String(url.searchParams.get('category') || '').trim();
    const sort = String(url.searchParams.get('sort') || 'new');
    const user = getSessionUser(req);
    if (mine && !user) return sendJSON(res, 401, { ok: false, message: '未登录' });

    let list = db.games.filter((g) => (mine ? g.ownerId === user.id : true));
    if (category && category !== '全部' && CATEGORIES.includes(category)) {
      list = list.filter((g) => (g.category || '其他') === category);
    }
    if (q) {
      list = list.filter((g) => {
        const hay = [g.title, g.intro, g.ownerName, g.category, (g.urls || []).map((u) => u.label).join(' ')]
          .join(' ').toLowerCase();
        return hay.includes(q);
      });
    }

    const decorated = list.map((g) => decorateGame(g, user, { withUrls: false }));
    if (sort === 'rating') {
      decorated.sort((a, b) => (b.rating.avg - a.rating.avg) || (b.rating.count - a.rating.count));
    } else if (sort === 'comments') {
      decorated.sort((a, b) => b.commentCount - a.commentCount);
    } else {
      decorated.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    }
    return sendJSON(res, 200, { ok: true, games: decorated, total: decorated.length });
  }

  /* --- 发布 --- */
  if (pathname === '/api/games' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });

    const body = await readBody(req);
    const parsed = parseGamePayload(body, null);
    if (parsed.error) return sendJSON(res, 400, { ok: false, message: parsed.error });
    const v = parsed.value;

    const game = normalizeGame({
      id: uid(),
      ownerId: user.id,
      ownerName: user.username,
      title: v.title,
      intro: v.intro,
      category: v.category,
      videoUrl: v.videoUrl,
      urls: v.urls,
      screenshots: v.screenshots,
      ratings: [],
      comments: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    db.games.push(game);
    saveDB();
    return sendJSON(res, 200, { ok: true, game: decorateGame(game, user, { withUrls: true, withComments: true }) });
  }

  /* --- 单个游戏：详情 / 编辑 / 删除 --- */
  const gameMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)$/);
  if (gameMatch) {
    const game = db.games.find((g) => g.id === gameMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在' });
    const viewer = getSessionUser(req);

    if (method === 'GET') {
      await ensureTitles(game);
      return sendJSON(res, 200, { ok: true, game: decorateGame(game, viewer, { withUrls: true, withComments: true }) });
    }

    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (game.ownerId !== viewer.id) return sendJSON(res, 403, { ok: false, message: '无权操作该游戏' });

    if (method === 'DELETE') {
      (game.screenshots || []).forEach(removeScreenshot);
      db.games = db.games.filter((g) => g.id !== game.id);
      saveDB();
      return sendJSON(res, 200, { ok: true });
    }

    if (method === 'PUT') {
      const body = await readBody(req);
      if (!Array.isArray(body.urls)) body.urls = game.urls;
      if (!Array.isArray(body.screenshots)) body.screenshots = game.screenshots;
      if (!body.category) body.category = game.category;
      if (body.videoUrl === undefined) body.videoUrl = game.videoUrl;

      const parsed = parseGamePayload(body, game);
      if (parsed.error) return sendJSON(res, 400, { ok: false, message: parsed.error });
      const v = parsed.value;

      (game.screenshots || []).forEach((s) => { if (!v.screenshots.includes(s)) removeScreenshot(s); });
      Object.assign(game, {
        title: v.title,
        intro: v.intro,
        category: v.category,
        videoUrl: v.videoUrl,
        urls: v.urls,
        screenshots: v.screenshots,
        updatedAt: new Date().toISOString()
      });
      saveDB();
      return sendJSON(res, 200, { ok: true, game: decorateGame(game, viewer, { withUrls: true, withComments: true }) });
    }
  }

  /* --- 评分 --- */
  const rateMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/rating$/);
  if (rateMatch && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录后评分' });
    const game = db.games.find((g) => g.id === rateMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在' });

    const body = await readBody(req);
    const score = Number(body.score);
    if (!Number.isInteger(score) || score < 1 || score > 5) {
      return sendJSON(res, 400, { ok: false, message: '评分需为 1-5 星' });
    }
    game.ratings = game.ratings || [];
    const exist = game.ratings.find((r) => r.userId === user.id);
    if (exist) {
      exist.score = score;
      exist.updatedAt = new Date().toISOString();
    } else {
      game.ratings.push({ userId: user.id, score, updatedAt: new Date().toISOString() });
    }
    saveDB();
    return sendJSON(res, 200, { ok: true, rating: Object.assign(ratingOf(game), { mine: score }) });
  }

  /* --- 评论 --- */
  const commentMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/comments$/);
  if (commentMatch && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录后评论' });
    const game = db.games.find((g) => g.id === commentMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在' });

    const body = await readBody(req);
    const content = String(body.content || '').trim();
    if (content.length < 1 || content.length > 300) {
      return sendJSON(res, 400, { ok: false, message: '评论需为 1-300 个字符' });
    }
    game.comments = game.comments || [];
    if (game.comments.length >= 500) {
      return sendJSON(res, 400, { ok: false, message: '该游戏评论数已达上限' });
    }
    const comment = {
      id: uid(),
      userId: user.id,
      username: user.username,
      content,
      createdAt: new Date().toISOString()
    };
    game.comments.push(comment);
    saveDB();
    return sendJSON(res, 200, { ok: true, comment, commentCount: game.comments.length });
  }

  const delCommentMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/comments\/([a-f0-9]+)$/);
  if (delCommentMatch && method === 'DELETE') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const game = db.games.find((g) => g.id === delCommentMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在' });
    const comment = (game.comments || []).find((c) => c.id === delCommentMatch[2]);
    if (!comment) return sendJSON(res, 404, { ok: false, message: '评论不存在' });
    if (comment.userId !== user.id && game.ownerId !== user.id) {
      return sendJSON(res, 403, { ok: false, message: '无权删除该评论' });
    }
    game.comments = game.comments.filter((c) => c.id !== comment.id);
    saveDB();
    return sendJSON(res, 200, { ok: true, commentCount: game.comments.length });
  }

  return sendJSON(res, 404, { ok: false, message: '接口不存在' });
}

/* ---------------- 静态资源 ---------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

function serveFile(res, filePath) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400'
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);

  // 上传的截图
  if (rel.startsWith('/uploads/')) {
    const name = path.basename(rel);
    if (!/^[a-f0-9]+\.(png|jpg|webp)$/.test(name)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    return serveFile(res, path.join(UPLOAD_DIR, name));
  }

  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('403 Forbidden');
  }
  serveFile(res, filePath);
}

/* ---------------- 服务启动 ---------------- */

loadDB();

const server = http.createServer((req, res) => {
  const pathname = (req.url || '/').split('?')[0];

  if (pathname.startsWith('/api/')) {
    handleApi(req, res, pathname).catch((err) => {
      console.error('[api]', err);
      if (!res.headersSent) {
        sendJSON(res, err.message === '请求格式错误' || err.message === '请求体过大' ? 400 : 500, {
          ok: false,
          message: err.message || '服务器内部错误'
        });
      }
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('405 Method Not Allowed');
  }

  serveStatic(req, res, pathname);
});

server.listen(PORT, () => {
  console.log(`GameHub 已启动： http://localhost:${PORT}`);
});
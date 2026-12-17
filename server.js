'use strict';
/**
 * GameHub v2 —— 游戏发布平台（零第三方依赖）
 * 新增：多维度排序/搜索/标签/状态、收藏/点赞/关注/通知、作者主页、
 *      曝光与点击统计、外链健康检查与死链降权、作品归档、数据备份、限流与举报。
 * 启动：node server.js   端口 3000（PORT 覆盖）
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
const FILE_DIR = path.join(DATA_DIR, 'files');   // 上传后作为游戏入口的文件
const BLOB_DIR = path.join(DATA_DIR, 'blob');    // 代码工作台上传的文件，短 ID 直链 /blob/<8hex>.<ext>
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const CATEGORIES = ['增量游戏', '模组树', '放置挂机', '联机放置', '点击放置', '模拟经营', '模拟', '挖矿', '修仙',
  '太空', '动作', '射击', '角色扮演', '策略', '休闲', '冒险', '竞速', '解谜', '体育', '英文游戏', '其他'];
const STATUSES = ['正式版', '试玩版', '开发中', '已停更'];
const MAX_SCREENSHOTS = 6;
const MAX_TAGS = 6;
const MAX_URLS = 8;
const MAX_CODE_BYTES = 200 * 1024;
const ARCHIVE_DAYS = 120;          // 超过该天数无更新、无新评分、无新评论 → 归档
const LINK_RECHECK_MS = 12 * 3600e3; // 单个入口链接的复检间隔
const PRIOR_SCORE = 4.0;           // 贝叶斯先验分
const PRIOR_WEIGHT = 5;            // 先验票数
const BAD_WORDS = ['赌博', '博彩', '色情', '代充', '洗钱', '毒品', '私彩'];
const CODE_PERIOD = 3 * 864e5;     // 每 3 天发一个兑换码
const MAX_PENDING_CODES = 10;      // 未用兑换码最多囤 10 个
const CODE_LEN = 10;               // 兑换码长度（base64 片段）

/* ==================== 数据层 ==================== */
let db = { users: [], games: [], reports: [], settings: { oauth: {} } };

function normalizeUser(u) {
  const merged = Object.assign(
    {
      role: 'user', followers: [], following: [], notifications: [], redeemCodes: [],
      nextCodeAt: 0, lastSeenAt: 0, createdAt: new Date().toISOString(),
      phone: '', oauth: {}, avatar: '', hasPassword: true
    },
    u
  );
  merged.oauth = merged.oauth && typeof merged.oauth === 'object' ? merged.oauth : {};
  return merged;
}

function normalizeGame(g) {
  const merged = Object.assign(
    {
      category: '其他',
      tags: [],
      status: '正式版',
      urls: [],
      screenshots: [],
      videoUrl: '',
      ratings: [],
      comments: [],
      likes: [],
      favorites: [],
      views: 0,
      clicks: 0,
      revisions: [],
      hidden: false,
      archived: false,
      reviewStatus: 'approved',   // approved / pending / rejected
      reviewNote: '',
      reviewedBy: '',
      reviewedAt: '',
      pendingSince: 0,
      pendingChanges: [],
      code: '',
      codeSize: 0,
      codeUpdatedAt: '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    },
    g
  );
  merged.urls = (merged.urls || []).filter((u) => u && u.url).map((u) => ({
    label: u.label || '链接',
    url: u.url,
    title: u.title || '',
    titleAt: u.titleAt || 0,
    ok: u.ok !== false,
    failCount: u.failCount || 0,
    lastCheck: u.lastCheck || 0,
    clicks: u.clicks || 0
  }));
  merged.tags = (merged.tags || []).slice(0, MAX_TAGS);
  merged.status = STATUSES.includes(merged.status) ? merged.status : '正式版';
  merged.likes = merged.likes || [];
  merged.favorites = merged.favorites || [];
  merged.ratings = (merged.ratings || []).filter((r) => r && typeof r.score === 'number');
  merged.comments = (merged.comments || []).filter((c) => c && c.id);
  merged.revisions = merged.revisions || [];
  merged.code = typeof merged.code === 'string' ? merged.code : '';
  merged.codeSize = merged.code ? Buffer.byteLength(merged.code) : 0;
  return merged;
}

function readDBFile(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    users: (parsed.users || []).map(normalizeUser),
    games: (parsed.games || []).map(normalizeGame),
    reports: parsed.reports || [],
    settings: parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : { oauth: {} }
  };
}

function newestBackup() {
  try {
    const files = fs.readdirSync(BACKUP_DIR).filter((f) => /^db-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    return files.length ? path.join(BACKUP_DIR, files[files.length - 1]) : null;
  } catch (e) {
    return null;
  }
}

function loadDB() {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.mkdirSync(FILE_DIR, { recursive: true });
  fs.mkdirSync(BLOB_DIR, { recursive: true });
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  try {
    if (fs.existsSync(DB_FILE)) {
      db = readDBFile(DB_FILE);
      return;
    }
  } catch (err) {
    console.error('[db] 主库读取失败：', err.message);
  }
  const bak = newestBackup();
  if (bak) {
    try {
      db = readDBFile(bak);
      console.log('[db] 已从备份恢复：', path.basename(bak));
      return;
    } catch (err) {
      console.error('[db] 备份同样无法读取：', err.message);
    }
  }
}

let saveTimer = null;
let dbMtime = 0;
let backupDay = '';

function refreshDB() {
  try {
    const st = fs.statSync(DB_FILE);
    if (st.mtimeMs !== dbMtime) {
      const next = readDBFile(DB_FILE);
      db = next;
      dbMtime = st.mtimeMs;
    }
  } catch (e) {
    /* 文件尚未创建时保持内存数据 */
  }
}

function snapshotIfNeeded() {
  const day = new Date().toISOString().slice(0, 10);
  if (backupDay === day) return;
  backupDay = day;
  const target = path.join(BACKUP_DIR, 'db-' + day + '.json');
  try {
    if (fs.existsSync(DB_FILE) && !fs.existsSync(target)) fs.copyFileSync(DB_FILE, target);
    const files = fs.readdirSync(BACKUP_DIR).filter((f) => /^db-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    while (files.length > 14) {
      const old = files.shift();
      try { fs.unlinkSync(path.join(BACKUP_DIR, old)); } catch (e) {}
    }
  } catch (err) {
    console.error('[backup]', err.message);
  }
}

function saveDB() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = DB_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, DB_FILE);
      dbMtime = fs.statSync(DB_FILE).mtimeMs;
      snapshotIfNeeded();
    } catch (err) {
      console.error('[db] 写入失败：', err.message);
    }
  }, 60);
}

function uid() {
  return crypto.randomBytes(9).toString('hex');
}
const nowISO = () => new Date().toISOString();
const now = () => Date.now();

/* ==================== 会话 ==================== */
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
    console.error('[session] 密钥读写失败：', err.message);
    return crypto.randomBytes(32).toString('hex');
  }
}

const SESSION_SECRET = loadSecret();

const b64url = (input) => Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlDecode = (str) => Buffer.from(String(str).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const sign = (v) => b64url(crypto.createHmac('sha256', SESSION_SECRET).update(v).digest());

function createSessionToken(userId) {
  const payload = b64url(JSON.stringify({ u: userId, e: now() + SESSION_TTL }));
  return payload + '.' + sign(payload);
}

function verifySessionToken(token) {
  if (!token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expect = sign(payload);
  if (sig.length !== expect.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
    const data = JSON.parse(b64urlDecode(payload));
    if (!data || !data.u || !data.e || data.e < now()) return null;
    return data.u;
  } catch (e) {
    return null;
  }
}

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((pair) => {
    const i = pair.indexOf('=');
    if (i < 0) return;
    try {
      out[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1).trim());
    } catch (e) {}
  });
  return out;
}

function sessionCookie(req, token, maxAgeSeconds) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const secure = proto === 'https' ? '; Secure' : '';
  return `sid=${token}; HttpOnly; Path=/; SameSite=Lax${secure}; Max-Age=${maxAgeSeconds}`;
}

function getSessionUser(req) {
  const userId = verifySessionToken(parseCookies(req).sid);
  if (!userId) return null;
  return db.users.find((u) => u.id === userId) || null;
}

function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  return { salt: s, hash: crypto.scryptSync(password, s, 64).toString('hex') };
}

function verifyPassword(password, user) {
  const { hash } = hashPassword(password, user.salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(user.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ==================== 限流 ==================== */
const buckets = new Map();
function hit(key, limit, windowMs) {
  const t = now();
  let b = buckets.get(key);
  if (!b || b.reset < t) {
    b = { n: 0, reset: t + windowMs };
    buckets.set(key, b);
  }
  b.n++;
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (v.reset < t) buckets.delete(k);
  }
  return b.n <= limit;
}
const clientIP = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

/* ==================== 在线状态 ==================== */
const ONLINE_WINDOW = 120e3;   // 2 分钟内有心跳就算在线

function touchPresence(user) {
  if (!user) return;
  user.lastSeenAt = now();
}

function isOnlineUser(u) {
  return !!(u && u.lastSeenAt && now() - u.lastSeenAt < ONLINE_WINDOW);
}

function presenceSnapshot() {
  const users = db.users.map((u) => ({
    id: u.id, username: u.username, role: u.role || 'user',
    online: isOnlineUser(u), lastSeenAt: u.lastSeenAt || 0
  }));
  const online = users.filter((u) => u.online);
  return {
    onlineUsers: online.length,
    onlineAdmins: online.filter((u) => u.role === 'admin').length,
    totalUsers: users.length,
    checkedAt: nowISO(),
    users: users
  };
}

/* ==================== 管理员 / 审核 ==================== */
function adminUsers() {
  return db.users.filter((u) => u.role === 'admin');
}

function notifyAdmins(text, link) {
  adminUsers().forEach((a) => notify(a.id, text, link));
}

/* 内置审核账号 user_1 / myname，启动时自动补齐 */
function ensureBuiltinAdmin() {
  const username = 'user_1';
  const password = 'myname';
  const exist = db.users.find((u) => u.username.toLowerCase() === username);
  if (exist) {
    let changed = false;
    if (exist.role !== 'admin') { exist.role = 'admin'; changed = true; }
    if (!verifyPassword(password, exist)) {
      const { salt, hash } = hashPassword(password);
      exist.salt = salt;
      exist.hash = hash;
      changed = true;
    }
    if (changed) saveDB();
    return;
  }
  const { salt, hash } = hashPassword(password);
  const user = normalizeUser({ id: uid(), username, salt, hash, role: 'admin', createdAt: nowISO() });
  ensureCodes(user);
  db.users.push(user);
  saveDB();
  console.log('[admin] 已创建内置审核账号 user_1');
}

/* ==================== 兑换码 ==================== */
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/* 生成一串 base64 片段：取随机字节做 base64，再去掉 +/= 后截断 */
function makeCode(user) {
  for (;;) {
    const raw = crypto.randomBytes(18).toString('base64');
    let code = '';
    for (const ch of raw) {
      if (B64_ALPHABET.includes(ch)) code += ch;
      if (code.length >= CODE_LEN) break;
    }
    if (code.length < CODE_LEN) continue;
    const taken = (user.redeemCodes || []).some((c) => c.code === code) ||
      db.users.some((u) => u.id !== user.id && (u.redeemCodes || []).some((c) => c.code === code));
    if (!taken) return code;
  }
}

/* 补齐兑换码：首次进入发一个，之后每 3 天一个 */
function ensureCodes(user) {
  if (!Array.isArray(user.redeemCodes)) user.redeemCodes = [];
  let changed = false;
  if (!user.nextCodeAt) {
    user.redeemCodes.push({ code: makeCode(user), at: now(), usedAt: 0, gameId: '', gameTitle: '' });
    user.nextCodeAt = now() + CODE_PERIOD;
    changed = true;
  } else {
    let pending = user.redeemCodes.filter((c) => !c.usedAt).length;
    while (now() >= user.nextCodeAt && pending < MAX_PENDING_CODES) {
      user.redeemCodes.push({ code: makeCode(user), at: now(), usedAt: 0, gameId: '', gameTitle: '' });
      user.nextCodeAt += CODE_PERIOD;
      pending += 1;
      changed = true;
    }
    if (now() >= user.nextCodeAt) {
      user.nextCodeAt = now() + CODE_PERIOD;   // 囤满后不再累积
      changed = true;
    }
  }
  if (user.redeemCodes.length > 60) user.redeemCodes = user.redeemCodes.slice(-60);
  if (changed) saveDB();
  return changed;
}

/* 当前全站最火的作品（按热度分） */
function hottestGame() {
  const pool = visibleGames({});
  if (!pool.length) return null;
  return pool.slice().sort((a, b) => hotScore(b) - hotScore(a))[0];
}

/* ==================== 站内通知 ==================== */
function notify(userId, text, link) {
  const user = db.users.find((u) => u.id === userId);
  if (!user) return;
  user.notifications = user.notifications || [];
  user.notifications.unshift({ id: uid(), text, link: link || '', at: nowISO(), read: false });
  if (user.notifications.length > 120) user.notifications.length = 120;
}

/* ==================== 网址标题 / 健康检查 ==================== */
const TITLE_TTL = 24 * 3600e3;
const BLOCKED_HOST = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1\]?$)/i;

function decodeEntities(str) {
  return String(str)
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
}

async function fetchSiteTitle(url) {
  try {
    const u = new URL(url);
    if (BLOCKED_HOST.test(u.hostname)) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    const res = await fetch(u.toString(), {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GameHubBot/2.0)', Accept: 'text/html,application/xhtml+xml' }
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
  } catch (e) {
    return null;
  }
}

async function ensureTitles(game) {
  await Promise.all((game.urls || []).map(async (item) => {
    if (isInnerUrl(item.url)) {
      item.title = `《${game.title}》· 在线试玩`;
      item.titleAt = now();
      return;
    }
    if (item.titleAt && now() - item.titleAt < TITLE_TTL) return;
    const title = await fetchSiteTitle(item.url);
    item.title = title || item.title || '';
    item.titleAt = now();
  }));
}

async function probeUrl(item) {
  const wasOk = item.ok !== false;
  const fail = () => {
    item.failCount = (item.failCount || 0) + 1;
    item.lastCheck = now();
    if (item.failCount >= 2) item.ok = false;
    return wasOk && item.ok === false;
  };
  if (isInnerUrl(item.url)) {
    item.ok = true;
    item.failCount = 0;
    item.lastCheck = now();
    return false;
  }
  try {
    const u = new URL(item.url);
    if (BLOCKED_HOST.test(u.hostname)) return fail();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(u.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GameHubBot/2.0)', Range: 'bytes=0-2048' }
    });
    clearTimeout(timer);
    if (res.status >= 400) return fail();
    item.ok = true;
    item.failCount = 0;
    item.lastCheck = now();
    return false;
  } catch (e) {
    return fail();
  }
}

/* 管理员不在线时的入口自检：逐个 fetch 一遍，记录状态码与耗时 */
async function quickCheckGame(game, opts) {
  const results = [];
  for (const item of game.urls || []) {
    const started = Date.now();
    let ok = false;
    let status = 0;
    let error = '';
    try {
      const u = new URL(absUrl(item.url));
      if (BLOCKED_HOST.test(u.hostname) && !isInnerUrl(item.url)) throw new Error('内网地址不检测');
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      const res = await fetch(u.toString(), {
        method: 'GET',
        redirect: 'follow',
        signal: ctrl.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GameHubBot/2.0)', Range: 'bytes=0-2048' }
      });
      clearTimeout(timer);
      status = res.status;
      ok = res.status < 400;
      if (!ok) error = 'HTTP ' + res.status;
    } catch (e) {
      error = e && e.name === 'AbortError' ? '请求超时（6 秒）' : (e.message || '请求失败');
    }
    results.push({
      label: item.label || '链接',
      url: item.url,
      ok,
      status,
      ms: Date.now() - started,
      error
    });
  }
  game.linkCheck = {
    at: now(),
    adminAbsent: !!(opts && opts.adminAbsent),
    total: results.length,
    okCount: results.filter((r) => r.ok).length,
    results
  };
  saveDB();
  return game.linkCheck;
}

let checking = false;
async function runLinkCheck(filterGame) {
  if (checking) return;
  checking = true;
  try {
    const targets = [];
    for (const g of db.games) {
      if (filterGame && g.id !== filterGame) continue;
      if (g.hidden) continue;
      for (const u of g.urls) {
        if (filterGame || now() - (u.lastCheck || 0) > LINK_RECHECK_MS) targets.push({ g, u });
      }
    }
    const queue = targets.slice(0, 200);
    let i = 0;
    const worker = async () => {
      while (i < queue.length) {
        const t = queue[i++];
        const becameDead = await probeUrl(t.u);
        if (becameDead && t.g.urls.every((x) => !x.ok)) {
          notify(t.g.ownerId, `《${t.g.title}》的所有入口暂时无法访问，已自动降权`, '#/me');
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (queue.length) saveDB();
  } finally {
    checking = false;
  }
}

/* ==================== 上传 ==================== */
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

/* 读取原始二进制请求体 */
function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('文件超过大小上限')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const GAME_FILE_EXT = ['html', 'htm', 'js', 'css', 'json', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg',
  'txt', 'md', 'mp3', 'ogg', 'wav', 'mp4', 'webm', 'glb', 'gltf', 'wasm', 'zip', 'ico'];

function saveGameFile(buf, rawName) {
  if (!buf.length) return { error: '文件内容为空' };
  if (buf.length > 12 * 1024 * 1024) return { error: '文件需小于 12MB' };
  const base = String(rawName || 'game.html').split(/[\\/]/).pop();
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(base);
  const ext = (m ? m[1] : 'html').toLowerCase();
  if (!GAME_FILE_EXT.includes(ext)) return { error: '不支持的文件类型：.' + ext };
  fs.mkdirSync(FILE_DIR, { recursive: true });
  const name = crypto.randomBytes(8).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(FILE_DIR, name), buf);
  return { name: name, original: base };
}

function saveBlob(buf, rawName) {
  if (!buf.length) return { error: '文件内容为空' };
  if (buf.length > 12 * 1024 * 1024) return { error: '单个文件需小于 12MB' };
  const base = String(rawName || 'index.html').split(/[\\/]/).pop();
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(base);
  const ext = (m ? m[1] : 'html').toLowerCase();
  if (!GAME_FILE_EXT.includes(ext)) return { error: '不支持的文件类型：.' + ext };
  fs.mkdirSync(BLOB_DIR, { recursive: true });
  const id = crypto.randomBytes(4).toString('hex');
  const name = id + '.' + ext;
  fs.writeFileSync(path.join(BLOB_DIR, name), buf);
  return { id, name, ext, original: base };
}

function removeScreenshot(url) {
  if (!/^\/uploads\/[a-f0-9]+\.(png|jpg|webp)$/.test(String(url || ''))) return;
  try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(url))); } catch (e) {}
}

/* ==================== 工具 ==================== */
function sendJSON(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  }, headers));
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
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('请求格式错误')); }
    });
    req.on('error', reject);
  });
}

const publicUser = (u) => ({ id: u.id, username: u.username, avatar: u.avatar || '', createdAt: u.createdAt });

/* 站内代码作品的入口：/g/<gameId>，相对路径，渲染时按当前主机打开 */
const INNER_URL_RE = /^\/g\/[a-f0-9]+$/;
const isInnerUrl = (u) => INNER_URL_RE.test(String(u || ''));
function absUrl(u) {
  const str = String(u || '');
  if (isInnerUrl(str)) return 'http://127.0.0.1:' + PORT + str;
  return str;
}

function isValidUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (e) {
    return false;
  }
}

function ratingStats(game) {
  const list = game.ratings || [];
  const count = list.length;
  const sum = list.reduce((s, r) => s + r.score, 0);
  const avg = count ? sum / count : 0;
  const bayes = (sum + PRIOR_SCORE * PRIOR_WEIGHT) / (count + PRIOR_WEIGHT);
  return { avg: Math.round(avg * 10) / 10, count, bayes: Math.round(bayes * 100) / 100 };
}

const isBroken = (game) => game.urls.length > 0 && game.urls.every((u) => !u.ok);

function hotScore(game) {
  const age = Math.max(1, (now() - new Date(game.createdAt).getTime()) / 864e5);
  const raw = game.views + game.clicks * 3 + (game.comments || []).length * 5 + (game.favorites || []).length * 8;
  return raw / Math.pow(age, 0.55);
}

function cardGame(game, viewer) {
  const r = ratingStats(game);
  const mine = viewer ? (game.ratings || []).find((x) => x.userId === viewer.id) : null;
  return {
    id: game.id,
    title: game.title,
    intro: game.intro,
    category: game.category,
    tags: game.tags || [],
    status: game.status,
    cover: (game.screenshots || [])[0] || '',
    screenshots: (game.screenshots || []).slice(0, 3),
    rating: { avg: r.avg, count: r.count, mine: mine ? mine.score : 0, low: r.count < 3 },
    commentCount: (game.comments || []).length,
    views: game.views || 0,
    clicks: game.clicks || 0,
    favoriteCount: (game.favorites || []).length,
    favorited: !!(viewer && (game.favorites || []).includes(viewer.id)),
    likeCount: (game.likes || []).length,
    liked: !!(viewer && (game.likes || []).includes(viewer.id)),
    owner: { id: game.ownerId, name: game.ownerName },
    createdAt: game.createdAt,
    updatedAt: game.updatedAt,
    revisionCount: (game.revisions || []).length,
    archived: !!game.archived,
    broken: isBroken(game),
    reviewStatus: game.reviewStatus || 'approved',
    hasCode: !!game.code,
    linkCheck: game.linkCheck ? {
      at: game.linkCheck.at, total: game.linkCheck.total,
      okCount: game.linkCheck.okCount, adminAbsent: game.linkCheck.adminAbsent
    } : null,
    reviewNote: game.reviewNote || '',
    pendingChanges: game.pendingChanges || [],
    canManage: !!(viewer && viewer.id === game.ownerId)
  };
}

function sortGames(list, sort, viewer) {
  const arr = list.slice();
  if (sort === 'rating') {
    arr.sort((a, b) => ratingStats(b).bayes - ratingStats(a).bayes || (b.ratings || []).length - (a.ratings || []).length);
  } else if (sort === 'hot') {
    arr.sort((a, b) => hotScore(b) - hotScore(a));
  } else if (sort === 'updated') {
    arr.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  } else if (sort === 'favorite') {
    arr.sort((a, b) => (b.favorites || []).length - (a.favorites || []).length);
  } else if (sort === 'views') {
    arr.sort((a, b) => (b.views || 0) - (a.views || 0));
  } else if (sort === 'random') {
    const seed = Math.floor(now() / 36e5);
    arr.sort((a, b) => {
      const ha = crypto.createHash('md5').update(a.id + seed).digest('hex');
      const hb = crypto.createHash('md5').update(b.id + seed).digest('hex');
      return ha < hb ? -1 : 1;
    });
  } else {
    arr.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }
  return arr;
}

/* 可见性：默认排除隐藏、归档与全死链作品 */
function visibleGames(opts) {
  const o = opts || {};
  return db.games.filter((g) => {
    if (g.hidden) return false;
    if (!o.includePending && (g.reviewStatus === 'pending' || g.reviewStatus === 'rejected')) return false;
    if (g.archived && !o.includeArchived) return false;
    if (isBroken(g) && !o.includeBroken) return false;
    return true;
  });
}

function matchesQuery(g, q) {
  if (!q) return true;
  const hay = [g.title, g.intro, g.ownerName, g.category, g.status, (g.tags || []).join(' '), (g.urls || []).map((u) => u.label).join(' ')]
    .join(' ').toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

function parseGamePayload(body, oldGame) {
  const title = String(body.title || '').trim();
  const intro = String(body.intro || '').trim();
  const category = String(body.category || '').trim();
  const status = String(body.status || '正式版').trim();
  const videoUrl = String(body.videoUrl || '').trim();
  const rawUrls = Array.isArray(body.urls) ? body.urls : [];
  const rawShots = Array.isArray(body.screenshots) ? body.screenshots : [];
  const tags = Array.isArray(body.tags)
    ? body.tags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, MAX_TAGS)
    : [];
  const code = typeof body.code === 'string' ? body.code : '';

  if (title.length < 1 || title.length > 40) return { error: '游戏名需为 1-40 个字符' };
  if (intro.length < 1 || intro.length > 500) return { error: '简介需为 1-500 个字符' };
  if (!CATEGORIES.includes(category)) return { error: '请选择一个分类' };
  if (!STATUSES.includes(status)) return { error: '请选择作品状态' };
  if (videoUrl && !isValidUrl(videoUrl)) return { error: '视频链接需以 http:// 或 https:// 开头' };
  if (tags.some((t) => t.length > 10)) return { error: '单个标签不超过 10 个字' };
  if (Buffer.byteLength(code) > MAX_CODE_BYTES) return { error: '代码太大了，最多 200KB' };
  const banned = BAD_WORDS.find((w) => (title + intro + tags.join('')).includes(w));
  if (banned) return { error: '内容包含不允许的词汇：' + banned };

  const urls = [];
  const oldTitles = {};
  if (oldGame) {
    (oldGame.urls || []).forEach((u) => {
      oldTitles[u.url] = { title: u.title, titleAt: u.titleAt, ok: u.ok, failCount: u.failCount, lastCheck: u.lastCheck, clicks: u.clicks };
    });
  }
  for (const item of rawUrls) {
    const value = String((item && item.url) || '').trim();
    const label = String((item && item.label) || '').trim().slice(0, 20);
    if (!value) continue;
    if (!isValidUrl(value) && !isInnerUrl(value)) return { error: `网址格式不正确：${value}` };
    urls.push(Object.assign({ label: label || '链接', url: value, title: '', titleAt: 0, ok: true, failCount: 0, lastCheck: 0, clicks: 0 }, oldTitles[value] || {}));
  }
  if (!urls.length && !code.trim()) return { error: '至少填写一个游戏网址，或者写点代码' };
  if (urls.length > MAX_URLS) return { error: '最多添加 ' + MAX_URLS + ' 个网址' };

  const screenshots = rawShots
    .map((s) => String(s || '').trim())
    .filter((s) => /^\/uploads\/[a-f0-9]+\.(png|jpg|webp)$/.test(s))
    .slice(0, MAX_SCREENSHOTS);
  const provided = rawShots.filter((s) => String(s || '').trim()).length;
  if (screenshots.length !== Math.min(provided, MAX_SCREENSHOTS)) {
    return { error: '截图地址无效，请重新上传' };
  }

  return { value: { title, intro, category, status, tags, videoUrl, urls, screenshots, code } };
}

function withInnerUrl(urls, gameId, code) {
  const list = (urls || []).slice();
  const inner = '/g/' + gameId;
  if (!String(code || '').trim()) return list.filter((u) => !isInnerUrl(u.url));
  const idx = list.findIndex((u) => isInnerUrl(u.url));
  const entry = {
    label: '在线试玩', url: inner, title: '', titleAt: 0,
    ok: true, failCount: 0, lastCheck: 0,
    clicks: idx >= 0 ? (list[idx].clicks || 0) : 0
  };
  if (idx >= 0) { list[idx] = entry; return list; }
  list.unshift(entry);
  return list.slice(0, MAX_URLS);
}


/* ==================== 第三方登录（Gitee / GitHub / 微信） ==================== */
const OAUTH = {
  gitee: {
    label: 'Gitee',
    idEnv: 'GITEE_CLIENT_ID',
    secretEnv: 'GITEE_CLIENT_SECRET',
    authorize: 'https://gitee.com/oauth/authorize',
    scope: 'user_info'
  },
  github: {
    label: 'GitHub',
    idEnv: 'GITHUB_CLIENT_ID',
    secretEnv: 'GITHUB_CLIENT_SECRET',
    authorize: 'https://github.com/login/oauth/authorize',
    scope: 'read:user'
  },
  wechat: {
    label: '微信',
    idEnv: 'WECHAT_APP_ID',
    secretEnv: 'WECHAT_APP_SECRET',
    authorize: 'https://open.weixin.qq.com/connect/qrconnect',
    scope: 'snsapi_login'
  }
};

const OAUTH_STATE = new Map();   // state -> { provider, exp, linkUserId }

function oauthCfg(provider) {
  const meta = OAUTH[provider];
  if (!meta) return null;
  const saved = (db.settings && db.settings.oauth && db.settings.oauth[provider]) || {};
  const clientId = process.env[meta.idEnv] || saved.clientId || '';
  const clientSecret = process.env[meta.secretEnv] || saved.clientSecret || '';
  return {
    meta,
    clientId,
    clientSecret,
    ready: !!(clientId && clientSecret),
    fromEnv: !!(process.env[meta.idEnv] && process.env[meta.secretEnv])
  };
}

function oauthBase(req) {
  if (process.env.OAUTH_BASE) return String(process.env.OAUTH_BASE).replace(/\/$/, '');
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  return proto + '://' + (req.headers.host || 'localhost');
}

function cleanUsername(name, provider) {
  let base = String(name || '').replace(/[^\w\u4e00-\u9fa5]/g, '').slice(0, 16);
  if (base.length < 3) base = provider + '_' + crypto.randomBytes(3).toString('hex');
  let candidate = base;
  let i = 1;
  while (db.users.some((u) => u.username.toLowerCase() === candidate.toLowerCase())) {
    i += 1;
    candidate = (base + i).slice(0, 20);
  }
  return candidate;
}

function findOauthUser(provider, uid) {
  return db.users.find((u) => u.oauth && u.oauth[provider] && String(u.oauth[provider].id) === String(uid)) || null;
}

function bindOauth(user, provider, profile) {
  user.oauth = user.oauth || {};
  user.oauth[provider] = { id: String(profile.id), name: profile.name || '', at: now() };
  if (!user.avatar && profile.avatar) user.avatar = profile.avatar;
  saveDB();
}

async function oauthProfile(provider, code, redirectUri) {
  const cfg = oauthCfg(provider);
  const form = new URLSearchParams({
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    code,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri
  });
  if (provider === 'wechat') {
    const tokenUrl = 'https://api.weixin.qq.com/sns/oauth2/access_token?appid=' + encodeURIComponent(cfg.clientId) +
      '&secret=' + encodeURIComponent(cfg.clientSecret) + '&code=' + encodeURIComponent(code) + '&grant_type=authorization_code';
    const tr = await fetch(tokenUrl, { signal: AbortSignal.timeout(9000) });
    const tj = await tr.json();
    if (!tj.access_token) throw new Error('微信授权失败：' + (tj.errmsg || tj.errcode || '未知错误'));
    const ur = await fetch('https://api.weixin.qq.com/sns/userinfo?access_token=' + encodeURIComponent(tj.access_token) +
      '&openid=' + encodeURIComponent(tj.openid) + '&lang=zh_CN', { signal: AbortSignal.timeout(9000) });
    const uj = await ur.json();
    if (!uj.openid) throw new Error('微信读取用户信息失败：' + (uj.errmsg || '未知错误'));
    return { id: uj.unionid || uj.openid, name: uj.nickname || '微信用户', avatar: uj.headimgurl || '' };
  }

  const tokenRes = await fetch(provider === 'gitee' ? 'https://gitee.com/oauth/token' : 'https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: form,
    signal: AbortSignal.timeout(9000)
  });
  const tokenJson = await tokenRes.json();
  const accessToken = tokenJson.access_token;
  if (!accessToken) throw new Error((tokenJson.error_description || tokenJson.error || '换取 access_token 失败'));

  if (provider === 'gitee') {
    const r = await fetch('https://gitee.com/api/v5/user?access_token=' + encodeURIComponent(accessToken), { signal: AbortSignal.timeout(9000) });
    const u = await r.json();
    if (!u.id) throw new Error('读取 Gitee 用户信息失败');
    return { id: u.id, name: u.name || u.login, avatar: u.avatar_url || '' };
  }
  const r = await fetch('https://api.github.com/user', {
    headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/vnd.github+json', 'User-Agent': 'GameHub' },
    signal: AbortSignal.timeout(9000)
  });
  const u = await r.json();
  if (!u.id) throw new Error('读取 GitHub 用户信息失败');
  return { id: u.id, name: u.name || u.login, avatar: u.avatar_url || '' };
}

function accountLinks(user) {
  const list = {};
  ['gitee', 'github', 'wechat'].forEach((p) => {
    const cfg = oauthCfg(p);
    const bound = user && user.oauth && user.oauth[p];
    const tokenMode = p !== 'wechat';
    list[p] = {
      label: cfg.meta.label,
      mode: tokenMode ? 'token' : 'redirect',
      ready: tokenMode ? true : cfg.ready,
      bound: !!bound,
      name: bound ? bound.name : '',
      disabled: tokenMode ? false : !cfg.ready
    };
  });
  return { phone: (user && user.phone) || '', providers: list };
}

/* 用访问令牌直接读用户（不走 OAuth 跳转） */
function httpErr(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

async function profileByToken(provider, token) {
  const tk = String(token || '').trim();
  if (!tk) throw httpErr('invalid_token', '先把令牌粘进来');
  if (!/^[A-Za-z0-9_\-\.]{8,300}$/.test(tk)) throw httpErr('invalid_token', '令牌格式看起来不对');

  if (provider === 'gitee') {
    let r;
    try {
      r = await fetch('https://gitee.com/api/v5/user?access_token=' + encodeURIComponent(tk), {
        headers: { Accept: 'application/json', 'User-Agent': 'GameHub' },
        signal: AbortSignal.timeout(9000)
      });
    } catch (e) {
      throw httpErr('network', '连不上 Gitee，稍后再试');
    }
    if (r.status === 401) throw httpErr('invalid_token', 'Gitee 令牌无效或已过期，重新生成一个');
    if (r.status === 403) throw httpErr('no_scope', 'Gitee 令牌权限不足：生成时把 user_info 勾上');
    const u = await r.json().catch(() => ({}));
    if (!u || !u.id) {
      const msg = String(u.message || u.error || '');
      if (/403|scope|权限/i.test(msg)) throw httpErr('no_scope', 'Gitee 令牌权限不足：生成时把 user_info 勾上（原始信息：' + msg + '）');
      throw httpErr('invalid_token', 'Gitee 没返回账号信息' + (msg ? '：' + msg : ''));
    }
    return { id: u.id, name: u.name || u.login || 'Gitee 用户', avatar: u.avatar_url || '' };
  }

  if (provider === 'github') {
    let r;
    try {
      r = await fetch('https://api.github.com/user', {
        headers: { Authorization: 'Bearer ' + tk, Accept: 'application/vnd.github+json', 'User-Agent': 'GameHub' },
        signal: AbortSignal.timeout(9000)
      });
    } catch (e) {
      throw httpErr('network', '连不上 GitHub，稍后再试');
    }
    const scopes = (r.headers.get('x-oauth-scopes') || '').trim();
    if (r.status === 401) throw httpErr('invalid_token', 'GitHub 令牌无效、已被撤销或已过期');
    if (r.status === 403) {
      throw httpErr('no_scope', 'GitHub 令牌权限不足：经典令牌勾 read:user，细粒度令牌至少给 Metadata 读权限' +
        (scopes ? '（当前权限：' + scopes + '）' : ''));
    }
    if (r.status >= 400) throw httpErr('invalid_token', 'GitHub 返回 HTTP ' + r.status);
    if (scopes && !/(^|,)\s*(user|read:user|user:email)\s*(,|$)/i.test(scopes)) {
      throw httpErr('no_scope', 'GitHub 令牌缺少 read:user 权限（当前权限：' + scopes + '）');
    }
    const u = await r.json().catch(() => ({}));
    if (!u || !u.id) throw httpErr('invalid_token', 'GitHub 没返回账号信息');
    return { id: u.id, name: u.name || u.login || 'GitHub 用户', avatar: u.avatar_url || '' };
  }

  throw httpErr('unsupported', '这个平台不支持令牌直读');
}

function findOrCreateOauthUser(provider, profile, viewer) {
  const owned = findOauthUser(provider, profile.id);
  if (viewer) {
    if (owned && owned.id !== viewer.id) throw httpErr('taken', '这个' + OAUTH[provider].label + '账号已经绑到别的账号了');
    bindOauth(viewer, provider, profile);
    return { user: viewer, bound: true };
  }
  if (owned) return { user: owned, bound: false };
  const fresh = normalizeUser({
    id: uid(),
    username: cleanUsername(profile.name, provider),
    oauth: {},
    avatar: profile.avatar || '',
    createdAt: nowISO(),
    hasPassword: false
  });
  const { salt, hash } = hashPassword(crypto.randomBytes(12).toString('hex'));
  fresh.salt = salt;
  fresh.hash = hash;
  db.users.push(fresh);
  bindOauth(fresh, provider, profile);
  return { user: fresh, bound: false, created: true };
}

/* ==================== 手机号登录 ==================== */
const PHONE_CODES = new Map();  // phone -> { code, exp, username, tries }
const PHONE_RE = /^1[3-9]\d{9}$/;

function phoneLookup(phone) {
  return db.users.find((u) => u.phone === phone) || null;
}

function normalizePhone(v) {
  return String(v || '').replace(/[^\d]/g, '');
}

function validUsername(name) {
  return /^[a-zA-Z0-9_\u4e00-\u9fa5]{3,20}$/.test(String(name || ''));
}

/* ==================== 业务接口 ==================== */
async function handleApi(req, res, pathname) {
  const method = req.method.toUpperCase();
  const url = new URL(req.url, 'http://localhost');
  const qp = url.searchParams;
  refreshDB();

  /* 注册 */
  if (pathname === '/api/register' && method === 'POST') {
    if (!hit('reg:' + clientIP(req), 5, 3600e3)) return sendJSON(res, 429, { ok: false, message: '注册过于频繁，请稍后再试' });
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!/^[a-zA-Z0-9_\u4e00-\u9fa5]{3,20}$/.test(username)) {
      return sendJSON(res, 400, { ok: false, message: '账号名为 3-20 位，支持中英文、数字、下划线' });
    }
    if (password.length < 6 || password.length > 64) return sendJSON(res, 400, { ok: false, message: '密码长度需在 6-64 位之间' });
    if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      return sendJSON(res, 409, { ok: false, message: '该账号名已被注册' });
    }
    const { salt, hash } = hashPassword(password);
    const user = normalizeUser({
      id: uid(), username, salt, hash, createdAt: nowISO(),
      role: db.users.length === 0 ? 'admin' : 'user'
    });
    ensureCodes(user);
    db.users.push(user);
    saveDB();
    return sendJSON(res, 200, { ok: true, user: publicUser(user) }, {
      'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
    });
  }

  /* 登录 */
  /* ---- 第三方登录 ---- */
  if (pathname === '/api/oauth/providers' && method === 'GET') {
    const viewer = getSessionUser(req);
    const links = accountLinks(viewer);
    return sendJSON(res, 200, { ok: true, providers: links.providers, hasPhone: !!(viewer && viewer.phone) });
  }

  /* 微信内嵌二维码：站内出码，扫码后直接回调本站 */
  if (pathname === '/api/oauth/wechat/qr' && method === 'GET') {
    const cfg = oauthCfg('wechat');
    if (!cfg.ready) {
      return sendJSON(res, 400, {
        ok: false,
        code: 'not_configured',
        message: '微信二维码需要开放平台「网站应用」的 AppID / AppSecret，站长还没配'
      });
    }
    const viewer = getSessionUser(req);
    const state = crypto.randomBytes(16).toString('hex');
    OAUTH_STATE.set(state, { provider: 'wechat', exp: now() + 600e3, linkUserId: viewer ? viewer.id : '' });
    const redirectUri = oauthBase(req) + '/api/oauth/wechat/callback';
    const qrUrl = 'https://open.weixin.qq.com/connect/qrconnect?appid=' + encodeURIComponent(cfg.clientId) +
      '&redirect_uri=' + encodeURIComponent(redirectUri) +
      '&response_type=code&scope=snsapi_login&state=' + state + '#wechat_redirect';
    return sendJSON(res, 200, {
      ok: true,
      appid: cfg.clientId,
      state,
      redirectUri,
      qrUrl,
      binding: !!viewer,
      expireIn: 600
    });
  }

  if (pathname === '/api/oauth/wechat/poll' && method === 'GET') {
    const state = String(qp.get('state') || '');
    const rec = OAUTH_STATE.get(state);
    if (!rec) return sendJSON(res, 200, { ok: true, status: 'expired' });
    if (rec.done) {
      return sendJSON(res, 200, {
        ok: true, status: 'done', binding: !!rec.done.binding,
        user: rec.done.userId ? publicUser(db.users.find((u) => u.id === rec.done.userId) || {}) : null
      });
    }
    if (rec.exp < now()) return sendJSON(res, 200, { ok: true, status: 'expired' });
    return sendJSON(res, 200, { ok: true, status: 'pending' });
  }

  const oauthStart = pathname.match(/^\/api\/oauth\/(gitee|github|wechat)\/start$/);
  if (oauthStart && method === 'GET') {
    const provider = oauthStart[1];
    const cfg = oauthCfg(provider);
    if (!cfg.ready) {
      return sendJSON(res, 400, {
        ok: false,
        message: `还没有配置 ${cfg.meta.label} 的 Client ID / Secret`,
        need: [cfg.meta.idEnv, cfg.meta.secretEnv]
      });
    }
    const viewer = getSessionUser(req);
    const state = crypto.randomBytes(16).toString('hex');
    OAUTH_STATE.set(state, { provider, exp: now() + 600e3, linkUserId: viewer ? viewer.id : '' });
    const redirectUri = oauthBase(req) + '/api/oauth/' + provider + '/callback';
    let url;
    if (provider === 'wechat') {
      url = cfg.meta.authorize + '?appid=' + encodeURIComponent(cfg.clientId) +
        '&redirect_uri=' + encodeURIComponent(redirectUri) +
        '&response_type=code&scope=' + cfg.meta.scope +
        '&state=' + state + '#wechat_redirect';
    } else {
      url = cfg.meta.authorize + '?client_id=' + encodeURIComponent(cfg.clientId) +
        '&redirect_uri=' + encodeURIComponent(redirectUri) +
        '&response_type=code&scope=' + encodeURIComponent(cfg.meta.scope) +
        '&state=' + state;
    }
    res.writeHead(302, { Location: url, 'Set-Cookie': `oh_state=${state}; HttpOnly; Path=/; SameSite=Lax; Max-Age=600` });
    return res.end();
  }

  const oauthCb = pathname.match(/^\/api\/oauth\/(gitee|github|wechat)\/callback$/);
  if (oauthCb && method === 'GET') {
    const provider = oauthCb[1];
    const cfg = oauthCfg(provider);
    const fail = (msg) => {
      res.writeHead(302, { Location: '/index.html#oauth_error=' + encodeURIComponent(msg) });
      res.end();
    };
    if (!cfg.ready) return fail(cfg.meta.label + ' 还没配置 Client ID / Secret');
    const state = String(qp.get('state') || '');
    const rec = OAUTH_STATE.get(state);
    if (!rec || rec.provider !== provider || rec.exp < now()) return fail('授权状态已过期，请重新点一次');
    OAUTH_STATE.delete(state);
    /* 微信二维码轮询需要知道这次授权已经完成 */
    if (provider === 'wechat') {
      OAUTH_STATE.set(state, { provider, exp: now() + 120e3, linkUserId: rec.linkUserId, done: { at: now() } });
    }
    if (qp.get('error')) return fail('你取消了 ' + cfg.meta.label + ' 授权');
    const code = String(qp.get('code') || '');
    if (!code) return fail('授权没有返回 code');
    let profile;
    try {
      profile = await oauthProfile(provider, code, oauthBase(req) + '/api/oauth/' + provider + '/callback');
    } catch (err) {
      console.error('[oauth]', provider, err.message);
      return fail(err.message || '授权失败');
    }
    const owned = findOauthUser(provider, profile.id);
    let target = null;
    if (rec.linkUserId) {
      target = db.users.find((u) => u.id === rec.linkUserId) || null;
      if (!target) return fail('登录状态已失效，请重新登录后再绑定');
      if (owned && owned.id !== target.id) return fail('这个' + cfg.meta.label + '账号已经绑定到别人了');
    } else if (owned) {
      target = owned;
    }
    if (!target) {
      const fresh = normalizeUser({
        id: uid(),
        username: cleanUsername(profile.name, provider),
        oauth: {},
        avatar: profile.avatar || '',
        createdAt: nowISO(),
        hasPassword: false
      });
      const { salt, hash } = hashPassword(crypto.randomBytes(12).toString('hex'));
      fresh.salt = salt;
      fresh.hash = hash;
      db.users.push(fresh);
      target = fresh;
    }
    bindOauth(target, provider, profile);
    target.lastLoginAt = now();
    saveDB();
    if (provider === 'wechat' && OAUTH_STATE.get(state)) {
      OAUTH_STATE.get(state).done = { at: now(), userId: target.id, binding: !!rec.linkUserId };
    }
    res.writeHead(302, {
      Location: '/index.html#/home',
      'Set-Cookie': sessionCookie(req, createSessionToken(target.id), SESSION_TTL / 1000)
    });
    return res.end();
  }

  /* ---- 令牌直读登录（Gitee / GitHub） ---- */
  if (pathname === '/api/auth/token' && method === 'POST') {
    if (!hit('tokenlogin:' + clientIP(req), 15, 600e3)) {
      return sendJSON(res, 429, { ok: false, code: 'rate', message: '试太多次了，等十分钟' });
    }
    const body = await readBody(req);
    const provider = String(body.provider || '');
    if (provider !== 'gitee' && provider !== 'github') {
      return sendJSON(res, 400, { ok: false, code: 'unsupported', message: '这个平台不支持令牌登录' });
    }
    let profile;
    try {
      profile = await profileByToken(provider, body.token);
    } catch (err) {
      return sendJSON(res, err.code === 'no_scope' ? 403 : 400, {
        ok: false,
        code: err.code || 'error',
        message: err.message || '读取账号失败'
      });
    }
    let result;
    try {
      result = findOrCreateOauthUser(provider, profile, getSessionUser(req));
    } catch (err) {
      return sendJSON(res, 409, { ok: false, code: err.code || 'error', message: err.message });
    }
    const user = result.user;
    user.lastLoginAt = now();
    saveDB();
    return sendJSON(res, 200, {
      ok: true,
      user: publicUser(user),
      bound: !!result.bound,
      created: !!result.created,
      profile: { name: profile.name }
    }, { 'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000) });
  }

  /* ---- 账号绑定信息 ---- */
  if (pathname === '/api/account/links' && method === 'GET') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    return sendJSON(res, 200, Object.assign({ ok: true }, accountLinks(viewer)));
  }

  if (pathname === '/api/account/phone/code' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('phcode:' + viewer.id, 6, 600e3)) return sendJSON(res, 429, { ok: false, message: '获取太频繁，等几分钟' });
    const body = await readBody(req);
    const phone = normalizePhone(body.phone);
    if (!PHONE_RE.test(phone)) return sendJSON(res, 400, { ok: false, message: '手机号格式不对' });
    const occupied = phoneLookup(phone);
    if (occupied && occupied.id !== viewer.id) return sendJSON(res, 409, { ok: false, message: '这个手机号已经绑了别的账号' });
    const code = String(crypto.randomInt(100000, 1000000));
    PHONE_CODES.set(phone, { code, exp: now() + 300e3, username: viewer.username, tries: 0, bindUserId: viewer.id });
    const masked = phone.slice(0, 3) + '****' + phone.slice(-4);
    if (process.env.SMS_WEBHOOK) {
      try {
        await fetch(process.env.SMS_WEBHOOK, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone, code, sign: process.env.SMS_SIGN || 'GameHub' }),
          signal: AbortSignal.timeout(6000)
        });
        return sendJSON(res, 200, { ok: true, sent: true, dev: false, message: '验证码已发送到 ' + masked });
      } catch (err) {
        console.error('[sms]', err.message);
      }
    }
    return sendJSON(res, 200, { ok: true, sent: false, dev: true, code, message: '暂未接短信通道，验证码直接给你：' + code });
  }

  if (pathname === '/api/account/phone/bind' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('phbind:' + viewer.id, 20, 600e3)) return sendJSON(res, 429, { ok: false, message: '试太多次了' });
    const body = await readBody(req);
    const phone = normalizePhone(body.phone);
    const code = String(body.code || '').trim();
    const rec = PHONE_CODES.get(phone);
    if (!rec || rec.exp < now()) return sendJSON(res, 400, { ok: false, message: '验证码已过期，重新获取' });
    if (rec.bindUserId !== viewer.id) return sendJSON(res, 400, { ok: false, message: '这个验证码不匹配当前账号' });
    if (rec.tries >= 5) {
      PHONE_CODES.delete(phone);
      return sendJSON(res, 429, { ok: false, message: '错太多次了，重新获取' });
    }
    if (rec.code !== code) {
      rec.tries += 1;
      return sendJSON(res, 400, { ok: false, message: '验证码不对' });
    }
    const occupied = phoneLookup(phone);
    if (occupied && occupied.id !== viewer.id) return sendJSON(res, 409, { ok: false, message: '这个手机号已经绑了别的账号' });
    PHONE_CODES.delete(phone);
    viewer.phone = phone;
    saveDB();
    return sendJSON(res, 200, { ok: true, phone });
  }

  if (pathname === '/api/account/unlink' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const body = await readBody(req);
    const type = String(body.type || '');
    if (type === 'phone') {
      if (!viewer.phone) return sendJSON(res, 400, { ok: false, message: '还没绑定手机号' });
      if (!viewer.hasPassword && !Object.keys(viewer.oauth || {}).length && !viewer.salt) {
        return sendJSON(res, 409, { ok: false, message: '这是你唯一的登录方式，不能解绑' });
      }
      viewer.phone = '';
      saveDB();
      return sendJSON(res, 200, { ok: true });
    }
    if (!OAUTH[type]) return sendJSON(res, 400, { ok: false, message: '不支持的类型' });
    if (!viewer.oauth || !viewer.oauth[type]) return sendJSON(res, 400, { ok: false, message: '还没绑定' });
    delete viewer.oauth[type];
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }

  /* ---- 管理员保存第三方配置 ---- */
  if (pathname === '/api/admin/oauth' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer || viewer.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const body = await readBody(req);
    const provider = String(body.provider || '');
    if (!OAUTH[provider]) return sendJSON(res, 400, { ok: false, message: '不支持的平台' });
    db.settings = db.settings || {};
    db.settings.oauth = db.settings.oauth || {};
    const prev = db.settings.oauth[provider] || {};
    const clientId = String(body.clientId || '').trim();
    const clientSecret = String(body.clientSecret || '').trim();
    db.settings.oauth[provider] = {
      clientId: clientId || prev.clientId || '',
      clientSecret: clientSecret || prev.clientSecret || ''
    };
    saveDB();
    return sendJSON(res, 200, { ok: true, ready: !!(db.settings.oauth[provider].clientId && db.settings.oauth[provider].clientSecret) });
  }

  /* ---- 手机号验证码 ---- */
  if (pathname === '/api/phone/code' && method === 'POST') {
    if (!hit('phone:' + clientIP(req), 6, 600e3)) return sendJSON(res, 429, { ok: false, message: '获取太频繁，等几分钟再试' });
    const body = await readBody(req);
    const phone = normalizePhone(body.phone);
    const username = String(body.username || '').trim();
    if (!PHONE_RE.test(phone)) return sendJSON(res, 400, { ok: false, message: '手机号格式不对（11 位大陆号码）' });
    const bound = phoneLookup(phone);
    if (!bound) {
      if (!validUsername(username)) return sendJSON(res, 400, { ok: false, message: '手机号第一次登录，先填一个 3-20 位的用户名' });
      if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
        return sendJSON(res, 409, { ok: false, message: '这个用户名已被占用，换一个' });
      }
    }
    const code = String(crypto.randomInt(100000, 1000000));
    PHONE_CODES.set(phone, { code, exp: now() + 300e3, username, tries: 0 });
    const masked = phone.slice(0, 3) + '****' + phone.slice(-4);
    if (process.env.SMS_WEBHOOK) {
      try {
        await fetch(process.env.SMS_WEBHOOK, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone, code, sign: process.env.SMS_SIGN || 'GameHub' }),
          signal: AbortSignal.timeout(6000)
        });
        return sendJSON(res, 200, { ok: true, sent: true, dev: false, message: '验证码已发送到 ' + masked });
      } catch (err) {
        console.error('[sms]', err.message);
      }
    }
    return sendJSON(res, 200, {
      ok: true, sent: false, dev: true, code,
      message: '暂未接短信通道，验证码直接给你：' + code + '（5 分钟内有效）'
    });
  }

  if (pathname === '/api/phone/login' && method === 'POST') {
    if (!hit('phonelogin:' + clientIP(req), 20, 600e3)) return sendJSON(res, 429, { ok: false, message: '尝试太频繁，歇一会' });
    const body = await readBody(req);
    const phone = normalizePhone(body.phone);
    const code = String(body.code || '').trim();
    const rec = PHONE_CODES.get(phone);
    if (!rec || rec.exp < now()) return sendJSON(res, 400, { ok: false, message: '验证码已过期，重新获取' });
    if (rec.bindUserId) return sendJSON(res, 400, { ok: false, message: '这个验证码是给绑定用的，请回到账号设置里完成绑定' });
    if (rec.tries >= 5) {
      PHONE_CODES.delete(phone);
      return sendJSON(res, 429, { ok: false, message: '错太多次了，重新获取验证码' });
    }
    if (rec.code !== code) {
      rec.tries += 1;
      return sendJSON(res, 400, { ok: false, message: '验证码不对' });
    }
    PHONE_CODES.delete(phone);
    let user = phoneLookup(phone);
    if (!user) {
      if (!validUsername(rec.username)) return sendJSON(res, 400, { ok: false, message: '用户名不合规，重新获取验证码' });
      if (db.users.some((u) => u.username.toLowerCase() === rec.username.toLowerCase())) {
        return sendJSON(res, 409, { ok: false, message: '这个用户名刚被人注册了，换一个重新获取' });
      }
      user = normalizeUser({
        id: uid(),
        username: rec.username,
        phone,
        createdAt: nowISO(),
        hasPassword: false
      });
      const { salt, hash } = hashPassword(crypto.randomBytes(12).toString('hex'));
      user.salt = salt;
      user.hash = hash;
      db.users.push(user);
    }
    user.lastLoginAt = now();
    saveDB();
    return sendJSON(res, 200, { ok: true, user: publicUser(user), created: user.createdAt }, {
      'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
    });
  }

  if (pathname === '/api/login' && method === 'POST') {
    if (!hit('login:' + clientIP(req), 12, 600e3)) return sendJSON(res, 429, { ok: false, message: '尝试过于频繁，请 10 分钟后再试' });
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const user = db.users.find((u) => u.username.toLowerCase() === username.toLowerCase());
    if (!user || !verifyPassword(password, user)) return sendJSON(res, 401, { ok: false, message: '账号名或密码不正确' });
    return sendJSON(res, 200, { ok: true, user: publicUser(user) }, {
      'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
    });
  }

  if (pathname === '/api/logout' && method === 'POST') {
    return sendJSON(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  /* 当前用户 */
  if (pathname === '/api/me' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '未登录' });
    ensureCodes(user);
    touchPresence(user);
    saveDB();
    const unread = (user.notifications || []).filter((n) => !n.read).length;
    const links = accountLinks(user);
    return sendJSON(res, 200, {
      ok: true,
      user: Object.assign(publicUser(user), { role: user.role, phone: user.phone || '' }),
      gameCount: db.games.filter((g) => g.ownerId === user.id).length,
      unread,
      links
    });
  }

  /* 我的兑换码 */
  if (pathname === '/api/me/codes' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '未登录' });
    ensureCodes(user);
    const list = (user.redeemCodes || []).slice().sort((a, b) => b.at - a.at);
    const pending = list.filter((c) => !c.usedAt);
    return sendJSON(res, 200, {
      ok: true,
      codes: pending.map((c) => ({ code: c.code, at: c.at, usedAt: 0 })),
      history: list.filter((c) => c.usedAt).slice(0, 20).map((c) => ({ code: c.code, usedAt: c.usedAt, gameId: c.gameId, gameTitle: c.gameTitle })),
      pending: pending.length,
      nextAt: user.nextCodeAt,
      intervalDays: 3
    });
  }

  if (pathname === '/api/me/codes/redeem' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '未登录' });
    if (!hit('redeem:' + user.id, 12, 60e3)) return sendJSON(res, 429, { ok: false, message: '兑换太频繁，歇一分钟再试' });
    ensureCodes(user);
    const body = await readBody(req);
    const code = String(body.code || '').trim().replace(/\s+/g, '');
    if (!code) return sendJSON(res, 400, { ok: false, message: '请输入兑换码' });
    const item = (user.redeemCodes || []).find((c) => c.code.toLowerCase() === code.toLowerCase());
    if (!item) return sendJSON(res, 404, { ok: false, message: '这串兑换码不存在，或者不属于这个账号' });
    if (item.usedAt) return sendJSON(res, 409, { ok: false, message: '这个兑换码已经用过了' });
    const hot = hottestGame();
    if (!hot) return sendJSON(res, 409, { ok: false, message: '站里还没有作品，等有人发布后再来兑换' });
    item.usedAt = now();
    item.gameId = hot.id;
    item.gameTitle = hot.title;
    hot.favorites = hot.favorites || [];
    const already = hot.favorites.includes(user.id);
    if (!already) hot.favorites.push(user.id);
    notify(user.id, '兑换成功：' + hot.title + '（当前全站最火）', '/play.html?id=' + hot.id);
    saveDB();
    return sendJSON(res, 200, {
      ok: true,
      game: cardGame(hot, user),
      favorited: true,
      message: '兑换成功，已把当前最火的作品放进你的收藏'
    });
  }

  /* 通知 */
  if (pathname === '/api/me/notifications' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '未登录' });
    const items = (user.notifications || []).slice(0, 50);
    return sendJSON(res, 200, { ok: true, items, unread: items.filter((n) => !n.read).length });
  }
  if (pathname === '/api/me/notifications/read' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '未登录' });
    (user.notifications || []).forEach((n) => { n.read = true; });
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }

  /* 作者数据看板 */
  if (pathname === '/api/me/stats' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '未登录' });
    const mine = db.games.filter((g) => g.ownerId === user.id);
    const totals = { games: mine.length, views: 0, clicks: 0, comments: 0, ratings: 0, favorites: 0, followers: (user.followers || []).length };
    const rows = mine.map((g) => {
      const r = ratingStats(g);
      totals.views += g.views || 0;
      totals.clicks += g.clicks || 0;
      totals.comments += (g.comments || []).length;
      totals.ratings += r.count;
      totals.favorites += (g.favorites || []).length;
      return {
        id: g.id, title: g.title, views: g.views || 0, clicks: g.clicks || 0,
        ctr: g.views ? Math.round((g.clicks / g.views) * 1000) / 10 : 0,
        rating: r, comments: (g.comments || []).length, favorites: (g.favorites || []).length,
        archived: !!g.archived, broken: isBroken(g), updatedAt: g.updatedAt
      };
    });
    totals.ctr = totals.views ? Math.round((totals.clicks / totals.views) * 1000) / 10 : 0;
    return sendJSON(res, 200, { ok: true, totals, games: rows });
  }

  /* 元信息 */
  if (pathname === '/api/meta' && method === 'GET') {
    const tags = {};
    db.games.forEach((g) => (g.tags || []).forEach((t) => { tags[t] = (tags[t] || 0) + 1; }));
    return sendJSON(res, 200, {
      ok: true,
      categories: CATEGORIES,
      statuses: STATUSES,
      adminsOnline: presenceSnapshot().onlineAdmins,
      maxScreenshots: MAX_SCREENSHOTS,
      maxTags: MAX_TAGS,
      maxUrls: MAX_URLS,
      hotTags: Object.keys(tags).sort((a, b) => tags[b] - tags[a]).slice(0, 18)
    });
  }

  /* 上传 */
  if (pathname === '/api/upload' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('up:' + user.id, 60, 3600e3)) return sendJSON(res, 429, { ok: false, message: '上传过于频繁' });
    const body = await readBody(req, 4 * 1024 * 1024);
    const saved = saveScreenshot(body.data);
    if (saved.error) return sendJSON(res, 400, { ok: false, message: saved.error });
    return sendJSON(res, 200, { ok: true, url: saved.url });
  }

  /* 上传游戏入口文件（存到服务器，任何人可访问） */
  if (pathname === '/api/upload/game' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('upgame:' + user.id, 30, 3600e3)) return sendJSON(res, 429, { ok: false, message: '上传过于频繁，稍后再试' });
    let buf;
    try {
      buf = await readRawBody(req, 12 * 1024 * 1024);
    } catch (err) {
      return sendJSON(res, 413, { ok: false, message: err.message });
    }
    const saved = saveGameFile(buf, qp.get('name'));
    if (saved.error) return sendJSON(res, 400, { ok: false, message: saved.error });
    const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    return sendJSON(res, 200, {
      ok: true,
      url: proto + '://' + host + '/p/' + saved.name,
      path: '/p/' + saved.name,
      name: saved.original,
      size: buf.length
    });
  }

  /* 在线心跳：前端每 60 秒 fetch 一次，超时即视为离线 */
  if (pathname === '/api/ping' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '未登录' });
    touchPresence(user);
    saveDB();
    const p = presenceSnapshot();
    return sendJSON(res, 200, {
      ok: true,
      online: true,
      onlineUsers: p.onlineUsers,
      onlineAdmins: p.onlineAdmins,
      adminOnline: p.onlineAdmins > 0,
      at: p.checkedAt
    });
  }

  /* 在线状态：所有人能看到汇总，管理员能看到名单 */
  if (pathname === '/api/presence' && method === 'GET') {
    const user = getSessionUser(req);
    const p = presenceSnapshot();
    const payload = {
      ok: true,
      onlineUsers: p.onlineUsers,
      onlineAdmins: p.onlineAdmins,
      totalUsers: p.totalUsers,
      adminOnline: p.onlineAdmins > 0,
      // 「没有人在登录」：管理员是否在线，本质就是有没有管理员持有活动会话
      anyoneOnline: p.onlineUsers > 0,
      checkedAt: p.checkedAt
    };
    if (user && user.role === 'admin') {
      payload.users = p.users.sort((a, b) => (b.online - a.online) || (b.lastSeenAt - a.lastSeenAt));
    }
    return sendJSON(res, 200, payload);
  }

  /* 审核：概览 / 待办列表 / 通过或驳回 */
  if (pathname === '/api/admin/summary' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user || user.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const pending = db.games.filter((g) => g.reviewStatus === 'pending');
    return sendJSON(res, 200, {
      ok: true,
      pending: pending.length,
      rejected: db.games.filter((g) => g.reviewStatus === 'rejected').length,
      checkedAt: nowISO()
    });
  }

  if (pathname === '/api/admin/pending' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user || user.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const items = db.games
      .filter((g) => g.reviewStatus === 'pending')
      .sort((a, b) => (b.pendingSince || 0) - (a.pendingSince || 0))
      .map((g) => ({
        id: g.id, title: g.title, intro: g.intro, category: g.category, status: g.status,
        ownerId: g.ownerId, ownerName: g.ownerName,
        pendingSince: g.pendingSince || 0,
        pendingChanges: g.pendingChanges || [],
        isUpdate: (g.revisions || []).length > 0,
        urls: (g.urls || []).map((u) => ({ label: u.label, url: u.url, ok: u.ok })),
        screenshots: (g.screenshots || []).slice(0, 3),
        linkCheck: g.linkCheck || null,
        createdAt: g.createdAt
      }));
    return sendJSON(res, 200, { ok: true, items, total: items.length });
  }

  if (pathname === '/api/admin/review' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user || user.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    if (!hit('review:' + user.id, 120, 60e3)) return sendJSON(res, 429, { ok: false, message: '操作过于频繁' });
    const body = await readBody(req);
    const game = db.games.find((g) => g.id === String(body.id || ''));
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (game.reviewStatus !== 'pending') return sendJSON(res, 409, { ok: false, message: '这个作品不在待审状态' });
    const action = String(body.action || '').trim();
    const note = String(body.note || '').trim().slice(0, 200);
    if (action !== 'approve' && action !== 'reject') return sendJSON(res, 400, { ok: false, message: '请选择通过或驳回' });
    if (action === 'reject' && !note) return sendJSON(res, 400, { ok: false, message: '驳回请填写原因，作者会看到' });

    game.reviewedBy = user.username;
    game.reviewedAt = nowISO();
    if (action === 'approve') {
      game.reviewStatus = 'approved';
      game.reviewNote = note;
      const changes = (game.pendingChanges || []).slice();
      game.pendingChanges = [];
      game.pendingSince = 0;
      game.archived = false;
      notify(game.ownerId, `《${game.title}》审核通过，已上线`, '/play.html?id=' + game.id);
      if (changes.includes('新发布')) {
        const owner = db.users.find((u) => u.id === game.ownerId);
        (owner && owner.followers ? owner.followers : []).forEach((fid) =>
          notify(fid, `${game.ownerName} 发布了新作《${game.title}》`, '/play.html?id=' + game.id));
      } else {
        (game.favorites || []).forEach((fid) =>
          notify(fid, `你收藏的《${game.title}》更新了：${changes.join('、') || '内容更新'}`, '/play.html?id=' + game.id));
      }
    } else {
      game.reviewStatus = 'rejected';
      game.reviewNote = note;
      notify(game.ownerId, `《${game.title}》被驳回：${note}`, '#/me');
    }
    saveDB();
    return sendJSON(res, 200, { ok: true, status: game.reviewStatus, game: cardGame(game, user) });
  }

  /* 首页聚合 */
  if (pathname === '/api/discover' && method === 'GET') {
    const viewer = getSessionUser(req);
    const pool = visibleGames({});
    const dayAgo = now() - 2 * 864e5;
    const fresh = pool.filter((g) => new Date(g.createdAt).getTime() > dayAgo);
    const sections = [
      { key: 'fresh', title: '今日新作', sub: '最近 48 小时上线的作品', games: sortGames(fresh.length ? fresh : pool, 'new').slice(0, 8) },
      { key: 'updated', title: '最近更新', sub: '作者刚刚改过的作品', games: sortGames(pool.filter((g) => (g.revisions || []).length), 'updated').slice(0, 8) },
      { key: 'top', title: '评分榜', sub: '至少 3 人评分，按加权分排序', games: sortGames(pool.filter((g) => (g.ratings || []).length >= 3), 'rating').slice(0, 8) },
      { key: 'hidden', title: '冷门佳作', sub: '评分人数少的作品，给它们一次曝光', games: sortGames(pool.filter((g) => (g.ratings || []).length > 0 && (g.ratings || []).length <= 4 && ratingStats(g).avg >= 3.5), 'random').slice(0, 8) },
      { key: 'random', title: '随机逛逛', sub: '每小时轮换，翻到平时看不到的作品', games: sortGames(pool, 'random').slice(0, 8) }
    ];
    let feed = [];
    if (viewer) {
      const following = viewer.following || [];
      feed = sortGames(pool.filter((g) => following.includes(g.ownerId) && g.ownerId !== viewer.id), 'updated').slice(0, 6);
    }
    return sendJSON(res, 200, {
      ok: true,
      stats: Object.assign(
        { games: pool.length, users: db.users.length, ratings: db.games.reduce((n, g) => n + (g.ratings || []).length, 0) },
        (({ onlineUsers, onlineAdmins }) => ({ onlineUsers, onlineAdmins }))(presenceSnapshot())
      ),
      sections: sections.map((s) => Object.assign({}, s, { games: s.games.map((g) => cardGame(g, viewer)) })),
      feed: feed.map((g) => cardGame(g, viewer))
    });
  }

  /* 列表 / 搜索 */
  if (pathname === '/api/games' && method === 'GET') {
    const viewer = getSessionUser(req);
    const mine = qp.get('mine') === '1';
    const fav = qp.get('favorites') === '1';
    const q = String(qp.get('q') || '').trim();
    const category = String(qp.get('category') || '').trim();
    const tag = String(qp.get('tag') || '').trim();
    const status = String(qp.get('status') || '').trim();
    const sort = String(qp.get('sort') || 'new');
    const includeArchived = qp.get('archived') === '1';
    const includeBroken = qp.get('broken') === '1';
    const page = Math.max(1, Number(qp.get('page')) || 1);
    const pageSize = Math.min(48, Math.max(6, Number(qp.get('pageSize')) || 24));
    if ((mine || fav) && !viewer) return sendJSON(res, 401, { ok: false, message: '未登录' });

    let list = visibleGames({ includeArchived, includeBroken });
    if (mine) {
      list = db.games.filter((g) => g.ownerId === viewer.id && !g.hidden &&
        (includeArchived || !g.archived) && (includeBroken || !isBroken(g)));
    }
    if (fav) list = list.filter((g) => (g.favorites || []).includes(viewer.id));
    if (category && category !== '全部' && CATEGORIES.includes(category)) list = list.filter((g) => g.category === category);
    if (tag) list = list.filter((g) => (g.tags || []).includes(tag));
    if (status && STATUSES.includes(status)) list = list.filter((g) => g.status === status);
    if (q) list = list.filter((g) => matchesQuery(g, q));

    const sorted = sortGames(list, sort);
    const total = sorted.length;
    const slice = sorted.slice((page - 1) * pageSize, page * pageSize);
    return sendJSON(res, 200, {
      ok: true,
      games: slice.map((g) => cardGame(g, viewer)),
      total, page, pageSize,
      hasMore: page * pageSize < total
    });
  }

  /* 代码工作台：单个文件上传，返回 /blob/<8hex>.<ext> 直链 */
  if (pathname === '/api/blob/upload' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('blob:' + user.id, 80, 3600e3)) return sendJSON(res, 429, { ok: false, message: '上传太频繁，歇一会' });
    const buf = await readRawBody(req, 12 * 1024 * 1024);
    const saved = saveBlob(buf, qp.get('name') || 'index.html');
    if (saved.error) return sendJSON(res, 400, { ok: false, message: saved.error });
    const host = req.headers.host || ('localhost:' + PORT);
    const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
    return sendJSON(res, 200, {
      ok: true,
      id: saved.id,
      ext: saved.ext,
      name: saved.original,
      path: '/blob/' + saved.name,
      url: proto + '://' + host + '/blob/' + saved.name
    });
  }

  /* 发布 */
  if (pathname === '/api/games' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('post10:' + user.id, 2, 600e3)) return sendJSON(res, 429, { ok: false, message: '发布太快了，休息几分钟再发' });
    if (!hit('postday:' + user.id, 6, 864e5)) return sendJSON(res, 429, { ok: false, message: '今天发布已达上限（6 个）' });

    const body = await readBody(req);
    const parsed = parseGamePayload(body, null);
    if (parsed.error) return sendJSON(res, 400, { ok: false, message: parsed.error });
    const v = parsed.value;

    const isAdmin = user.role === 'admin';
    const gameId = uid();
    const game = normalizeGame({
      id: gameId,
      ownerId: user.id,
      ownerName: user.username,
      title: v.title, intro: v.intro, category: v.category, status: v.status,
      tags: v.tags, videoUrl: v.videoUrl,
      urls: withInnerUrl(v.urls, gameId, v.code),
      screenshots: v.screenshots,
      code: v.code, codeUpdatedAt: v.code.trim() ? nowISO() : '',
      reviewStatus: isAdmin ? 'approved' : 'pending',
      pendingSince: isAdmin ? 0 : now(),
      pendingChanges: isAdmin ? [] : ['新发布'],
      createdAt: nowISO(), updatedAt: nowISO()
    });
    db.games.push(game);
    if (isAdmin) {
      (user.followers || []).forEach((fid) => notify(fid, `${user.username} 发布了新作《${v.title}》`, '/play.html?id=' + game.id));
      saveDB();
    } else {
      notifyAdmins(`待审核：${user.username} 发布了《${v.title}》`, '#/admin');
      saveDB();
      if (presenceSnapshot().onlineAdmins === 0) {
        const target = game;
        quickCheckGame(target, { adminAbsent: true }).then((res) => {
          notify(target.ownerId, `管理员不在线，系统已自动检查《${target.title}》的入口：${res.okCount}/${res.total} 可用`, '/play.html?id=' + target.id);
        }).catch(() => {});
      }
    }
    return sendJSON(res, 200, { ok: true, game: cardGame(game, user), pending: !isAdmin });
  }

  /* 单个游戏 */
  const gameMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)$/);
  if (gameMatch) {
    const game = db.games.find((g) => g.id === gameMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在或已下架' });
    const viewer = getSessionUser(req);

    if (method === 'GET') {
      // 待审 / 驳回的作品只有作者和管理员能看
      if (game.reviewStatus && game.reviewStatus !== 'approved') {
        const okViewer = viewer && (viewer.id === game.ownerId || viewer.role === 'admin');
        if (!okViewer) return sendJSON(res, 404, { ok: false, message: '作品正在审核中' });
      }
      // 曝光计数（同一访客同一天只算一次；作者编辑时用 noview=1 跳过）
      const key = (parseCookies(req).sid || clientIP(req)) + ':' + game.id + ':' + new Date().toDateString();
      if (qp.get('noview') !== '1' && !viewSeen.has(key)) {
        viewSeen.add(key);
        game.views = (game.views || 0) + 1;
        saveDB();
      }
      await ensureTitles(game);
      saveDB();
      const isOwner = !!(viewer && viewer.id === game.ownerId);
      const related = sortGames(visibleGames({}).filter((g) => g.id !== game.id && g.category === game.category), 'rating').slice(0, 4);
      const more = sortGames(visibleGames({}).filter((g) => g.id !== game.id && g.ownerId === game.ownerId), 'new').slice(0, 4);
      return sendJSON(res, 200, {
        ok: true,
        game: Object.assign(cardGame(game, viewer), {
          videoUrl: game.videoUrl,
          code: isOwner || (viewer && viewer.role === 'admin') ? (game.code || '') : '',
          screenshots: game.screenshots || [],
          urls: game.urls.map((u) => ({
            label: u.label,
            title: u.title || u.label || hostOf(u.url) || '游戏入口',
            host: hostOf(u.url),
            ok: u.ok,
            clicks: u.clicks || 0,
            url: u.url
          })),
          revisions: (game.revisions || []).slice(-5).reverse(),
          ownerCreatedAt: (db.users.find((u) => u.id === game.ownerId) || {}).createdAt || '',
          related: related.map((g) => cardGame(g, viewer)),
          more: more.map((g) => cardGame(g, viewer)),
          canManage: isOwner
        })
      });
    }

    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (game.ownerId !== viewer.id && viewer.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '无权操作该游戏' });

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
      if (!body.status) body.status = game.status;
      if (!Array.isArray(body.tags)) body.tags = game.tags;
      if (body.videoUrl === undefined) body.videoUrl = game.videoUrl;

      const parsed = parseGamePayload(body, game);
      if (parsed.error) return sendJSON(res, 400, { ok: false, message: parsed.error });
      const v = parsed.value;

      (game.screenshots || []).forEach((s) => { if (!v.screenshots.includes(s)) removeScreenshot(s); });
      const changed = [];
      if (game.title !== v.title) changed.push('游戏名');
      if (game.intro !== v.intro) changed.push('简介');
      if (game.category !== v.category) changed.push('分类');
      if (game.status !== v.status) changed.push('状态');
      if (game.screenshots.join() !== v.screenshots.join()) changed.push('截图');
      const nextUrls = withInnerUrl(v.urls, game.id, v.code);
      if (game.urls.map((u) => u.url).join() !== nextUrls.map((u) => u.url).join()) changed.push('网址');
      if ((game.code || '') !== v.code) changed.push(v.code.trim() ? '游戏代码' : '代码已删除');
      const codeChanged = (game.code || '') !== v.code;

      Object.assign(game, {
        title: v.title, intro: v.intro, category: v.category, status: v.status,
        tags: v.tags, videoUrl: v.videoUrl, urls: nextUrls, screenshots: v.screenshots,
        code: v.code, archived: false, updatedAt: nowISO()
      });
      if (codeChanged) {
        game.codeSize = v.code ? Buffer.byteLength(v.code) : 0;
        game.codeUpdatedAt = v.code.trim() ? nowISO() : '';
      }
      const isAdmin = viewer.role === 'admin';
      if (changed.length) {
        game.revisions = (game.revisions || []).concat([{ at: nowISO(), changed }]).slice(-20);
        if (isAdmin) {
          (game.favorites || []).forEach((fid) => notify(fid, `你收藏的《${game.title}》更新了：${changed.join('、')}`, '/play.html?id=' + game.id));
        }
      }
      if (!isAdmin) {
        game.reviewStatus = 'pending';
        game.reviewNote = '';
        game.pendingSince = now();
        game.pendingChanges = changed.length ? changed : ['内容更新'];
        notifyAdmins(`待审核：${viewer.username} 更新了《${game.title}》`, '#/admin');
        saveDB();
        if (presenceSnapshot().onlineAdmins === 0) {
          const target = game;
          quickCheckGame(target, { adminAbsent: true }).then((res) => {
            notify(target.ownerId, `管理员不在线，系统已自动检查《${target.title}》的入口：${res.okCount}/${res.total} 可用`, '/play.html?id=' + target.id);
          }).catch(() => {});
        }
      } else {
        saveDB();
      }
      return sendJSON(res, 200, { ok: true, game: cardGame(game, viewer), pending: !isAdmin });
    }
  }

  /* 入口自检（作者或管理员手动触发） */
  const checkMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/check$/);
  if (checkMatch && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const game = db.games.find((g) => g.id === checkMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (game.ownerId !== user.id && user.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    if (!hit('check:' + user.id, 20, 60e3)) return sendJSON(res, 429, { ok: false, message: '检查太频繁，歇一分钟' });
    const result = await quickCheckGame(game, { adminAbsent: presenceSnapshot().onlineAdmins === 0 });
    return sendJSON(res, 200, { ok: true, linkCheck: result });
  }

  /* 评分 */
  const rateMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/rate$/);
  if (rateMatch && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录后评分' });
    if (!hit('rate:' + user.id, 60, 3600e3)) return sendJSON(res, 429, { ok: false, message: '评分过于频繁' });
    const game = db.games.find((g) => g.id === rateMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在' });
    if (game.ownerId === user.id) return sendJSON(res, 400, { ok: false, message: '不能给自己的作品评分' });
    const body = await readBody(req);
    const score = Number(body.score);
    if (!Number.isInteger(score) || score < 1 || score > 5) return sendJSON(res, 400, { ok: false, message: '评分需为 1-5 星' });

    game.ratings = game.ratings || [];
    const exist = game.ratings.find((r) => r.userId === user.id);
    if (exist) {
      exist.score = score;
      exist.updatedAt = nowISO();
    } else {
      game.ratings.push({ userId: user.id, score, createdAt: nowISO(), updatedAt: nowISO() });
    }
    if (game.ratings.length === 1) notify(game.ownerId, `《${game.title}》收到了第一条评分`, '#/game/' + game.id);
    saveDB();
    const r = ratingStats(game);
    return sendJSON(res, 200, { ok: true, rating: { avg: r.avg, count: r.count, low: r.count < 3, mine: score } });
  }

  /* 评论列表 / 发表 */
  const commentsMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/comments$/);
  if (commentsMatch) {
    const game = db.games.find((g) => g.id === commentsMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在' });
    const viewer = getSessionUser(req);

    if (method === 'GET') {
      const sort = String(qp.get('sort') || 'new');
      let list = (game.comments || []).slice();
      if (sort === 'old') list.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
      else if (sort === 'top') list.sort((a, b) => (b.likes || []).length - (a.likes || []).length);
      else list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      const comments = list.slice(0, 200).map((c) => ({
        id: c.id, userId: c.userId, username: c.username, content: c.content,
        createdAt: c.createdAt, parentId: c.parentId || '', replyTo: c.replyTo || '',
        likeCount: (c.likes || []).length,
        liked: !!(viewer && (c.likes || []).includes(viewer.id)),
        canDelete: !!(viewer && (viewer.id === c.userId || viewer.id === game.ownerId || viewer.role === 'admin'))
      }));
      return sendJSON(res, 200, { ok: true, comments, total: (game.comments || []).length });
    }

    if (method === 'POST') {
      if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录后评论' });
      if (!hit('cmt:' + viewer.id, 30, 3600e3)) return sendJSON(res, 429, { ok: false, message: '评论太频繁，休息一下' });
      const body = await readBody(req);
      const content = String(body.content || '').trim();
      if (content.length < 1 || content.length > 300) return sendJSON(res, 400, { ok: false, message: '评论需为 1-300 个字符' });
      if (BAD_WORDS.some((w) => content.includes(w))) return sendJSON(res, 400, { ok: false, message: '评论包含不允许的词汇' });
      game.comments = game.comments || [];
      if (game.comments.length >= 500) return sendJSON(res, 400, { ok: false, message: '该游戏评论数已达上限' });

      const parentId = String(body.parentId || '');
      let replyTo = '';
      if (parentId) {
        const parent = game.comments.find((c) => c.id === parentId);
        if (parent) {
          replyTo = parent.username;
          if (parent.userId !== viewer.id) notify(parent.userId, `${viewer.username} 回复了你的评论（《${game.title}》）`, '#/game/' + game.id);
        }
      }
      const comment = {
        id: uid(), userId: viewer.id, username: viewer.username,
        content, parentId: parentId || '', replyTo, likes: [], createdAt: nowISO()
      };
      game.comments.push(comment);
      if (game.ownerId !== viewer.id) notify(game.ownerId, `${viewer.username} 评论了《${game.title}》`, '#/game/' + game.id);
      saveDB();
      return sendJSON(res, 200, { ok: true, comment: Object.assign(comment, { likeCount: 0, liked: false, canDelete: true }), commentCount: game.comments.length });
    }
  }

  /* 评论点赞 / 删除 */
  const cmtOne = pathname.match(/^\/api\/games\/([a-f0-9]+)\/comments\/([a-f0-9]+)(\/like)?$/);
  if (cmtOne) {
    const game = db.games.find((g) => g.id === cmtOne[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在' });
    const comment = (game.comments || []).find((c) => c.id === cmtOne[2]);
    if (!comment) return sendJSON(res, 404, { ok: false, message: '评论不存在' });
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });

    if (cmtOne[3] && method === 'POST') {
      comment.likes = comment.likes || [];
      const i = comment.likes.indexOf(viewer.id);
      if (i >= 0) comment.likes.splice(i, 1);
      else comment.likes.push(viewer.id);
      saveDB();
      return sendJSON(res, 200, { ok: true, likeCount: comment.likes.length, liked: i < 0 });
    }
    if (!cmtOne[3] && method === 'DELETE') {
      if (comment.userId !== viewer.id && game.ownerId !== viewer.id && viewer.role !== 'admin') {
        return sendJSON(res, 403, { ok: false, message: '无权删除该评论' });
      }
      game.comments = game.comments.filter((c) => c.id !== comment.id);
      saveDB();
      return sendJSON(res, 200, { ok: true, commentCount: game.comments.length });
    }
  }

  /* 收藏 / 点赞 / 点击 / 举报 / 检查链接 */
  const actMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/(favorite|like|click|report|check)$/);
  if (actMatch) {
    const game = db.games.find((g) => g.id === actMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在' });
    const viewer = getSessionUser(req);
    const action = actMatch[2];

    if (action === 'click') {
      if (method !== 'POST') return sendJSON(res, 405, { ok: false, message: '方法不允许' });
      const body = await readBody(req);
      const idx = Number(body.index) || 0;
      const item = game.urls[idx];
      if (!item) return sendJSON(res, 400, { ok: false, message: '入口不存在' });
      item.clicks = (item.clicks || 0) + 1;
      game.clicks = (game.clicks || 0) + 1;
      saveDB();
      return sendJSON(res, 200, { ok: true });
    }

    if (action === 'check') {
      if (method !== 'POST') return sendJSON(res, 405, { ok: false, message: '方法不允许' });
      if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
      await runLinkCheck(game.id);
      const dead = game.urls.filter((u) => !u.ok).length;
      return sendJSON(res, 200, { ok: true, dead, total: game.urls.length });
    }

    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });

    if (action === 'favorite' || action === 'like') {
      if (method !== 'POST') return sendJSON(res, 405, { ok: false, message: '方法不允许' });
      const field = action === 'favorite' ? 'favorites' : 'likes';
      game[field] = game[field] || [];
      const i = game[field].indexOf(viewer.id);
      if (i >= 0) game[field].splice(i, 1);
      else {
        game[field].push(viewer.id);
        if (action === 'favorite' && game.ownerId !== viewer.id) {
          notify(game.ownerId, `${viewer.username} 收藏了《${game.title}》`, '#/game/' + game.id);
        }
      }
      saveDB();
      return sendJSON(res, 200, {
        ok: true,
        active: i < 0,
        count: game[field].length
      });
    }

    if (action === 'report') {
      if (method !== 'POST') return sendJSON(res, 405, { ok: false, message: '方法不允许' });
      if (!hit('report:' + viewer.id, 10, 864e5)) return sendJSON(res, 429, { ok: false, message: '举报提交过于频繁' });
      const body = await readBody(req);
      const reason = String(body.reason || '').trim().slice(0, 200);
      if (!reason) return sendJSON(res, 400, { ok: false, message: '请填写举报原因' });
      db.reports = db.reports || [];
      if (db.reports.some((r) => r.gameId === game.id && r.userId === viewer.id && r.status === 'open')) {
        return sendJSON(res, 400, { ok: false, message: '你已举报过，正在处理' });
      }
      db.reports.push({ id: uid(), gameId: game.id, gameTitle: game.title, userId: viewer.id, username: viewer.username, reason, status: 'open', createdAt: nowISO() });
      saveDB();
      return sendJSON(res, 200, { ok: true });
    }
  }

  /* 作者主页 / 关注 */
  const userMatch = pathname.match(/^\/api\/users\/([a-f0-9]+)$/);
  if (userMatch && method === 'GET') {
    const target = db.users.find((u) => u.id === userMatch[1]);
    if (!target) return sendJSON(res, 404, { ok: false, message: '用户不存在' });
    const viewer = getSessionUser(req);
    const games = visibleGames({}).filter((g) => g.ownerId === target.id);
    return sendJSON(res, 200, {
      ok: true,
      user: {
        id: target.id, username: target.username, createdAt: target.createdAt,
        gameCount: games.length,
        followers: (target.followers || []).length,
        following: (target.following || []).length,
        followed: !!(viewer && (viewer.following || []).includes(target.id)),
        isMe: !!(viewer && viewer.id === target.id)
      },
      games: sortGames(games, 'new').map((g) => cardGame(g, viewer))
    });
  }

  const followMatch = pathname.match(/^\/api\/users\/([a-f0-9]+)\/follow$/);
  if (followMatch && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const target = db.users.find((u) => u.id === followMatch[1]);
    if (!target) return sendJSON(res, 404, { ok: false, message: '用户不存在' });
    if (target.id === viewer.id) return sendJSON(res, 400, { ok: false, message: '不能关注自己' });
    target.followers = target.followers || [];
    viewer.following = viewer.following || [];
    const i = viewer.following.indexOf(target.id);
    if (i >= 0) {
      viewer.following.splice(i, 1);
      target.followers = target.followers.filter((x) => x !== viewer.id);
    } else {
      viewer.following.push(target.id);
      target.followers.push(viewer.id);
      notify(target.id, `${viewer.username} 关注了你`, '#/u/' + viewer.id);
    }
    saveDB();
    return sendJSON(res, 200, { ok: true, followed: i < 0, followers: target.followers.length });
  }

  /* 管理：举报列表 / 隐藏作品 */
  if (pathname === '/api/admin/reports' && method === 'GET') {
    const viewer = getSessionUser(req);
    if (!viewer || viewer.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '无权限' });
    return sendJSON(res, 200, { ok: true, items: (db.reports || []).slice().reverse().slice(0, 100) });
  }
  const adminReport = pathname.match(/^\/api\/admin\/reports\/([a-f0-9]+)$/);
  if (adminReport && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer || viewer.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '无权限' });
    const r = (db.reports || []).find((x) => x.id === adminReport[1]);
    if (!r) return sendJSON(res, 404, { ok: false, message: '举报不存在' });
    const body = await readBody(req);
    r.status = String(body.status || 'closed');
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }
  const adminHide = pathname.match(/^\/api\/admin\/games\/([a-f0-9]+)\/hide$/);
  if (adminHide && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer || viewer.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '无权限' });
    const game = db.games.find((g) => g.id === adminHide[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在' });
    const body = await readBody(req);
    game.hidden = !!body.hidden;
    saveDB();
    return sendJSON(res, 200, { ok: true, hidden: game.hidden });
  }

  return sendJSON(res, 404, { ok: false, message: '接口不存在' });
}

/* ==================== 静态资源 ==================== */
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
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff'
    });
    fs.createReadStream(filePath).pipe(res);
  });
}


/* ==================== 站内代码作品渲染 ==================== */
function normalizeCodeDoc(code) {
  const src = String(code || '');
  if (/<html[\s>]/i.test(src) || /<!doctype/i.test(src)) return src;
  return '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
    '<title>游戏</title>\n<style>html,body{margin:0;height:100%;background:#0b0d13;color:#e8eeff;' +
    'font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow:hidden}</style>\n</head>\n<body>\n' +
    src + '\n</body>\n</html>';
}

/* 用不透明源的 sandbox iframe 装作者代码：能玩，但拿不到站点 cookie / localStorage */
function renderGameDoc(game) {
  const doc = normalizeCodeDoc(game.code);
  const attr = doc.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">\n' +
    '<title>' + String(game.title || '游戏').replace(/[<>&"]/g, '') + ' · GameHub</title>\n' +
    '<style>html,body{margin:0;height:100%;background:#05060a;overflow:hidden}' +
    'iframe{display:block;width:100%;height:100%;border:0;background:#000}</style>\n' +
    '</head>\n<body>\n' +
    '<iframe sandbox="allow-scripts allow-pointer-lock allow-forms allow-modals allow-popups allow-downloads allow-popups-to-escape-sandbox" ' +
    'allow="fullscreen; autoplay; gamepad; clipboard-read; clipboard-write" ' +
    'referrerpolicy="no-referrer" srcdoc="' + attr + '"></iframe>\n' +
    '</body>\n</html>';
}

function sendHTML(res, status, html) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  });
  res.end(body);
}

function serveGameDoc(req, res, id) {
  const game = db.games.find((g) => g.id === id);
  const viewer = getSessionUser(req);
  const notFound = () => sendHTML(res, 404,
    '<!doctype html><meta charset="utf-8"><body style="background:#0b0d13;color:#9aa6c4;' +
    'font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">' +
    '这个游戏不存在或已下架</body>');
  if (!game || game.hidden) return notFound();
  if (!game.code) return notFound();
  if (game.reviewStatus && game.reviewStatus !== 'approved') {
    const okViewer = viewer && (viewer.id === game.ownerId || viewer.role === 'admin');
    if (!okViewer) {
      return sendHTML(res, 403,
        '<!doctype html><meta charset="utf-8"><body style="background:#0b0d13;color:#9aa6c4;' +
        'font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">' +
        '这个作品还在审核中，通过后才能玩</body>');
    }
  }
  return sendHTML(res, 200, renderGameDoc(game));
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel.startsWith('/blob/')) {
    const name = path.basename(rel);
    if (!/^[a-f0-9]{8}\.[a-z0-9]{1,8}$/.test(name)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    return serveFile(res, path.join(BLOB_DIR, name));
  }
  if (rel.startsWith('/p/')) {
    const name = path.basename(rel);
    if (!/^[a-f0-9]{16}\.[a-z0-9]{1,8}$/.test(name)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    return serveFile(res, path.join(FILE_DIR, name));
  }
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

/* ==================== 维护任务 ==================== */
const viewSeen = new Set();

function maintenance() {
  const cutoff = now() - ARCHIVE_DAYS * 864e5;
  let changed = false;
  for (const g of db.games) {
    let last = new Date(g.updatedAt || g.createdAt).getTime();
    (g.ratings || []).forEach((r) => { last = Math.max(last, new Date(r.updatedAt || r.createdAt || 0).getTime()); });
    (g.comments || []).forEach((c) => { last = Math.max(last, new Date(c.createdAt).getTime()); });
    const shouldArchive = last < cutoff && !g.hidden && (g.ratings || []).length + (g.comments || []).length < 50;
    if (g.archived !== shouldArchive) {
      g.archived = shouldArchive;
      changed = true;
    }
  }
  if (viewSeen.size > 20000) viewSeen.clear();
  if (changed) saveDB();
}

/* ==================== 启动 ==================== */
loadDB();
ensureBuiltinAdmin();
snapshotIfNeeded();

const server = http.createServer((req, res) => {
  const pathname = (req.url || '/').split('?')[0];

  if (pathname === '/api/health') return sendJSON(res, 200, { ok: true, at: nowISO() });

  if (pathname.startsWith('/api/')) {
    // 简单同源校验，挡住跨站写入
    if (['POST', 'PUT', 'DELETE'].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin) {
        try {
          if (new URL(origin).host !== req.headers.host) {
            return sendJSON(res, 403, { ok: false, message: '非法来源' });
          }
        } catch (e) {
          return sendJSON(res, 403, { ok: false, message: '非法来源' });
        }
      }
    }
    handleApi(req, res, pathname).catch((err) => {
      console.error('[api]', err);
      if (!res.headersSent) {
        const bad = err.message === '请求格式错误' || err.message === '请求体过大';
        sendJSON(res, bad ? 400 : 500, { ok: false, message: err.message || '服务器内部错误' });
      }
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('405 Method Not Allowed');
  }

  const gdoc = pathname.match(/^\/g\/([a-f0-9]+)$/);
  if (gdoc) return serveGameDoc(req, res, gdoc[1]);

  serveStatic(req, res, pathname);
});

server.listen(PORT, () => {
  console.log(`GameHub v2 已启动： http://localhost:${PORT}`);
  maintenance();
  setTimeout(() => runLinkCheck(), 15000);
  setInterval(maintenance, 3600e3).unref();
  setInterval(() => runLinkCheck(), 6 * 3600e3).unref();
  setInterval(() => { try { if (!fs.existsSync(DB_FILE)) return; snapshotIfNeeded(); } catch (e) {} }, 6 * 3600e3).unref();
});

process.on('SIGTERM', () => { try { if (saveTimer) { clearTimeout(saveTimer); fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DB_FILE + '.tmp', DB_FILE); } } catch (e) {} process.exit(0); });
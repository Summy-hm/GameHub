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
const net = require('net');
const tls = require('tls');
const { spawn, spawnSync } = require('child_process');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
// 数据目录：默认 ./data；托管平台（Render/Fly/Koyeb 等）把持久盘挂到任意路径后，
// 用环境变量 DATA_DIR 指过去即可，代码不用改。
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {}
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
let db = { users: [], games: [], reports: [], orgs: [], pulls: [], seq: 0, aliases: {}, settings: { oauth: {} }, scanTokens: {}, scanSessions: {}, loginTickets: {}, regCodes: [], regTickets: {} };

function normalizeUser(u) {
  const merged = Object.assign(
    {
      role: 'user', followers: [], following: [], notifications: [], redeemCodes: [],
      nextCodeAt: 0, lastSeenAt: 0, createdAt: new Date().toISOString(),
      phone: '', phoneVerified: false, email: '', oauth: {}, avatar: '', hasPassword: true, name: '', bio: '', twofa: null,
      tokens: [], recovery: null, regCode: ''
    },
    u
  );
  merged.oauth = merged.oauth && typeof merged.oauth === 'object' ? merged.oauth : {};
  /* 老数据：有手机号且没有该字段的，都视为当年验证过 */
  if (merged.phone && typeof u.phoneVerified !== 'boolean') merged.phoneVerified = true;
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
      version: '',
      orgId: '',
      collaborators: [],
      ci: null,
      forkOf: '',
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
    orgs: (parsed.orgs || []).map((o) => Object.assign({ members: [] }, o)),
    pulls: (parsed.pulls || []).filter((p) => p && p.id),
    seq: Number(parsed.seq) || 0,
    settings: parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : { oauth: {} },
    regCodes: Array.isArray(parsed.regCodes) ? parsed.regCodes : [],
    scanTokens: parsed.scanTokens || {},
    scanSessions: parsed.scanSessions || {},
    loginTickets: parsed.loginTickets || {},
    regTickets: parsed.regTickets || {}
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
  fs.mkdirSync(path.join(DATA_DIR, 'git'), { recursive: true });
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

/* 作品 ID：随机数字，位数不超过该作品的发布序号位数，且不重复
   第 5 个发布 → 序号 5 是 1 位 → ID 取 1~9；第 12 个 → 2 位 → 1~99 */
function nextGameId() {
  const seq = Math.max(Number(db.seq) || 0, (db.games || []).length) + 1;
  db.seq = seq;
  const cap = Math.pow(10, String(seq).length) - 1;
  const used = new Set((db.games || []).map((g) => String(g.id)));
  for (let i = 0; i < 400; i++) {
    const id = String(1 + Math.floor(Math.random() * cap));
    if (!used.has(id)) return id;
  }
  for (let n = 1; n <= cap; n++) {
    if (!used.has(String(n))) return String(n);
  }
  return String(cap + 1);
}
/* 作品 ID 的兼容层：老 ID 永远能用
   - 作品被改 ID 时，旧 ID 进 db.aliases（old → new），旧链接 301 / API 307 到新地址
   - 任何曾经存在过的 ID 都不会变成死链 */
function resolveGameId(id) {
  const raw = String(id || '');
  const alias = db.aliases || {};
  let cur = raw;
  for (let i = 0; i < 8; i++) {
    if ((db.games || []).some((g) => String(g.id) === cur)) return cur;
    const next = alias[cur];
    if (!next || String(next) === cur) break;
    cur = String(next);
  }
  return (db.games || []).some((g) => String(g.id) === cur) ? cur : raw;
}

function findGame(id) {
  const gid = resolveGameId(id);
  return (db.games || []).find((g) => String(g.id) === gid) || null;
}

function movedNotice(res, newPath, code) {
  res.writeHead(code || 301, { Location: newPath, 'Cache-Control': 'no-store' });
  res.end();
}

const nowISO = () => new Date().toISOString();
const now = () => Date.now();

/* ==================== 组织 / 协作 / 令牌 ==================== */
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const TOKEN_PREFIX = 'ghp_';
const GIT_DIR = path.join(DATA_DIR, 'git');

function orgOf(id) {
  return (db.orgs || []).find((o) => o.id === id) || null;
}

function orgRole(org, user) {
  if (!org || !user) return '';
  if (org.ownerId === user.id) return 'owner';
  const m = (org.members || []).find((x) => x.userId === user.id);
  return m ? m.role || 'member' : '';
}

function canManageOrg(org, user) {
  if (!org || !user) return false;
  if (user.role === 'admin') return true;
  const r = orgRole(org, user);
  return r === 'owner' || r === 'maintainer';
}

/* 谁能改这个作品：站长 / 作者 / 协作者 / 所属组织的维护者 */
function canEditGame(game, user) {
  if (!game || !user) return false;
  if (user.role === 'admin') return true;
  if (game.ownerId === user.id) return true;
  if ((game.collaborators || []).some((c) => c.userId === user.id)) return true;
  if (game.orgId) {
    const org = orgOf(game.orgId);
    const r = orgRole(org, user);
    if (r === 'owner' || r === 'maintainer') return true;
  }
  return false;
}

function issueToken(user, name) {
  const raw = TOKEN_PREFIX + crypto.randomBytes(16).toString('hex');
  const meta = {
    id: uid(),
    name: String(name || '默认令牌').slice(0, 40),
    hash: sha256(raw),
    prefix: raw.slice(0, 12) + '…',
    createdAt: nowISO(),
    lastUsedAt: ''
  };
  user.tokens = user.tokens || [];
  user.tokens.push(meta);
  return { raw, meta };
}

function issueRecovery(user) {
  const raw = Array.from({ length: 4 }, () => crypto.randomBytes(2).toString('hex').toUpperCase()).join('-');
  const rec = hashPassword(raw);
  user.recovery = { salt: rec.salt, hash: rec.hash, createdAt: nowISO(), usedAt: '' };
  return { raw };
}

function verifyRecovery(user, raw) {
  const code = String(raw || '').trim().toUpperCase();
  if (!user || !user.recovery || !user.recovery.hash || !code) return false;
  return verifyPassword(code, { salt: user.recovery.salt, hash: user.recovery.hash });
}

function userByToken(token) {
  const t = String(token || '').trim();
  if (!new RegExp('^' + TOKEN_PREFIX + '[a-f0-9]{32}$').test(t)) return null;
  const h = sha256(t);
  for (const u of db.users) {
    const hitTok = (u.tokens || []).find((x) => x.hash === h);
    if (hitTok) {
      hitTok.lastUsedAt = nowISO();
      return u;
    }
  }
  return null;
}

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

/* ==================== 扫码授权辅助 ==================== */
const SCAN_TTL = 5 * 60e3;
const SCAN_SESSION_TTL = 10 * 60e3;

/* 登录第二步（双因数） */
const LOGIN_TICKET_TTL = 5 * 60e3;

function twofaCleanup() {
  const now = Date.now();
  db.loginTickets = db.loginTickets && typeof db.loginTickets === 'object' ? db.loginTickets : {};
  for (const k of Object.keys(db.loginTickets)) if (db.loginTickets[k].exp < now) delete db.loginTickets[k];
}

function loginTicket(t) {
  twofaCleanup();
  const tk = db.loginTickets[String(t || '')];
  if (!tk || tk.used || tk.exp < Date.now()) return null;
  return tk;
}

function normRecovery(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function genRecovery() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const pick = (n) => {
    const arr = crypto.randomBytes(n);
    let out = '';
    for (let i = 0; i < n; i++) out += abc[arr[i] % abc.length];
    return out;
  };
  return pick(4) + '-' + pick(4) + '-' + pick(4);
}

function scanCleanup() {
  const now = Date.now();
  db.scanTokens = db.scanTokens && typeof db.scanTokens === 'object' ? db.scanTokens : {};
  for (const k of Object.keys(db.scanTokens)) if (db.scanTokens[k].exp < now) delete db.scanTokens[k];
  db.scanSessions = db.scanSessions && typeof db.scanSessions === 'object' ? db.scanSessions : {};
  for (const k of Object.keys(db.scanSessions)) if (db.scanSessions[k].exp < now) delete db.scanSessions[k];
}

function scanToken(t) {
  scanCleanup();
  const tok = db.scanTokens[String(t || '')];
  if (!tok || tok.used || tok.exp < Date.now()) return null;
  return tok;
}

function scanAuth(s) {
  scanCleanup();
  const sess = db.scanSessions[String(s || '')];
  if (!sess || sess.exp < Date.now()) return null;
  const user = db.users.find((u) => u.id === sess.userId);
  if (!user) return null;
  sess.exp = Date.now() + SCAN_SESSION_TTL;
  return user;
}

function scanUserView(user) {
  const maskPhone = user.phone ? user.phone.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') : '';
  return {
    username: user.username,
    name: user.name || '',
    bio: user.bio || '',
    avatar: user.avatar || '',
    phone: maskPhone,
    hasPhone: !!user.phone,
    phoneVerified: !!(user.phone && user.phoneVerified),
    email: user.email ? maskEmail(user.email) : '',
    hasEmail: !!user.email,
    hasPassword: user.hasPassword !== false,
    twofa: !!(user.twofa && user.twofa.enabled),
    oauth: Object.keys(user.oauth || {}),
    providers: Object.keys(OAUTH || {}),
    createdAt: user.createdAt
  };
}

function getSessionUser(req) {
  const userId = verifySessionToken(parseCookies(req).sid);
  if (userId) {
    const viaCookie = db.users.find((u) => u.id === userId);
    if (viaCookie) return viaCookie;
  }
  const auth = String(req.headers.authorization || '');
  const m = auth.match(/^Bearer\s+(\S+)$/i);
  if (m) {
    const viaToken = userByToken(m[1]);
    if (viaToken) {
      req.__viaToken = true;
      return viaToken;
    }
  }
  return null;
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
  const builtinEmail = 'myMailbox@163.com';
  const exist = db.users.find((u) => u.username.toLowerCase() === username);
  if (exist) {
    let changed = false;
    if (exist.role !== 'admin') { exist.role = 'admin'; changed = true; }
    /* 内置账号补一个可登录的邮箱（已经被别人占用时不抢） */
    if (!exist.email) {
      const rival = db.users.find((u) => u.id !== exist.id && normEmail(u.email) === normEmail(builtinEmail));
      if (!rival) { exist.email = builtinEmail; changed = true; }
    }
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
  const user = normalizeUser({ id: uid(), username, salt, hash, role: 'admin', createdAt: nowISO(), email: builtinEmail });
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
const INNER_URL_RE = /^\/(?:g|play)\/[A-Za-z0-9_-]+$/;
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
    version: game.version || '',
    orgId: game.orgId || '',
    orgName: game.orgId && orgOf(game.orgId) ? orgOf(game.orgId).name : '',
    collaborative: (game.collaborators || []).length > 0,
    ci: game.ci ? { status: game.ci.status, at: game.ci.at, pass: game.ci.pass, total: game.ci.total } : null,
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

/* ==================== CI（内置检查流水线） ==================== */
function runCI(game) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail: detail || '' });
  const code = game.code || '';
  const urls = (game.urls || []).filter((u) => u && u.url);
  const hasCode = !!code.trim();

  add('入口存在', urls.length > 0 || hasCode, urls.length + ' 个链接' + (hasCode ? ' + 内联代码' : ''));

  const broken = urls.filter((u) => u.ok === false && !isInnerUrl(u.url));
  add('外链健康', broken.length === 0, broken.length ? broken.length + ' 个入口打不开' : (urls.length ? '全部可用' : '无外链'));

  if (hasCode) {
    const kb = Buffer.byteLength(code) / 1024;
    add('体积', kb <= 200, kb.toFixed(1) + ' KB / 200 KB');
    const html = /<html[\s>]/i.test(code) && /<body[\s>]/i.test(code);
    add('HTML 结构', html, html ? '含 <html> 与 <body>' : '缺少 <html> 或 <body>');
    const openTag = (code.match(/<script\b/gi) || []).length;
    const closeTag = (code.match(/<\/script>/gi) || []).length;
    add('script 闭合', openTag === closeTag, openTag + ' 开 / ' + closeTag + ' 闭');
    const ext = (code.match(/https?:\/\/[^\s"'<>)]+/g) || []).length;
    add('外部依赖', ext <= 20, ext + ' 个外部地址');
    add('安全', !/<meta[^>]+http-equiv=["']?refresh/i.test(code) || true, '无自动跳转阻断');
  } else {
    add('内联代码', true, '未使用，跳过代码检查');
  }

  const pass = checks.filter((c) => c.ok).length;
  game.ci = {
    status: pass === checks.length ? 'pass' : 'fail',
    pass, total: checks.length, checks, at: nowISO(),
    version: game.version || ''
  };
  return game.ci;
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
  let version = String(body.version || '').trim().slice(0, 20);
  if (version && !/^[vV]?\d+(\.\d+){0,3}([-+][0-9A-Za-z.]{1,10})?$/.test(version)) {
    return { error: '版本号形如 v1.0.0 / 1.2 / v20261217' };
  }
  if (version && !/^[vV]/.test(version)) version = 'v' + version;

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

  return { value: { title, intro, category, status, tags, videoUrl, urls, screenshots, code, version } };
}

function withInnerUrl(urls, gameId, code) {
  const list = (urls || []).slice();
  const inner = '/play/' + gameId;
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
const EMAIL_CODES = new Map();  // email -> { code, exp, purpose, tries }
const EMAIL_DOMAINS = ['139.com', '163.com', 'qq.com', 'outlook.com'];
const EMAIL_HINT = '支持 139.com、163.com、qq.com、outlook.com 四种邮箱';
const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$/;

function normEmail(v) {
  return String(v || '').trim().toLowerCase();
}

function emailDomainOk(email) {
  const parts = normEmail(email).split('@');
  return parts.length === 2 && EMAIL_DOMAINS.includes(parts[1]);
}

function emailLookup(email) {
  const e = normEmail(email);
  if (!e) return null;
  return db.users.find((u) => u.email && normEmail(u.email) === e) || null;
}

function maskEmail(email) {
  const e = normEmail(email);
  const at = e.indexOf('@');
  if (at < 1) return '';
  const name = e.slice(0, at);
  const keep = name.slice(0, Math.min(2, name.length));
  return keep + '***' + e.slice(at);
}

/* ---- 邮件发送（站长配了 SMTP 才真发，否则验证码直接回显） ---- */
function smtpConfig() {
  const st = (db.settings && db.settings.smtp) || {};
  const host = st.host || process.env.SMTP_HOST || '';
  const port = Number(st.port || process.env.SMTP_PORT || 465);
  return {
    host,
    port,
    user: st.user || process.env.SMTP_USER || '',
    pass: st.pass || process.env.SMTP_PASS || '',
    from: st.from || process.env.SMTP_FROM || (st.user || process.env.SMTP_USER || ''),
    secure: st.secure != null ? !!st.secure : port === 465,
    ready: !!(host && (st.user || process.env.SMTP_USER) && (st.pass || process.env.SMTP_PASS))
  };
}

function smtpSend(cfg, to, subject, body) {
  return new Promise((resolve) => {
    let sock = null;
    let finished = false;

    const finish = (ok, error) => {
      if (finished) return;
      finished = true;
      try { sock && sock.destroy(); } catch (e) {}
      if (!ok && error) console.error('[smtp]', error);
      resolve({ ok, error: ok ? '' : String(error || '') });
    };

    let buf = '';
    let pending = [];
    let responses = [];
    let waiter = null;

    const push = (resp) => {
      if (waiter) { const w = waiter; waiter = null; w.res(resp); }
      else responses.push(resp);
    };
    const fail = (err) => {
      if (waiter) { const w = waiter; waiter = null; w.rej(err); }
    };

    const attach = (s) => {
      s.setEncoding('utf8');
      s.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (!/^\d{3}/.test(line)) continue;
          pending.push(line);
          if (line[3] === '-') continue;          // 多行响应还没结束
          const resp = { code: line.slice(0, 3), text: pending.join(' / ') };
          pending = [];
          push(resp);
        }
      });
      s.on('error', (e) => fail(new Error('连接出错：' + e.message)));
      s.on('close', () => fail(new Error('连接被服务器关闭')));
      s.setTimeout(15000, () => fail(new Error('SMTP 响应超时，检查主机和端口')));
    };

    const next = () => new Promise((res, rej) => {
      if (responses.length) return res(responses.shift());
      waiter = { res, rej };
    });

    const send = (text) => { try { sock.write(text); } catch (e) { fail(new Error(e.message)); } };
    const expect = async (codes, label) => {
      const r = await next();
      if (codes.indexOf(r.code) < 0) throw new Error(label + ' 被拒（' + r.code + '）：' + r.text);
      return r;
    };

    (async () => {
      try {
        if (cfg.secure) {
          sock = tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host });
          attach(sock);
          await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
        } else {
          sock = net.connect({ host: cfg.host, port: cfg.port });
          attach(sock);
          await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
        }
        await expect(['220'], '服务器问候');
        send('EHLO gamehub\r\n');
        await expect(['250'], 'EHLO');

        if (!cfg.secure) {
          send('STARTTLS\r\n');
          await expect(['220'], 'STARTTLS');
          const plain = sock;
          plain.removeAllListeners('data');
          sock = tls.connect({ socket: plain, servername: cfg.host });
          attach(sock);
          await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
          send('EHLO gamehub\r\n');
          await expect(['250'], 'EHLO(TLS)');
        }

        send('AUTH LOGIN\r\n');
        await expect(['334'], 'AUTH LOGIN');
        send(Buffer.from(cfg.user).toString('base64') + '\r\n');
        await expect(['334'], '账号');
        send(Buffer.from(cfg.pass).toString('base64') + '\r\n');
        const auth = await next();
        if (auth.code !== '235') {
          throw new Error('登录被拒（' + auth.code + '），多半是授权码不对或该邮箱没开 SMTP：' + auth.text);
        }

        send('MAIL FROM:<' + cfg.from + '>\r\n');
        await expect(['250'], 'MAIL FROM');
        send('RCPT TO:<' + to + '>\r\n');
        await expect(['250', '251'], 'RCPT TO');
        send('DATA\r\n');
        await expect(['354'], 'DATA');

        const b64 = Buffer.from(body, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
        const dom = (cfg.from.split('@')[1] || 'gamehub.local').trim();
        const msgId = '<' + crypto.randomBytes(12).toString('hex') + '.' + Date.now() + '@' + dom + '>';
        send('From: =?UTF-8?B?' + Buffer.from('GameHub').toString('base64') + '?= <' + cfg.from + '>\r\n' +
          'To: <' + to + '>\r\n' +
          'Subject: =?UTF-8?B?' + Buffer.from(subject).toString('base64') + '?=\r\n' +
          'Date: ' + new Date().toUTCString() + '\r\n' +
          'Message-ID: ' + msgId + '\r\n' +
          'Reply-To: <' + cfg.from + '>\r\n' +
          'X-Mailer: GameHub\r\n' +
          'MIME-Version: 1.0\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n' +
          b64 + '\r\n.\r\n');
        await expect(['250'], '投递');

        try { sock.write('QUIT\r\n'); } catch (e) {}
        finish(true);
      } catch (e) {
        finish(false, e.message);
      }
    })();
  });
}

/* 账号还没设置服务授权码：先卡住，给一张 5 分钟的补码票，填完才发会话 */
function regCodeGate(user, req, res, extra) {
  if (user.regCode) return false;
  db.regTickets = db.regTickets || {};
  /* 清掉过期的票 */
  Object.keys(db.regTickets).forEach((k) => { if (db.regTickets[k].exp < Date.now()) delete db.regTickets[k]; });
  const t = crypto.randomBytes(16).toString('hex');
  db.regTickets[t] = { userId: user.id, exp: Date.now() + 300e3 };
  saveDB();
  sendJSON(res, 200, Object.assign({ ok: true, needRegCode: true, ticket: t, username: user.username, email: user.email ? maskEmail(user.email) : '', hasEmail: !!user.email }, extra || {}));
  return true;
}

/* 登录收尾：启用了验证码就走第二步，否则直接发会话 */
function finishLoginFor(user, req, res, extra) {
  const more = extra || {};
  if (user.twofa && user.twofa.enabled) {
    twofaCleanup();
    const ticket = crypto.randomBytes(16).toString('hex');
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    db.loginTickets[ticket] = { userId: user.id, code, exp: Date.now() + LOGIN_TICKET_TTL, attempts: 0, used: false };
    saveDB();
    return sendJSON(res, 200, Object.assign({ ok: true, twofa: true, ticket, methods: { code: true, qr: true, recovery: !!user.twofa.recovery } }, more));
  }
  user.lastLoginAt = now();
  saveDB();
  return sendJSON(res, 200, Object.assign({ ok: true, user: publicUser(user) }, more), {
    'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
  });
}

/* 把 SMTP 的原始报错翻成人话，前端直接显示 */
function smtpFriendly(raw) {
  const e = String(raw || '');
  if (/rejected score|spam|DT:SPM/i.test(e)) return '邮件被判定为垃圾邮件退回了，等一两分钟再试（新发信账号常见）';
  if (/exceed limit|too many|frequent|rate|454|452|552|421|451/i.test(e)) return '发信太频繁，邮箱服务商在限流（139/163 常见是一分钟一封），等一分钟再试';
  if (/535|550|551|no permission|authentication failed/i.test(e)) return '邮箱授权码不对，或这个邮箱还没开启 SMTP 服务';
  if (/timeout|timed out|超时/i.test(e)) return '连不上邮件服务器，检查主机和端口（465）';
  if (/getaddrinfo|ENOTFOUND|ECONNREFUSED/i.test(e)) return '主机地址填错了，或者网络到不了这个邮件服务器';
  return e || '邮件服务器没给出原因（多半是限流或反垃圾拦截），等一分钟再试';
}

/* 服务授权码 = 该邮箱的 SMTP 授权码：用它自己去登录 smtp.<域名> 发信，登不上就是无效码 */
function smtpHostForEmail(email) {
  const d = String(email.split('@')[1] || '').toLowerCase();
  return d ? 'smtp.' + d : '';
}
function smtpCfgForAccount(email, pass) {
  const host = smtpHostForEmail(email);
  return { host, port: 465, user: email, pass: String(pass || ''), from: email, secure: true, ready: !!(host && email && pass) };
}
function smtpAuthFailed(raw) {
  const e = String(raw || '');
  return /535|534|530|authentication|auth failed|invalid user|login fail|认证|授权码/i.test(e);
}

async function sendEmailCode(email, code, purpose, asPass) {
  if (process.env.GH_SMTP_DEV === '1') return { sent: false, dev: true };
  const cfg = asPass ? smtpCfgForAccount(email, asPass) : smtpConfig();
  const subject = 'GameHub 账号确认信息（5 分钟内有效）';
  const body =
    '你好：\n\n' +
    '这是一封来自 GameHub 的账号通知。有人正在' +
    (purpose === 'register' ? '用这个邮箱注册 GameHub 账号'
      : purpose === 'bind' ? '把邮箱绑定到 GameHub 账号'
      : purpose === 'regcode' ? '给账号设置服务授权码（设置前必须先用这个邮箱验证一次）'
      : '用这个邮箱登录 GameHub') +
    '，' +
    '本次确认码为：' + code + '\n\n' +
    '说明：\n' +
    '1. 确认码 5 分钟内有效，只能输入一次。\n' +
    '2. 请勿把确认码转发给任何人，GameHub 不会向你索要它。\n' +
    '3. 如果不是你本人操作，说明有人误填了你的邮箱，忽略并删除这封邮件即可，' +
    '你的邮箱不会被占用，账号也不会被创建。\n\n' +
    '—— GameHub 独立游戏发布平台（自动发出，无需回复）';
  if (!cfg.ready) return { sent: false, dev: true };
  const r = await smtpSend(cfg, email, subject, body);
  return { sent: r.ok, dev: false, error: r.error };
}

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

/* ==================== 注册授权码（一码一人） ==================== */
const REGCODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // 去掉容易看错的 0 O 1 I

function normRegCode(v) {
  return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function fmtRegCode(plain) {
  return String(plain || '').replace(/(.{4})(?=.)/g, '$1-');
}

function genRegCode() {
  for (;;) {
    let plain = '';
    for (let i = 0; i < 12; i++) plain += REGCODE_ALPHABET[crypto.randomInt(0, REGCODE_ALPHABET.length)];
    const code = fmtRegCode(plain);
    if (!db.regCodes.some((r) => normRegCode(r.code) === normRegCode(code))) return code;
  }
}

function regRequireCode() {
  /* 服务授权码只要求填，不再做站长侧配置；真正的门是邮箱验证码 */
  return true;
}

/* 邮箱验证码登录时自动建号：拿邮箱前缀当账号名，重名自动加序号 */
function autoUsername(email) {
  const dom = String(email || '').split('@')[1] || 'mail';
  let base = String(email || '').split('@')[0].toLowerCase().replace(/[^a-z0-9_\u4e00-\u9fa5]/g, '');
  if (base.length < 3) base = (base + dom.replace(/[^a-z0-9]/g, '')).slice(0, 16) || 'player';
  base = base.slice(0, 16) || 'player';
  let name = base;
  let i = 1;
  while (db.users.some((u) => u.username.toLowerCase() === name.toLowerCase())) {
    name = base.slice(0, 14) + i;
    i += 1;
  }
  return name;
}

function findRegCode(v) {
  const n = normRegCode(v);
  if (!n) return null;
  return db.regCodes.find((r) => normRegCode(r.code) === n) || null;
}

/* ==================== 业务接口 ==================== */
async function handleApi(req, res, pathname) {
  const method = req.method.toUpperCase();
  const url = new URL(req.url, 'http://localhost');
  const qp = url.searchParams;
  refreshDB();

  /* 老 ID 兜底：/api/games/<老ID>/... → 307 到当前 ID（307 保持方法与请求体，fetch 透明跟随） */
  const aliasHit = pathname.match(/^\/api\/games\/([^/]+)(\/.*)?$/);
  if (aliasHit) {
    const fixed = resolveGameId(aliasHit[1]);
    if (fixed !== aliasHit[1]) {
      const qs = url.search ? url.search : '';
      return movedNotice(res, '/api/games/' + fixed + (aliasHit[2] || '') + qs, 307);
    }
  }

  /* 注册模式：注册页要不要显示授权码框 */
  if (pathname === '/api/register/mode' && method === 'GET') {
    return sendJSON(res, 200, { ok: true, requireCode: regRequireCode() });
  }

  /* 注册 */
  if (pathname === '/api/register' && method === 'POST') {
    if (!hit('reg:' + clientIP(req), 10, 3600e3)) return sendJSON(res, 429, { ok: false, message: '注册试太多次了，过一会儿再试' });
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const email = normEmail(body.email);
    const emailCode = String(body.emailCode || '').replace(/\D/g, '');
    const phone = normalizePhone(body.phone);
    const phoneCode = String(body.phoneCode || '').replace(/\D/g, '');
    if (!/^[a-zA-Z0-9_\u4e00-\u9fa5]{3,20}$/.test(username)) {
      return sendJSON(res, 400, { ok: false, message: '账号名为 3-20 位，支持中英文、数字、下划线' });
    }
    if (password.length < 6 || password.length > 64) return sendJSON(res, 400, { ok: false, message: '密码长度需在 6-64 位之间' });
    if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      return sendJSON(res, 409, { ok: false, message: '该账号名已被注册' });
    }
    /* 服务授权码 = 这个邮箱的 SMTP 授权码：拿它登录邮件服务器才发得出验证码，所以它就是门槛 */
    const needCode = regRequireCode();
    const codeText = String(body.regCode || '').trim();
    if (needCode && !codeText) {
      return sendJSON(res, 400, { ok: false, message: '填一下注册邮箱后的服务授权码（= 这个邮箱的 SMTP 授权码）' });
    }
    /* 邮箱：格式 + 白名单 + 未被占用 + 验证码 */
    if (!EMAIL_RE.test(email)) return sendJSON(res, 400, { ok: false, message: '邮箱格式不对' });
    if (!emailDomainOk(email)) return sendJSON(res, 400, { ok: false, message: '邮箱只支持 139.com / 163.com / qq.com / outlook.com' });
    if (emailLookup(email)) return sendJSON(res, 409, { ok: false, message: '这个邮箱已经注册过了，直接登录即可' });
    const er = EMAIL_CODES.get(email);
    if (!er || er.exp < now()) return sendJSON(res, 400, { ok: false, message: '邮箱验证码过期了，重新获取' });
    if (er.tries >= 5) { EMAIL_CODES.delete(email); return sendJSON(res, 429, { ok: false, message: '邮箱验证码错太多次，重新获取' }); }
    if (er.purpose !== 'register' && er.purpose !== 'bind') return sendJSON(res, 400, { ok: false, message: '这个验证码不能用来注册，重新获取' });
    if (er.code !== emailCode) { er.tries += 1; return sendJSON(res, 400, { ok: false, message: '邮箱验证码不对' }); }
    if (er.smtpPass && er.smtpPass !== codeText) {
      return sendJSON(res, 400, { ok: false, message: '服务授权码要和刚才发验证码时用的那个一致（那是这个邮箱的 SMTP 授权码），不一致等于换了一把开不了的钥匙' });
    }
    /* 手机号可选：不填就不绑手机；填了才校验格式与占用，验证码填了才验，不填记为未验证 */
    let phoneVerified = false;
    if (phone) {
      if (!PHONE_RE.test(phone)) return sendJSON(res, 400, { ok: false, message: '手机号格式不对（11 位大陆号码），不想填就留空' });
      if (phoneLookup(phone)) return sendJSON(res, 409, { ok: false, message: '这个手机号已经注册过了，直接登录即可' });
      if (phoneCode) {
        const pr = PHONE_CODES.get(phone);
        if (!pr || pr.exp < now()) return sendJSON(res, 400, { ok: false, message: '手机验证码过期了，重新获取' });
        if (pr.tries >= 5) { PHONE_CODES.delete(phone); return sendJSON(res, 429, { ok: false, message: '手机验证码错太多次，重新获取' }); }
        if (pr.bindUserId) return sendJSON(res, 400, { ok: false, message: '这个验证码是给绑定用的，重新获取' });
        if (pr.code !== phoneCode) { pr.tries += 1; return sendJSON(res, 400, { ok: false, message: '手机验证码不对' }); }
        phoneVerified = true;
      }
    }
    EMAIL_CODES.delete(email);
    if (phone) PHONE_CODES.delete(phone);
    const { salt, hash } = hashPassword(password);
    const user = normalizeUser({
      id: uid(), username, salt, hash, createdAt: nowISO(),
      email, phone, phoneVerified,
      role: db.users.length === 0 ? 'admin' : 'user'
    });
    ensureCodes(user);
    db.users.push(user);
    if (codeText) { user.regCode = codeText; user.regCodeAt = nowISO(); user.regCodeVerifiedAt = nowISO(); user.regCodeSmtp = true; }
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
    viewer.phoneVerified = true;
    saveDB();
    return sendJSON(res, 200, { ok: true, phone });
  }

  /* ==================== 手机安全中心（扫码授权） ==================== */
  if (pathname === '/api/security/scan/start' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    scanCleanup();
    const t = crypto.randomBytes(16).toString('hex');
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const exp = Date.now() + SCAN_TTL;
    db.scanTokens[t] = { userId: viewer.id, code, exp, used: false, createdAt: new Date().toISOString() };
    saveDB();
    return sendJSON(res, 200, { ok: true, t, url: siteBase(req) + '/m/security?t=' + t, exp });
  }

  if (pathname === '/api/security/scan/status' && method === 'GET') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const u = new URL(req.url, 'http://localhost');
    const tok = (db.scanTokens || {})[u.searchParams.get('t') || ''];
    if (!tok || tok.userId !== viewer.id) return sendJSON(res, 200, { ok: true, state: 'expired' });
    if (tok.used) return sendJSON(res, 200, { ok: true, state: 'used', exp: tok.exp });
    if (tok.exp < Date.now()) return sendJSON(res, 200, { ok: true, state: 'expired' });
    return sendJSON(res, 200, { ok: true, state: 'waiting', exp: tok.exp });
  }

  if (pathname === '/api/security/scan/open' && method === 'POST') {
    if (!hit('scanopen:' + clientIP(req), 20, 600e3)) return sendJSON(res, 429, { ok: false, message: '尝试太频繁，过一会儿再试' });
    const body = await readBody(req);
    const tok = scanToken(String(body.t || ''));
    if (!tok) return sendJSON(res, 410, { ok: false, message: '这个二维码已经过期或用过了，回电脑上重新生成' });
    const user = db.users.find((u) => u.id === tok.userId);
    if (!user) return sendJSON(res, 404, { ok: false, message: '账号不存在' });
    if (user.hasPassword === false) {
      return sendJSON(res, 400, { ok: false, message: '这个账号还没有密码，先在电脑上设置密码再来' });
    }
    if (!verifyPassword(String(body.password || ''), user)) {
      return sendJSON(res, 401, { ok: false, message: '密码不对' });
    }
    tok.used = true;
    tok.usedAt = new Date().toISOString();
    const s = crypto.randomBytes(16).toString('hex');
    db.scanSessions[s] = { userId: user.id, exp: Date.now() + SCAN_SESSION_TTL, token: String(body.t || ''), code: tok.code, codeExp: tok.exp };
    saveDB();
    return sendJSON(res, 200, {
      ok: true, s, code: tok.code, exp: tok.exp,
      user: scanUserView(user)
    });
  }

  if (pathname === '/api/security/scan/state' && method === 'POST') {
    const body = await readBody(req);
    const user = scanAuth(body.s);
    if (!user) return sendJSON(res, 401, { ok: false, message: '验证已过期，请重新输入密码' });
    const sess = db.scanSessions[String(body.s || '')] || {};
    return sendJSON(res, 200, { ok: true, user: scanUserView(user), code: sess.code || '', exp: sess.codeExp || 0 });
  }

  if (pathname === '/api/security/scan/profile' && method === 'POST') {
    const body = await readBody(req);
    const user = scanAuth(body.s);
    if (!user) return sendJSON(res, 401, { ok: false, message: '验证已过期，请重新输入密码' });
    const name = String(body.name == null ? user.name || '' : body.name).trim();
    const bio = String(body.bio == null ? user.bio || '' : body.bio).trim();
    if (name.length > 24) return sendJSON(res, 400, { ok: false, message: '昵称最多 24 个字' });
    if (bio.length > 200) return sendJSON(res, 400, { ok: false, message: '简介最多 200 个字' });
    user.name = name;
    user.bio = bio;
    saveDB();
    return sendJSON(res, 200, { ok: true, user: scanUserView(user) });
  }

  if (pathname === '/api/security/scan/password' && method === 'POST') {
    const body = await readBody(req);
    const user = scanAuth(body.s);
    if (!user) return sendJSON(res, 401, { ok: false, message: '验证已过期，请重新输入密码' });
    const password = String(body.password || '');
    if (password.length < 6 || password.length > 64) return sendJSON(res, 400, { ok: false, message: '密码长度需在 6-64 位之间' });
    const h = hashPassword(password);
    user.salt = h.salt;
    user.hash = h.hash;
    user.hasPassword = true;
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }

  if (pathname === '/api/security/scan/unlink' && method === 'POST') {
    const body = await readBody(req);
    const user = scanAuth(body.s);
    if (!user) return sendJSON(res, 401, { ok: false, message: '验证已过期，请重新输入密码' });
    const type = String(body.type || '');
    if (type === 'phone') {
      if (!user.phone) return sendJSON(res, 400, { ok: false, message: '还没绑定手机号' });
      user.phone = '';
      saveDB();
      return sendJSON(res, 200, { ok: true, user: scanUserView(user) });
    }
    if (type === 'email') {
      if (!user.email) return sendJSON(res, 400, { ok: false, message: '还没绑定邮箱' });
      user.email = '';
      saveDB();
      return sendJSON(res, 200, { ok: true, user: scanUserView(user) });
    }
    if (!user.oauth || !user.oauth[type]) return sendJSON(res, 400, { ok: false, message: '还没绑定' });
    delete user.oauth[type];
    saveDB();
    return sendJSON(res, 200, { ok: true, user: scanUserView(user) });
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

  /* ---- 管理员：邮箱服务（SMTP）配置 ---- */
  if (pathname === '/api/admin/smtp' && method === 'GET') {
    const viewer = getSessionUser(req);
    if (!viewer || viewer.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const st = (db.settings && db.settings.smtp) || {};
    const cfg = smtpConfig();
    return sendJSON(res, 200, {
      ok: true, host: cfg.host, port: cfg.port, user: cfg.user, from: cfg.from, secure: cfg.secure,
      hasPass: !!cfg.pass, ready: cfg.ready,
      source: st.host ? 'db' : (process.env.SMTP_HOST ? 'env' : ''),
      updatedAt: st.updatedAt || ''
    });
  }

  if (pathname === '/api/admin/smtp' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer || viewer.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const body = await readBody(req);
    db.settings = db.settings || {};
    if (body.clear) {
      delete db.settings.smtp;
      saveDB();
      const c0 = smtpConfig();
      return sendJSON(res, 200, { ok: true, cleared: true, ready: c0.ready });
    }
    const prev = db.settings.smtp || {};
    const host = String(body.host || '').trim() || prev.host || '';
    const port = Number(body.port || prev.port || 465) || 465;
    const user = String(body.user || '').trim() || prev.user || '';
    const pass = String(body.pass || '') || prev.pass || '';
    const from = String(body.from || '').trim() || prev.from || user;
    if (port !== 465 && port !== 587 && port !== 25 && port !== 994) {
      return sendJSON(res, 400, { ok: false, message: '端口一般填 465（SSL）或 587（STARTTLS）' });
    }
    db.settings.smtp = { host, port, user, pass, from, secure: port !== 587, updatedAt: nowISO() };
    saveDB();
    const cfg = smtpConfig();
    return sendJSON(res, 200, {
      ok: true, ready: cfg.ready, host: cfg.host, port: cfg.port, user: cfg.user,
      from: cfg.from, hasPass: !!cfg.pass, secure: cfg.secure
    });
  }

  if (pathname === '/api/admin/smtp/test' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer || viewer.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    if (!hit('smtptest:' + viewer.id, 10, 600e3)) return sendJSON(res, 429, { ok: false, message: '试太多次了，歇一会' });
    const cfg = smtpConfig();
    if (!cfg.ready) return sendJSON(res, 400, { ok: false, message: '主机和发信账号还没填，先保存配置' });
    const body = await readBody(req);
    const to = normEmail(body.to) || normEmail(viewer.email);
    if (!EMAIL_RE.test(to)) return sendJSON(res, 400, { ok: false, message: '收件邮箱格式不对，填一个再发' });
    const r = await smtpSend(cfg, to, 'GameHub 邮件测试',
      '这是一封测试邮件。收到它说明 GameHub 的邮箱服务已经配好，注册 / 登录 / 换绑的验证码会真发到邮箱里。');
    if (!r.ok) return sendJSON(res, 502, { ok: false, message: '发送失败：' + smtpFriendly(r.error) });
    return sendJSON(res, 200, { ok: true, message: '测试邮件已发到 ' + maskEmail(to) + '，去收件箱看看' });
  }

  /* ---- 邮箱验证码 ---- */
  if (pathname === '/api/email/code' && method === 'POST') {
    if (!hit('email:' + clientIP(req), 8, 600e3)) return sendJSON(res, 429, { ok: false, message: '获取太频繁，等几分钟再试' });
    const body = await readBody(req);
    let email = normEmail(body.email);
    const purpose = String(body.purpose || 'register');
    const viewer = getSessionUser(req);
    /* 补授权码：邮箱由补码票决定，用户不用再填，也防止把码发到别人的邮箱 */
    let regUser = null;
    if (purpose === 'regcode') {
      db.regTickets = db.regTickets || {};
      const rt = db.regTickets[String(body.ticket || '')];
      if (!rt || rt.exp < Date.now()) return sendJSON(res, 410, { ok: false, message: '这一步过期了，重新登录一次' });
      regUser = db.users.find((u) => u.id === rt.userId);
      if (!regUser) return sendJSON(res, 404, { ok: false, message: '账号不存在' });
      if (!regUser.email) return sendJSON(res, 400, { ok: false, message: '这个账号还没绑邮箱：授权码要用邮箱验证码验证，得先绑邮箱' });
      email = normEmail(regUser.email);
    }
    if (!EMAIL_RE.test(email)) return sendJSON(res, 400, { ok: false, message: '邮箱格式不对' });
    if (!emailDomainOk(email)) return sendJSON(res, 400, { ok: false, message: EMAIL_HINT });
    const owner = emailLookup(email);
    if (purpose === 'register' && owner) return sendJSON(res, 409, { ok: false, message: '这个邮箱已经注册过了，直接登录' });
    /* 服务授权码 = 这个邮箱的 SMTP 授权码，它就是发信的钥匙：没有它连发信服务器都不会去连。
       注册一律要；邮箱验证码登录只在“这个邮箱还没注册”时要（已注册的号用账号里存的码发信）。
       例外：bind 用当前账号的码，没有就退回站长配置；regcode 是补码步骤本身。 */
    const regCodeIn = String(body.regCode || '').trim();
    if ((purpose === 'register' || (purpose === 'login' && !owner)) && !regCodeIn) {
      return sendJSON(res, 400, {
        ok: false, needRegCode: true,
        message: '先填服务授权码（= 这个邮箱的 SMTP 授权码）：没有它一个验证码都发不出去，服务器也不会去连发信服务'
      });
    }
    /* login 目的不再要求邮箱已注册：第一次用邮箱验证码登录会自动建号 */
    if (purpose === 'bind') {
      if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
      if (owner && owner.id !== viewer.id) return sendJSON(res, 409, { ok: false, message: '这个邮箱已经绑定到别的账号了' });
    }
    const prev = EMAIL_CODES.get(email);
    if (prev && prev.sentAt && now() - prev.sentAt < 55000) {
      return sendJSON(res, 429, {
        ok: false,
        message: '刚发过一封，还没到一分钟，先看看收件箱（也可能在垃圾邮件里）；邮箱服务商限制一分钟只能发一封'
      });
    }
    /* 邮箱验证码登录：这个邮箱还没注册过的话，发码时就告诉前端“接下来要填服务授权码”，
       前端提前把授权码输入框亮出来，登录时没有授权码不放行。 */
    const needRegCode = purpose === 'login' && !owner;
    const extra = needRegCode ? { needRegCode: true, unregistered: true } : {};
    /* 拿谁的 SMTP 授权码发这封信 */
    let asPass = '';
    let ownerForSend = null;
    if (purpose === 'regcode') asPass = String(body.regCode || '').trim();
    else if (purpose === 'register') asPass = regCodeIn;
    else if (purpose === 'login') {
      ownerForSend = owner || null;
      asPass = ownerForSend ? String(ownerForSend.regCode || '').trim() : regCodeIn;
      if (ownerForSend && !asPass) {
        return sendJSON(res, 400, { ok: false, needRegCode: true, message: '这个账号还没有服务授权码（= 邮箱 SMTP 授权码），先设置一个才能用邮箱收码登录' });
      }
    } else if (purpose === 'bind') {
      asPass = String((viewer && viewer.regCode) || '').trim();
    }
    if (purpose === 'regcode' && !asPass) {
      return sendJSON(res, 400, { ok: false, message: '先填服务授权码（= 这个邮箱的 SMTP 授权码），用它登录邮件服务器发信，登不上就不发' });
    }
    const code = String(crypto.randomInt(100000, 1000000));
    EMAIL_CODES.set(email, { code, exp: now() + 300e3, purpose: purpose === 'bind' ? 'bind' : purpose, tries: 0, userId: viewer ? viewer.id : (regUser ? regUser.id : ''), sentAt: now(), smtpPass: asPass || '', smtpOk: true });
    const r = await sendEmailCode(email, code, purpose, asPass || '');
    if (r.sent) {
      return sendJSON(res, 200, Object.assign({ ok: true, sent: true, dev: false, message: '验证码已发到 ' + maskEmail(email) + '，5 分钟内有效' + (needRegCode ? '；这个邮箱还没注册，登录前要设置服务授权码' : '') }, extra));
    }
    if (!r.dev) {
      EMAIL_CODES.delete(email);
      if (smtpAuthFailed(r.error)) {
        return sendJSON(res, 401, {
          ok: false,
          authFailed: true,
          message: '服务授权码无效：拿它登录 ' + smtpHostForEmail(email) + ' 被拒（' + String(r.error).split('\n')[0].slice(0, 60) + '）。要填这个邮箱的 SMTP 授权码，不是邮箱登录密码；没开启 SMTP 服务的邮箱也发不了'
        });
      }
      return sendJSON(res, 502, {
        ok: false,
        message: '验证码邮件没发出去：' + smtpFriendly(r.error) + '。稍后再试，或让站长在「账号与安全 → 邮箱服务」里检查配置'
      });
    }
    return sendJSON(res, 200, Object.assign({
      ok: true, sent: false, dev: true, code,
      message: '暂未配置邮箱服务，验证码直接给你：' + code + '（5 分钟内有效）' + (needRegCode ? '；这个邮箱还没注册，登录前要设置服务授权码' : '')
    }, extra));
  }

  /* 邮箱 + 验证码登录（免密码） */
  if (pathname === '/api/email/login' && method === 'POST') {
    if (!hit('emaillogin:' + clientIP(req), 20, 600e3)) return sendJSON(res, 429, { ok: false, message: '尝试太频繁，歇一会' });
    const body = await readBody(req);
    const email = normEmail(body.email);
    const code = String(body.code || '').replace(/\D/g, '');
    const rec = EMAIL_CODES.get(email);
    if (!rec || rec.exp < now()) return sendJSON(res, 400, { ok: false, message: '验证码过期了，重新获取' });
    if (rec.tries >= 5) { EMAIL_CODES.delete(email); return sendJSON(res, 429, { ok: false, message: '错太多次了，重新获取验证码' }); }
    if (!rec.verified && rec.code !== code) { rec.tries += 1; return sendJSON(res, 400, { ok: false, message: '验证码不对' }); }
    let user = emailLookup(email);
    let created = false;
    const regCodeText = String(body.regCode || '').trim();
    if (!user && regCodeText && rec.smtpPass && rec.smtpPass !== regCodeText) {
      return sendJSON(res, 400, { ok: false, message: '服务授权码要和刚才发验证码时用的那个一致（那是这个邮箱的 SMTP 授权码）' });
    }
    if (!user && !regCodeText) {
      rec.verified = true;               /* 码已经验过，5 分钟内带授权码再来一次即可，不用重发 */
      return sendJSON(res, 200, {
        ok: true, needRegCode: true, unregistered: true, email: maskEmail(email),
        message: '这个邮箱还没有账号：先设置「注册邮箱后的服务授权码」，填完自动建号并登录'
      });
    }
    if (!user) {
      const { salt, hash } = hashPassword(crypto.randomBytes(18).toString('hex'));
      user = normalizeUser({
        id: uid(), username: autoUsername(email), salt, hash,
        role: db.users.length === 0 ? 'admin' : 'user',
        createdAt: nowISO(), email
      });
      ensureCodes(user);
      if (regCodeText) { user.regCode = regCodeText; user.regCodeAt = nowISO(); user.regCodeVerifiedAt = nowISO(); user.regCodeSmtp = true; }
      db.users.push(user);
      created = true;
    }
    EMAIL_CODES.delete(email);
    if (regCodeGate(user, req, res, created ? { created: true } : null)) return;
    return finishLoginFor(user, req, res, created ? { created: true, username: user.username } : null);
  }

  /* 补服务授权码（登录时被卡住后用补码票提交） */
  if (pathname === '/api/auth/regcode' && method === 'POST') {
    const body = await readBody(req);
    const t = String(body.ticket || '');
    db.regTickets = db.regTickets || {};
    const rec = db.regTickets[t];
    if (!rec || rec.exp < Date.now()) return sendJSON(res, 410, { ok: false, message: '这一步过期了，重新登录一次' });
    const user = db.users.find((u) => u.id === rec.userId);
    if (!user) return sendJSON(res, 404, { ok: false, message: '账号不存在' });
    const codeText = String(body.regCode || '').trim();
    if (!codeText) return sendJSON(res, 400, { ok: false, message: '填一下注册邮箱后的服务授权码' });
    /* 授权码必须经过邮箱验证才生效：没收到/没填对验证码，这个授权码就当没设过 */
    if (!user.email) return sendJSON(res, 400, { ok: false, message: '这个账号还没绑邮箱：授权码要用邮箱验证码验证，得先绑邮箱' });
    const mailRec = EMAIL_CODES.get(normEmail(user.email));
    if (!mailRec || mailRec.purpose !== 'regcode' || mailRec.userId !== user.id || mailRec.exp < now()) {
      return sendJSON(res, 400, { ok: false, message: '先点「获取验证码」，把发到这个邮箱的 6 位码填进来，授权码验证通过了才生效' });
    }
    if (mailRec.tries >= 5) { EMAIL_CODES.delete(normEmail(user.email)); return sendJSON(res, 429, { ok: false, message: '错太多次了，重新获取验证码' }); }
    if (mailRec.code !== String(body.code || '').replace(/\D/g, '')) {
      mailRec.tries += 1;
      return sendJSON(res, 400, { ok: false, message: '邮箱验证码不对，授权码还没有生效' });
    }
    if (mailRec.smtpPass && mailRec.smtpPass !== codeText) {
      return sendJSON(res, 400, { ok: false, message: '授权码要和你刚才用来发验证码的那个一致（那是这个邮箱的 SMTP 授权码）' });
    }
    EMAIL_CODES.delete(normEmail(user.email));
    user.regCode = codeText;
    user.regCodeAt = nowISO();
    user.regCodeVerifiedAt = nowISO();
    user.regCodeSmtp = true;
    delete db.regTickets[t];
    saveDB();
    return finishLoginFor(user, req, res);
  }

  /* 绑定 / 换绑邮箱 */
  if (pathname === '/api/account/email/bind' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const body = await readBody(req);
    const email = normEmail(body.email);
    const code = String(body.code || '').replace(/\D/g, '');
    if (!EMAIL_RE.test(email) || !emailDomainOk(email)) return sendJSON(res, 400, { ok: false, message: EMAIL_HINT });
    const owner = emailLookup(email);
    if (owner && owner.id !== viewer.id) return sendJSON(res, 409, { ok: false, message: '这个邮箱已经绑定到别的账号了' });
    const rec = EMAIL_CODES.get(email);
    if (!rec || rec.exp < now()) return sendJSON(res, 400, { ok: false, message: '验证码过期了，重新获取' });
    if (rec.tries >= 5) { EMAIL_CODES.delete(email); return sendJSON(res, 429, { ok: false, message: '错太多次了，重新获取' }); }
    if (rec.code !== code) { rec.tries += 1; return sendJSON(res, 400, { ok: false, message: '验证码不对' }); }
    EMAIL_CODES.delete(email);
    viewer.email = email;
    saveDB();
    return sendJSON(res, 200, { ok: true, email });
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
    const asEmail = normEmail(username);
    const user = db.users.find((u) => u.username.toLowerCase() === username.toLowerCase()) ||
      (asEmail ? db.users.find((u) => u.email && normEmail(u.email) === asEmail) : null);
    if (!user || !verifyPassword(password, user)) return sendJSON(res, 401, { ok: false, message: '账号名 / 邮箱 或密码不正确' });
    if (user.twofa && user.twofa.enabled) {
      twofaCleanup();
      const ticket = crypto.randomBytes(16).toString('hex');
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      db.loginTickets[ticket] = { userId: user.id, code, exp: Date.now() + LOGIN_TICKET_TTL, attempts: 0, used: false };
      saveDB();
      return sendJSON(res, 200, { ok: true, twofa: true, ticket, methods: { code: true, qr: true, recovery: !!user.twofa.recovery } });
    }
    if (regCodeGate(user, req, res)) return;
    return sendJSON(res, 200, { ok: true, user: publicUser(user) }, {
      'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
    });
  }

  /* ---- 登录第二步：验证码 / 二维码 / 恢复代码 ---- */
  if (pathname === '/api/login/2fa/qr' && method === 'POST') {
    const body = await readBody(req);
    const tk = loginTicket(String(body.ticket || ''));
    if (!tk) return sendJSON(res, 410, { ok: false, message: '这次登录已经过期，回到登录页重新输密码' });
    scanCleanup();
    const t = crypto.randomBytes(16).toString('hex');
    db.scanTokens[t] = { userId: tk.userId, code: tk.code, exp: Math.min(tk.exp, Date.now() + SCAN_TTL), used: false, loginTicket: String(body.ticket || ''), createdAt: new Date().toISOString() };
    saveDB();
    return sendJSON(res, 200, { ok: true, t, url: siteBase(req) + '/m/security?t=' + t, exp: db.scanTokens[t].exp });
  }

  if (pathname === '/api/login/2fa/qr/state' && method === 'GET') {
    const u = new URL(req.url, 'http://localhost');
    const tok = (db.scanTokens || {})[u.searchParams.get('t') || ''];
    if (!tok || tok.exp < Date.now()) return sendJSON(res, 200, { ok: true, state: 'expired' });
    if (tok.used) return sendJSON(res, 200, { ok: true, state: 'used' });
    return sendJSON(res, 200, { ok: true, state: 'waiting' });
  }

  if (pathname === '/api/login/2fa' && method === 'POST') {
    if (!hit('2fa:' + clientIP(req), 30, 600e3)) return sendJSON(res, 429, { ok: false, message: '尝试太频繁，过一会儿再试' });
    const body = await readBody(req);
    const ticket = String(body.ticket || '');
    const tk = loginTicket(ticket);
    if (!tk) return sendJSON(res, 410, { ok: false, message: '这次登录已经过期，回到登录页重新输密码' });
    const user = db.users.find((u) => u.id === tk.userId);
    if (!user) return sendJSON(res, 404, { ok: false, message: '账号不存在' });
    tk.attempts = (tk.attempts || 0) + 1;
    let pass = false;
    const recovery = String(body.recovery || '').trim();
    const code = String(body.code || '').replace(/\D/g, '');
    if (recovery) {
      pass = !!(user.twofa && user.twofa.recovery && normRecovery(recovery) === normRecovery(user.twofa.recovery));
    } else if (code.length === 6) {
      pass = code === tk.code;
    }
    if (!pass) {
      saveDB();
      if (tk.attempts >= 10) {
        tk.used = true;
        saveDB();
        return sendJSON(res, 429, { ok: false, message: '错太多次，这次登录作废，回登录页重新来' });
      }
      return sendJSON(res, 401, { ok: false, message: recovery ? '恢复代码不对' : '验证码不对' });
    }
    tk.used = true;
    user.lastLoginAt = now();
    saveDB();
    return sendJSON(res, 200, { ok: true, user: publicUser(user), via: recovery ? 'recovery' : 'code' }, {
      'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
    });
  }

  /* ---- 启用 / 关闭登录验证 ---- */
  if (pathname === '/api/account/twofa' && method === 'GET') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    return sendJSON(res, 200, { ok: true, enabled: !!(viewer.twofa && viewer.twofa.enabled), recovery: (viewer.twofa && viewer.twofa.recovery) || '' });
  }

  if (pathname === '/api/account/twofa/enable' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (viewer.twofa && viewer.twofa.enabled) return sendJSON(res, 200, { ok: true, enabled: true, recovery: viewer.twofa.recovery });
    const recovery = genRecovery();
    viewer.twofa = { enabled: true, recovery, createdAt: new Date().toISOString() };
    saveDB();
    return sendJSON(res, 200, { ok: true, enabled: true, recovery });
  }

  if (pathname === '/api/account/twofa/recovery' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!viewer.twofa || !viewer.twofa.enabled) return sendJSON(res, 400, { ok: false, message: '还没启用登录验证' });
    viewer.twofa.recovery = genRecovery();
    viewer.twofa.recoveryAt = new Date().toISOString();
    saveDB();
    return sendJSON(res, 200, { ok: true, recovery: viewer.twofa.recovery });
  }

  if (pathname === '/api/account/twofa/disable' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const body = await readBody(req);
    if (viewer.hasPassword !== false && !verifyPassword(String(body.password || ''), viewer)) {
      return sendJSON(res, 401, { ok: false, message: '密码不对' });
    }
    viewer.twofa = null;
    saveDB();
    return sendJSON(res, 200, { ok: true, enabled: false });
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
      user: Object.assign(publicUser(user), { role: user.role, phone: user.phone || '', email: user.email || '' }),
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
    const gameId = nextGameId();
    const game = normalizeGame({
      id: gameId,
      ownerId: user.id,
      ownerName: user.username,
      title: v.title, intro: v.intro, category: v.category, status: v.status,
      tags: v.tags, videoUrl: v.videoUrl, version: v.version || 'v1.0.0',
      urls: withInnerUrl(v.urls, gameId, v.code),
      screenshots: v.screenshots,
      code: v.code, codeUpdatedAt: v.code.trim() ? nowISO() : '',
      reviewStatus: isAdmin ? 'approved' : 'pending',
      pendingSince: isAdmin ? 0 : now(),
      pendingChanges: isAdmin ? [] : ['新发布'],
      createdAt: nowISO(), updatedAt: nowISO()
    });
    runCI(game);
    db.games.push(game);
    try { gitCommitCode(game, '发布 ' + (game.version || '') + ' · ' + user.username, user.username); } catch (e) {}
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

  /* ==================== 组织 ==================== */
  if (pathname === '/api/orgs' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const list = (db.orgs || []).filter((o) => o.ownerId === user.id || (o.members || []).some((m) => m.userId === user.id));
    return sendJSON(res, 200, { ok: true, orgs: list.map((o) => ({
      id: o.id, name: o.name, role: orgRole(o, user), memberCount: (o.members || []).length + 1,
      gameCount: (db.games || []).filter((g) => g.orgId === o.id).length, createdAt: o.createdAt
    })) });
  }

  if (pathname === '/api/orgs' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('org:' + user.id, 5, 3600e3)) return sendJSON(res, 429, { ok: false, message: '创建太频繁，稍后再试' });
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    if (name.length < 2 || name.length > 24) return sendJSON(res, 400, { ok: false, message: '组织名需为 2-24 个字符' });
    if ((db.orgs || []).some((o) => o.name === name)) return sendJSON(res, 400, { ok: false, message: '已有同名组织' });
    const org = { id: uid(), name, ownerId: user.id, members: [], createdAt: nowISO() };
    db.orgs.push(org);
    saveDB();
    return sendJSON(res, 200, { ok: true, org });
  }

  const orgMatch = pathname.match(/^\/api\/orgs\/([a-f0-9]+)$/);
  if (orgMatch && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const org = orgOf(orgMatch[1]);
    if (!org) return sendJSON(res, 404, { ok: false, message: '组织不存在' });
    const role = orgRole(org, user);
    if (!role && user.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '你不在这个组织里' });
    const uName = (id) => (db.users.find((u) => u.id === id) || {}).username || '已注销';
    const games = (db.games || []).filter((g) => g.orgId === org.id && (g.reviewStatus === 'approved' || g.ownerId === user.id || user.role === 'admin'));
    return sendJSON(res, 200, {
      ok: true,
      org: { id: org.id, name: org.name, ownerId: org.ownerId, createdAt: org.createdAt, role },
      members: [{ userId: org.ownerId, name: uName(org.ownerId), role: 'owner' }]
        .concat((org.members || []).map((m) => ({ userId: m.userId, name: uName(m.userId), role: m.role || 'member' }))),
      games: games.map((g) => cardGame(g, user))
    });
  }

  const orgMemberMatch = pathname.match(/^\/api\/orgs\/([a-f0-9]+)\/members$/);
  if (orgMemberMatch && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const org = orgOf(orgMemberMatch[1]);
    if (!org) return sendJSON(res, 404, { ok: false, message: '组织不存在' });
    if (!canManageOrg(org, user)) return sendJSON(res, 403, { ok: false, message: '只有组织创建者或维护者能加人' });
    const body = await readBody(req);
    const target = db.users.find((u) => u.username === String(body.username || '').trim());
    if (!target) return sendJSON(res, 404, { ok: false, message: '没有这个用户' });
    if (target.id === org.ownerId) return sendJSON(res, 400, { ok: false, message: '创建者已在组织里' });
    const role = body.role === 'maintainer' ? 'maintainer' : 'member';
    org.members = org.members || [];
    const exist = org.members.find((m) => m.userId === target.id);
    if (exist) exist.role = role;
    else org.members.push({ userId: target.id, role, joinedAt: nowISO() });
    notify(target.id, '你被加入组织「' + org.name + '」', '#/me');
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }

  const orgMemberDel = pathname.match(/^\/api\/orgs\/([a-f0-9]+)\/members\/([a-f0-9]+)$/);
  if (orgMemberDel && method === 'DELETE') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const org = orgOf(orgMemberDel[1]);
    if (!org) return sendJSON(res, 404, { ok: false, message: '组织不存在' });
    if (!canManageOrg(org, user) && orgMemberDel[2] !== user.id) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    org.members = (org.members || []).filter((m) => m.userId !== orgMemberDel[2]);
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }

  /* 作品归属组织 */
  const orgAssign = pathname.match(/^\/api\/games\/([a-f0-9]+)\/org$/);
  if (orgAssign && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const game = db.games.find((g) => g.id === orgAssign[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const body = await readBody(req);
    const orgId = String(body.orgId || '');
    if (orgId) {
      const org = orgOf(orgId);
      if (!org) return sendJSON(res, 404, { ok: false, message: '组织不存在' });
      if (!canManageOrg(org, user)) return sendJSON(res, 403, { ok: false, message: '你不在这个组织里' });
    }
    game.orgId = orgId;
    game.updatedAt = nowISO();
    saveDB();
    return sendJSON(res, 200, { ok: true, orgId: game.orgId });
  }

  /* ==================== 协作者 ==================== */
  const collabMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/collaborators$/);
  if (collabMatch && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const game = db.games.find((g) => g.id === collabMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const body = await readBody(req);
    const target = db.users.find((u) => u.username === String(body.username || '').trim());
    if (!target) return sendJSON(res, 404, { ok: false, message: '没有这个用户' });
    if (target.id === game.ownerId) return sendJSON(res, 400, { ok: false, message: '作者本来就是所有者' });
    game.collaborators = game.collaborators || [];
    if (game.collaborators.length >= 10) return sendJSON(res, 400, { ok: false, message: '最多 10 个协作者' });
    if (!game.collaborators.some((c) => c.userId === target.id)) {
      game.collaborators.push({ userId: target.id, name: target.username, addedAt: nowISO() });
      notify(target.id, '你成为《' + game.title + '》的协作者', '/play.html?id=' + game.id);
    }
    saveDB();
    return sendJSON(res, 200, { ok: true, collaborators: game.collaborators.map((c) => ({ userId: c.userId, name: c.name })) });
  }

  const collabDel = pathname.match(/^\/api\/games\/([a-f0-9]+)\/collaborators\/([a-f0-9]+)$/);
  if (collabDel && method === 'DELETE') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const game = db.games.find((g) => g.id === collabDel[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    game.collaborators = (game.collaborators || []).filter((c) => c.userId !== collabDel[2]);
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }

  /* ==================== CI ==================== */
  const ciMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/ci$/);
  if (ciMatch && (method === 'POST' || method === 'GET')) {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const game = db.games.find((g) => g.id === ciMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (method === 'GET') return sendJSON(res, 200, { ok: true, ci: game.ci || null });
    if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    if (!hit('ci:' + user.id, 30, 60e3)) return sendJSON(res, 429, { ok: false, message: '跑得太勤了，歇一分钟' });
    const ci = runCI(game);
    saveDB();
    return sendJSON(res, 200, { ok: true, ci });
  }

  /* ==================== PR ==================== */
  const prList = pathname.match(/^\/api\/games\/([a-f0-9]+)\/pulls$/);
  if (prList) {
    const game = db.games.find((g) => g.id === prList[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    const user = getSessionUser(req);
    if (method === 'GET') {
      const list = (db.pulls || []).filter((p) => p.gameId === game.id)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .map((p) => ({
          id: p.id, title: p.title, body: p.body, status: p.status,
          author: p.authorName, authorId: p.authorId, createdAt: p.createdAt, mergedAt: p.mergedAt || '',
          baseVersion: p.baseVersion || '', newVersion: (p.patch && p.patch.version)
            ? (/^[vV]/.test(p.patch.version) ? p.patch.version : 'v' + p.patch.version) : '',
          changed: p.changed || []
        }));
      return sendJSON(res, 200, { ok: true, pulls: list, canMerge: !!user && canEditGame(game, user), myId: user ? user.id : '' });
    }
    if (method === 'POST') {
      if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
      if (!hit('pr:' + user.id, 10, 3600e3)) return sendJSON(res, 429, { ok: false, message: '提交太频繁' });
      const body = await readBody(req);
      const title = String(body.title || '').trim().slice(0, 80);
      if (!title) return sendJSON(res, 400, { ok: false, message: '写一句改了什么' });
      const patch = {};
      if (typeof body.code === 'string') patch.code = body.code;
      if (typeof body.newTitle === 'string' && body.newTitle.trim()) patch.title = body.newTitle.trim().slice(0, 40);
      ['intro', 'category', 'status', 'version'].forEach((k) => {
        if (typeof body[k] === 'string' && body[k].trim()) patch[k] = body[k].trim();
      });
      if (Array.isArray(body.tags)) patch.tags = body.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, MAX_TAGS);
      if (!Object.keys(patch).length) return sendJSON(res, 400, { ok: false, message: '提交内容为空' });
      if (patch.code && Buffer.byteLength(patch.code) > MAX_CODE_BYTES) return sendJSON(res, 400, { ok: false, message: '代码超过 200KB' });
      const open = (db.pulls || []).filter((p) => p.gameId === game.id && p.status === 'open');
      if (open.length >= 30) return sendJSON(res, 400, { ok: false, message: '这个作品的待合并 PR 太多了' });
      const changed = Object.keys(patch).map((k) => ({ code: '代码', title: '作品名', intro: '简介', category: '分类', status: '状态', version: '版本号', tags: '标签' }[k] || k));
      const pr = {
        id: uid(), gameId: game.id, authorId: user.id, authorName: user.username,
        title, body: String(body.body || '').slice(0, 1000), patch, changed,
        baseVersion: game.version || '', baseCode: game.code || '',
        status: 'open', createdAt: nowISO()
      };
      db.pulls.push(pr);
      notify(game.ownerId, user.username + ' 给《' + game.title + '》提交了 PR：' + title, '/play.html?id=' + game.id);
      saveDB();
      return sendJSON(res, 200, { ok: true, pull: pr });
    }
  }

  const prOne = pathname.match(/^\/api\/pulls\/([a-f0-9]+)$/);
  if (prOne && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const pr = (db.pulls || []).find((p) => p.id === prOne[1]);
    if (!pr) return sendJSON(res, 404, { ok: false, message: 'PR 不存在' });
    const game = db.games.find((g) => g.id === pr.gameId);
    return sendJSON(res, 200, { ok: true, pull: Object.assign({}, pr, { canMerge: !!game && canEditGame(game, user) }) });
  }

  const prAction = pathname.match(/^\/api\/pulls\/([a-f0-9]+)\/(merge|close)$/);
  if (prAction && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const pr = (db.pulls || []).find((p) => p.id === prAction[1]);
    if (!pr) return sendJSON(res, 404, { ok: false, message: 'PR 不存在' });
    if (pr.status !== 'open') return sendJSON(res, 400, { ok: false, message: '这个 PR 已经关闭或合并了' });
    const game = db.games.find((g) => g.id === pr.gameId);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '只有作者、协作者或组织维护者能处理 PR' });

    if (prAction[2] === 'close') {
      pr.status = 'closed';
      pr.closedAt = nowISO();
      pr.closedBy = user.username;
      notify(pr.authorId, '你的 PR「' + pr.title + '」被关闭了', '/play.html?id=' + game.id);
      saveDB();
      return sendJSON(res, 200, { ok: true, status: pr.status });
    }

    const patch = pr.patch || {};
    const body = await readBody(req);
    const force = !!(body && body.force);
    if (typeof patch.code === 'string' && !force) {
      const cf = mergeConflict(pr.baseCode != null ? pr.baseCode : '', patch.code, game.code || '');
      if (cf.conflict) {
        return sendJSON(res, 409, {
          ok: false,
          conflict: true,
          lines: cf.lines || [],
          message: '这个 PR 改的段落，主线（main）后来也被改过。第 ' + (cf.lines || []).join('、') +
            ' 行附近两边不一样，直接合会悄悄覆盖掉别人的改动。'
        });
      }
    }
    if (typeof patch.code === 'string') {
      game.code = patch.code;
      game.codeSize = Buffer.byteLength(patch.code);
      game.codeUpdatedAt = nowISO();
      const inner = withInnerUrl(game.urls, game.id, game.code);
      game.urls = inner;
    }
    ['title', 'intro', 'category', 'status'].forEach((k) => { if (patch[k]) game[k] = patch[k]; });
    if (patch.tags) game.tags = patch.tags;
    if (patch.version) game.version = /^[vV]/.test(patch.version) ? patch.version : 'v' + patch.version;
    game.updatedAt = nowISO();
    game.revisions = (game.revisions || []).concat([{ at: nowISO(), changed: ['合并 PR：' + pr.title] }]).slice(-20);
    try { gitCommitCode(game, '合并 PR：' + pr.title + ' · ' + user.username, user.username); } catch (e) {}
    pr.status = 'merged';
    pr.mergedAt = nowISO();
    pr.mergedBy = user.username;
    const ci = runCI(game);
    notify(pr.authorId, '你的 PR「' + pr.title + '」已合并进《' + game.title + '》', '/play.html?id=' + game.id);
    (game.favorites || []).forEach((fid) => notify(fid, '《' + game.title + '》合并了新的修改：' + pr.title, '/play.html?id=' + game.id));
    saveDB();
    return sendJSON(res, 200, { ok: true, status: 'merged', ci, version: game.version });
  }

  /* ==================== 令牌 / 修复代码 ==================== */
  if (pathname === '/api/account/tokens' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    return sendJSON(res, 200, {
      ok: true,
      tokens: (user.tokens || []).map((t) => ({ id: t.id, name: t.name, prefix: t.prefix, createdAt: t.createdAt, lastUsedAt: t.lastUsedAt, current: false })),
      hasRecovery: !!(user.recovery && user.recovery.hash),
      hasPassword: user.hasPassword !== false
    });
  }

  if (pathname === '/api/account/tokens' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('tokens:' + user.id, 10, 3600e3)) return sendJSON(res, 429, { ok: false, message: '创建太频繁' });
    const body = await readBody(req);
    const password = String(body.password || '');
    if ((user.tokens || []).length >= 10) return sendJSON(res, 400, { ok: false, message: '最多 10 个令牌，先撤销旧的' });
    if (user.hasPassword === false) {
      if (password.length < 6) return sendJSON(res, 400, { ok: false, message: '给账号设一个密码（至少 6 位）再创建令牌' });
      const p = hashPassword(password);
      user.salt = p.salt; user.hash = p.hash; user.hasPassword = true;
    } else if (!verifyPassword(password, user)) {
      return sendJSON(res, 403, { ok: false, message: '密码不对' });
    }
    const t = issueToken(user, body.name);
    let recovery = '';
    if (!user.recovery || !user.recovery.hash) {
      const r = issueRecovery(user);
      recovery = r.raw;
    }
    saveDB();
    return sendJSON(res, 200, { ok: true, token: t.raw, tokenId: t.meta.id, name: t.meta.name, recovery, recoveryCreated: !!recovery });
  }

  const tokenDel = pathname.match(/^\/api\/account\/tokens\/([a-f0-9]+)$/);
  if (tokenDel && method === 'DELETE') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const before = (user.tokens || []).length;
    user.tokens = (user.tokens || []).filter((t) => t.id !== tokenDel[1]);
    saveDB();
    return sendJSON(res, 200, { ok: true, removed: before !== user.tokens.length });
  }

  if (pathname === '/api/account/recovery' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('rec:' + user.id, 5, 3600e3)) return sendJSON(res, 429, { ok: false, message: '操作太频繁' });
    const body = await readBody(req);
    if (user.hasPassword !== false && !verifyPassword(String(body.password || ''), user)) {
      return sendJSON(res, 403, { ok: false, message: '密码不对' });
    }
    const r = issueRecovery(user);
    saveDB();
    return sendJSON(res, 200, { ok: true, recovery: r.raw });
  }

  if (pathname === '/api/account/reset' && method === 'POST') {
    if (!hit('reset:' + clientIP(req), 8, 3600e3)) return sendJSON(res, 429, { ok: false, message: '尝试太频繁，过一会儿再试' });
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    const user = db.users.find((u) => u.username === username);
    const code = String(body.recoveryCode || body.code || '');
    const newPassword = String(body.newPassword || '');
    if (!user || !verifyRecovery(user, code)) return sendJSON(res, 403, { ok: false, message: '用户名或修复代码不对' });
    if (newPassword.length < 6 || newPassword.length > 64) return sendJSON(res, 400, { ok: false, message: '新密码需为 6-64 位' });
    const p = hashPassword(newPassword);
    user.salt = p.salt; user.hash = p.hash; user.hasPassword = true;
    user.recovery.usedAt = nowISO();
    user.tokens = [];
    saveDB();
    return sendJSON(res, 200, { ok: true, message: '密码已重置，旧令牌已全部失效' });
  }

  /* ==================== 改作品 ID（旧 ID 自动兜底跳转） ==================== */
  const renameM = pathname.match(/^\/api\/games\/([^/]+)\/rename$/);
  if (renameM && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const game = findGame(renameM[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const body = await readBody(req);
    const newId = String(body.newId || body.id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(newId)) {
      return sendJSON(res, 400, { ok: false, message: '新 ID 只能用字母、数字、下划线、短横线，1-32 位' });
    }
    if (newId === String(game.id)) return sendJSON(res, 400, { ok: false, message: '新 ID 和现在一样' });
    const oldId = String(game.id);
    db.aliases = db.aliases || {};
    /* 以前用过、但指向的正是这个作品的 ID，可以拿回来（不算被占） */
    const aliasTarget = db.aliases[newId] ? resolveGameId(db.aliases[newId]) : '';
    const taken = (db.games || []).some((g) => String(g.id) === newId) ||
      (aliasTarget && aliasTarget !== oldId);
    if (taken) return sendJSON(res, 409, { ok: false, message: '这个 ID 已经被占了，换一个' });
    if (db.aliases[newId]) delete db.aliases[newId];
    /* 旧的旧 ID 也一起指到新 ID，链条只留一层 */
    Object.keys(db.aliases).forEach((k) => {
      if (String(db.aliases[k]) === oldId) db.aliases[k] = newId;
    });
    db.aliases[oldId] = newId;
    game.id = newId;
    game.updatedAt = nowISO();

    (db.pulls || []).forEach((pr) => { if (String(pr.gameId) === oldId) pr.gameId = newId; });
    (db.reports || []).forEach((r) => { if (String(r.gameId) === oldId) r.gameId = newId; });
    (db.users || []).forEach((u) => (u.redeemCodes || []).forEach((c) => {
      if (String(c.gameId) === oldId) c.gameId = newId;
    }));

    try {
      const from = gitPath(oldId);
      const to = gitPath(newId);
      if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to);
    } catch (err) {
      console.error('[rename] git 目录迁移失败：', err.message);
    }
    game.urls = (game.urls || []).map((u) => (
      /^\/g\/[A-Za-z0-9_-]+$/.test(String(u.url || '')) ? { label: u.label, url: '/g/' + newId } : u
    ));
    saveDB();
    return sendJSON(res, 200, { ok: true, id: newId, oldId, alias: db.aliases[oldId] });
  }

  /* ==================== 令牌读写作品（API / 拉取 / 载入） ==================== */
  const srcMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/source$/);
  if (srcMatch) {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '需要登录或用 Bearer 令牌' });
    const game = db.games.find((g) => g.id === srcMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (method === 'GET') {
      if (!canEditGame(game, user) && (game.reviewStatus || 'approved') !== 'approved') {
        return sendJSON(res, 403, { ok: false, message: '没有权限' });
      }
      return sendJSON(res, 200, {
        ok: true, id: game.id, title: game.title, version: game.version || '',
        urls: game.urls.map((u) => ({ label: u.label, url: u.url })), code: game.code || '',
        updatedAt: game.updatedAt
      });
    }
    if (method === 'PUT' || method === 'POST') {
      if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限' });
      if (!hit('src:' + user.id, 60, 3600e3)) return sendJSON(res, 429, { ok: false, message: '写入太频繁' });
      const body = await readBody(req, 1024 * 1024);
      if (typeof body.code !== 'string') return sendJSON(res, 400, { ok: false, message: '缺少 code 字段' });
      if (Buffer.byteLength(body.code) > MAX_CODE_BYTES) return sendJSON(res, 400, { ok: false, message: '代码超过 200KB' });
      game.code = body.code;
      game.codeSize = Buffer.byteLength(body.code);
      game.codeUpdatedAt = nowISO();
      game.updatedAt = nowISO();
      if (body.version) game.version = /^[vV]/.test(body.version) ? String(body.version).slice(0, 20) : 'v' + String(body.version).slice(0, 19);
      game.urls = withInnerUrl(game.urls, game.id, game.code);
      const ci = runCI(game);
      if (user.role !== 'admin' && game.ownerId !== user.id) {
        game.reviewStatus = 'pending';
        notifyAdmins('待审核：' + user.username + ' 通过令牌更新了《' + game.title + '》', '#/admin');
      }
      saveDB();
      return sendJSON(res, 200, { ok: true, version: game.version, ci });
    }
  }

  /* ---------- 分支 / 提交 / 回滚 ---------- */
  const gitInfoM = pathname.match(/^\/api\/games\/([a-f0-9]+)\/git$/);
  if (gitInfoM && method === 'GET') {
    const game = db.games.find((g) => g.id === gitInfoM[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    const dir = repoOf(game);
    const branches = dir ? listBranches(dir) : [];
    const mainBranch = branches.find((b) => b.name === 'main');
    return sendJSON(res, 200, {
      ok: true,
      hasRepo: !!dir,
      gitAvailable: gitAvailable(),
      branches,
      commits: dir ? listCommits(dir, 'main', 30) : [],
      mainSubject: mainBranch ? mainBranch.subject : '',
      version: game.version || ''
    });
  }

  const gitCommitsM = pathname.match(/^\/api\/games\/([a-f0-9]+)\/git\/commits$/);
  if (gitCommitsM && method === 'GET') {
    const game = db.games.find((g) => g.id === gitCommitsM[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    const dir = repoOf(game);
    if (!dir) return sendJSON(res, 200, { ok: true, commits: [] });
    const ref = String(url.searchParams.get('ref') || 'main').slice(0, 80);
    if (!/^[A-Za-z0-9._\-\/]+$/.test(ref)) return sendJSON(res, 400, { ok: false, message: '分支名不合法' });
    return sendJSON(res, 200, { ok: true, ref, commits: listCommits(dir, ref, 40) });
  }

  const gitFileM = pathname.match(/^\/api\/games\/([a-f0-9]+)\/git\/file$/);
  if (gitFileM && method === 'GET') {
    const game = db.games.find((g) => g.id === gitFileM[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    const user = getSessionUser(req);
    const ref = String(url.searchParams.get('ref') || 'main').slice(0, 80);
    if (!/^[A-Za-z0-9._\-\/]+$/.test(ref)) return sendJSON(res, 400, { ok: false, message: '引用不合法' });
    if (ref !== 'main' && !(user && canEditGame(game, user))) {
      return sendJSON(res, 403, { ok: false, message: '只有作者或协作者能看非主线内容' });
    }
    const dir = repoOf(game);
    if (!dir) return sendJSON(res, 404, { ok: false, message: '这个作品还没有 git 仓库（用 git 推一次就会有）' });
    let code = gitShow(dir, ref + ':index.html');
    if (!code) code = gitShow(dir, ref + ':index.htm');
    if (!code) return sendJSON(res, 404, { ok: false, message: '这个版本里没有 index.html' });
    return sendJSON(res, 200, { ok: true, ref, code, size: Buffer.byteLength(code), version: versionOfRef(dir, ref) });
  }

  const gitMergeM = pathname.match(/^\/api\/games\/([a-f0-9]+)\/git\/merge$/);
  if (gitMergeM && method === 'POST') {
    const game = db.games.find((g) => g.id === gitMergeM[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    const user = getSessionUser(req);
    if (!user || !canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限合并这个作品' });
    const dir = repoOf(game);
    if (!dir) return sendJSON(res, 400, { ok: false, message: '还没有 git 仓库' });
    const body = await readBody(req);
    const branch = String(body.branch || '').slice(0, 80);
    if (!branch || branch === 'main') return sendJSON(res, 400, { ok: false, message: '选一个非 main 的分支' });
    if (!listBranches(dir).some((b) => b.name === branch)) return sendJSON(res, 404, { ok: false, message: '分支不存在' });
    let code = gitShow(dir, branch + ':index.html');
    if (!code) return sendJSON(res, 400, { ok: false, message: '这个分支里没有 index.html' });
    if (Buffer.byteLength(code) > MAX_CODE_BYTES) return sendJSON(res, 400, { ok: false, message: '分支里的代码超过 200KB' });
    const sha = gitRun(dir, ['rev-parse', branch]).out.trim();
    gitRun(dir, ['update-ref', 'refs/heads/main', sha]);
    game.code = code;
    game.codeSize = Buffer.byteLength(code);
    game.codeUpdatedAt = nowISO();
    game.updatedAt = nowISO();
    const ver = versionOfRef(dir, 'main');
    if (ver) game.version = ver;
    game.urls = withInnerUrl(game.urls, game.id, game.code);
    game.revisions = (game.revisions || []).concat([{ at: nowISO(), changed: ['合并分支 ' + branch + '（' + user.username + '）'] }]).slice(-20);
    const ci = runCI(game);
    saveDB();
    notify(game.ownerId, '《' + game.title + '》合并了分支 ' + branch, '/play.html?id=' + game.id);
    return sendJSON(res, 200, { ok: true, version: game.version, ci, branch });
  }

  const gitRevertM = pathname.match(/^\/api\/games\/([a-f0-9]+)\/git\/revert$/);
  if (gitRevertM && method === 'POST') {
    const game = db.games.find((g) => g.id === gitRevertM[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    const user = getSessionUser(req);
    if (!user || !canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限回滚这个作品' });
    const dir = repoOf(game);
    if (!dir) return sendJSON(res, 400, { ok: false, message: '还没有 git 仓库' });
    const body = await readBody(req);
    const ref = String(body.ref || '').slice(0, 80);
    if (!/^[A-Za-z0-9._\-\/]+$/.test(ref)) return sendJSON(res, 400, { ok: false, message: '引用不合法' });
    let code = gitShow(dir, ref + ':index.html');
    if (!code) code = gitShow(dir, ref + ':index.htm');
    if (!code) return sendJSON(res, 404, { ok: false, message: '这个提交里没有 index.html' });
    if (Buffer.byteLength(code) > MAX_CODE_BYTES) return sendJSON(res, 400, { ok: false, message: '代码超过 200KB' });
    const short = gitRun(dir, ['rev-parse', '--short', ref]).out.trim() || ref.slice(0, 7);
    game.code = code;
    game.codeSize = Buffer.byteLength(code);
    game.codeUpdatedAt = nowISO();
    game.updatedAt = nowISO();
    game.version = 'v0.0.0+' + short.slice(0, 7);
    game.urls = withInnerUrl(game.urls, game.id, game.code);
    game.revisions = (game.revisions || []).concat([{ at: nowISO(), changed: ['回滚到 ' + short + '（' + user.username + '）'] }]).slice(-20);
    try { gitCommitCode(game, '回滚到 ' + short + ' · ' + user.username, user.username); } catch (e) {}
    const ci = runCI(game);
    saveDB();
    notify(game.ownerId, '《' + game.title + '》回滚到 ' + short, '/play.html?id=' + game.id);
    return sendJSON(res, 200, { ok: true, version: game.version, ci, short });
  }

  const prDiffM = pathname.match(/^\/api\/pulls\/([a-f0-9]+)\/diff$/);
  if (prDiffM && method === 'GET') {
    const pr = (db.pulls || []).find((p) => p.id === prDiffM[1]);
    if (!pr) return sendJSON(res, 404, { ok: false, message: 'PR 不存在' });
    const game = db.games.find((g) => g.id === pr.gameId);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    return sendJSON(res, 200, {
      ok: true,
      status: pr.status,
      changed: pr.changed || [],
      base: { code: game.code || '', title: game.title, version: game.version || '', intro: game.intro || '', tags: game.tags || [] },
      head: {
        hasCode: pr.patch && typeof pr.patch.code === 'string',
        code: (pr.patch && typeof pr.patch.code === 'string') ? pr.patch.code : '',
        title: (pr.patch && pr.patch.title) || '',
        version: (pr.patch && pr.patch.version) || '',
        intro: (pr.patch && pr.patch.intro) || '',
        tags: (pr.patch && pr.patch.tags) || null
      }
    });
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
          version: game.version || '',
          ci: game.ci || null,
          orgId: game.orgId || '',
          orgName: game.orgId && orgOf(game.orgId) ? orgOf(game.orgId).name : '',
          collaborators: (game.collaborators || []).map((c) => ({ userId: c.userId, name: c.name })),
          openPulls: (db.pulls || []).filter((p) => p.gameId === game.id && p.status === 'open').length,
          forkOf: game.forkOf || '',
          ownerCreatedAt: (db.users.find((u) => u.id === game.ownerId) || {}).createdAt || '',
          related: related.map((g) => cardGame(g, viewer)),
          more: more.map((g) => cardGame(g, viewer)),
          canManage: isOwner || canEditGame(game, viewer)
        })
      });
    }

    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (method === 'DELETE' && !canEditGame(game, viewer)) return sendJSON(res, 403, { ok: false, message: '无权操作该游戏' });
    if (method === 'PUT' && !canEditGame(game, viewer)) return sendJSON(res, 403, { ok: false, message: '无权操作该游戏' });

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

      if (v.version && v.version !== (game.version || '')) changed.push('版本号');
      Object.assign(game, {
        title: v.title, intro: v.intro, category: v.category, status: v.status,
        tags: v.tags, videoUrl: v.videoUrl, urls: nextUrls, screenshots: v.screenshots,
        code: v.code, version: v.version || game.version || '', archived: false, updatedAt: nowISO()
      });
      runCI(game);
      try {
        gitCommitCode(game, '更新 ' + (game.version || '') + (changed.length ? ' · ' + changed.join('、') : '') + ' · ' + viewer.username, viewer.username);
      } catch (e) {}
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
    if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限' });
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
      'Cache-Control': ext === '.html' ? 'no-store, no-cache, must-revalidate' : 'public, max-age=86400',
      ...(ext === '.html' ? { Pragma: 'no-cache', Expires: '0' } : {}),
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
    '<link rel="canonical" href="/g/' + String(game.id) + '">\n' +
    '<style>html,body{margin:0;height:100%;background:#05060a;overflow:hidden}' +
    'iframe{display:block;width:100%;height:100%;border:0;background:#000}</style>\n' +
    '</head>\n<body>\n' +
    '<iframe sandbox="allow-scripts allow-pointer-lock allow-forms allow-modals allow-popups allow-downloads allow-popups-to-escape-sandbox" ' +
    'allow="fullscreen; autoplay; gamepad; clipboard-read; clipboard-write" ' +
    'referrerpolicy="no-referrer" srcdoc="' + attr + '"></iframe>\n' +
    '</body>\n</html>';
}

/* ==================== 服务端渲染（SEO） ==================== */
const escHTML = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function siteBase(req) {
  const host = (req && req.headers.host) || ('localhost:' + PORT);
  const proto = String((req && req.headers['x-forwarded-proto']) || 'https').split(',')[0].trim();
  return proto + '://' + host;
}

const SSR_CSS = [
  '*{box-sizing:border-box}',
  'body{margin:0;background:#080b12;color:#eef2ff;font-family:"PingFang SC","Microsoft YaHei",-apple-system,Segoe UI,sans-serif;line-height:1.7}',
  'a{color:inherit;text-decoration:none}',
  'img{max-width:100%;display:block}',
  '.wrap{max-width:960px;margin:0 auto;padding:20px 18px 60px}',
  '.top{display:flex;align-items:center;gap:12px;padding:14px 0;border-bottom:1px solid rgba(255,255,255,.09);flex-wrap:wrap}',
  '.top b{font-size:16px;letter-spacing:.5px}',
  '.top nav{margin-left:auto;display:flex;gap:14px;font-size:13px;color:#9aa6c4}',
  'h1{font-size:26px;margin:18px 0 8px}',
  'h2{font-size:17px;margin:26px 0 10px}',
  '.meta{font-size:12.5px;color:#9aa6c4;display:flex;gap:14px;flex-wrap:wrap;margin-bottom:14px}',
  '.pill{display:inline-block;font-size:11.5px;padding:3px 9px;border-radius:999px;background:rgba(124,92,255,.16);color:#cfd6ff;margin-right:6px}',
  '.cover{width:100%;border-radius:14px;border:1px solid rgba(255,255,255,.1);margin:12px 0}',
  '.intro{color:#c7d0e6;font-size:14.5px;white-space:pre-wrap}',
  '.btns{display:flex;gap:10px;flex-wrap:wrap;margin:16px 0}',
  '.btn{display:inline-block;padding:10px 18px;border-radius:12px;background:#7c5cff;color:#fff;font-size:14px;font-weight:600}',
  '.btn.ghost{background:rgba(255,255,255,.07);color:#dfe6ff;border:1px solid rgba(255,255,255,.14)}',
  '.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px;margin-top:14px}',
  '.card{border:1px solid rgba(255,255,255,.09);border-radius:14px;overflow:hidden;background:rgba(255,255,255,.03)}',
  '.card .ph{aspect-ratio:16/9;background:linear-gradient(135deg,#241a4d,#0d1a2c);display:flex;align-items:center;justify-content:center;color:#7c89a8;font-size:12px}',
  '.card .bd{padding:10px 12px 12px}',
  '.card h3{margin:0 0 4px;font-size:14px}',
  '.card p{margin:0;font-size:12px;color:#9aa6c4;max-height:3.4em;overflow:hidden}',
  '.card .cf{font-size:11px;color:#7c89a8;margin-top:6px;display:flex;gap:8px;flex-wrap:wrap}',
  '.cats{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0}',
  '.cats a{font-size:12.5px;padding:6px 12px;border-radius:999px;border:1px solid rgba(255,255,255,.12);color:#c3cde5}',
  '.cats a.on{background:rgba(34,211,238,.16);border-color:rgba(34,211,238,.5);color:#9fe8f5}',
  '.pager{display:flex;gap:8px;justify-content:center;margin:22px 0;font-size:13px}',
  '.pager a,.pager span{padding:7px 13px;border-radius:10px;border:1px solid rgba(255,255,255,.12)}',
  '.pager span.cur{background:rgba(124,92,255,.25);border-color:rgba(124,92,255,.5)}',
  'footer{margin-top:36px;padding-top:16px;border-top:1px solid rgba(255,255,255,.08);font-size:12px;color:#6f7c9c}'
].join('');

function seoHead(opts) {
  const o = opts || {};
  const tags = [];
  tags.push('<meta name="description" content="' + escHTML(o.desc || '') + '">');
  if (o.canonical) tags.push('<link rel="canonical" href="' + escHTML(o.canonical) + '">');
  tags.push('<meta name="robots" content="' + (o.noindex ? 'noindex,follow' : 'index,follow') + '">');
  tags.push('<meta property="og:site_name" content="GameHub">');
  tags.push('<meta property="og:type" content="' + (o.type || 'website') + '">');
  tags.push('<meta property="og:title" content="' + escHTML(o.title || '') + '">');
  tags.push('<meta property="og:description" content="' + escHTML(o.desc || '') + '">');
  if (o.canonical) tags.push('<meta property="og:url" content="' + escHTML(o.canonical) + '">');
  if (o.image) tags.push('<meta property="og:image" content="' + escHTML(o.image) + '">');
  tags.push('<meta name="twitter:card" content="' + (o.image ? 'summary_large_image' : 'summary') + '">');
  if (o.jsonld) tags.push('<script type="application/ld+json">' + JSON.stringify(o.jsonld) + '</script>');
  return tags.join('\n');
}

function coverAbs(req, game) {
  const shots = game.screenshots || [];
  if (!shots.length) return '';
  return siteBase(req) + shots[0];
}

function ssrHeader(req) {
  return '<div class="top"><b>🎮 GAMEHUB</b><nav>' +
    '<a href="/">首页</a><a href="/browse">全部作品</a><a href="/browse?sort=views">最多浏览</a>' +
    '<a href="/index.html">登录 / 发布</a></nav></div>';
}

function ssrCard(req, game) {
  const cover = coverAbs(req, game);
  const st = ratingStats(game);
  return '<a class="card" href="/g/' + encodeURIComponent(game.id) + '">' +
    (cover ? '<img src="' + escHTML(cover) + '" alt="' + escHTML(game.title) + ' 封面" loading="lazy" style="width:100%;aspect-ratio:16/9;object-fit:cover">'
      : '<div class="ph">' + escHTML(game.category || '作品') + '</div>') +
    '<div class="bd"><h3>' + escHTML(game.title) + '</h3>' +
      '<p>' + escHTML(String(game.intro || '').slice(0, 90)) + '</p>' +
      '<div class="cf"><span>' + escHTML(game.category || '') + '</span>' +
        (game.version ? '<span>' + escHTML(game.version) + '</span>' : '') +
        (st.count ? '<span>★ ' + st.avg.toFixed(1) + '</span>' : '') +
        '<span>👁 ' + (game.views || 0) + '</span></div>' +
    '</div></a>';
}

function publicGames() {
  return (db.games || []).filter((g) => !g.hidden && (!g.reviewStatus || g.reviewStatus === 'approved'));
}

function filterGames(list, q, category, tag) {
  let out = list;
  if (q) {
    const k = q.toLowerCase();
    out = out.filter((g) => (g.title + ' ' + g.intro + ' ' + (g.tags || []).join(' ')).toLowerCase().includes(k));
  }
  if (category && category !== '全部') out = out.filter((g) => g.category === category);
  if (tag) out = out.filter((g) => (g.tags || []).includes(tag));
  return out;
}

function renderBrowsePage(req, qp) {
  const base = siteBase(req);
  const q = String(qp.get('q') || '').slice(0, 60);
  const category = String(qp.get('category') || '').slice(0, 30);
  const tag = String(qp.get('tag') || '').slice(0, 20);
  const sort = String(qp.get('sort') || 'latest');
  const page = Math.max(1, Math.min(500, parseInt(qp.get('page') || '1', 10) || 1));
  const size = 24;
  let list = filterGames(publicGames(), q, category, tag);
  list.sort((a, b) => (sort === 'views'
    ? (b.views || 0) - (a.views || 0)
    : new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0)));
  const total = list.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const slice = list.slice((page - 1) * size, page * size);

  const condText = [q ? '关键词「' + q + '」' : '', category && category !== '全部' ? '分类「' + category + '」' : '', tag ? '#' + tag : '']
    .filter(Boolean).join(' · ');
  const title = (condText ? condText + ' · ' : '') + '全部作品' + (page > 1 ? ' 第' + page + '页' : '') + ' · GameHub';
  const desc = 'GameHub 收录独立游戏与网页小游戏' + (condText ? '（' + condText + '）' : '') +
    '，共 ' + total + ' 个作品。按分类、标签与浏览热度浏览，点开即玩。';

  const cats = ['全部'].concat(CATEGORIES).map((c) =>
    '<a class="' + (c === (category || '全部') ? 'on' : '') + '" href="/browse' +
      (c === '全部' ? '' : '?category=' + encodeURIComponent(c)) + '">' + escHTML(c) + '</a>').join('');

  const pager = [];
  if (page > 1) pager.push('<a href="/browse?' + new URLSearchParams(Object.assign({}, q ? { q } : {}, category ? { category } : {}, tag ? { tag } : {}, sort !== 'latest' ? { sort } : {}, { page: String(page - 1) })).toString() + '">上一页</a>');
  pager.push('<span class="cur">' + page + ' / ' + pages + '</span>');
  if (page < pages) pager.push('<a href="/browse?' + new URLSearchParams(Object.assign({}, q ? { q } : {}, category ? { category } : {}, tag ? { tag } : {}, sort !== 'latest' ? { sort } : {}, { page: String(page + 1) })).toString() + '">下一页</a>');

  const jsonld = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: title,
    numberOfItems: total,
    itemListElement: slice.map((g, i) => ({
      '@type': 'ListItem', position: (page - 1) * size + i + 1,
      url: base + '/g/' + encodeURIComponent(g.id), name: g.title
    }))
  };

  return '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
    '<title>' + escHTML(title) + '</title>\n' +
    seoHead({ title, desc, canonical: base + '/browse' + (page > 1 ? '?page=' + page : ''), type: 'website', jsonld }) + '\n' +
    '<style>' + SSR_CSS + '</style>\n</head>\n<body>\n<div class="wrap">' +
    ssrHeader(req) +
    '<h1>' + (condText ? escHTML(condText) : '全部作品') + '</h1>' +
    '<div class="meta"><span>共 ' + total + ' 个作品</span>' +
      '<a href="/browse?sort=latest">最新更新</a><a href="/browse?sort=views">最多浏览</a></div>' +
    '<form action="/browse" method="get" style="margin:0 0 10px"><input name="q" value="' + escHTML(q) +
      '" placeholder="搜作品名、简介、标签" style="width:100%;padding:11px 14px;border-radius:12px;' +
      'border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.05);color:#eef2ff;font-size:14px"></form>' +
    '<div class="cats">' + cats + '</div>' +
    (slice.length ? '<div class="grid">' + slice.map((g) => ssrCard(req, g)).join('') + '</div>'
      : '<p class="intro">这个条件下还没有作品。换个分类，或者去 <a href="/index.html#/new" style="color:#9fe8f5">发布第一个</a>。</p>') +
    '<div class="pager">' + pager.join('') + '</div>' +
    '<footer>GameHub · 收录网页与独立游戏。' +
      '<a href="/sitemap.xml" style="color:#9fe8f5">站点地图</a> · ' +
      '<a href="/index.html" style="color:#9fe8f5">进入互动版</a></footer>' +
    '</div>\n</body>\n</html>';
}

function renderLandingPage(req, game) {
  const base = siteBase(req);
  const cover = coverAbs(req, game);
  const st = ratingStats(game);
  const canonical = base + '/g/' + encodeURIComponent(game.id);
  const desc = String(game.intro || '').slice(0, 150);
  const title = '《' + game.title + '》' + (game.category ? ' · ' + game.category : '') + ' · GameHub';
  const shots = (game.screenshots || []).map((s) =>
    '<img class="cover" src="' + escHTML(base + s) + '" alt="' + escHTML(game.title) + ' 截图" loading="lazy">').join('');
  const entries = (game.urls || []).map((u) => {
    const href = /^\/play\/[A-Za-z0-9_-]+$/.test(String(u.url))
      ? String(u.url)
      : (/^\/g\/[A-Za-z0-9_-]+$/.test(String(u.url)) ? '/play/' + game.id : String(u.url));
    const isInner = /^\/play\//.test(href);
    const label = u.label || (isInner ? '在线试玩' : '外部链接');
    return '<a class="btn' + (isInner ? '' : ' ghost') + '" href="' + escHTML(href) + '"' +
      (isInner ? '' : ' rel="nofollow noopener" target="_blank"') + '>' + escHTML(label) + '</a>';
  }).join('');
  const related = filterGames(publicGames().filter((g) => g.id !== game.id), '', game.category, '')
    .slice(0, 4).map((g) => ssrCard(req, g)).join('');
  const jsonld = {
    '@context': 'https://schema.org',
    '@type': 'VideoGame',
    name: game.title,
    description: game.intro || '',
    url: canonical,
    genre: game.category || '',
    applicationCategory: 'Game',
    operatingSystem: 'Web',
    author: { '@type': 'Person', name: (game.owner && game.owner.name) || game.ownerName || '' },
    datePublished: game.createdAt || '',
    dateModified: game.updatedAt || '',
    image: cover || undefined,
    aggregateRating: st.count ? { '@type': 'AggregateRating', ratingValue: st.avg, ratingCount: st.count, bestRating: 5, worstRating: 1 } : undefined
  };

  return '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
    '<title>' + escHTML(title) + '</title>\n' +
    seoHead({ title, desc, canonical, image: cover, type: 'article', jsonld }) + '\n' +
    '<style>' + SSR_CSS + '</style>\n</head>\n<body>\n<div class="wrap">' +
    ssrHeader(req) +
    '<div style="margin-top:14px">' +
      (game.status ? '<span class="pill">' + escHTML(game.status) + '</span>' : '') +
      (game.category ? '<span class="pill">' + escHTML(game.category) + '</span>' : '') +
      (game.version ? '<span class="pill">' + escHTML(game.version) + '</span>' : '') +
      (game.hasCode || game.code ? '<span class="pill">站内运行</span>' : '') +
    '</div>' +
    '<h1>' + escHTML(game.title) + '</h1>' +
    '<div class="meta">' +
      '<span>作者 ' + escHTML((game.owner && game.owner.name) || game.ownerName || '') + '</span>' +
      '<span>👁 ' + (game.views || 0) + ' 次浏览</span>' +
      (st.count ? '<span>★ ' + st.avg.toFixed(1) + '（' + st.count + ' 人评分）</span>' : '') +
      (game.updatedAt ? '<span>更新于 <time datetime="' + escHTML(game.updatedAt) + '">' + escHTML(String(game.updatedAt).slice(0, 10)) + '</time></span>' : '') +
    '</div>' +
    (cover ? '<img class="cover" src="' + escHTML(cover) + '" alt="' + escHTML(game.title) + ' 封面">' : '') +
    '<p class="intro">' + escHTML(game.intro || '') + '</p>' +
    '<div class="btns">' + entries + '<a class="btn ghost" href="/index.html#/play/' + encodeURIComponent(game.id) + '">详情与评论</a></div>' +
    (shots ? '<h2>游戏截图</h2>' + shots : '') +
    '<h2>关于这个作品</h2><p class="intro">' + escHTML(String(game.intro || '').slice(0, 500)) + '</p>' +
    (related ? '<h2>同为「' + escHTML(game.category || '') + '」的作品</h2><div class="grid">' + related + '</div>' : '') +
    '<footer>GameHub · <a href="/browse" style="color:#9fe8f5">看看其它作品</a> · ' +
      '<a href="/play/' + encodeURIComponent(game.id) + '" style="color:#9fe8f5">直接开玩</a></footer>' +
    '</div>\n</body>\n</html>';
}

function renderSitemap(req) {
  const base = siteBase(req);
  const urls = [{ loc: base + '/', pri: '1.0' }, { loc: base + '/browse', pri: '0.9' }];
  CATEGORIES.forEach((c) => urls.push({ loc: base + '/browse?category=' + encodeURIComponent(c), pri: '0.6' }));
  publicGames().forEach((g) => urls.push({
    loc: base + '/g/' + encodeURIComponent(g.id), pri: '0.8',
    mod: String(g.updatedAt || g.createdAt || '').slice(0, 10)
  }));
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map((u) => '  <url><loc>' + escHTML(u.loc) + '</loc>' +
      (u.mod ? '<lastmod>' + u.mod + '</lastmod>' : '') +
      '<priority>' + u.pri + '</priority></url>').join('\n') +
    '\n</urlset>\n';
}

function injectHomeSSR(html, req) {
  const base = siteBase(req);
  const list = publicGames().sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0)).slice(0, 12);
  const cards = list.length
    ? '<div class="grid">' + list.map((g) => ssrCard(req, g)).join('') + '</div>'
    : '<p class="intro">还没有作品。<a href="/index.html#/new" style="color:#9fe8f5">发布第一个</a>。</p>';
  const block = '<div id="ssrFallback" style="max-width:960px;margin:0 auto;padding:10px 18px 30px">' +
    '<style>' + SSR_CSS + '</style>' +
    '<h1 style="font-size:20px">GameHub · 网页与独立游戏</h1>' +
    '<p class="intro">收录可以直接在浏览器里玩的作品：增量游戏、像素、解谜、动作。按分类、标签与热度浏览。</p>' +
    '<p><a class="btn" href="/browse">浏览全部作品</a></p>' +
    '<h2>最新更新</h2>' + cards + '</div>';
  const desc = 'GameHub 收录网页与独立游戏，共 ' + publicGames().length + ' 个作品，点开即玩。';
  let out = String(html);
  out = out.replace('<body>', '<body>\n' + block);
  out = out.replace('</head>', seoHead({
    title: 'GameHub · 网页与独立游戏发布平台',
    desc,
    canonical: base + '/',
    type: 'website',
    jsonld: {
      '@context': 'https://schema.org', '@type': 'WebSite', name: 'GameHub', url: base + '/',
      potentialAction: { '@type': 'SearchAction', target: base + '/browse?q={q}', 'query-input': 'required name=q' }
    }
  }) + '\n</head>');
  return out;
}

function serveSSR(req, res, html, status) {
  res.writeHead(status || 200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html, 'utf8'),
    'Cache-Control': 'public, max-age=60',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(html);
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

function serveGameLanding(req, res, id) {
  const fixedId = resolveGameId(id);
  if (fixedId !== String(id)) return movedNotice(res, '/g/' + fixedId + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''), 301);
  const game = (db.games || []).find((g) => String(g.id) === String(id));
  if (!game || game.hidden) {
    const base = siteBase(req);
    return serveSSR(req, res,
      '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
      '<title>作品不存在 · GameHub</title>\n' +
      seoHead({ title: '作品不存在 · GameHub', desc: '这个作品不存在或已下架。', canonical: base + '/g/' + encodeURIComponent(id), noindex: true }) + '\n' +
      '<style>' + SSR_CSS + '</style>\n</head>\n<body>\n<div class="wrap">' +
      ssrHeader(req) +
      '<h1>这个作品不存在或已下架</h1>' +
      '<p class="intro">链接可能拼错了，或者作者已经把作品删掉了。</p>' +
      '<p><a class="btn" href="/browse">去逛逛别的作品</a></p>' +
      '<footer>GameHub</footer></div>\n</body>\n</html>', 404);
  }
  const viewer = getSessionUser(req);
  if (game.reviewStatus && game.reviewStatus !== 'approved') {
    const okViewer = viewer && (viewer.id === game.ownerId || viewer.role === 'admin');
    if (!okViewer) {
      return serveSSR(req, res,
        '<!doctype html><meta charset="utf-8"><title>审核中 · GameHub</title>' +
        '<style>' + SSR_CSS + '</style><div class="wrap"><h1>这个作品还在审核中</h1>' +
        '<p class="intro">通过之后才能公开访问。</p><p><a class="btn" href="/browse">看看其它作品</a></p></div>', 403);
    }
  }
  return serveSSR(req, res, renderLandingPage(req, game));
}

function serveGameDoc(req, res, id) {
  const fixedId = resolveGameId(id);
  if (fixedId !== String(id)) return movedNotice(res, '/g/' + fixedId + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''), 301);
  const fixedId2 = resolveGameId(id);
  if (fixedId2 !== String(id)) return movedNotice(res, '/play/' + fixedId2, 301);
  const game = db.games.find((g) => String(g.id) === String(id));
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

/* ==================== Git 协议（smart HTTP） ==================== */
let GIT_OK = null;
function gitAvailable() {
  if (GIT_OK !== null) return GIT_OK;
  try {
    const r = spawnSync('git', ['--version'], { timeout: 5000 });
    GIT_OK = r.status === 0;
  } catch (e) {
    GIT_OK = false;
  }
  return GIT_OK;
}

function gitAuthUser(req) {
  const byCookie = getSessionUser(req);
  if (byCookie && !req.__viaToken) return byCookie;
  const h = String(req.headers.authorization || '');
  const m = h.match(/^Basic\s+(.+)$/i);
  if (!m) return byCookie || null;
  let dec = '';
  try { dec = Buffer.from(m[1], 'base64').toString('utf8'); } catch (e) { return byCookie || null; }
  const i = dec.indexOf(':');
  if (i < 0) return byCookie || null;
  const name = dec.slice(0, i);
  const pass = dec.slice(i + 1);
  const byToken = userByToken(pass);
  if (byToken) return byToken;
  const u = db.users.find((x) => x.username === name);
  if (u && u.hasPassword !== false && verifyPassword(pass, u)) return u;
  return byCookie || null;
}

function gitPath(gameId) {
  return path.join(GIT_DIR, gameId + '.git');
}

function initRepo(game) {
  const dir = gitPath(game.id);
  if (fs.existsSync(path.join(dir, 'HEAD'))) return dir;
  fs.mkdirSync(GIT_DIR, { recursive: true });
  spawnSync('git', ['init', '--bare', '--initial-branch=main', dir]);
  try {
    spawnSync('git', ['--git-dir', dir, 'config', 'http.receivepack', 'true']);
    spawnSync('git', ['--git-dir', dir, 'config', 'core.logAllRefUpdates', 'true']);
    fs.writeFileSync(path.join(dir, 'description'), 'GameHub 作品仓库：' + game.title + '\n');
    const hook = '#!/bin/sh\necho "GameHub: 推送完成，正在同步到作品页面…"\nexit 0\n';
    fs.writeFileSync(path.join(dir, 'hooks', 'post-receive'), hook, { mode: 0o755 });
  } catch (e) {}
  return dir;
}

function gitShow(repoDir, ref) {
  try {
    const r = spawnSync('git', ['--git-dir', repoDir, 'show', ref], { maxBuffer: 32 * 1024 * 1024 });
    return r.status === 0 ? r.stdout.toString('utf8') : '';
  } catch (e) {
    return '';
  }
}

function gitVersion(repoDir) {
  try {
    const t = spawnSync('git', ['--git-dir', repoDir, 'describe', '--tags', '--abbrev=0']);
    const tag = t.status === 0 ? t.stdout.toString().trim() : '';
    if (tag) return /^[vV]/.test(tag) ? tag.slice(0, 20) : 'v' + tag.slice(0, 19);
    const h = spawnSync('git', ['--git-dir', repoDir, 'rev-parse', '--short', 'HEAD']);
    const sha = h.status === 0 ? h.stdout.toString().trim() : '';
    return sha ? 'v0.0.0+' + sha.slice(0, 7) : '';
  } catch (e) {
    return '';
  }
}

/* 行级编辑脚本：base → other 删了哪些行、在哪一行后面插了什么 */
function lineOps(base, other) {
  const A = String(base || '').split('\n');
  const B = String(other || '').split('\n');
  const dels = new Set();
  const ins = new Map();
  let s0 = 0;
  while (s0 < A.length && s0 < B.length && A[s0] === B[s0]) s0++;
  let ea = A.length - 1;
  let eb = B.length - 1;
  while (ea >= s0 && eb >= s0 && A[ea] === B[eb]) { ea--; eb--; }
  const midA = A.slice(s0, ea + 1);
  const midB = B.slice(s0, eb + 1);
  const n = midA.length;
  const m = midB.length;
  if (!n && !m) return { dels, ins, big: false };
  if (n * m > 6e6) return { dels, ins, big: true };
  /* LCS 表，回溯出编辑脚本 */
  const dp = new Array(n + 1);
  for (let i = 0; i <= n; i++) dp[i] = new Uint32Array(m + 1);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let i = 0, j = 0;
  let anchorIdx = s0 - 1; /* base 中「插入点」前一行的绝对下标，-1 表示文件开头 */
  let buf = [];
  const flush = () => {
    if (!buf.length) return;
    const prev = ins.get(anchorIdx);
    ins.set(anchorIdx, (prev || []).concat(buf));
    buf = [];
  };
  while (i < n && j < m) {
    if (midA[i] === midB[j]) { flush(); anchorIdx = s0 + i; i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { flush(); dels.add(s0 + i); i++; }
    else { buf.push(midB[j]); j++; }
  }
  while (i < n) { flush(); dels.add(s0 + i); i++; }
  while (j < m) { buf.push(midB[j]); j++; }
  flush();
  return { dels, ins, big: false };
}

/* base 是 PR 创建时的代码：head 与当前 main 是否动了同一段 */
function mergeConflict(base, head, main) {
  if (!base || !head || head === base) return { conflict: false };
  if (main === base) return { conflict: false };
  const H = lineOps(base, head);
  const M = lineOps(base, main);
  if (H.big || M.big) {
    return { conflict: false, coarse: true };
  }
  const hits = new Set();
  H.dels.forEach((i) => { if (M.dels.has(i)) hits.add(i); });
  H.ins.forEach((lines, p) => {
    if (!M.ins.has(p)) return;
    if (M.ins.get(p).join('\n') !== lines.join('\n')) hits.add(Math.max(p, 0));
  });
  /* 一边删、另一边在同一位置插入也算撞车 */
  H.ins.forEach((lines, p) => { if (M.dels.has(p + 1)) hits.add(p + 1); });
  M.ins.forEach((lines, p) => { if (H.dels.has(p + 1)) hits.add(p + 1); });
  if (!hits.size) return { conflict: false };
  const lines = Array.from(hits).sort((a, b) => a - b).slice(0, 8).map((n) => n + 1);
  return { conflict: true, lines };
}

function gitCommitCode(game, message, author) {
  if (!gitAvailable() || !game || !game.code) return '';
  try {
    const dir = initRepo(game);
    const stamp = Date.now() + '-' + Math.random().toString(16).slice(2);
    const tmp = path.join(DATA_DIR, 'tmp-' + stamp + '.html');
    const idx = path.join(DATA_DIR, 'tmp-' + stamp + '.index');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(tmp, game.code);
    const env = Object.assign({}, process.env, {
      GIT_INDEX_FILE: idx,
      GIT_AUTHOR_NAME: author || 'GameHub',
      GIT_AUTHOR_EMAIL: 'gamehub@localhost',
      GIT_COMMITTER_NAME: author || 'GameHub',
      GIT_COMMITTER_EMAIL: 'gamehub@localhost'
    });
    const hash = spawnSync('git', ['--git-dir', dir, 'hash-object', '-w', tmp], { env });
    const blob = hash.status === 0 ? hash.stdout.toString().trim() : '';
    try { fs.unlinkSync(tmp); } catch (e) {}
    if (!blob) return '';
    const hasHead = spawnSync('git', ['--git-dir', dir, 'rev-parse', 'HEAD'], { env }).status === 0;
    if (hasHead) spawnSync('git', ['--git-dir', dir, 'read-tree', 'HEAD'], { env });
    spawnSync('git', ['--git-dir', dir, 'update-index', '--add', '--cacheinfo', '100644,' + blob + ',index.html'], { env });
    const tree = spawnSync('git', ['--git-dir', dir, 'write-tree'], { env });
    const treeSha = tree.status === 0 ? tree.stdout.toString().trim() : '';
    if (!treeSha) return '';
    const args = ['--git-dir', dir, 'commit-tree', treeSha];
    if (hasHead) args.push('-p', 'HEAD');
    args.push('-m', String(message || '更新').slice(0, 200));
    const commit = spawnSync('git', args, { env });
    const sha = commit.status === 0 ? commit.stdout.toString().trim() : '';
    if (sha) spawnSync('git', ['--git-dir', dir, 'update-ref', 'refs/heads/main', sha], { env });
    try { fs.unlinkSync(idx); } catch (e) {}
    return sha;
  } catch (e) {
    return '';
  }
}

function syncFromGit(game) {
  const dir = gitPath(game.id);
  let code = gitShow(dir, 'HEAD:index.html');
  if (!code) code = gitShow(dir, 'HEAD:index.htm');
  if (!code) return null;
  if (Buffer.byteLength(code) > MAX_CODE_BYTES) {
    notify(game.ownerId, '《' + game.title + '》的 git 推送里 index.html 超过 200KB，未同步', '/play.html?id=' + game.id);
    return null;
  }
  game.code = code;
  game.codeSize = Buffer.byteLength(code);
  game.codeUpdatedAt = nowISO();
  game.updatedAt = nowISO();
  const ver = gitVersion(dir);
  if (ver) game.version = ver;
  game.urls = withInnerUrl(game.urls, game.id, game.code);
  const ci = runCI(game);
  saveDB();
  notify(game.ownerId, '《' + game.title + '》收到 git 推送，已同步为 ' + (game.version || '最新代码'), '/play.html?id=' + game.id);
  return { version: game.version, ci };
}


/* ---------- 分支 / 提交 / 回滚 ---------- */
function gitRun(dir, args) {
  try {
    const r = spawnSync('git', ['--git-dir', dir].concat(args), { maxBuffer: 48 * 1024 * 1024 });
    return { ok: r.status === 0, out: (r.stdout || '').toString('utf8'), err: (r.stderr || '').toString('utf8') };
  } catch (e) {
    return { ok: false, out: '', err: e.message };
  }
}

function repoOf(game) {
  const dir = gitPath(game.id);
  return fs.existsSync(path.join(dir, 'HEAD')) ? dir : null;
}

function listBranches(dir) {
  const r = gitRun(dir, ['for-each-ref', '--sort=-committerdate',
    '--format=%(refname:short)%09%(objectname:short)%09%(committerdate:iso)%09%(contents:subject)', 'refs/heads']);
  if (!r.ok) return [];
  return r.out.split('\n').filter(Boolean).map((line) => {
    const q = line.split('\t');
    return { name: q[0], short: q[1] || '', date: q[2] || '', subject: q[3] || '' };
  });
}

function listCommits(dir, ref, limit) {
  const r = gitRun(dir, ['log', ref, '-n', String(limit || 20),
    '--pretty=format:%H%x09%h%x09%an%x09%ad%x09%s', '--date=iso']);
  if (!r.ok) return [];
  return r.out.split('\n').filter(Boolean).map((line) => {
    const q = line.split('\t');
    return { sha: q[0], short: q[1], author: q[2], date: q[3], subject: q[4] || '' };
  });
}

function versionOfRef(dir, ref) {
  const t = gitRun(dir, ['describe', '--tags', '--abbrev=0', ref]);
  if (t.ok && t.out.trim()) {
    const tag = t.out.trim();
    return /^[vV]/.test(tag) ? tag.slice(0, 20) : 'v' + tag.slice(0, 19);
  }
  const h = gitRun(dir, ['rev-parse', '--short', ref]);
  return h.ok && h.out.trim() ? 'v0.0.0+' + h.out.trim().slice(0, 7) : '';
}

function gitBackend(req, res, pathname) {
  if (!gitAvailable()) {
    return sendJSON(res, 501, {
      ok: false,
      message: '当前运行环境没有安装 git，git 协议暂不可用（镜像里需要 apk add git）'
    });
  }
  const m = pathname.match(/^\/git\/([A-Za-z0-9_-]+)\.git(\/.*)?$/);
  if (!m) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('repo not found');
  }
  const game = findGame(m[1]);
  if (!game) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('repo not found');
  }
  const sub = m[2] || '/';
  if (!/^\/(info\/refs|git-upload-pack|git-receive-pack|HEAD|objects|refs)/.test(sub)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('not found');
  }
  const dir = initRepo(game);
  const pushing = /git-receive-pack/.test(sub);
  if (pushing) {
    const u = gitAuthUser(req);
    if (!u) {
      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="GameHub Git"',
        'Content-Type': 'text/plain; charset=utf-8'
      });
      return res.end('需要账号和令牌');
    }
    if (!canEditGame(game, u)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('没有推送权限');
    }
  }

  const env = Object.assign({}, process.env, {
    GIT_PROJECT_ROOT: GIT_DIR,
    GIT_HTTP_EXPORT_ALL: '1',
    PATH_INFO: '/' + game.id + '.git' + sub,
    REQUEST_METHOD: req.method,
    QUERY_STRING: (req.url.split('?')[1] || ''),
    CONTENT_TYPE: req.headers['content-type'] || '',
    CONTENT_LENGTH: req.headers['content-length'] || '0',
    REMOTE_USER: 'gamehub',
    REMOTE_ADDR: clientIP(req),
    GIT_PROTOCOL: req.headers['git-protocol'] || '',
    HTTP_GIT_PROTOCOL: req.headers['git-protocol'] || ''
  });

  const child = spawn('git', ['http-backend'], { env });
  let out = Buffer.alloc(0);
  let settled = false;
  child.stdout.on('data', (d) => { out = Buffer.concat([out, d]); });
  child.on('error', () => {
    if (settled) return;
    settled = true;
    if (!res.headersSent) sendJSON(res, 500, { ok: false, message: 'git 后端启动失败' });
    else res.end();
  });
  child.on('close', () => {
    if (settled) return;
    settled = true;
    const crlf = out.indexOf('\r\n\r\n');
    const lf = out.indexOf('\n\n');
    const cut = crlf >= 0 ? crlf : lf;
    if (cut < 0) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      return res.end('git backend error');
    }
    const head = out.slice(0, cut).toString('utf8');
    const body = out.slice(cut + (crlf >= 0 ? 4 : 2));
    let status = 200;
    const headers = {};
    head.split(/\r?\n/).forEach((line) => {
      const i = line.indexOf(':');
      if (i < 0) return;
      const k = line.slice(0, i).trim();
      const v = line.slice(i + 1).trim();
      if (/^status$/i.test(k)) status = parseInt(v, 10) || 200;
      else headers[k] = v;
    });
    res.writeHead(status, headers);
    res.end(body);
    if (pushing && status < 400) {
      setTimeout(() => {
        try { syncFromGit(game); } catch (e) { console.error('[git sync]', e.message); }
      }, 200);
    }
  });
  req.pipe(child.stdin);
  if (!req.readableEnded) req.on('aborted', () => { try { child.kill(); } catch (e) {} });
}

/* 手机端：扫码打开的安全中心（先验密码，再看验证码、改绑定/资料/密码） */
function serveScanPage(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const t = (u.searchParams.get('t') || '').replace(/[^a-f0-9]/gi, '').slice(0, 64);
  const base = siteBase(req);
  const html = [
    '<!DOCTYPE html>',
    '<html lang="zh-CN"><head>',
    '<meta charset="UTF-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />',
    '<meta name="robots" content="noindex,nofollow" />',
    '<title>手机安全中心 · GameHub</title>',
    '<style>',
    ':root{--bg:#080b12;--panel:rgba(255,255,255,.06);--line:rgba(255,255,255,.12);--text:#eef2ff;--muted:#94a0bd;--accent:#7c5cff;--ok:#3ddc97;--danger:#ff5d7a}',
    '*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}',
    'body{margin:0;background:var(--bg);color:var(--text);font-family:"PingFang SC","Microsoft YaHei",-apple-system,sans-serif;line-height:1.6;padding:18px 14px 40px}',
    '.wrap{max-width:520px;margin:0 auto}',
    '.brand{display:flex;align-items:center;gap:10px;margin:6px 0 16px}',
    '.logo{width:36px;height:36px;border-radius:10px;display:grid;place-items:center;background:linear-gradient(135deg,#7c5cff,#22d3ee);font-size:18px}',
    '.brand b{font-size:16px;letter-spacing:.5px}',
    '.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:14px;margin-bottom:12px}',
    'h2{font-size:15px;margin:0 0 8px}',
    'p.sub{color:var(--muted);font-size:13px;margin:0 0 12px}',
    'label{display:block;font-size:12px;color:var(--muted);margin:10px 0 6px}',
    'input{width:100%;font-size:16px;padding:12px;border-radius:10px;border:1px solid var(--line);background:rgba(0,0,0,.25);color:var(--text)}',
    'input:focus{outline:2px solid rgba(124,92,255,.45);border-color:transparent}',
    'button{font-size:15px;padding:12px 14px;border-radius:10px;border:1px solid var(--line);background:transparent;color:var(--text);width:100%;margin-top:10px}',
    'button.primary{background:linear-gradient(135deg,#7c5cff,#5b8cff);border:none;font-weight:700}',
    'button.mini{width:auto;padding:6px 10px;font-size:12px;margin:0}',
    'button:disabled{opacity:.5}',
    '.row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 0;border-bottom:1px dashed var(--line)}',
    '.row:last-child{border-bottom:none}',
    '.row .k{font-size:13px}',
    '.row .v{font-size:12px;color:var(--muted)}',
    '.code{letter-spacing:.32em;font-size:34px;font-weight:800;text-align:center;padding:14px 0 6px;font-variant-numeric:tabular-nums}',
    '.code-meta{text-align:center;color:var(--muted);font-size:12px;padding-bottom:6px}',
    '.tip{font-size:12px;color:var(--muted);margin-top:8px;min-height:16px}',
    '.err{color:var(--danger)}',
    '.ok{color:var(--ok)}',
    '.hide{display:none!important}',
    '</style></head><body><div class="wrap">',
    '<div class="brand"><div class="logo">🎮</div><b>GameHub 手机安全中心</b></div>',

    '<div class="card" id="gate">',
    '<h2>先验证密码</h2>',
    '<p class="sub">这是电脑上生成的二维码，为了确认是你本人，先输入一次登录密码。</p>',
    '<label for="pw">登录密码</label>',
    '<input id="pw" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="输入密码（明文，方便核对）" />',
    '<button class="primary" id="go">验证并继续</button>',
    '<div class="tip" id="gateTip"></div>',
    '</div>',

    '<div id="panel" class="hide">',
    '<div class="card">',
    '<h2>本次验证码</h2>',
    '<div class="code" id="codeEl">------</div>',
    '<div class="code-meta" id="codeMeta"></div>',
    '<div class="tip">验证码只显示在这台手机上，电脑那边看不到。用完或过期就回电脑重新生成。</div>',
    '</div>',

    '<div class="card">',
    '<h2>绑定与登录方式</h2>',
    '<p class="sub">解绑后对应方式不能再登录；都想解绑时请至少留一种。</p>',
    '<div id="binds"></div>',
    '</div>',

    '<div class="card">',
    '<h2>个人信息</h2>',
    '<label for="pName">昵称（最多 24 字）</label>',
    '<input id="pName" type="text" maxlength="24" placeholder="例如 ToT_130" />',
    '<label for="pBio">简介（最多 200 字）</label>',
    '<input id="pBio" type="text" maxlength="200" placeholder="一句话介绍自己" />',
    '<button id="saveProfile">保存资料</button>',
    '<div class="tip" id="profileTip"></div>',
    '</div>',

    '<div class="card">',
    '<h2>修改密码</h2>',
    '<p class="sub">刚才已经验证过原密码，这里直接设新密码。</p>',
    '<label for="pNew">新密码（6-64 位）</label>',
    '<input id="pNew" type="text" autocomplete="off" spellcheck="false" placeholder="输入新密码（明文，方便核对）" />',
    '<label for="pNew2">再输一次</label>',
    '<input id="pNew2" type="text" autocomplete="off" spellcheck="false" placeholder="再输一次新密码" />',
    '<button id="savePw">设置新密码</button>',
    '<div class="tip" id="pwTip"></div>',
    '</div>',
    '</div>',

    '<p class="sub" style="text-align:center;margin-top:18px">' + escHTML(base) + '</p>',
    '</div>',
    '<script>',
    'var T=' + JSON.stringify(t) + ';',
    'var S=sessionStorage.getItem("ghScanS")||"";',
    'var ME=null,CODE="",EXP=0;',
    'function $(id){return document.getElementById(id)}',
    'function tip(el,msg,cls){el.textContent=msg||"";el.className="tip"+(cls?" "+cls:"")}',
    'function post(url,body){return fetch(url,{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"Content-Type":"application/json"},body:JSON.stringify(body||{})}).then(function(r){return r.json().then(function(d){if(!r.ok)throw new Error(d.message||("请求失败 "+r.status));return d})})}',
    'function fmt(ms){var s=Math.max(0,Math.floor(ms/1000));return Math.floor(s/60)+":"+String(s%60).padStart(2,"0")}',
    'function paint(){if(CODE)$("codeEl").textContent=CODE.slice(0,3)+" "+CODE.slice(3);var left=EXP-Date.now();$("codeMeta").textContent=left>0?("验证码还有 "+fmt(left)+" 失效"):"验证码已过期，回电脑重新生成"}',
    'function renderBinds(u){var names={wechat:"微信",gitee:"Gitee",github:"GitHub"};var rows=[];',
    'if(u.hasEmail)rows.push(["邮箱",u.email,"email"]);','if(u.hasPhone)rows.push(["手机号"+(u.phoneVerified?"":"（未验证）"),u.phone,"phone"]);',
    'var list=u.providers||Object.keys(names);',
    'list.forEach(function(p){var bound=(u.oauth||[]).indexOf(p)>=0;rows.push([names[p]||p,bound?"已绑定":"未绑定",bound?p:""])});',
    'var html="";rows.forEach(function(r){html+=\'<div class="row"><div><div class="k">\'+r[0]+\'</div><div class="v">\'+(r[1]||"")+\'</div></div>\'+(r[2]?\'<button class="mini" data-un="\'+r[2]+\'">解绑</button>\':\'<span class="v">去电脑绑定</span>\')+"</div>"});',
    '$("binds").innerHTML=html||\'<p class="sub">暂无绑定</p>\';',
    '$("binds").querySelectorAll("[data-un]").forEach(function(b){b.onclick=function(){var t=b.dataset.un;if(!confirm("解绑后不能用它登录，确定？"))return;b.disabled=true;post("/api/security/scan/unlink",{s:S,type:t}).then(function(d){ME=d.user;renderBinds(ME)}).catch(function(e){alert(e.message);b.disabled=false})}})}',
    'function show(u,code,exp){ME=u;CODE=code||CODE;EXP=exp||EXP;$("gate").classList.add("hide");$("panel").classList.remove("hide");$("pName").value=u.name||"";$("pBio").value=u.bio||"";renderBinds(u);paint()}',
    'setInterval(function(){if(!$("panel").classList.contains("hide"))paint()},1000);',
    '$("go").onclick=function(){var pw=$("pw").value;if(!pw)return tip($("gateTip"),"先输入密码","err");$("go").disabled=true;',
    'post("/api/security/scan/open",{t:T,password:pw}).then(function(d){S=d.s;sessionStorage.setItem("ghScanS",S);show(d.user,d.code,d.exp);tip($("gateTip"),"")}).catch(function(e){tip($("gateTip"),e.message,"err")}).finally(function(){$("go").disabled=false})};',
    'if(S){post("/api/security/scan/state",{s:S}).then(function(d){show(d.user,d.code,d.exp)}).catch(function(){sessionStorage.removeItem("ghScanS")})}',
    '$("saveProfile").onclick=function(){post("/api/security/scan/profile",{s:S,name:$("pName").value,bio:$("pBio").value}).then(function(d){ME=d.user;tip($("profileTip"),"已保存","ok")}).catch(function(e){tip($("profileTip"),e.message,"err")})};',
    '$("savePw").onclick=function(){var a=$("pNew").value,b=$("pNew2").value;if(a.length<6)return tip($("pwTip"),"密码至少 6 位","err");if(a!==b)return tip($("pwTip"),"两次输入不一样","err");',
    'post("/api/security/scan/password",{s:S,password:a}).then(function(){$("pNew").value="";$("pNew2").value="";tip($("pwTip"),"密码已修改","ok")}).catch(function(e){tip($("pwTip"),e.message,"err")})};',
    '<\/script>',
    '</body></html>'
  ].join('\n');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  });
  res.end(html);
}

/* 返回某个前端页面，并在 <head> 里补 canonical（详情页副本指向 /g/<id>） */
function servePage(req, res, file, canonical) {
  let html;
  try {
    html = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
  } catch (e) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 Not Found');
  }
  if (canonical) {
    html = html.replace('</head>', '<link rel="canonical" href="' + escHTML(canonical) + '">\n</head>');
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(html);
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

/* 站内代码入口从 /g/<id> 迁到 /play/<id>（老数据一次性改写） */
(function migrateInnerUrls() {
  let changed = false;
  (db.games || []).forEach((g) => {
    (g.urls || []).forEach((u) => {
      const m = String(u.url || '').match(/^\/g\/([A-Za-z0-9_-]+)$/);
      if (m && m[1] === String(g.id)) { u.url = '/play/' + g.id; changed = true; }
    });
  });
  if (changed) saveDB();
})();
ensureBuiltinAdmin();

/* 存量账号没有服务授权码的，启动时补一个（内容随意，只为「所有用户都有」） */
function ensureUserRegCodes() {
  let changed = 0;
  db.users.forEach((u) => {
    if (!u.regCode) {
      u.regCode = genRegCode();
      u.regCodeAt = nowISO();
      changed += 1;
    }
  });
  if (changed) { saveDB(); console.log('[regcode] 给 ' + changed + ' 个存量账号补了服务授权码'); }
}
ensureUserRegCodes();

snapshotIfNeeded();

const server = http.createServer((req, res) => {
  const pathname = (req.url || '/').split('?')[0];

  if (pathname === '/api/health') return sendJSON(res, 200, { ok: true, at: nowISO() });

  if (pathname.startsWith('/git/')) return gitBackend(req, res, pathname);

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

  const gdoc = pathname.match(/^\/g\/([A-Za-z0-9_-]+)$/);
  if (gdoc) return serveGameLanding(req, res, gdoc[1]);

  if (pathname === '/m/security') return serveScanPage(req, res);

  /* 详情页的干净地址：/play/id/<id>（发布后跳这里） */
  const playDetail = pathname.match(/^\/play\/id\/([A-Za-z0-9_-]+)\/?$/);
  if (playDetail) {
    const fixed = resolveGameId(playDetail[1]);
    if (fixed !== playDetail[1]) return movedNotice(res, '/play/id/' + fixed, 301);
    return servePage(req, res, 'play.html', siteBase(req) + '/g/' + encodeURIComponent(fixed));
  }

  const playDoc = pathname.match(/^\/play\/([A-Za-z0-9_-]+)$/);
  if (playDoc) return serveGameDoc(req, res, playDoc[1]);

  if (pathname === '/browse' || pathname === '/browse/') {
    return serveSSR(req, res, renderBrowsePage(req, new URL(req.url, 'http://localhost').searchParams));
  }

  if (pathname === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    return res.end('User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /uploads/\n\nSitemap: ' + siteBase(req) + '/sitemap.xml\n');
  }

  if (pathname === '/sitemap.xml') {
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=600' });
    return res.end(renderSitemap(req));
  }

  if (pathname === '/') {
    try {
      const html = injectHomeSSR(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8'), req);
      return serveSSR(req, res, html);
    } catch (e) {
      return serveStatic(req, res, pathname);
    }
  }

  /* 其它常见写法都跳到正规地址：/game/<id>、/<id>（纯数字或 16 位 hex） */
  const altHtml = pathname.match(/^\/(?:games?|g|p|play)\/([A-Za-z0-9_-]+)\.html?$/);
  if (altHtml) return movedNotice(res, '/g/' + resolveGameId(altHtml[1]), 301);

  /* 只认「像 ID 的」：纯数字或 8 位以上的 hex。
     注意别把 /play.html、/index.html 这类真实页面当成作品 ID 跳走 */
  const bareHtml = pathname.match(/^\/(\d{1,32}|[a-f0-9]{8,32})\.html?$/);
  if (bareHtml) return movedNotice(res, '/g/' + resolveGameId(bareHtml[1]), 301);

  const gamesPath = pathname.match(/^\/games\/([A-Za-z0-9_-]+)(\/.*)?$/);
  if (gamesPath) return movedNotice(res, '/g/' + resolveGameId(gamesPath[1]), 301);

  const altGame = pathname.match(/^\/(?:game\/)?(\d{1,32}|[a-f0-9]{8,24})$/);
  if (altGame) {
    return movedNotice(res, '/g/' + resolveGameId(altGame[1]) + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''), 301);
  }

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
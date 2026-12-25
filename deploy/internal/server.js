/* ============================================================================
 * 客户巡检台账 · 内部部署服务端（单进程：静态资源 + /api）
 *
 * 由 Cloudflare Workers 版本等价移植，接口契约、口令算法、权限模型完全一致：
 *   · 鉴权   Bearer Token，sessions 表，按用户配置的登录超时滑动过期（默认 30 分钟）
 *   · 口令   随机盐 + 400 轮 SHA-256（与前端 hashPwd 同算法）
 *   · 存储   SQLite（Node 24 内置 node:sqlite，WAL），单文件 /data/inspection.db
 *
 * 设计取舍：不引入任何 npm 依赖。内网出口对 Cloudflare 网段（npmjs.org /
 * nodejs.org）不可达，原生模块编译会失败；内置 SQLite 让构建过程完全离线，
 * 只需一个 node 基础镜像即可交付。
 *
 * 启动环境变量：
 *   PORT               监听端口，默认 8443
 *   APP_DIR            静态资源根目录，默认 /app
 *   DATA_DIR           数据目录（挂载卷），默认 /data
 *   TLS_CERT/TLS_KEY   PEM 证书与私钥路径；两者都存在时启用 HTTPS，否则退回 HTTP
 *   HTTPS_PORT         对外 HTTPS 端口（仅用于拼跳转地址），默认 443
 *   HTTP_REDIRECT_PORT 额外监听一个明文端口并 301 跳到 HTTPS；0 表示不启用
 *   TMAP_KEY           腾讯地图 WebService Key（地点检索代理），默认内置 Key
 * ==========================================================================*/

'use strict';

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
/* 备份/恢复核心库（打包、解包、调度计算、scp/sftp/tftp 推送、凭据加解密） */
const BK = require('./backup-lib.js');

const PORT = parseInt(process.env.PORT || '8443', 10);
const APP_DIR = path.resolve(process.env.APP_DIR || '/app');
const DATA_DIR = path.resolve(process.env.DATA_DIR || '/data');
const HASH_ROUNDS = 400;
const MAX_BODY = 200 * 1024 * 1024; // 台账 JSON 较大；附件走 base64 JSON（100MB 文件 ≈ 133MB base64）
/* 腾讯地图 WebService Key（地点检索代理用）：页面已公开该 Key，此处仅作服务端默认值；
   可用环境变量 TMAP_KEY 覆盖。浏览器直连 apis.map.qq.com 会被 CORS 拦截，必须走本代理。 */
const DEFAULT_TMAP_KEY = '5BDBZ-G6VEQ-SAM5O-BQSZP-FCV6T-DHFMA';
/* 高德地图 Key（2026-10 换用）：Web 服务 + JS API 同一 Key，可用环境变量 AMAP_KEY 覆盖 */
const DEFAULT_AMAP_KEY = '96eb5c271c76440bcb9a15ed493fa350';
/* 高德 WS 常见 infocode → 可读提示 */
function amapErrMsg(infocode, info) {
  const code = String(infocode || '');
  if (code === '10009') return '高德 Key 与服务类型不匹配（USERKEY_PLAT_NOMATCH），请在高德控制台确认 Key 类型';
  if (code === '10003') return '高德 Key 请求过多，已超出每日配额，请明日再试或在控制台提升配额';
  if (code === '10021' || code === '10044') return '高德检索服务今日配额已用尽，请明天再试或在控制台提升配额';
  if (code === '10008') return '高德 Key 非法或已过期，请联系管理员在高德开放平台检查';
  if (code === '10019') return '高德请求过于频繁，请稍候几秒重试';
  if (code === '20003') return '高德服务访问量超限，请稍后重试';
  return '高德检索服务出错（' + (code || '未知') + (info ? ' ' + info : '') + '），请稍后重试';
}
/* TLS：进程内终止（https.createServer），无需前置 nginx。
   证书缺失时退回 HTTP 明文（便于本地调试），生产环境务必提供证书。 */
const TLS_CERT = process.env.TLS_CERT || '/certs/server.crt';
const TLS_KEY = process.env.TLS_KEY || '/certs/server.key';
const HTTPS_PORT = parseInt(process.env.HTTPS_PORT || '443', 10);
const REDIRECT_PORT = parseInt(process.env.HTTP_REDIRECT_PORT || '0', 10);

/* ---------------- 数据库 ---------------- */
fs.mkdirSync(DATA_DIR, { recursive: true });
/* 首页照片存放目录：必须落在 DATA_DIR（挂载卷）内。
   静态文件在构建时 COPY 进镜像，写 /app/assets 会在下次 rebuild 后丢失。 */
const PHOTO_DIR = path.join(DATA_DIR, 'photo');
fs.mkdirSync(PHOTO_DIR, { recursive: true });
/* 巡检附件（图片/文件）：同样必须落在挂载卷内 */
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
/* Office 文档转 PDF 的缓存目录：与附件同卷，重建镜像不丢；
   源附件删除时一并清理，避免残留孤儿。 */
const PREVIEW_DIR = path.join(DATA_DIR, 'preview');
fs.mkdirSync(PREVIEW_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'inspection.db');
/* db 用 let 而非 const：数据恢复需要 close → 替换文件 → 重新打开。
   node:sqlite 是同步 API，这几步在同一个 tick 内完成，不会有请求夹在中间。 */
let db;
function openDb() {
  db = new DatabaseSync(DB_FILE);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 5000');
}
openDb();
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  username    TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'user',
  status      TEXT NOT NULL DEFAULT 'active',
  note        TEXT NOT NULL DEFAULT '',
  salt        TEXT NOT NULL,
  hash        TEXT NOT NULL,
  must_change INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  last_login  TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL DEFAULT 'local',
  perm        TEXT NOT NULL DEFAULT 'rw',
  server_id   TEXT NOT NULL DEFAULT '',
  share_from  TEXT NOT NULL DEFAULT '',
  multi_ledger INTEGER NOT NULL DEFAULT 0,
  /* 企业微信通知（2026-11-16）：wx_cfg 存 JSON（type/hook/corpid/secret/agentid/to/tpl/skipSelf/acts），
     密钥类字段只落库、任何接口都只给「是否已设置」 */
  wx_enabled  INTEGER NOT NULL DEFAULT 0,
  wx_cfg      TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS auth_servers (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  type       TEXT NOT NULL,
  host       TEXT NOT NULL,
  port       INTEGER NOT NULL DEFAULT 0,
  enabled    INTEGER NOT NULL DEFAULT 1,
  cfg        TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS ledgers (
  username   TEXT PRIMARY KEY,
  data       TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  username   TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(username);
CREATE INDEX IF NOT EXISTS idx_sessions_exp  ON sessions(expires_at);
/* 企业微信推送流水：只留「最近 N 条」，用于管理员核对「到底发出去没有」 */
CREATE TABLE IF NOT EXISTS wx_logs (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  at       TEXT NOT NULL,
  kind     TEXT NOT NULL DEFAULT '',   /* notify / test */
  ok       INTEGER NOT NULL DEFAULT 0,
  target   TEXT NOT NULL DEFAULT '',   /* robot / app */
  summary  TEXT NOT NULL DEFAULT '',   /* 消息首行（客户与条数） */
  err      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_wx_logs_user ON wx_logs(username);
CREATE TABLE IF NOT EXISTS attachments (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  mime       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  owner      TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  ext        TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_attachments_owner ON attachments(owner);
CREATE TABLE IF NOT EXISTS ledger_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  username   TEXT NOT NULL,             /* 数据归属（共享数据集的 owner 用户名） */
  actor      TEXT NOT NULL,             /* 实际操作人 */
  kind       TEXT NOT NULL,             /* customer / visit / region / init */
  action     TEXT NOT NULL,             /* add / update / delete */
  target     TEXT NOT NULL DEFAULT '',  /* 对象名称（客户名 / 日期 / 区域名） */
  detail     TEXT NOT NULL DEFAULT '',  /* 字段级变更明细 */
  at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_logs_owner ON ledger_logs(username, at);
/* 备份与恢复（2026-11-25）
   backup_targets —— 异地目标服务器，可配多台；密码/私钥以 AES-256-GCM 加密后存 secret。
   backup_tasks   —— 定时任务，每条自定义「内容档位 + 周期 + 保留份数 + 下发目标」。
   backup_runs    —— 每次备份/恢复/下发的执行记录，用于界面展示与排障。 */
CREATE TABLE IF NOT EXISTS backup_targets (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL DEFAULT '',
  proto       TEXT NOT NULL DEFAULT 'scp',
  host        TEXT NOT NULL DEFAULT '',
  port        INTEGER NOT NULL DEFAULT 22,
  user        TEXT NOT NULL DEFAULT '',
  auth        TEXT NOT NULL DEFAULT 'password',
  secret      TEXT NOT NULL DEFAULT '',
  remote_dir  TEXT NOT NULL DEFAULT '',
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  last_at     TEXT NOT NULL DEFAULT '',
  last_ok     INTEGER,
  last_msg    TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS backup_tasks (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL DEFAULT '',
  include_db   INTEGER NOT NULL DEFAULT 1,
  include_files INTEGER NOT NULL DEFAULT 0,
  freq         TEXT NOT NULL DEFAULT 'daily',
  weekday      INTEGER NOT NULL DEFAULT 0,
  at_time      TEXT NOT NULL DEFAULT '02:30',
  keep         INTEGER NOT NULL DEFAULT 7,
  target_ids   TEXT NOT NULL DEFAULT '',
  enabled      INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL,
  last_run_at  TEXT NOT NULL DEFAULT '',
  last_result  TEXT NOT NULL DEFAULT '',
  next_at      TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS backup_runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'manual',
  scope      TEXT NOT NULL DEFAULT '',
  file       TEXT NOT NULL DEFAULT '',
  size       INTEGER NOT NULL DEFAULT 0,
  ok         INTEGER NOT NULL DEFAULT 1,
  actor      TEXT NOT NULL DEFAULT '',
  detail     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_backup_runs_at ON backup_runs(at);
/* 多认证源绑定（2026-11-19）：一个账号可同时挂多个认证源，登录以本表为准；
   users.source / server_id 降级为「主绑定」快照，供旧界面与旧接口读取。 */
CREATE TABLE IF NOT EXISTS user_auth_sources (
  username    TEXT NOT NULL,
  server_id   TEXT NOT NULL,
  external_id TEXT NOT NULL DEFAULT '',
  is_primary  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (username, server_id)
);
CREATE INDEX IF NOT EXISTS idx_uas_server ON user_auth_sources(server_id);
/* 免认证登录（OIDC 授权码流）的两张一次性凭据表：
   sso_states —— 跳转前落盘，回调校验后立即删除，防重放；
   sso_tickets —— 回调成功后的短时票据，前端兑换正式会话后立即删除。 */
CREATE TABLE IF NOT EXISTS sso_states (
  state        TEXT PRIMARY KEY,
  server_id    TEXT NOT NULL,
  nonce        TEXT NOT NULL DEFAULT '',
  verifier     TEXT NOT NULL DEFAULT '',
  redirect_uri TEXT NOT NULL DEFAULT '',
  return_to    TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sso_tickets (
  ticket     TEXT PRIMARY KEY,
  token      TEXT NOT NULL,
  username   TEXT NOT NULL,
  created_at TEXT NOT NULL
);
/* 运营中心（op.zdns.cn）项目技术信息：配置一行（令牌 / 间隔 / 上次结果），
   拉取结果按「基准用户」整体存一份，供 admin 页面展示与导出。 */
CREATE TABLE IF NOT EXISTS op_config (
  k          TEXT PRIMARY KEY,               -- 固定 'main'
  v          TEXT NOT NULL                   -- JSON：token/intervalHours/lastSyncAt/lastResult/progress/owner
);
CREATE TABLE IF NOT EXISTS op_sync (
  owner      TEXT PRIMARY KEY,               -- 基准用户（以其台账客户名为检索条件）
  updated_at TEXT NOT NULL,
  data       TEXT NOT NULL DEFAULT '{}',     -- { customers:[{name,accountId,rows[],total}], summary }
  error      TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS crm_config (
  k          TEXT PRIMARY KEY,               -- 固定 'main'（单行配置）
  v          TEXT NOT NULL                   -- JSON：loginName / password / intervalHours / lastSyncAt / lastResult / session
);
CREATE TABLE IF NOT EXISTS crm_matches (
  customer_name TEXT PRIMARY KEY,
  status       TEXT NOT NULL,               -- ok（已匹配）/ miss（未匹配）
  record_id    TEXT NOT NULL DEFAULT '',    -- 商机 recordId
  level       INTEGER NOT NULL DEFAULT 0,   -- 1=客户名精确 2=项目名包含
  multi       INTEGER NOT NULL DEFAULT 0,   -- 多条命中（取最新一条）
  data        TEXT NOT NULL DEFAULT '{}',   -- {opp, maintenance, warranty, error}
  updated_at  TEXT NOT NULL
);
/* 区域统计缓存（2026-11-06）：按战区拉取 CRM 全域项目与维保，结果按战区各存一行。
   data = { stats, rows, summary, projects, truncated } */
CREATE TABLE IF NOT EXISTS crm_stat (
  region      TEXT PRIMARY KEY,
  updated_at  TEXT NOT NULL,
  data        TEXT NOT NULL DEFAULT '{}'
);
/* CRM 项目名清单（2026-12-07）：新建客户时的名称候选。
   name = 项目名称去掉「技术专用-」前缀，就是台账里可选的客户名；
   customer = 该商机的 CRM「客户名称」，匹配时用它反查，
   使客户名写成项目名（如「衡水银行集团GSLB一期」）仍能命中该客户全部商机。
   每次 CRM 同步整体替换，不保留历史。 */
CREATE TABLE IF NOT EXISTS crm_projects (
  name        TEXT PRIMARY KEY,
  customer    TEXT NOT NULL DEFAULT '',
  raw         TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crm_projects_customer ON crm_projects(customer);
/* AI 分析报告（2026-12-25）：接口配置存 ai_config(k='main')；
   ai_prompts = 提示词版本（可设默认，仅一条 is_default=1）；
   ai_reports = 生成记录（只保留结果与快照，不存原始台账）。 */
CREATE TABLE IF NOT EXISTS ai_config (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_prompts (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  content     TEXT NOT NULL,
  is_default  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  created_by  TEXT NOT NULL DEFAULT '',
  updated_by  TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS ai_reports (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL,
  customer_id   TEXT NOT NULL DEFAULT '',
  customer_name TEXT NOT NULL DEFAULT '',
  visit_ids     TEXT NOT NULL DEFAULT '[]',
  visit_count   INTEGER NOT NULL DEFAULT 0,
  prompt_id     TEXT NOT NULL DEFAULT '',
  prompt_name   TEXT NOT NULL DEFAULT '',
  prompt_text   TEXT NOT NULL DEFAULT '',
  model         TEXT NOT NULL DEFAULT '',
  content       TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_reports_user ON ai_reports(username, created_at);
`);

/* 老库补列：attachments.ext（存盘真实扩展名）。SQLite 无 ADD COLUMN IF NOT EXISTS，先查 pragma */
try {
  const cols = db.prepare('PRAGMA table_info(attachments)').all().map(function (c) { return c.name; });
  if (cols.length && cols.indexOf('ext') < 0) {
    db.exec("ALTER TABLE attachments ADD COLUMN ext TEXT NOT NULL DEFAULT ''");
    console.log('[migrate] attachments 增加 ext 列');
  }
} catch (e) {
  console.error('[migrate] attachments.ext 处理失败：' + (e && e.message));
}

/* 老库补列：users.source / perm / server_id（本地用户 → 本地/远程用户、读写/只读权限） */
try {
  const ucols = db.prepare('PRAGMA table_info(users)').all().map(function (c) { return c.name; });
  const add = [
    ['source', "ALTER TABLE users ADD COLUMN source TEXT NOT NULL DEFAULT 'local'"],
    ['perm', "ALTER TABLE users ADD COLUMN perm TEXT NOT NULL DEFAULT 'rw'"],
    ['server_id', "ALTER TABLE users ADD COLUMN server_id TEXT NOT NULL DEFAULT ''"],
    ['share_from', "ALTER TABLE users ADD COLUMN share_from TEXT NOT NULL DEFAULT ''"],
    ['session_mins', 'ALTER TABLE users ADD COLUMN session_mins INTEGER NOT NULL DEFAULT 30'],
    ['hide_sensitive', 'ALTER TABLE users ADD COLUMN hide_sensitive INTEGER NOT NULL DEFAULT 0'],
    ['name_cn', "ALTER TABLE users ADD COLUMN name_cn TEXT NOT NULL DEFAULT ''"],
    ['crm_visible', 'ALTER TABLE users ADD COLUMN crm_visible INTEGER NOT NULL DEFAULT 0'],
    ['stat_visible', 'ALTER TABLE users ADD COLUMN stat_visible INTEGER NOT NULL DEFAULT 0'],
    /* 多台账权限（2026-11-09）：设了共享来源的账号可另有一份自己的台账 */
    ['multi_ledger', 'ALTER TABLE users ADD COLUMN multi_ledger INTEGER NOT NULL DEFAULT 0'],
    /* 企业微信通知（2026-11-16）：每用户独立配置，巡检记录增删改后推送 */
    ['wx_enabled', 'ALTER TABLE users ADD COLUMN wx_enabled INTEGER NOT NULL DEFAULT 0'],
    ['wx_cfg', "ALTER TABLE users ADD COLUMN wx_cfg TEXT NOT NULL DEFAULT '{}'"],
    /* AI 分析报告（2026-12-25）：超管按用户分配使用权限，默认关闭 */
    ['ai_enabled', 'ALTER TABLE users ADD COLUMN ai_enabled INTEGER NOT NULL DEFAULT 0']
  ];
  add.forEach(function (pair) {
    if (ucols.indexOf(pair[0]) < 0) {
      db.exec(pair[1]);
      console.log('[migrate] users 增加 ' + pair[0] + ' 列');
    }
  });
} catch (e) {
  console.error('[migrate] users 账号来源列处理失败：' + (e && e.message));
}

/* 一次性回填：历史单源账号转成一条主绑定。已存在则跳过，可反复执行。 */
try {
  const n = db.prepare(
    'INSERT OR IGNORE INTO user_auth_sources (username, server_id, external_id, is_primary, created_at) ' +
    "SELECT username, server_id, '', 1, ? FROM users WHERE server_id <> '' AND source <> 'local'"
  ).run(nowIso()).changes;
  if (n) console.log('[migrate] 认证源绑定回填 ' + n + ' 条');
} catch (e) {
  console.error('[migrate] 认证源绑定回填失败：' + (e && e.message));
}

/* ---------------- 基础工具 ---------------- */
function sha256Hex(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}
function hashPwd(pwd, salt) {
  let x = String(salt) + '|' + String(pwd);
  for (let i = 0; i < HASH_ROUNDS; i++) x = sha256Hex(x + '#' + i + '|' + salt);
  return x;
}
function randHex(bytes) { return crypto.randomBytes(bytes).toString('hex'); }
function newSalt() { return 'S' + randHex(8); }
function newToken() { return randHex(24); }
/* 弱口令拦截：只作用于「新建账号」与「修改口令」，存量口令不受影响——
   否则规则一上线，所有 6 位老口令的账号会当场进不来。
   长度取 8 位而非 12 位：内网账号多为域账号映射，规则过严会被绕过成贴在显示器上。 */
const WEAK_PWD = ['12345678', '123456789', '1234567890', '87654321', 'password', 'passw0rd',
  'admin123', 'admin888', 'zdns1234', 'qwerty123', 'abc12345', '11111111', '00000000',
  'a1234567', 'iloveyou', '1qaz2wsx', 'qwer1234'];
function pwdProblem(pwd) {
  const s = String(pwd == null ? '' : pwd);
  if (s.length < 8) return '密码至少 8 位';
  if (WEAK_PWD.indexOf(s.toLowerCase()) >= 0) return '该密码过于常见，请更换一个';
  return '';
}
function nowIso() { return new Date().toISOString(); }
function normName(v) { return String(v == null ? '' : v).trim().toLowerCase(); }
function validUsername(u) { return /^[A-Za-z0-9_.-]{3,32}$/.test(u); }

/* ---------------- 企业微信通知（用户级配置） ----------------
   与 worker/wecom-notify.mjs 的投递逻辑配套：本段只做「配置归一化 + 脱敏视图」，
   投递本身在模块里（内网按需 await import，公网直接 import）。
   密钥（webhook 的 key / corpsecret）只落库，接口一律只回「已设置」或掩码。 */
const WX_HOOK_RE = /^https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[A-Za-z0-9_-]+$/;
/* 企业微信手机号（@ 归属人用）：单号，允许 + 国家码 */
const WX_PHONE_RE = /^\+?\d{5,20}$/;
/* 触发动作（新增/修改/删除）合集，顺序与前端、wecom-notify.mjs 保持一致 */
const WX_ACTS = ['add', 'update', 'delete'];
/* v 未传 = 沿用 base；base 也没有 = 全选（兼容没有 acts 字段的旧配置） */
function wxNormActs(v, base) {
  const src = v === undefined ? base : v;
  if (src === undefined || src === null) return WX_ACTS.slice();
  const arr = Array.isArray(src) ? src : String(src || '').split(/[,，;；\s]+/);
  const hit = arr.map(function (s) { return String(s == null ? '' : s).trim().toLowerCase(); });
  return WX_ACTS.filter(function (a) { return hit.indexOf(a) >= 0; });
}
/* 消息形式：card（默认）/ text / markdown。老配置没有该字段时按 card 下发。 */
function wxNormFmt(v, base) {
  const s = String(v === undefined ? (base === undefined ? 'card' : base) : v).toLowerCase();
  return (s === 'text' || s === 'markdown') ? s : 'card';
}
function wxSplitTo(v) {
  return String(v == null ? '' : v).split(/[,，;；\s]+/)
    .map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 50);
}
function wxMaskHook(h) {
  h = String(h || '');
  if (!h) return '';
  const m = /^(.*[?&]key=)(.+)$/.exec(h);
  if (!m) return h.slice(0, 12) + '****';
  const k = m[2];
  return m[1] + (k.length > 4 ? k.slice(0, 4) + '****' : '****');
}
/* 前端可见视图：hook 打码、secret 只给 hasSecret */
function wxView(enabled, raw) {
  const c = parseCfg(raw);
  const type = c.type === 'app' ? 'app' : 'robot';
  const to = c.to || '';
  const ready = !!enabled && (type === 'app'
    ? !!(c.corpid && c.secret && c.agentid && wxSplitTo(to).length)
    : WX_HOOK_RE.test(String(c.hook || '')));
  return {
    enabled: !!enabled,
    type: type,
    hook: wxMaskHook(c.hook),
    hasHook: !!c.hook,
    corpid: c.corpid || '',
    agentid: c.agentid || '',
    hasSecret: !!c.secret,
    to: to,
    /* 手机号只用于「卡片后补发一条 @ 归属人」，与接收人(to) 解耦 */
    phone: c.phone || '',
    /* @ 归属人开关：默认开；关闭后卡片就是最后一条消息 */
    atOwner: c.atOwner !== undefined ? !!c.atOwner : true,
    tpl: c.tpl || '',
    skipSelf: !!c.skipSelf,
    /* 消息形式：card（默认，带跳转卡片）/ text / markdown */
    fmt: wxNormFmt(undefined, c.fmt),

    /* 触发动作：老配置没有这个字段时按全选下发，前端不至于出现「三个都没勾」 */
    acts: wxNormActs(undefined, c.acts),
    ready: ready
  };
}
/* 入参归一化：密钥类字段留空 = 沿用旧值（前端拿不到明文）；返回 { err } 或 { cfg, enabled } */
function ensureWxInput(input, base) {
  input = input || {};
  base = base || {};
  const type = String(input.type || base.type || 'robot').toLowerCase();
  if (type !== 'robot' && type !== 'app') return { err: '接入方式需为「群机器人」或「自建应用」' };
  const cfg = {
    type: type,
    hook: base.hook || '',
    corpid: base.corpid || '',
    secret: base.secret || '',
    agentid: base.agentid || '',
    to: base.to || '',
    phone: base.phone || '',
    atOwner: base.atOwner !== undefined ? (base.atOwner ? 1 : 0) : 1,
    tpl: base.tpl || '',
    skipSelf: base.skipSelf ? 1 : 0,
    fmt: wxNormFmt(undefined, base.fmt),
    acts: wxNormActs(undefined, base.acts)
  };
  if (input.hook !== undefined) {
    const h = String(input.hook || '').trim();
    /* 前端回填的是掩码（key 中间带 ****），说明管理员没改，沿用库内原值 */
    if (h.indexOf('****') < 0) {
      if (h && !WX_HOOK_RE.test(h)) {
        return { err: 'Webhook 地址格式不正确（应以 https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key= 开头）' };
      }
      cfg.hook = h;
    }
  }
  if (input.corpid !== undefined) cfg.corpid = String(input.corpid || '').trim();
  if (input.agentid !== undefined) cfg.agentid = String(input.agentid || '').trim();
  if (input.secret) cfg.secret = String(input.secret).trim();
  if (input.clearSecret) cfg.secret = '';
  if (input.to !== undefined) cfg.to = wxSplitTo(input.to).join(', ');
  if (input.phone !== undefined) {
    const ph = String(input.phone || '').replace(/[\s()（）-]/g, '');
    if (ph && !WX_PHONE_RE.test(ph)) return { err: '企业微信手机号格式不正确（只填一个号码，可带 + 与国家码）' };
    cfg.phone = ph;
  }
  if (input.atOwner !== undefined) cfg.atOwner = input.atOwner ? 1 : 0;
  if (input.tpl !== undefined) {
    const t = String(input.tpl || '');
    if (t.length > 2000) return { err: '消息模板最多 2000 字' };
    cfg.tpl = t;
  }
  if (input.skipSelf !== undefined) cfg.skipSelf = input.skipSelf ? 1 : 0;
  if (input.fmt !== undefined) cfg.fmt = wxNormFmt(input.fmt, undefined);
  if (input.acts !== undefined) cfg.acts = wxNormActs(input.acts, undefined);

  const enabled = input.enabled ? 1 : 0;
  if (enabled) {
    if (type === 'robot' && !cfg.hook) return { err: '启用前请填写群机器人 Webhook 地址' };
    if (type === 'app') {
      if (!cfg.corpid || !cfg.agentid) return { err: '启用前请填写 corpid 与 agentid' };
      if (!cfg.secret) return { err: '启用前请填写 corpsecret' };
      if (!/^\d{4,12}$/.test(String(cfg.agentid))) return { err: 'agentid 应为数字（企业微信应用详情页可见）' };
      if (!wxSplitTo(cfg.to).length) return { err: '自建应用需填写接收人 userid（可在企业微信通讯录查看）' };
    }
    if (!cfg.acts.length) return { err: '请至少勾选一个触发动作（新增 / 修改 / 删除）' };
  }
  return { cfg: cfg, enabled: enabled };
}

/* 认证来源：local = 本地口令；radius / tacacs / ldap = 由对应认证服务器校验
   perm：rw = 读写；ro = 只读（可看可导出，不能改台账）
   mapUser 的第二个参数是「认证服务器 id → 记录」的映射，用于带出名称，避免前端二次查询 */
/* 注意：本函数必须对「数据库行」和「已映射的对象」都成立——
   resolveAuth() 返回的已是映射对象，bundleFor() 里再次 mapUser 时若只读下划线列名，
   hide_sensitive / must_change / created_at 等会全部丢失（曾导致隐藏账号在前端被判为
   「可见」而重新画出眼睛）。因此这里统一做两种字段名的兼容。 */
function mapUser(row, srvMap) {
  row = row || {};
  const source = row.source || 'local';
  const sid = row.server_id || row.serverId || '';
  const srv = (sid && srvMap) ? srvMap[sid] : null;
  return {
    id: row.username,
    username: row.username,
    name: row.name,
    role: row.role,
    status: row.status,
    note: row.note || '',
    mustChange: row.must_change != null ? !!row.must_change : !!row.mustChange,
    createdAt: String(row.created_at || row.createdAt || '').slice(0, 10),
    lastLogin: row.last_login || row.lastLogin || '',
    source: source,
    perm: row.perm === 'ro' ? 'ro' : 'rw',
    serverId: sid,
    serverName: srv ? srv.name : (sid ? '（认证服务器已删除）' : ''),
    serverType: srv ? srv.type : (sid ? '' : source),
    shareFrom: row.share_from != null ? row.share_from : (row.shareFrom || ''),
    sessionMins: normSessionMins(row.session_mins != null ? row.session_mins : row.sessionMins),
    hideSensitive: row.hide_sensitive != null ? !!row.hide_sensitive : !!row.hideSensitive,
    nameCn: row.name_cn != null ? row.name_cn : (row.nameCn || ''),
    crmVisible: row.crm_visible != null ? !!row.crm_visible : !!row.crmVisible,
    statVisible: row.stat_visible != null ? !!row.stat_visible : !!row.statVisible,
    multiLedger: row.multi_ledger != null ? !!row.multi_ledger : !!row.multiLedger,
    aiEnabled: row.ai_enabled != null ? !!row.ai_enabled : !!row.aiEnabled,
    /* 企业微信通知：wx_cfg 是 JSON 字符串（库内），已映射对象直接带 wx 视图 */
    wx: row.wx && typeof row.wx === 'object' ? row.wx : wxView(
      row.wx_enabled != null ? row.wx_enabled : row.wxEnabled,
      row.wx_cfg != null ? row.wx_cfg : row.wxCfg
    )
  };
}

/* ---------------- 认证服务器（远程用户） ---------------- */
/* cfg 里可能含共享密钥，绝不能原样回传前端：列表接口只给 hasSecret 标记 */
/* 两类认证源：
   · 口令校验（radius / tacacs / ldap）—— 本站把用户名与口令转发给对方校验；
   · 免认证登录（oidc / oauth2 / saml / cas / ticket / header）—— 由统一身份平台完成
     认证后把身份带回本站，本站不接触口令。后者本轮只做「配置 + 绑定 + 连通性自检」，
     回调链路按协议在后续版本实现（配置项已按各协议标准参数一次留全）。 */
const PWD_AUTH_TYPES = ['radius', 'tacacs', 'ldap'];
const SSO_AUTH_TYPES = ['oidc', 'oauth2', 'saml', 'cas', 'ticket', 'header'];
const AUTH_TYPES = PWD_AUTH_TYPES.concat(SSO_AUTH_TYPES);
const AUTH_DEFAULT_PORT = { radius: 1812, tacacs: 49, ldap: 389 };
const AUTH_LABEL = {
  local: '本地', radius: 'RADIUS', tacacs: 'TACACS+', ldap: 'LDAP',
  oidc: 'OIDC', oauth2: 'OAuth 2.0', saml: 'SAML 2.0',
  cas: 'CAS', ticket: '票据直跳', header: '反向代理头'
};
function isSsoType(t) { return SSO_AUTH_TYPES.indexOf(t) >= 0; }

/* 免认证源里属于「密钥」的字段：只落库，任何列表/详情接口都不回传原值，
   只回 secretKeys（哪些已设置），前端据此给「已设置，留空不修改」的提示。 */
const SSO_SECRET_KEYS = ['clientSecret', 'sharedSecret', 'headerSecret', 'spKey'];
/* 允许回传前端的非敏感字段。新增协议参数时只改这一处 + ensureSsoInput 的分支。 */
const SSO_CFG_KEYS = [
  'timeout', 'insecure', 'extraParams',
  'issuer', 'clientId', 'scope', 'redirectUri', 'pkce', 'jwksUri',
  'authorizeUrl', 'tokenUrl', 'userinfoUrl', 'tokenAuth', 'userinfoMethod',
  'idpMetadataUrl', 'idpEntityId', 'idpSsoUrl', 'idpCert', 'spEntityId',
  'nameIdFormat', 'signAuthn', 'spCert',
  'casServerUrl', 'casVersion', 'serviceUrl', 'renew', 'gateway',
  'ticketValidateUrl', 'ticketParam', 'ticketMethod',
  'headerAccount', 'headerName', 'headerDept', 'headerSecretName', 'allowIps',
  'accountClaim', 'nameClaim', 'deptClaim', 'accountAttr', 'nameAttr', 'deptAttr',
  'accountField', 'nameField', 'deptField'
];
/* 长文本字段（证书 / 私钥）单独放宽长度 */
const SSO_LONG_KEYS = ['idpCert', 'spCert', 'spKey'];
function ssoCfgView(cfg) {
  const out = {};
  SSO_CFG_KEYS.forEach(function (k) {
    if (cfg[k] === undefined || cfg[k] === null) return;
    out[k] = cfg[k];
  });
  return out;
}
function ssoSecretSet(cfg) {
  return SSO_SECRET_KEYS.filter(function (k) { return !!String(cfg[k] || ''); });
}
/* 从 URL 里取主机名（host 列用于列表展示与排序，SSO 类型没有独立的主机/端口） */
function hostOfUrl(u) {
  const m = /^https?:\/\/([^\/:?#]+)/i.exec(String(u || ''));
  return m ? m[1] : '';
}
function ssoPrimaryUrl(type, cfg) {
  if (type === 'oidc') return cfg.issuer || '';
  if (type === 'oauth2') return cfg.authorizeUrl || '';
  if (type === 'saml') return cfg.idpSsoUrl || cfg.idpMetadataUrl || '';
  if (type === 'cas') return cfg.casServerUrl || '';
  if (type === 'ticket') return cfg.ticketValidateUrl || '';
  return '';
}
function joinUrl(base, tail) {
  const b = String(base || '').replace(/\/+$/, '');
  const t = String(tail || '');
  return b + (t.charAt(0) === '/' ? t : '/' + t);
}

function parseCfg(v) {
  if (v && typeof v === 'object') return v;
  try { return JSON.parse(String(v || '{}')) || {}; } catch (e) { return {}; }
}
function serversMap() {
  const out = {};
  db.prepare('SELECT * FROM auth_servers').all().forEach(function (r) { out[r.id] = r; });
  return out;
}

/* ---------------- 多认证源绑定 ----------------
   user_auth_sources 是登录的唯一依据；users.source / server_id 只是主绑定快照。
   排序固定为「主源在前」，登录时按该顺序逐个尝试口令型认证源。 */
function bindingsOf(username) {
  try {
    return db.prepare(
      'SELECT b.server_id, b.external_id, b.is_primary, s.name, s.type, s.enabled, s.host, s.port, s.cfg ' +
      'FROM user_auth_sources b LEFT JOIN auth_servers s ON s.id = b.server_id ' +
      'WHERE b.username = ? ORDER BY b.is_primary DESC, b.created_at'
    ).all(username);
  } catch (e) { return []; }
}
function bindingsAll() {
  const out = {};
  try {
    db.prepare(
      'SELECT b.username, b.server_id, b.external_id, b.is_primary, s.name, s.type, s.enabled ' +
      'FROM user_auth_sources b LEFT JOIN auth_servers s ON s.id = b.server_id ' +
      'ORDER BY b.is_primary DESC, b.created_at'
    ).all().forEach(function (b) { (out[b.username] = out[b.username] || []).push(b); });
  } catch (e) { /* 表未建立时按无绑定处理 */ }
  return out;
}
function bindView(b) {
  return {
    serverId: b.server_id,
    name: b.name || '（认证源已删除）',
    type: b.type || '',
    sso: isSsoType(b.type),
    enabled: b.enabled == null ? true : !!b.enabled,
    externalId: b.external_id || '',
    primary: !!b.is_primary
  };
}
/* 给用户视图补上多源信息：一次查全表再分发，避免逐账号查询 */
function attachBindings(users) {
  const bmap = bindingsAll();
  users.forEach(function (x) {
    const list = bmap[x.username] || [];
    x.authSources = list.map(bindView);
    x.serverIds = list.map(function (b) { return b.server_id; });
  });
  return users;
}
function normServerIds(body) {
  let raw = body ? body.serverIds : undefined;
  if (raw === undefined && body && body.serverId !== undefined) raw = [body.serverId];
  if (raw === undefined) return null;
  if (!Array.isArray(raw)) raw = [raw];
  const out = [];
  raw.forEach(function (v) {
    const s = String(v == null ? '' : v).trim();
    if (s && out.indexOf(s) < 0) out.push(s);
  });
  return out;
}
function resolveServers(ids) {
  const servers = [];
  for (const id of ids) {
    const srv = db.prepare('SELECT * FROM auth_servers WHERE id = ?').get(id);
    if (!srv) return { err: '所选认证服务器不存在' };
    if (!srv.enabled) return { err: '所选认证服务器「' + srv.name + '」已停用' };
    servers.push(srv);
  }
  return { servers: servers };
}
/* 整体重写某个账号的绑定：第一条为主源，并同步 users 快照 */
function setBindings(username, servers) {
  db.prepare('DELETE FROM user_auth_sources WHERE username = ?').run(username);
  servers.forEach(function (srv, i) {
    db.prepare(
      'INSERT INTO user_auth_sources (username, server_id, external_id, is_primary, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(username, srv.id, '', i === 0 ? 1 : 0, nowIso());
  });
  const p = servers[0] || null;
  db.prepare('UPDATE users SET source = ?, server_id = ? WHERE username = ?')
    .run(p ? p.type : 'local', p ? p.id : '', username);
  return p;
}
function serverView(row, userCount) {
  const cfg = parseCfg(row.cfg);
  const sso = isSsoType(row.type);
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    sso: sso,
    host: row.host,
    port: row.port || AUTH_DEFAULT_PORT[row.type] || 0,
    enabled: !!row.enabled,
    createdAt: (row.created_at || '').slice(0, 10),
    updatedAt: row.updated_at || '',
    userCount: userCount || 0,
    hasSecret: !!String(cfg.secret || '') || ssoSecretSet(cfg).length > 0,
    /* 哪些密钥已设置（只给键名，不给值）；免认证源可能同时有 Client Secret / 共享密钥 / SP 私钥 */
    secretKeys: sso ? ssoSecretSet(cfg) : [],
    /* 只回传非敏感配置；密钥只给「是否已设置」 */
    cfg: sso ? ssoCfgView(cfg) : {
      timeout: cfg.timeout || 5,
      nasId: cfg.nasId || '',
      plain: cfg.plain ? 1 : 0,
      bindPattern: cfg.bindPattern || '',
      bindDn: cfg.bindDn || '',
      baseDn: cfg.baseDn || '',
      userAttr: cfg.userAttr || '',
      tls: cfg.tls ? 1 : 0,
      verifyTls: cfg.verifyTls ? 1 : 0
    },
    hasBindPwd: !!String(cfg.bindPassword || '')
  };
}
function listServers() {
  const counts = {};
  db.prepare('SELECT server_id, COUNT(*) AS n FROM user_auth_sources GROUP BY server_id')
    .all().forEach(function (r) { counts[r.server_id] = r.n; });
  return db.prepare('SELECT * FROM auth_servers ORDER BY created_at').all()
    .map(function (r) { return serverView(r, counts[r.id] || 0); });
}
function canWriteUser(u) { return u.role === 'admin' || (u.perm !== 'ro'); }

/* ---------------- 远程认证：网络传输 + 协议模块 ---------------- */
/* 协议编解码在 worker/auth-protocols.mjs（与 Cloudflare Workers 版共用同一份），
   这里只负责提供 Node 侧的 UDP / TCP 传输实现。 */
let protocolsMod = null;
function loadProtocols() {
  if (!protocolsMod) {
    /* 部署后与本文件同级；从仓库直接跑时在 ../worker/ 下（deploy.sh 会把这份拷到同级） */
    protocolsMod = import('./auth-protocols.mjs').catch(function () {
      return import('../../worker/auth-protocols.mjs');
    });
    /* 加载失败不缓存，便于放好文件后免重启重试 */
    protocolsMod.catch(function () { protocolsMod = null; });
  }
  return protocolsMod;
}

/* ---------------- CRM（询盘云/销售易）台账关联 ----------------
 * 协议实现在 worker/crm-client.mjs（与 Cloudflare Workers 版共用同一份）：
 * 登录（账密自动，RSA PKCS1-v1_5）+ 商机全量拉取 + 客户两级匹配 + NeoBI 维保明细。
 * 这里只负责：配置存取 / 定时调度 / 快照落库 / API 路由。 */
let crmMod = null;
function loadCrm() {
  if (!crmMod) {
    crmMod = import('./crm-client.mjs').catch(function () {
      return import('../../worker/crm-client.mjs');
    });
    crmMod.catch(function () { crmMod = null; });
  }
  return crmMod;
}

/* ---------------- 运营中心（op.zdns.cn）客户技术信息 ----------------
 * 协议在 worker/op-client.mjs（公网 Worker 与这里共用同一份）。
 * 认证用平台统一身份签发的 AccessToken：浏览器 localStorage 里那份，有效期 8 小时，
 * 由超管在界面上粘贴；过期后接口直接返回「令牌已过期」，不做自动续期。 */
let opMod = null;
function loadOp() {
  if (!opMod) {
    opMod = import('./op-client.mjs').catch(function () {
      return import('../../worker/op-client.mjs');
    });
    opMod.catch(function () { opMod = null; });
  }
  return opMod;
}
const OP_BATCH = 6;                /* 单次请求最多回源几个客户（29 家一轮约 5 批） */
const OP_DEFAULT_INTERVAL = 12;    /* 定时拉取默认间隔：12 小时 */
function readOpConfig() {
  const row = db.prepare("SELECT v FROM op_config WHERE k = 'main'").get();
  const d = { token: '', updatedAt: '', intervalHours: OP_DEFAULT_INTERVAL, auto: false, owner: '', lastSyncAt: '', lastResult: null, progress: null };
  if (!row) return d;
  try {
    const v = JSON.parse(row.v) || {};
    return Object.assign(d, {
      token: String(v.token || ''), updatedAt: String(v.updatedAt || ''),
      intervalHours: Number(v.intervalHours) > 0 ? Number(v.intervalHours) : OP_DEFAULT_INTERVAL,
      auto: !!v.auto, owner: String(v.owner || ''),
      lastSyncAt: String(v.lastSyncAt || ''), lastResult: v.lastResult || null,
      progress: v.progress || null
    });
  } catch (e) { return d; }
}
function saveOpConfig(cfg) {
  db.prepare("INSERT INTO op_config (k, v) VALUES ('main', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
    .run(JSON.stringify(cfg));
}
/* 本地客户名 → 运营中心 accountId：按关键词逐个放宽，命中即止 */
async function opResolve(cfg, name) {
  const O = await loadOp();
  for (const kw of O.opKeywords(name)) {
    const r = await O.opListAccount(cfg, kw, { fetch: fetch });
    if (!r.ok) return r;
    const pick = O.opPickMatch(name, r.list);
    if (pick) {
      return {
        ok: true, accountId: String(pick.item.accountId),
        accountName: String(pick.item.accountName || ''), level: pick.level, multi: pick.multi || 1
      };
    }
  }
  return { ok: false, code: 'nomatch', message: '运营中心没有匹配到该客户' };
}
/* 按基准用户台账里的客户名逐个拉取网络信息；分批执行，进度写进配置供前端轮询 */
async function runOpBatch(owner, reset) {
  const c = readOpConfig();
  if (!c.token) return { ok: false, message: '运营中心访问令牌尚未配置' };
  const O = await loadOp();
  const info = O.opTokenInfo(c.token);
  if (info.exp && info.leftSec <= 30) return { ok: false, message: '访问令牌已过期，请更新后重试' };
  const u = db.prepare('SELECT username, name, name_cn, role FROM users WHERE username = ?').get(owner);
  if (!u) return { ok: false, message: '基准用户不存在' };
  const led = readLedger(owner, false);
  const names = ((led && led.customers) || []).map(function (x) { return x && x.name; }).filter(Boolean);

  let prog = c.progress;
  if (!prog || reset || prog.owner !== owner || prog.done) {
    prog = { owner: owner, total: names.length, idx: 0, done: false, startedAt: nowIso(), rows: [], failed: [] };
  }
  const cfg = { token: c.token };
  const end = Math.min(names.length, prog.idx + OP_BATCH);
  for (let i = prog.idx; i < end; i++) {
    const nm = names[i];
    const hit = await opResolve(cfg, nm);
    if (!hit.ok) { prog.failed.push({ name: nm, message: hit.message }); continue; }
    const pj = await O.opProject(cfg, hit.accountId, { fetch: fetch });
    if (!pj.ok) { prog.failed.push({ name: nm, message: pj.message }); continue; }
    prog.rows.push({
      name: nm, accountId: hit.accountId, accountName: pj.accountName || hit.accountName,
      owner: pj.owner, mainA: pj.mainA, mainB: pj.mainB, department: pj.department,
      rows: pj.rows, total: pj.total, level: hit.level
    });
  }
  prog.idx = end;
  prog.done = prog.idx >= names.length;
  if (prog.done) {
    const data = { owner: owner, customers: prog.rows, failed: prog.failed, generatedAt: nowIso() };
    db.prepare('INSERT INTO op_sync (owner, updated_at, data, error) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(owner) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data, error = excluded.error')
      .run(owner, nowIso(), JSON.stringify(data), prog.failed.length ? (prog.failed.length + ' 个客户未匹配或抓取失败') : '');
    c.lastSyncAt = nowIso();
    c.lastResult = { owner: owner, customers: prog.rows.length, failed: prog.failed.length, total: prog.rows.reduce(function (s, r) { return s + (r.rows || []).length; }, 0) };
    c.progress = null;
  } else {
    c.progress = prog;
  }
  saveOpConfig(c);
  return {
    ok: true, done: prog.done, processed: prog.idx, total: names.length,
    customers: prog.rows.length, failed: prog.failed.length
  };
}

const CRM_DEFAULT_INTERVAL = 12;   /* 小时 */
function readCrmConfig() {
  const row = db.prepare("SELECT v FROM crm_config WHERE k = 'main'").get();
  if (!row) return { loginName: '', password: '', intervalHours: CRM_DEFAULT_INTERVAL, lastSyncAt: '', lastResult: null, session: null };
  try {
    const v = JSON.parse(row.v) || {};
    return {
      loginName: v.loginName || '', password: v.password || '',
      intervalHours: Number(v.intervalHours) > 0 ? Number(v.intervalHours) : CRM_DEFAULT_INTERVAL,
      lastSyncAt: v.lastSyncAt || '', lastResult: v.lastResult || null, session: v.session || null
    };
  } catch (e) { return { loginName: '', password: '', intervalHours: CRM_DEFAULT_INTERVAL, lastSyncAt: '', lastResult: null, session: null }; }
}
function saveCrmConfig(cfg) {
  db.prepare("INSERT INTO crm_config (k, v) VALUES ('main', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
    .run(JSON.stringify(cfg));
}
function crmConfigured() { const c = readCrmConfig(); return !!(c.loginName && c.password); }

/* ---------------- AI 分析报告（2026-12-25） ----------------
   管理员：配置 OpenAI 兼容接口（baseUrl / apiKey / model），维护提示词版本（可设默认），
           按用户分配使用权限（users.ai_enabled）。
   用户：  在总览页「AI 分析」卡片按 区域 → 项目 → 历次登记 选择资料，用默认或自定义提示词
           生成分析报告；报告落库 ai_reports，仅本人可回看。
   安全：  apiKey 只落库不回传（只给尾号提示）；提示词里的 {{customer_name}} / {{region}} /
           {{date}} / {{materials}} 由服务端替换；客户联系电话在送入模型前脱敏。 */
const AI_DEFAULT_PROMPT = `你是一名资深的政企客户巡检与运维分析顾问，需要依据提供的客户资料，撰写一份结构清晰、结论明确、可直接用于内部汇报与客户沟通的《客户巡检分析报告》。

【资料范围】
只能依据以下三类资料进行分析，不得引入资料之外的事实：
1. 客户现网信息：客户档案（区域、地址、联系人、巡检频率、备注等）与 CRM 关联信息（项目、维保、商机字段等）；
2. 巡检登记信息：所选历次巡检记录（巡检日期、方式、巡检人、结果、覆盖分组、备注与问题描述）；
3. 附件清单：巡检记录关联的附件名称、类型与大小。附件原件不在文本中，只能根据名称与所属记录做合理推断，不得编造附件内容。

【写作要求】
- 严格基于资料，不臆测、不编造；资料未覆盖的内容写「资料未提供」，不要自行补全。
- 日期、数量、名称等关键信息必须与资料一致，引用时保留原始表述。
- 按以下五部分输出，使用 Markdown 标题与条目：
  一、项目概况
  二、巡检情况汇总（覆盖了哪些时间、哪些分组，整体结论）
  三、发现的问题与风险（按严重程度排序，标明出自哪次记录）
  四、维保与商务关注（维保到期、项目阶段等，仅依据 CRM 资料）
  五、后续建议（做什么、为什么、优先级，可执行）
- 语言专业、简洁、克制，结论先行；全文控制在 800～1500 字，不写与资料无关的客套话。

【本次分析对象】
客户名称：{{customer_name}}
所属区域：{{region}}
生成日期：{{date}}`;

/* 预置模型服务商（均按 OpenAI 兼容协议接入）。
   models 只是内置的常用候选；管理员可点「更新模型列表」，由服务端按各平台开放接口
   （GET {baseUrl}/models，Gemini / Anthropic 走各自的原生列表接口）实时拉取并缓存到
   ai_config.models，避免模型清单过时。
   内置模型按各平台 2026-12 官方模型列表维护（DeepSeek V4 / Qwen4 / Kimi K3.1 /
   GLM-5.4 / 豆包 Seed 2.1 / ERNIE 5.5 / Hy4 / MiniMax M4 / GPT-6.3 / Gemini 4 / Claude 5）。 */
const AI_PROVIDERS = [
  {
    id: 'deepseek', name: 'DeepSeek 深度求索', baseUrl: 'https://api.deepseek.com',
    models: ['deepseek-v4-pro', 'deepseek-flash'], defaultModel: 'deepseek-v4-pro',
    docs: 'https://api-docs.deepseek.com/zh-cn/', keyUrl: 'https://platform.deepseek.com/api_keys',
    note: 'OpenAI 兼容；DeepSeek 官方当前仅提供 deepseek-v4-pro（旗舰）与 deepseek-flash（经济）两个对话模型'
  },
  {
    id: 'dashscope', name: '阿里云百炼 · 通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: ['qwen4-max', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-max', 'qwen3.7-plus', 'qwen3.7-flash', 'qwen-plus', 'qwen-flash'],
    defaultModel: 'qwen4-max',
    docs: 'https://help.aliyun.com/zh/model-studio/developer-reference/compatibility-of-openai-with-dashscope',
    keyUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
    note: '百炼兼容模式，支持从 /models 自动拉取（平台托管 100+ 模型，各地域 Key 与模型列表不通用）'
  },
  {
    id: 'moonshot', name: '月之暗面 Kimi', baseUrl: 'https://api.moonshot.cn/v1',
    models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3'], defaultModel: 'kimi-k3.1-pro',
    docs: 'https://platform.moonshot.cn/docs/api/chat', keyUrl: 'https://platform.moonshot.cn/console/api-keys',
    note: 'OpenAI 兼容，支持从 /models 自动拉取；moonshot-v1 / kimi-k2.5 等旧模型已下线'
  },
  {
    id: 'zhipu', name: '智谱 AI · GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.2', 'glm-4.7'],
    defaultModel: 'glm-5.4',
    docs: 'https://docs.bigmodel.cn/cn/guide/develop/openai/introduction',
    keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    note: 'OpenAI 兼容，支持从 /models 自动拉取'
  },
  {
    id: 'doubao', name: '火山方舟 · 豆包', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    models: ['doubao-seed-2-1-pro-260915', 'doubao-seed-2-1-lite-260915', 'doubao-seed-2-1-turbo-260628', 'doubao-seed-2-2-turbo-261215', 'doubao-seed-evolving'],
    defaultModel: 'doubao-seed-2-1-pro-260915',
    docs: 'https://www.volcengine.com/docs/82379/1330626',
    keyUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
    note: '可填模型 ID，也可填控制台创建的接入点 ID（ep-…）；带深度思考标签的模型默认开启思考'
  },
  {
    id: 'qianfan', name: '百度千帆 · 文心', baseUrl: 'https://qianfan.baidubce.com/v2',
    models: ['ernie-5.5-flash-preview', 'ernie-light-dt-1.0', 'ernie-5.1', 'ernie-5.0-thinking-preview', 'ernie-x1.1-preview'],
    defaultModel: 'ernie-5.5-flash-preview',
    docs: 'https://cloud.baidu.com/doc/qianfan-api/s/3m7of64lb',
    keyUrl: 'https://console.bce.baidu.com/qianfan/ais/console/applicationConsole/application',
    note: '千帆 V2 兼容接口（通用 API Key）；GET /v2/models 可列出全部模型'
  },
  {
    id: 'hunyuan', name: '腾讯混元', baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    models: ['hy4-flash', 'hy4', 'hy-mt3-pro', 'hy-mt3-plus', 'hy-mt3-lite'], defaultModel: 'hy4-flash',
    docs: 'https://cloud.tencent.com/document/product/1729/111007',
    keyUrl: 'https://console.cloud.tencent.com/hunyuan/api-key',
    note: 'OpenAI 兼容；最新主力为 hy4-flash / hy4，旧版 hy3 等已于 2026-12-30 下线'
  },
  {
    id: 'minimax', name: 'MiniMax', baseUrl: 'https://api.minimax.cn/v1',
    models: ['MiniMax-M4', 'MiniMax-M4-Highspeed', 'MiniMax-M3.1-Flash', 'MiniMax-M3'], defaultModel: 'MiniMax-M4',
    docs: 'https://platform.minimaxi.com/docs/api-reference/text-openai-api',
    keyUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
    note: 'OpenAI 兼容（官方默认推荐 Anthropic 协议，此处用 OpenAI 兼容层）'
  },
  {
    id: 'siliconflow', name: '硅基流动 SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1',
    models: ['deepseek-ai/DeepSeek-V4.1-Flash', 'deepseek-ai/DeepSeek-V4.1-Flash-1017', 'deepseek-ai/DeepSeek-V4-Flash', 'MOONSHOT/kimi-k3.1-pro', 'MiniMaxAI/MiniMax-M3.1-Flash', 'Qwen/Qwen3.8-27B', 'zhipuai/glm-5.3', 'tencent/Hy4-preview'],
    defaultModel: 'deepseek-ai/DeepSeek-V4.1-Flash',
    docs: 'https://docs.siliconflow.cn/cn/api-reference/chat-completions/chat-completions',
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
    note: 'OpenAI 兼容，聚合了各家最新模型；支持从 /models 自动拉取（已过滤向量/语音/图像类）'
  },
  {
    id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.5', 'gpt-5.4'], defaultModel: 'gpt-6.2-sol',
    docs: 'https://platform.openai.com/docs/api-reference/chat', keyUrl: 'https://platform.openai.com/api-keys',
    note: 'OpenAI 官方接口，支持从 /models 自动拉取；gpt-5 及更早的旧模型已停用'
  },
  {
    id: 'gemini', name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    models: ['gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-neon', 'gemini-4-argon', 'gemini-helium', 'gemini-3.8-flash'], defaultModel: 'gemini-4-hydrogen',
    listUrl: 'https://generativelanguage.googleapis.com/v1beta/models?key={key}&pageSize=200', listAuth: 'query', listParse: 'gemini',
    docs: 'https://ai.google.dev/gemini-api/docs/openai', keyUrl: 'https://aistudio.google.com/apikey',
    note: 'OpenAI 兼容层；模型列表走 Gemini 原生 /v1beta/models（key 放查询参数）'
  },
  {
    id: 'anthropic', name: 'Anthropic Claude', baseUrl: 'https://api.anthropic.com/v1',
    models: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2'], defaultModel: 'claude-opus-5-6',
    listUrl: 'https://api.anthropic.com/v1/models?limit=100', listAuth: 'x-api-key', listHeaders: { 'anthropic-version': '2023-06-01' },
    docs: 'https://docs.anthropic.com/en/api/openai-sdk', keyUrl: 'https://console.anthropic.com/settings/keys',
    note: 'Anthropic 的 OpenAI 兼容层；列表接口用 x-api-key 鉴权；Claude 5 系已移除 temperature 参数（本系统自动不传）'
  },
  {
    id: 'custom', name: '自定义（OpenAI 兼容）', baseUrl: '', models: [], defaultModel: '',
    docs: '', keyUrl: '',
    note: '任意 OpenAI 兼容网关（自建 One-API / vLLM / Ollama 等）；填 Base URL 后可尝试拉取 /models，也可直接手填模型名'
  }
];
function aiProviderDef(id) {
  const k = String(id || '');
  for (let i = 0; i < AI_PROVIDERS.length; i++) if (AI_PROVIDERS[i].id === k) return AI_PROVIDERS[i];
  return null;
}
function aiModelsCache(c) {
  return (c && c.models && typeof c.models === 'object' && !Array.isArray(c.models)) ? c.models : {};
}
function aiModelFilter(list) {
  const out = [], seen = {};
  (list || []).forEach(function (m) {
    let s = String(m || '').trim();
    if (!s || s.length > 120) return;
    s = s.replace(/^models\//, '');
    if (seen[s]) return;
    seen[s] = 1; out.push(s);
  });
  return out;
}
/* 过滤向量 / 语音 / 图像 / 审核类模型，只保留可对话的模型 */
const AI_NON_CHAT_RE = /(embed|embedding|tts|whisper|dall-e|moderation|realtime|transcribe|speech|sora|rerank|bge-|imagen|veo|audio|image-generation)/i;
function aiProviderView(p, cache) {
  const c = cache && cache[p.id];
  const fetched = c && Array.isArray(c.list) ? c.list : [];
  const builtin = p.models || [];
  const models = aiModelFilter(fetched.concat(builtin));
  let def = p.defaultModel || '';
  /* 平台已拉取列表时，内置默认模型若已不在平台清单里，改用拉取结果里的可用模型 */
  if (fetched.length && def && models.indexOf(def) < 0) def = fetched[0] || models[0] || def;
  return {
    id: p.id, name: p.name, baseUrl: p.baseUrl || '', docs: p.docs || '', keyUrl: p.keyUrl || '',
    note: p.note || '', defaultModel: def,
    models: models,
    builtinCount: builtin.length, fetchedCount: fetched.length, fetchedAt: (c && c.at) || ''
  };
}

function aiNum(v, def, min, max) {
  const n = Number(v);
  if (!isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
}
function readAiConfig() {
  const row = db.prepare("SELECT v FROM ai_config WHERE k = 'main'").get();
  let v = {};
  try { v = row ? (JSON.parse(row.v) || {}) : {}; } catch (e) { v = {}; }
  return {
    baseUrl: String(v.baseUrl || ''),
    apiKey: String(v.apiKey || ''),
    model: String(v.model || ''),
    provider: String(v.provider || ''),
    models: aiModelsCache(v),
    temperature: aiNum(v.temperature, 0.3, 0, 2),
    maxTokens: Math.round(aiNum(v.maxTokens, 2048, 256, 8192)),
    timeoutSec: Math.round(aiNum(v.timeoutSec, 120, 10, 300))
  };
}
function saveAiConfig(cfg) {
  db.prepare("INSERT INTO ai_config (k, v) VALUES ('main', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
    .run(JSON.stringify(cfg));
}
function aiConfigured(c) { c = c || readAiConfig(); return !!(c.baseUrl && c.model); }
function aiConfigView(c) {
  const cache = aiModelsCache(c);
  return {
    baseUrl: c.baseUrl, model: c.model, provider: c.provider || '',
    temperature: c.temperature, maxTokens: c.maxTokens, timeoutSec: c.timeoutSec,
    configured: aiConfigured(c), hasKey: !!c.apiKey,
    keyHint: c.apiKey ? ('已设置（尾号 ' + c.apiKey.slice(-4) + '）') : '未设置',
    providers: AI_PROVIDERS.map(function (p) { return aiProviderView(p, cache); })
  };
}
function aiEndpoint(baseUrl) {
  const u = String(baseUrl || '').trim().replace(/\/+$/, '');
  return /\/chat\/completions$/i.test(u) ? u : (u + '/chat/completions');
}
async function aiChat(cfg, messages) {
  const t0 = Date.now();
  const ctrl = new AbortController();
  const waitMs = Math.max(10, cfg.timeoutSec || 120) * 1000;
  const timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, waitMs);
  try {
    const headers = { 'content-type': 'application/json' };
    if (cfg.apiKey) headers.authorization = 'Bearer ' + cfg.apiKey;
    /* Claude 5 系（Opus 5 / Sonnet 5 / Fable 5 等）已移除 temperature/top_p/top_k，传了会 400 */
    const noTemp = /anthropic\.com/i.test(String(cfg.baseUrl || '')) || cfg.provider === 'anthropic';
    const payload = { model: cfg.model, messages: messages, max_tokens: cfg.maxTokens, stream: false };
    if (!noTemp) payload.temperature = cfg.temperature;
    const r = await fetch(aiEndpoint(cfg.baseUrl), {
      method: 'POST', headers: headers, signal: ctrl.signal,
      body: JSON.stringify(payload)
    });
    const txt = await r.text();
    let j = null;
    try { j = JSON.parse(txt); } catch (e) {}
    if (!r.ok) {
      const rawMsg = (j && j.error && (j.error.message || j.error)) || ('HTTP ' + r.status);
      const msg = typeof rawMsg === 'string' ? rawMsg : JSON.stringify(rawMsg);
      return { ok: false, status: r.status, error: ('接口返回 ' + r.status + '：' + msg).slice(0, 300) };
    }
    const content = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    if (!content) return { ok: false, error: '接口返回内容为空（请检查模型名称是否正确）' };
    return { ok: true, content: String(content), ms: Date.now() - t0 };
  } catch (e) {
    const aborted = e && (e.name === 'AbortError' || e.code === 'ABORT_ERR');
    return { ok: false, error: aborted ? ('请求超时（' + (cfg.timeoutSec || 120) + ' 秒）') : ('无法连接接口：' + (e && e.message ? e.message : '网络异常')) };
  } finally { clearTimeout(timer); }
}
function aiPromptView(r) {
  return {
    id: r.id, name: r.name, content: r.content, isDefault: !!r.is_default,
    createdAt: r.created_at, updatedAt: r.updated_at, updatedBy: r.updated_by || r.created_by || ''
  };
}
function aiPromptSeed() {
  try {
    if (db.prepare('SELECT COUNT(*) AS n FROM ai_prompts').get().n) return;
    const at = nowIso();
    db.prepare('INSERT INTO ai_prompts (id, name, content, is_default, created_at, updated_at, created_by) VALUES (?, ?, ?, 1, ?, ?, ?)')
      .run('pdefault', '通用巡检分析（预置）', AI_DEFAULT_PROMPT, at, at, 'system');
    console.log('[ai] 已写入预置提示词版本');
  } catch (e) { console.error('[ai] 预置提示词写入失败：' + (e && e.message)); }
}
aiPromptSeed();

function aiMaskPhone(s) {
  const t = String(s || '').trim();
  if (!t) return '';
  return t.replace(/\d{7,}/g, function (m) {
    return m.length >= 11 ? (m.slice(0, 3) + '****' + m.slice(-4)) : (m.slice(0, 2) + '****' + m.slice(-2));
  });
}
function aiFmtSize(n) {
  n = Number(n) || 0;
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}
function aiTrim(s, n) {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return s.length > n ? (s.slice(0, n) + '…') : s;
}
function aiJsonTrim(o, n) {
  let s = '';
  try { s = JSON.stringify(o || null); } catch (e) { s = ''; }
  if (!s || s === 'null' || s === '{}' || s === '[]') return '';
  return s.length > n ? (s.slice(0, n) + '…') : s;
}
const AI_FREQ_LABEL = { y4: '一年 4 次（每季度 1 次）', y12: '一年 12 次（每月 1 次）' };
const AI_RESULT_LABEL = { ok: '正常', issue: '异常', other: '其他' };
function aiBuildMaterials(cust, regionName, visits, crmRow, units) {
  const unitName = {};
  (units || []).forEach(function (u) { if (u && u.id) unitName[u.id] = u.name || u.id; });
  const L = [];
  L.push('【一、客户现网信息】');
  L.push('- 客户名称：' + cust.name);
  L.push('- 所属区域：' + (regionName || '资料未提供'));
  const geo = [cust.province, cust.city].filter(Boolean).join(' / ');
  L.push('- 省份 / 城市：' + (geo || '资料未提供'));
  L.push('- 详细地址：' + (aiTrim(cust.addr, 120) || '资料未提供'));
  const ct = [aiTrim(cust.contact, 40), aiMaskPhone(cust.phone)].filter(Boolean).join('，');
  L.push('- 联系人 / 电话：' + (ct || '资料未提供'));
  L.push('- 巡检频率：' + (AI_FREQ_LABEL[cust.freq] || cust.freq || '资料未提供'));
  L.push('- 台账备注：' + (aiTrim(cust.note, 300) || '无'));
  if (crmRow) {
    let data = {};
    try { data = JSON.parse(crmRow.data || '{}') || {}; } catch (e) {}
    const projects = Array.isArray(data.projects) ? data.projects : [];
    L.push('- CRM 匹配：' + (crmRow.status === 'ok' ? ('已匹配（命中 ' + projects.length + ' 个项目）') : '未匹配'));
    if (projects.length) {
      L.push('- CRM 项目：');
      projects.slice(0, 12).forEach(function (pj) {
        const nm = typeof pj === 'string' ? pj : (pj && (pj.name || pj.raw) || '');
        if (nm) L.push('  · ' + aiTrim(nm, 120));
      });
    }
    if (data.warranty) L.push('- 维保信息：' + aiJsonTrim(data.warranty, 400));
    if (Array.isArray(data.maintenance) && data.maintenance.length) {
      L.push('- 维护记录：' + data.maintenance.length + ' 条（' + aiJsonTrim(data.maintenance.slice(0, 3), 300) + '）');
    }
    if (data.opp) L.push('- CRM 商机字段：' + aiJsonTrim(data.opp, 600));
  } else {
    L.push('- CRM 关联：暂无匹配快照');
  }
  L.push('');
  L.push('【二、巡检登记信息】（共 ' + visits.length + ' 条，按日期倒序）');
  const attLines = [];
  visits.forEach(function (v, i) {
    L.push('### 记录 ' + (i + 1) + '：' + (v.date || '日期未填') + '（' + (AI_RESULT_LABEL[v.result] || v.result || '结果未填') + '）');
    L.push('- 巡检人：' + (aiTrim(v.by, 40) || '未填'));
    L.push('- 巡检方式：' + (aiTrim(v.mode, 40) || '未填'));
    const uids = Array.isArray(v.unitIds) ? v.unitIds : [];
    L.push('- 覆盖分组：' + (uids.length ? uids.map(function (id) { return unitName[id] || id; }).join('、') : '整体巡检（全部分组）'));
    L.push('- 巡检结果：' + (AI_RESULT_LABEL[v.result] || v.result || '未填'));
    L.push('- 备注 / 问题描述：' + (aiTrim(v.note, 600) || '无'));
    const atts = Array.isArray(v.atts) ? v.atts : [];
    if (atts.length) {
      L.push('- 附件：' + atts.map(function (a) { return (a && a.name) ? a.name : '未命名附件'; }).join('、'));
      atts.forEach(function (a) {
        attLines.push('- ' + (v.date || '') + ' · ' + ((a && a.name) ? a.name : '未命名附件') +
          '（' + aiFmtSize(a && a.size) + (a && a.mime ? '，' + a.mime : '') + '）');
      });
    } else {
      L.push('- 附件：无');
    }
    L.push('');
  });
  L.push('【三、附件清单】');
  if (attLines.length) {
    L.push('共 ' + attLines.length + ' 个附件（原件未随文本提供，仅可依据名称与所属记录推断）：');
    attLines.forEach(function (l) { L.push(l); });
  } else {
    L.push('所选登记记录均未上传附件。');
  }
  return L.join('\n');
}

/* AI 分析：定位「当前视图里选中的项目」属于哪份台账。
   前端 DB 的 id 在汇总/多台账视图下带「台账键::」前缀（如 alice::c1、alice::mine::c1），
   单台账视图则是不带前缀的原始 id。超管默认停在汇总视图（scope='__all__'），
   也可以切到某个账号的台账；普通用户只能看自己名下的台账。
   返回 { owner, mine, rawId, canonical }：owner/mine 给 readLedger 用，canonical 是报告落库的稳定键
   （同一项目无论从汇总还是单台账进入，canonical 一致，历史报告才能对上）。无权访问返回 null。 */
function aiResolveTarget(me, isAdmin, scope, customerId, mineFlag) {
  const cid = String(customerId || '');
  const self = String((me && me.username) || '');
  const sc = String(scope || '');
  let key = '', rawId = cid;
  const i = cid.lastIndexOf('::');
  if (i > 0) { key = cid.slice(0, i); rawId = cid.slice(i + 2); }
  if (!rawId) return null;
  let owner = self, mine = !!mineFlag;
  if (key) {
    let kOwner = key, kMine = false;
    if (/::mine$/.test(key)) { kOwner = key.slice(0, -6); kMine = true; }
    if (kOwner !== self && !isAdmin) return null;
    owner = kOwner; mine = kMine;
  } else if (sc && sc !== '__all__') {
    let sOwner = sc, sMine = false;
    if (/::mine$/.test(sc)) { sOwner = sc.slice(0, -6); sMine = true; }
    if (sOwner !== self && !isAdmin) return null;
    owner = sOwner; mine = sMine;
  }
  const lk = ledgerKeyOf(owner, mine);
  return { owner: owner, mine: mine, rawId: rawId, canonical: lk + '::' + rawId };
}

/* 全库客户名去重（所有台账 owner 的 customers[].name） */
function collectCustomerNames() {
  const names = {};
  db.prepare('SELECT username, share_from, multi_ledger, ' +
    '(SELECT COUNT(*) FROM users x WHERE x.share_from = users.username) AS down FROM users').all().forEach(function (r) {
    const d = readLedger(r.username);
    if (d && Array.isArray(d.customers)) {
      d.customers.forEach(function (c) { if (c && c.name) names[c.name] = true; });
    }
    /* 多台账账号的个人台账里也可能有公共台账没有的客户，同样要参与 CRM 匹配 */
    if (r.multi_ledger && (r.share_from || r.down)) {
      const p = readLedger(r.username, true);
      if (p && Array.isArray(p.customers)) {
        p.customers.forEach(function (c) { if (c && c.name) names[c.name] = true; });
      }
    }
  });
  return Object.keys(names);
}

/* ---------------- CRM 项目名清单（新建客户时的名称候选，2026-12-07） ----------------
   CRM 用「技术专用-」前缀标记技术支持项目，台账客户名不需要这个前缀，
   所以候选名一律去掉它。原始项目名保留在 raw 里，只用于展示区分。 */
function stripTechPrefix(s) {
  return String(s == null ? '' : s).replace(/^技术专用\s*[-－—]\s*/, '').trim();
}

/* 整体替换清单：同步成功才写，避免一轮失败把旧候选清空。
   16778 条商机去重后一般几千条，事务内批量插入，约几十毫秒。 */
function replaceCrmProjects(list) {
  const at = nowIso();
  const rows = [];
  const seen = {};
  (list || []).forEach(function (t) {
    const f = (t && t.f) || {};
    const raw = String(f['项目名称'] || '').trim();
    if (!raw) return;
    const name = stripTechPrefix(raw);
    if (!name || seen[name]) return;
    seen[name] = true;
    rows.push({ name: name, customer: String(f['客户名称'] || '').trim(), raw: raw });
  });
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM crm_projects').run();
    const ins = db.prepare('INSERT OR REPLACE INTO crm_projects (name, customer, raw, updated_at) VALUES (?, ?, ?, ?)');
    rows.forEach(function (r) { ins.run(r.name, r.customer, r.raw, at); });
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) { /* 回滚失败也要把原异常抛出去 */ }
    throw e;
  }
  return rows.length;
}

/* 台账客户名 → CRM 客户名称。命中说明这个名字来自项目名，匹配要走客户名精确。
   注意先排除「本身就是客户名」的情况：项目名去掉前缀后可能与客户名重名
   （如项目「技术专用-中信建投证券股份有限公司」），若不加判断，
   干净客户名会被反查成另一个实体，把两家客户的数据混在一起。 */
function crmProjectAlias(name) {
  const key = String(name == null ? '' : name).trim();
  if (!key) return '';
  try {
    /* 这个名字作为 CRM 客户名出现过 → 它就是客户名，原样匹配 */
    const asCust = db.prepare('SELECT 1 AS x FROM crm_projects WHERE customer = ? LIMIT 1').get(key);
    if (asCust) return '';
    const r = db.prepare('SELECT customer FROM crm_projects WHERE name = ?').get(key);
    return (r && r.customer) ? String(r.customer) : '';
  } catch (e) { return ''; }
}

function upsertCrmMatch(name, r) {
  const at = nowIso();
  if (r.status !== 'ok') {
    db.prepare('INSERT INTO crm_matches (customer_name, status, record_id, level, multi, data, updated_at) VALUES (?, ?, ?, 0, 0, ?, ?) ' +
      'ON CONFLICT(customer_name) DO UPDATE SET status = excluded.status, record_id = excluded.record_id, level = 0, multi = 0, data = excluded.data, updated_at = excluded.updated_at')
      .run(name, 'miss', '', JSON.stringify({ error: r.error || null }), at);
    return;
  }
  db.prepare('INSERT INTO crm_matches (customer_name, status, record_id, level, multi, data, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT(customer_name) DO UPDATE SET status = excluded.status, record_id = excluded.record_id, level = excluded.level, multi = excluded.multi, data = excluded.data, updated_at = excluded.updated_at')
    .run(name, 'ok', String(r.opp.id || ''), r.level || 1, r.multi ? 1 : 0,
      JSON.stringify({
        opp: r.opp.f, projects: r.projects || [], maintenance: r.maintenance || [],
        warranty: r.warranty || null, error: r.error || null,
      }), at);
}

let crmSyncing = false;
/* 检索进度（2026-11-06）：内存态，仅供前端进度条读取；进程重启即丢弃，不影响快照数据 */
let crmProgress = null;
function crmProgressNew(reason, total) {
  const t = nowIso();
  return {
    running: true, reason: reason, stage: 'login', message: '正在登录询盘云（销售易）…',
    done: 0, total: total, current: '', oppCount: 0,
    matched: 0, missed: 0, failed: 0,
    startedAt: t, updatedAt: t, finishedAt: '', ok: null, error: '',
  };
}
function crmProgressPatch(p) {
  if (!crmProgress) return;
  const src = p || {};
  ['stage', 'message', 'done', 'total', 'current', 'oppCount', 'matched', 'missed', 'failed',
    'projectIndex', 'projectTotal', 'projectName'].forEach(function (k) {
    if (src[k] !== undefined) crmProgress[k] = src[k];
  });
  crmProgress.updatedAt = nowIso();
}
function crmProgressFinish(outcome) {
  if (!crmProgress) crmProgress = crmProgressNew('manual', 0);
  const p = crmProgress;
  const st = (outcome && outcome.stats) || null;
  if (st) {
    p.done = st.total; p.total = st.total;
    p.matched = st.matched; p.missed = st.missed; p.failed = st.failed;
  }
  p.running = false;
  p.finishedAt = nowIso();
  p.updatedAt = p.finishedAt;
  p.ok = !!(outcome && outcome.ok);
  p.stage = p.ok ? 'done' : 'error';
  p.error = p.ok ? '' : String((outcome && (outcome.message || outcome.code)) || '未知错误');
  p.message = p.ok
    ? ('检索完成：匹配成功 ' + p.matched + ' / 未匹配 ' + p.missed +
      (p.failed ? ' / 失败 ' + p.failed : '') + ' 个客户')
    : ('检索失败：' + p.error);
}

/* 跑一轮完整同步；reason 用于日志（scheduled / manual）。返回 {ok, stats|message} */
async function doCrmSync(reason) {
  const cfg = readCrmConfig();
  if (!crmConfigured()) return { ok: false, message: '未配置 CRM 账号' };
  if (crmSyncing) return { ok: false, message: '上一轮检索仍在进行中' };
  crmSyncing = true;
  const startedAt = nowIso();
  const names = collectCustomerNames();
  crmProgress = crmProgressNew(reason, names.length);
  console.log('[crm] 同步开始（' + reason + '），客户 ' + names.length + ' 个');
  let outcome;
  try {
    const P = await loadCrm();
    /* 不复用 cfg.session：实测复用旧会话时 CRM 分页会中途截断
       （第 2 页只回 344 条，累计 1344 条，导致大量客户匹配不到）。
       每轮重新登录只多 3~5 秒，换取商机全量（2026-11-06）。 */
    outcome = await P.runCrmSync({
      loginName: cfg.loginName,
      password: cfg.password,
      customerNames: names,
      onMatch: upsertCrmMatch,
      onProgress: crmProgressPatch,
      /* 全量商机 → 名称候选表；必须在匹配循环前落库，resolveName 才能查到 */
      onOpps: function (list) {
        const n = replaceCrmProjects(list);
        console.log('[crm] 项目名清单已更新：' + n + ' 条');
      },
      /* 客户名写成项目名时，反查 CRM 客户名称，匹配仍走一级精确 */
      resolveName: crmProjectAlias
    }, { fetchImpl: fetch, log: function (m) { console.log('[crm] ' + m); } });
  } catch (e) {
    outcome = { ok: false, code: 'exception', message: '同步异常：' + (e && e.message) };
  } finally {
    crmSyncing = false;
  }
  crmProgressFinish(outcome);
  cfg.lastSyncAt = startedAt;
  cfg.session = (outcome && outcome.session) || null;
  cfg.lastResult = outcome && outcome.ok
    ? { ok: true, at: nowIso(), reason: reason, stats: outcome.stats }
    : { ok: false, at: nowIso(), reason: reason, code: outcome && outcome.code, message: outcome && outcome.message };
  saveCrmConfig(cfg);
  console.log('[crm] 同步结束：' + JSON.stringify(cfg.lastResult));
  return cfg.lastResult;
}

/* ---------------- 区域统计（按战区汇总，2026-11-06） ----------------
 * 与台账同步互斥（同一账号并发登录会互踢会话），结果按战区缓存到 crm_stat。
 * 耗时量级：金融行业部 560 个项目 ≈ 5–6 分钟，必须走后台任务 + 进度轮询。 */
let crmStatRunning = false;
let crmStatRegion = '';
let crmStatProgress = null;
/* 用户点「停止」的协作式中断标记：任务在项目之间检查，一停就收尾（2026-11-06） */
let crmStatCancel = false;

function crmStatProgressNew(region) {
  const t = nowIso();
  return {
    running: true, region: region, stage: 'login', message: '正在登录询盘云（销售易）…',
    done: 0, total: 0, current: '', devices: 0,
    startedAt: t, updatedAt: t, finishedAt: '', ok: null, error: '', cancelled: false,
  };
}
function crmStatProgressPatch(p) {
  if (!crmStatProgress) return;
  const src = p || {};
  ['stage', 'message', 'done', 'total', 'current', 'devices'].forEach(function (k) {
    if (src[k] !== undefined) crmStatProgress[k] = src[k];
  });
  crmStatProgress.updatedAt = nowIso();
}
function crmStatProgressFinish(outcome) {
  const p = crmStatProgress;
  if (!p) return;
  const cancelled = !!(outcome && outcome.cancelled);
  p.running = false;
  p.finishedAt = nowIso();
  p.updatedAt = p.finishedAt;
  p.ok = !!(outcome && outcome.ok) || cancelled;
  p.cancelled = cancelled;
  p.stage = cancelled ? 'stopped' : (p.ok ? 'done' : 'error');
  p.error = p.ok ? '' : String((outcome && (outcome.message || outcome.code)) || '未知错误');
  const st = (outcome && outcome.stats) || null;
  if (cancelled) {
    p.message = outcome && outcome.saved
      ? ('已停止：保留已扫的 ' + (outcome.scanned || 0) + '/' + (outcome.total || 0) +
        ' 个项目，' + (st ? st.devices : 0) + ' 台设备（部分结果）')
      : ('已停止：' + (p.error || '商机清单尚未检索完，本次不产生结果'));
  } else {
    p.message = p.ok
      ? ('统计完成：' + (st ? st.projects : 0) + ' 个项目，' + (st ? st.devices : 0) + ' 台设备，' +
        (st ? st.models : 0) + ' 个型号')
      : ('统计失败：' + p.error);
  }
}

function readStatRegions() {
  const row = db.prepare("SELECT v FROM crm_config WHERE k = 'stat_regions'").get();
  if (row) {
    try {
      const arr = JSON.parse(row.v);
      if (Array.isArray(arr) && arr.length) return arr;
    } catch (e) {}
  }
  /* 没有缓存时回退：用已同步快照里的战区聚合（只覆盖台账客户，聊胜于无） */
  const map = {};
  db.prepare('SELECT data FROM crm_matches').all().forEach(function (r) {
    let opp = null;
    try { opp = (JSON.parse(r.data || '{}') || {}).opp; } catch (e) {}
    const k = String((opp && opp['战区']) || '').trim();
    if (k) map[k] = (map[k] || 0) + 1;
  });
  return Object.keys(map).sort(function (a, b) { return map[b] - map[a]; })
    .map(function (k) { return { name: k, count: map[k] }; });
}

async function doRegionStat(region) {
  if (!crmConfigured()) return { ok: false, message: '未配置 CRM 账号' };
  if (crmStatRunning) return { ok: false, message: '上一轮统计仍在进行中' };
  if (crmSyncing) return { ok: false, message: '台账检索正在进行中，请稍后再试' };

  const cfg = readCrmConfig();
  crmStatRunning = true;
  crmStatCancel = false;
  crmStatRegion = region;
  crmStatProgress = crmStatProgressNew(region);
  console.log('[crm:stat] 统计开始：' + region);
  let outcome;
  try {
    const P = await loadCrm();
    const res = await P.runRegionStat({
      loginName: cfg.loginName, password: cfg.password, region: region,
      shouldStop: function () { return crmStatCancel; },
      onProgress: crmStatProgressPatch
    }, { fetchImpl: fetch, log: function (m) { console.log('[crm:stat] ' + m); } });
    if (!res.ok) {
      outcome = res.cancelled
        ? { ok: false, cancelled: true, saved: false, message: res.message }
        : { ok: false, code: res.code, message: res.message };
    } else {
      /* 停止时也落库：已扫到的那部分结果可看可导出，前端标「部分结果」（2026-11-06） */
      db.prepare('INSERT INTO crm_stat (region, updated_at, data) VALUES (?, ?, ?) ' +
        'ON CONFLICT(region) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data')
        .run(region, nowIso(), JSON.stringify({
          stats: res.stats, rows: res.rows, summary: res.summary,
          projects: res.projects, truncated: !!res.truncated,
          partial: !!res.partial, scanned: res.scanned || 0, total: res.total || 0,
        }));
      if (res.regions && res.regions.length) {
        db.prepare("INSERT INTO crm_config (k, v) VALUES ('stat_regions', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
          .run(JSON.stringify(res.regions));
      }
      outcome = {
        ok: true, stats: res.stats, cancelled: !!res.cancelled, saved: true,
        scanned: res.scanned || 0, total: res.total || 0,
        message: res.cancelled ? '已停止' : '',
      };
    }
  } catch (e) {
    outcome = { ok: false, code: 'exception', message: '统计异常：' + (e && e.message) };
  } finally {
    crmStatRunning = false;
  }
  crmStatProgressFinish(outcome);
  console.log('[crm:stat] 统计结束：' + JSON.stringify(outcome));
  return outcome;
}

function readStatCache(region) {
  const row = db.prepare('SELECT * FROM crm_stat WHERE region = ?').get(region);
  if (!row) return null;
  let d = {};
  try { d = JSON.parse(row.data || '{}') || {}; } catch (e) {}
  return {
    region: region, updatedAt: row.updated_at,
    stats: d.stats || null, rows: d.rows || [], summary: d.summary || [],
    projects: d.projects || [], truncated: !!d.truncated,
    partial: !!d.partial, scanned: d.scanned || 0, total: d.total || 0,
  };
}

/* 定时调度：每分钟检查一次「上次运行 + 间隔」是否到期（配置齐全才跑） */
setInterval(function () {
  try {
    if (!crmConfigured() || crmSyncing) return;
    const cfg = readCrmConfig();
    if (!cfg.lastSyncAt) { doCrmSync('scheduled-first'); return; }
    const due = Date.parse(cfg.lastSyncAt) + cfg.intervalHours * 3600 * 1000;
    if (Date.now() >= due) doCrmSync('scheduled');
  } catch (e) { console.error('[crm] 调度异常：' + (e && e.message)); }
}, 60 * 1000).unref();

/* 运营中心定时拉取：每 5 分钟检查一次是否到点；到点则按批跑完整轮（配置了 auto + owner 才跑） */
let opRunning = false;
setInterval(async function () {
  try {
    if (opRunning) return;
    const c = readOpConfig();
    if (!c.auto || !c.owner || !c.token) return;
    if (c.progress) return;                       /* 上一轮还没跑完 */
    const due = !c.lastSyncAt || Date.now() >= Date.parse(c.lastSyncAt) + c.intervalHours * 3600 * 1000;
    if (!due) return;
    opRunning = true;
    let guard = 0;
    while (guard++ < 40) {
      const r = await runOpBatch(c.owner, guard === 1);
      if (!r.ok || r.done) break;
    }
    console.log('[op] 定时拉取结束');
  } catch (e) {
    console.error('[op] 调度异常：' + (e && e.message));
  } finally {
    opRunning = false;
  }
}, 5 * 60 * 1000).unref();

/* 一次 UDP 交互（RADIUS）：发一包、等一包、超时即报错 */
function sendUdp(host, port, bytes, timeoutMs) {
  const dgram = require('node:dgram');
  return new Promise(function (resolve, reject) {
    const sock = dgram.createSocket('udp4');
    let done = false;
    const finish = function (fn, arg) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.close(); } catch (e) {}
      fn(arg);
    };
    const timer = setTimeout(function () { finish(reject, new Error('timeout')); }, timeoutMs);
    sock.on('message', function (msg) { finish(resolve, new Uint8Array(msg)); });
    sock.on('error', function (e) { finish(reject, e); });
    sock.send(Buffer.from(bytes), port, host, function (e) { if (e) finish(reject, e); });
  });
}

function openTcp(host, port, opts) {
  const net = require('node:net');
  let tls = require('node:tls');
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    const useTls = !!opts.tls;
    const connectOpts = { host: host, port: port };
    if (useTls) connectOpts.rejectUnauthorized = !opts.insecure;
    const sock = useTls ? tls.connect(connectOpts) : net.connect(connectOpts);
    let buf = Buffer.alloc(0);
    let waiter = null;

    const pump = function () {
      if (!waiter || buf.length < waiter.n) return;
      const w = waiter; waiter = null;
      const out = buf.subarray(0, w.n);
      buf = buf.subarray(w.n);
      w.resolve(new Uint8Array(out));
    };
    sock.on('data', function (c) { buf = Buffer.concat([buf, c]); pump(); });
    sock.on('error', function (e) { reject(e); });
    sock.setTimeout(opts.timeoutMs || 5000, function () { sock.destroy(); reject(new Error('timeout')); });
    sock.once(useTls ? 'secureConnect' : 'connect', function () {
      resolve({
        write: function (b) {
          return new Promise(function (res) { sock.write(Buffer.from(b), function () { res(); }); });
        },
        read: function (n) {
          if (buf.length >= n) {
            const out = buf.subarray(0, n); buf = buf.subarray(n);
            return Promise.resolve(new Uint8Array(out));
          }
          return new Promise(function (res, rej) { waiter = { n: n, resolve: res, reject: rej }; });
        },
        close: function () { try { sock.destroy(); } catch (e) {} }
      });
    });
  });
}

const AUTH_TRANSPORT = {
  udp: function (host, port, bytes, timeoutMs) { return sendUdp(host, port, bytes, timeoutMs); },
  tcp: function (host, port, opts) { return openTcp(host, port, opts); }
};

/* 用指定认证服务器校验一次口令；返回 { ok, code, message } */
async function remoteAuth(srv, username, password) {
  let P;
  try {
    P = await loadProtocols();
  } catch (e) {
    return { ok: false, code: 'nolib', message: '认证模块 auth-protocols.mjs 未加载：' + (e && e.message) };
  }
  return P.authenticate(AUTH_TRANSPORT, {
    type: srv.type, host: srv.host, port: srv.port || AUTH_DEFAULT_PORT[srv.type] || 0,
    cfg: parseCfg(srv.cfg)
  }, username, password);
}


/* ---------------- 认证服务器：入参校验 ---------------- */
/* 返回 { err } 或 { row }；row 只含待落库字段，secret 未传时沿用库里的旧值
   （前端列表接口拿不到密钥，编辑时留空即表示「不修改」） */
function ensureServerInput(body, base) {
  body = body || {};
  const type = String(body.type || (base && base.type) || '').toLowerCase();
  if (AUTH_TYPES.indexOf(type) < 0) {
    return { err: '认证类型需为 RADIUS / TACACS+ / LDAP / OIDC / OAuth 2.0 / SAML 2.0 / CAS / 票据直跳 / 反向代理头 之一' };
  }
  /* 免认证登录源：字段完全不同，走独立分支 */
  if (isSsoType(type)) return ensureSsoInput(body, base, type);

  const name = body.name == null ? (base ? base.name : '') : String(body.name).trim();
  if (!name) return { err: '请填写认证服务器名称' };
  if (name.length > 40) return { err: '名称请控制在 40 个字符以内' };

  const host = body.host == null ? (base ? base.host : '') : String(body.host).trim();
  if (!host) return { err: '请填写服务器地址（IP 或主机名）' };
  if (!/^[A-Za-z0-9_.:\-\[\]]{1,120}$/.test(host)) return { err: '服务器地址格式不正确，只填 IP 或主机名（不要带协议和斜杠）' };

  let port = body.port == null ? (base ? base.port : 0) : parseInt(body.port, 10);
  if (!isFinite(port) || port <= 0 || port > 65535) port = AUTH_DEFAULT_PORT[type] || 0;

  const enabled = body.enabled == null ? (base ? (base.enabled ? 1 : 0) : 1) : (body.enabled ? 1 : 0);
  const oldCfg = base ? parseCfg(base.cfg) : {};
  const inCfg = parseCfg(body.cfg);
  const pick = function (k, dft) { return inCfg[k] == null ? (oldCfg[k] == null ? dft : oldCfg[k]) : inCfg[k]; };

  const cfg = {
    timeout: Math.min(30, Math.max(1, parseInt(pick('timeout', 5), 10) || 5)),
    nasId: String(pick('nasId', '') || '').slice(0, 60),
    plain: pick('plain', 0) ? 1 : 0,
    bindPattern: String(pick('bindPattern', '') || '').slice(0, 300),
    bindDn: String(pick('bindDn', '') || '').slice(0, 300),
    bindPassword: String(inCfg.bindPassword === undefined ? (oldCfg.bindPassword || '') : inCfg.bindPassword).slice(0, 200),
    baseDn: String(pick('baseDn', '') || '').slice(0, 300),
    userAttr: String(pick('userAttr', '') || '').slice(0, 40),
    tls: pick('tls', 0) ? 1 : 0,
    verifyTls: pick('verifyTls', 0) ? 1 : 0,
    secret: String(inCfg.secret === undefined ? (oldCfg.secret || '') : inCfg.secret).slice(0, 200)
  };
  if (type !== 'ldap' && !cfg.secret) return { err: 'RADIUS / TACACS+ 需要填写共享密钥（secret）' };
  if (type === 'ldap' && cfg.bindDn && cfg.bindPassword && !cfg.baseDn) {
    return { err: 'LDAP 服务账号模式需要同时填写 Base DN（作为搜索起点）' };
  }
  if (type === 'ldap' && cfg.tls && port === AUTH_DEFAULT_PORT.ldap) port = 636;

  return { row: { name: name, type: type, host: host, port: port, enabled: enabled, cfg: JSON.stringify(cfg) } };
}

/* 免认证登录源：按协议校验必填项，并把 cfg 规范成「只保留该协议用得上的键」。
   secret 类字段留空 = 沿用旧值（前端拿不到原值）。 */
function ssoStr(v, max) { return String(v == null ? '' : v).trim().slice(0, max || 500); }
function isHttpUrl(v) { return /^https?:\/\/[^\s]+$/i.test(String(v || '')); }
function ensureSsoInput(body, base, type) {
  const name = body.name == null ? (base ? base.name : '') : String(body.name).trim();
  if (!name) return { err: '请填写认证源名称' };
  if (name.length > 40) return { err: '名称请控制在 40 个字符以内' };

  const enabled = body.enabled == null ? (base ? (base.enabled ? 1 : 0) : 1) : (body.enabled ? 1 : 0);
  const oldCfg = base ? parseCfg(base.cfg) : {};
  const inCfg = parseCfg(body.cfg);
  const pick = function (k, dft) { return inCfg[k] == null ? (oldCfg[k] == null ? dft : oldCfg[k]) : inCfg[k]; };
  const cfg = {};
  const text = function (k, max) { cfg[k] = ssoStr(pick(k, ''), max || (SSO_LONG_KEYS.indexOf(k) >= 0 ? 4000 : 500)); };
  const bool = function (k, dft) { cfg[k] = pick(k, dft) ? 1 : 0; };
  const secret = function (k) {
    const v = inCfg[k] === undefined ? (oldCfg[k] || '') : String(inCfg[k] || '');
    cfg[k] = v.trim().slice(0, 4000);
  };

  cfg.timeout = Math.min(30, Math.max(1, parseInt(pick('timeout', 8), 10) || 8));
  bool('insecure', 0);          /* 内网自签平台：跳过 TLS 证书校验 */
  text('extraParams');

  if (type === 'oidc') {
    text('issuer'); text('clientId'); secret('clientSecret');
    text('scope'); text('redirectUri'); bool('pkce', 1);
    text('jwksUri'); text('authorizeUrl'); text('tokenUrl'); text('userinfoUrl');
    text('tokenAuth');           /* 空 = 自动协商（默认），可强制 basic / post */
    text('accountClaim'); text('nameClaim'); text('deptClaim');
    if (!cfg.issuer) return { err: 'OIDC 需要填写 Issuer（如 https://sso.zdns.cn）' };
    if (!isHttpUrl(cfg.issuer)) return { err: 'Issuer 需以 http:// 或 https:// 开头' };
    if (!cfg.clientId) return { err: 'OIDC 需要填写 Client ID' };
    if (!cfg.clientSecret) return { err: 'OIDC 需要填写 Client Secret' };
    if (!cfg.scope) cfg.scope = 'openid profile';
    if (!cfg.accountClaim) cfg.accountClaim = 'preferred_username';
    if (cfg.tokenAuth !== 'post' && cfg.tokenAuth !== 'basic') cfg.tokenAuth = '';
    [['jwksUri', 'JWKS 地址'], ['authorizeUrl', '授权地址'], ['tokenUrl', '令牌地址'], ['userinfoUrl', '用户信息地址']]
      .forEach(function (p) { if (cfg[p[0]] && !isHttpUrl(cfg[p[0]])) cfg.__err = cfg.__err || (p[1] + '需以 http/https 开头'); });
  } else if (type === 'oauth2') {
    text('authorizeUrl'); text('tokenUrl'); text('userinfoUrl');
    text('clientId'); secret('clientSecret'); text('scope');
    text('tokenAuth'); text('userinfoMethod');
    text('accountClaim'); text('nameClaim'); text('deptClaim');
    if (!isHttpUrl(cfg.authorizeUrl)) return { err: '请填写授权地址（Authorize URL，需 http/https）' };
    if (!isHttpUrl(cfg.tokenUrl)) return { err: '请填写令牌地址（Token URL，需 http/https）' };
    if (!cfg.clientId) return { err: '请填写 Client ID' };
    if (!cfg.accountClaim) cfg.accountClaim = 'username';
    if (cfg.tokenAuth !== 'post') cfg.tokenAuth = 'basic';
    if (cfg.userinfoMethod !== 'POST') cfg.userinfoMethod = 'GET';
  } else if (type === 'saml') {
    text('idpMetadataUrl'); text('idpEntityId'); text('idpSsoUrl'); text('idpCert', 4000);
    text('spEntityId'); text('nameIdFormat'); bool('signAuthn', 0); text('spCert', 4000); secret('spKey');
    text('accountAttr'); text('nameAttr'); text('deptAttr');
    if (!cfg.idpMetadataUrl && !cfg.idpSsoUrl) {
      return { err: 'SAML 需填写 IdP Metadata 地址，或直接填写 IdP SSO 地址' };
    }
    if (cfg.idpSsoUrl && !isHttpUrl(cfg.idpSsoUrl)) return { err: 'IdP SSO 地址需以 http/https 开头' };
    if (cfg.idpMetadataUrl && !isHttpUrl(cfg.idpMetadataUrl)) return { err: 'IdP Metadata 地址需以 http/https 开头' };
    if (cfg.signAuthn && !cfg.spKey) return { err: '勾选「签名 AuthnRequest」时必须填写 SP 私钥' };
    if (!cfg.nameIdFormat) cfg.nameIdFormat = 'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified';
    if (!cfg.accountAttr) cfg.accountAttr = 'NameID';
  } else if (type === 'cas') {
    text('casServerUrl'); text('casVersion'); text('serviceUrl'); bool('renew', 0); bool('gateway', 0);
    text('accountAttr'); text('nameAttr'); text('deptAttr');
    if (!isHttpUrl(cfg.casServerUrl)) return { err: '请填写 CAS 服务器地址（需 http/https）' };
    if (cfg.casVersion !== '2.0') cfg.casVersion = '3.0';
    if (!cfg.accountAttr) cfg.accountAttr = 'user';
  } else if (type === 'ticket') {
    text('ticketValidateUrl'); text('ticketParam'); text('ticketMethod'); secret('sharedSecret');
    text('accountField'); text('nameField'); text('deptField');
    if (!isHttpUrl(cfg.ticketValidateUrl)) return { err: '请填写票据校验地址（需 http/https）' };
    if (!cfg.ticketParam) cfg.ticketParam = 'ticket';
    if (cfg.ticketMethod !== 'POST') cfg.ticketMethod = 'GET';
    if (!cfg.accountField) cfg.accountField = 'username';
  } else if (type === 'header') {
    text('headerAccount'); text('headerName'); text('headerDept');
    text('headerSecretName'); secret('headerSecret'); text('allowIps');
    if (!cfg.headerAccount) cfg.headerAccount = 'X-Auth-User';
    if (!/^[A-Za-z0-9-]{1,64}$/.test(cfg.headerAccount)) return { err: '账号请求头名称只能包含字母、数字与连字符' };
    if (cfg.headerName && !/^[A-Za-z0-9-]{1,64}$/.test(cfg.headerName)) return { err: '姓名请求头名称不合法' };
    if (cfg.headerDept && !/^[A-Za-z0-9-]{1,64}$/.test(cfg.headerDept)) return { err: '部门请求头名称不合法' };
    if (cfg.headerSecretName && !/^[A-Za-z0-9-]{1,64}$/.test(cfg.headerSecretName)) return { err: '密钥请求头名称不合法' };
    if (cfg.allowIps && !/^[0-9a-fA-F:.\/,\s-]+$/.test(cfg.allowIps)) return { err: '来源 IP 白名单格式不正确（逗号分隔，可写网段）' };
  }

  if (cfg.__err) return { err: cfg.__err };
  const primary = ssoPrimaryUrl(type, cfg);
  return {
    row: {
      name: name,
      type: type,
      host: hostOfUrl(primary),
      port: 0,
      enabled: enabled,
      cfg: JSON.stringify(cfg)
    }
  };
}

/* ---------------- 免认证源：连通性自检 ---------------- */
/* 只验证「地址能不能连、参数是否自洽」，不发起真实登录（真实登录需要浏览器参与）。
   内网平台多为自签证书，所以 insecure=1 时跳过证书校验，仅用于自检，不影响登录链路。 */
function httpProbe(url, opts) {
  opts = opts || {};
  return new Promise(function (resolve) {
    let u;
    try { u = new URL(String(url)); } catch (e) { return resolve({ ok: false, detail: '地址格式不正确' }); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return resolve({ ok: false, detail: '只支持 http/https 地址' });
    const mod = u.protocol === 'http:' ? http : https;
    const timeout = opts.timeout || 8000;
    let done = false;
    const finish = function (v) { if (!done) { done = true; resolve(v); } };
    const req = mod.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search,
      method: opts.method || 'GET',
      headers: Object.assign({
        'User-Agent': 'inspection-ledger-probe/1.0',
        Accept: 'application/json, application/xml, text/html;q=0.8, */*;q=0.5'
      }, opts.headers || {}),
      rejectUnauthorized: !opts.insecure,
      timeout: timeout
    }, function (res) {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', function (c) { if (body.length < 300000) body += c; });
      res.on('end', function () { finish({ ok: true, status: res.statusCode, headers: res.headers, body: body }); });
    });
    req.on('timeout', function () { req.destroy(new Error('连接超时（' + timeout + 'ms）')); });
    req.on('error', function (e) { finish({ ok: false, detail: (e && e.message) || String(e) }); });
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/* PEM 自检：能解析成证书就报有效期，能解析成私钥就报可解析 */
function pemCheck(pem) {
  try {
    const txt = String(pem || '');
    const m = /-----BEGIN ([A-Z0-9 ]+)-----/.exec(txt);
    if (!m) return { ok: false, detail: '不是 PEM 格式（缺少 -----BEGIN ...----- 头）' };
    if (/PRIVATE KEY/.test(m[1])) {
      crypto.createPrivateKey(txt);
      return { ok: true, detail: '私钥可解析（' + m[1] + '）' };
    }
    const c = new crypto.X509Certificate(txt);
    const days = Math.round((new Date(c.validTo).getTime() - Date.now()) / 86400000);
    if (days < 0) return { ok: false, detail: '证书已于 ' + c.validTo + ' 过期' };
    return { ok: true, detail: '有效期至 ' + c.validTo + '（剩 ' + days + ' 天）' };
  } catch (e) {
    return { ok: false, detail: '解析失败：' + (e && e.message) };
  }
}

async function probeSso(type, cfg) {
  const steps = [];
  const add = function (label, ok, detail) { steps.push({ label: label, ok: !!ok, detail: String(detail || '') }); };
  const insecure = !!cfg.insecure;
  const timeout = Math.min(15000, Math.max(3000, (parseInt(cfg.timeout, 10) || 8) * 1000));
  const done = function () { return { ok: steps.every(function (s) { return s.ok; }), steps: steps }; };

  if (type === 'header') {
    add('参数自洽性', true, '反向代理头由前置网关注入，没有外部端点可探测。');
    add('安全前提', true, cfg.allowIps
      ? ('仅信任来源 IP：' + cfg.allowIps)
      : '未限制来源 IP —— 请务必确保本站只能经由网关访问，否则请求头可被伪造');
    return done();
  }

  if (type === 'oidc') {
    const discoUrl = joinUrl(cfg.issuer, '/.well-known/openid-configuration');
    const d = await httpProbe(discoUrl, { insecure: insecure, timeout: timeout });
    if (!d.ok) { add('OpenID 配置文档', false, discoUrl + ' → ' + d.detail); return done(); }
    let doc = null;
    try { doc = JSON.parse(d.body); } catch (e) {}
    if (!doc) {
      add('OpenID 配置文档', false, '已连通（HTTP ' + d.status + '），但返回不是 JSON。请确认 Issuer 填的是平台根地址（不要带 /authorize 等路径）');
      return done();
    }
    add('OpenID 配置文档', true, 'HTTP ' + d.status + '，issuer=' + (doc.issuer || '—'));
    if (doc.issuer && cfg.issuer &&
        String(doc.issuer).replace(/\/+$/, '') !== String(cfg.issuer).replace(/\/+$/, '')) {
      add('Issuer 一致性', false, '配置为 ' + cfg.issuer + '，平台声明为 ' + doc.issuer + '（不一致会导致 ID Token 校验失败）');
    } else {
      add('Issuer 一致性', true, '与平台声明一致');
    }
    if (!doc.authorization_endpoint || !doc.token_endpoint) {
      add('端点声明', false, '配置文档缺少 authorization_endpoint / token_endpoint');
    } else {
      add('端点声明', true, '授权与令牌端点齐全' + (doc.userinfo_endpoint ? '，含 userinfo' : ''));
    /* 客户端认证方式：配错会导致「授权码拿到了却换不到令牌」，提前在自检里暴露 */
    const methods = Array.isArray(doc.token_endpoint_auth_methods_supported)
      ? doc.token_endpoint_auth_methods_supported : [];
    if (methods.length) {
      const usable = methods.indexOf('client_secret_basic') >= 0 || methods.indexOf('client_secret_post') >= 0;
      add('令牌端认证方式', usable, usable
        ? ('平台支持 ' + methods.join(' / ') + '，换令牌时自动协商')
        : ('平台只声明 ' + methods.join('、') + '，本站仅支持 client_secret_basic / client_secret_post'));
    }
    }
    const jwks = cfg.jwksUri || doc.jwks_uri || '';
    if (!jwks) {
      add('签名公钥（JWKS）', false, '未填写 JWKS 地址，配置文档里也没有 jwks_uri');
    } else {
      const j = await httpProbe(jwks, { insecure: insecure, timeout: timeout });
      let jd = null; try { jd = JSON.parse(j.body); } catch (e) {}
      if (!j.ok) add('签名公钥（JWKS）', false, jwks + ' → ' + j.detail);
      else if (!jd || !Array.isArray(jd.keys) || !jd.keys.length) add('签名公钥（JWKS）', false, 'HTTP ' + j.status + ' 但未取到 keys');
      else add('签名公钥（JWKS）', true, '共 ' + jd.keys.length + ' 个密钥');
    }
    add('客户端凭据', true, 'Client ID 已填写' + (cfg.clientSecret ? '，Secret 已设置' : '，但未设置 Secret'));
    return done();
  }

  if (type === 'oauth2') {
    const targets = [['授权地址', cfg.authorizeUrl], ['令牌地址', cfg.tokenUrl], ['用户信息地址', cfg.userinfoUrl]];
    for (let i = 0; i < targets.length; i++) {
      const label = targets[i][0], url = targets[i][1];
      if (!url) continue;
      const r = await httpProbe(url, { insecure: insecure, timeout: timeout });
      if (!r.ok) add(label, false, url + ' → ' + r.detail);
      else add(label, true, 'HTTP ' + r.status + '（能建立连接；400/401 属正常，说明地址有效但缺参数）');
    }
    add('客户端凭据', true, 'Client ID 已填写' + (cfg.clientSecret ? '，Secret 已设置' : '，按公共客户端处理'));
    return done();
  }

  if (type === 'saml') {
    if (cfg.idpMetadataUrl) {
      const m = await httpProbe(cfg.idpMetadataUrl, { insecure: insecure, timeout: timeout });
      const xml = m.body || '';
      if (!m.ok) add('IdP Metadata', false, cfg.idpMetadataUrl + ' → ' + m.detail);
      else if (!/<(md:)?EntityDescriptor/i.test(xml)) add('IdP Metadata', false, 'HTTP ' + m.status + ' 但内容不像 SAML Metadata');
      else {
        const ent = /entityID=["']([^"']+)["']/i.exec(xml);
        add('IdP Metadata', true, 'HTTP ' + m.status + (ent ? '，EntityID=' + ent[1] : ''));
      }
    }
    if (cfg.idpSsoUrl) {
      const r = await httpProbe(cfg.idpSsoUrl, { insecure: insecure, timeout: timeout });
      add('IdP SSO 地址', r.ok, r.ok ? ('HTTP ' + r.status) : (cfg.idpSsoUrl + ' → ' + r.detail));
    }
    if (cfg.idpCert) { const c = pemCheck(cfg.idpCert); add('IdP 签名证书', c.ok, c.detail); }
    else add('IdP 签名证书', false, '未填写 IdP 签名证书（PEM），SAML 断言无法验签');
    if (cfg.signAuthn) {
      if (!cfg.spKey) add('SP 私钥', false, '勾选了签名 AuthnRequest 但未填写私钥');
      else { const k = pemCheck(cfg.spKey); add('SP 私钥', k.ok, k.detail); }
    }
    return done();
  }

  if (type === 'cas') {
    const loginUrl = joinUrl(cfg.casServerUrl, '/login');
    const r = await httpProbe(loginUrl, { insecure: insecure, timeout: timeout });
    if (!r.ok) add('CAS 登录页', false, loginUrl + ' → ' + r.detail);
    else add('CAS 登录页', r.status >= 200 && r.status < 400, 'HTTP ' + r.status);
    add('校验端点', true, cfg.casVersion === '2.0' ? '将使用 /serviceValidate（CAS 2.0）' : '将使用 /p3/serviceValidate（CAS 3.0）');
    return done();
  }

  if (type === 'ticket') {
    const isPost = cfg.ticketMethod === 'POST';
    const r = await httpProbe(cfg.ticketValidateUrl, {
      insecure: insecure, timeout: timeout,
      method: isPost ? 'POST' : 'GET',
      headers: isPost ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {},
      body: isPost ? (encodeURIComponent(cfg.ticketParam || 'ticket') + '=probe') : ''
    });
    if (!r.ok) add('票据校验端点', false, cfg.ticketValidateUrl + ' → ' + r.detail);
    else add('票据校验端点', r.status < 500, 'HTTP ' + r.status + '（用假票据探测；4xx 说明端点可达且会拒绝非法票据）');
    if (!cfg.sharedSecret) add('响应签名密钥', false, '未设置共享密钥 —— 无法确认票据校验响应来自平台');
    else add('响应签名密钥', true, '已设置');
    return done();
  }

  add('类型', false, '未知的免认证类型：' + type);
  return done();
}

/* ---------------- 初始超管 ---------------- */
/* 与 worker/schema.sql 一致：admin / admin888，must_change=1 强制首登改密。
   仅在表为空时写入，改密后重复启动不会回退。 */
(function seedAdmin() {
  const n = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (n > 0) return;
  const salt = 'Sa64bc60c760738d3';
  const hash = hashPwd('admin888', salt);
  db.prepare(
    'INSERT INTO users (username, name, role, status, note, salt, hash, must_change, created_at, last_login) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('admin', '超级管理员', 'admin', 'active', '系统初始超级管理员', salt, hash, 1, nowIso(), '');
  console.log('[init] 已创建初始超级管理员 admin / admin888（首次登录需改密）');
})();

/* ---------------- 数据访问 ---------------- */
const stmtSessionJoin =
  'SELECT s.expires_at AS exp, u.username, u.name, u.role, u.status, u.note, u.must_change, u.created_at, u.last_login, ' +
  'u.source, u.perm, u.server_id, u.share_from, u.session_mins, u.hide_sensitive, u.name_cn, u.crm_visible, u.stat_visible, u.multi_ledger, u.ai_enabled ' +
  'FROM sessions s JOIN users u ON u.username = s.username WHERE s.token = ?';
const USER_COLS = 'username, name, role, status, note, must_change, created_at, last_login, source, perm, server_id, share_from, session_mins, hide_sensitive, name_cn, crm_visible, stat_visible, multi_ledger, wx_enabled, wx_cfg, ai_enabled';

/* 登录超时（分钟）：按用户配置，默认 30，范围 5 ~ 43200（30 天）。
   会话为滑动过期：每次通过鉴权的请求都会把过期时间顺延到 now + session_mins。 */
function normSessionMins(v) {
  if (v === '' || v == null) return 30;
  const n = Math.round(Number(v));
  if (!isFinite(n)) return 30;
  return Math.min(43200, Math.max(5, n));
}

/* ---------------- 登录防爆破：账号渐进锁定 + 来源 IP 限流 ----------------
   为什么放内存：内网单进程单容器，进程重启即清零，攻击者无法重启服务；
   落库反而要给 users 加列、跑迁移，收益不抵风险。
   只有「口令不正确」才计数：认证服务连不上（502/503）属于配置故障，
   若也计数，一次 LDAP 抖动就会把全员锁在门外。
   账号锁定同时挡住了向 LDAP/RADIUS 的继续尝试，避免把域账号撞到域控锁定。 */
const LOGIN_FAIL_LIMIT = 5;                  /* 连续失败次数阈值 */
const LOGIN_FAIL_WINDOW = 15 * 60 * 1000;    /* 失败计数有效窗口 */
const LOGIN_LOCK_MINUTES = [5, 10, 20, 30];  /* 第 1/2/3/4+ 次触发的锁定时长 */
const IP_FAIL_LIMIT = 30;                    /* 同一来源 10 分钟内失败上限 */
const IP_FAIL_WINDOW = 10 * 60 * 1000;
const IP_BLOCK_MS = 10 * 60 * 1000;
const GUARD_MAX_KEYS = 5000;                 /* 防随机用户名撑爆内存 */

const loginGuard = new Map();                /* key: 'u:<name>' | 'ip:<addr>' */

function clientIp(req) {
  let ip = (req.socket && (req.socket.remoteAddress || '')) || '';
  if (ip.indexOf('::ffff:') === 0) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  return ip || 'unknown';
}
/* 剩余锁定毫秒数；0 表示未锁定 */
function guardWaitMs(key) {
  const g = loginGuard.get(key);
  if (!g || !g.until) return 0;
  const left = g.until - Date.now();
  if (left > 0) return left;
  g.until = 0;                               /* 到期自动解锁 */
  return 0;
}
/* 计数窗口是否已过期（过期即重新开窗，避免三天前的 1 次失败永远占着额度） */
function guardExpired(g, now, windowMs) {
  return !!g && !g.until && !!g.first && now - g.first > windowMs;
}
function guardFail(key, opts) {
  const now = Date.now();
  let g = loginGuard.get(key);
  if (!g || guardExpired(g, now, opts.windowMs)) g = { fails: 0, first: now, until: 0, level: 0 };
  g.fails++;
  g.last = now;
  if (opts.lockMinutes && g.fails >= opts.limit) {
    const mins = LOGIN_LOCK_MINUTES[Math.min(g.level, LOGIN_LOCK_MINUTES.length - 1)];
    g.until = now + mins * 60000;
    g.level++;
    g.fails = 0;
    g.first = now;
    console.warn('[auth] 账号锁定 ' + key.slice(2) + ' ' + mins + ' 分钟（累计第 ' + g.level + ' 次）');
  } else if (opts.blockMs && g.fails >= opts.limit) {
    g.until = now + opts.blockMs;
    g.fails = 0;
    g.first = now;
    console.warn('[auth] 来源限流 ' + key.slice(3) + ' ' + Math.round(opts.blockMs / 60000) + ' 分钟');
  }
  if (loginGuard.size > GUARD_MAX_KEYS) {
    /* 超限时按最后活动时间淘汰最旧的一半；O(n) 但极少触发 */
    const arr = Array.from(loginGuard.entries())
      .sort(function (a, b) { return (a[1].last || a[1].first || 0) - (b[1].last || b[1].first || 0); });
    arr.slice(0, Math.floor(arr.length / 2)).forEach(function (p) { loginGuard.delete(p[0]); });
  }
  loginGuard.set(key, g);
  return g;
}
function failAccount(name) {
  return guardFail('u:' + name, { limit: LOGIN_FAIL_LIMIT, windowMs: LOGIN_FAIL_WINDOW, lockMinutes: true });
}
function failIp(ip) {
  return guardFail('ip:' + ip, { limit: IP_FAIL_LIMIT, windowMs: IP_FAIL_WINDOW, blockMs: IP_BLOCK_MS });
}
/* 超管视角的锁定快照：locked 时带剩余毫秒，未锁定则回当前累计失败次数。
   guardWaitMs 有「到期即清零」的副作用，这里正好借它顺手清掉过期锁。 */
function lockSnapshot(name) {
  const left = guardWaitMs('u:' + name);
  const g = loginGuard.get('u:' + name);
  return { locked: left > 0, leftMs: left, fails: (g && !left) ? g.fails : 0 };
}
/* 429 + Retry-After：让前端能显示「还有几分钟」，也方便运维排查 */
function tooMany(res, ms, what) {
  const secs = Math.max(1, Math.ceil(ms / 1000));
  res.setHeader('retry-after', String(secs));
  return sendJson(res, {
    ok: false,
    error: '登录尝试过于频繁（' + what + '），请 ' + Math.max(1, Math.ceil(ms / 60000)) + ' 分钟后再试。'
  }, 429);
}

function currentUser(req) {
  const raw = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(String(raw).trim());
  if (!m) return null;
  const token = m[1].trim();
  const row = db.prepare(stmtSessionJoin).get(token);
  if (!row) return null;
  const mins = normSessionMins(row.session_mins);
  const expMs = Date.parse(row.exp);
  if (expMs < Date.now()) {
    try { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); } catch (e) {}
    return null;
  }
  /* 滑动续期：剩余时间不足半个周期时，把过期时间顺延到 now + session_mins */
  if (expMs - Date.now() < mins * 30000) {
    try {
      db.prepare('UPDATE sessions SET expires_at = ? WHERE token = ?')
        .run(new Date(Date.now() + mins * 60000).toISOString(), token);
    } catch (e) { /* 续期失败不影响本次请求 */
    }
  }
  if (row.status !== 'active') return null;
  const u = mapUser(row, serversMap());
  u.token = token;
  return u;
}

/* ---------- 共享数据集：share_from 指向数据归属者（一层，创建时已解析成最终 owner） ----------
   多台账（2026-11-09）：multi_ledger=1 且**处在共享关系里**的非超管账号，另有一份属于自己的台账，
   键为 `<用户名>::mine`。「处在共享关系里」两种都算：① 借入（share_from 指向他人）；
   ② 借出（有下家 share_from 指向自己）。纯独立账号没有第二份台账，不传 mine 时行为与旧版一致。 */
const MINE_SUFFIX = '::mine';
function mineKey(username) { return String(username || '') + MINE_SUFFIX; }
function multiFlagOf(u) {
  return u.multiLedger != null ? u.multiLedger : u.multi_ledger;
}
/* 该账号是否已经把台账共享给别人（有下家 share_from 指向它） */
function hasSharedTo(username) {
  /* 已删除的账号不算「下家」：它不能登录，也不该继续撑起别人的多台账 */
  return !!db.prepare("SELECT 1 AS x FROM users WHERE share_from = ? AND status <> 'deleted' LIMIT 1").get(username);
}
function hasMultiLedger(u) {
  if (!u || u.role === 'admin') return false;
  if (!multiFlagOf(u)) return false;
  if (u.shareFrom != null ? u.shareFrom : u.share_from) return true;
  if (Array.isArray(u.sharedWith)) return u.sharedWith.length > 0;
  return hasSharedTo(u.username);
}
function dataOwner(username) {
  const row = db.prepare('SELECT share_from FROM users WHERE username = ?').get(username);
  return (row && row.share_from) ? row.share_from : username;
}
/* 台账真正落库的键：mine=true 且权限成立时用个人键，否则沿用共享归属者 */
function ledgerKeyOf(username, mine) {
  if (mine) {
    const row = db.prepare('SELECT share_from, multi_ledger, role, ' +
      '(SELECT COUNT(*) FROM users x WHERE x.share_from = users.username) AS down ' +
      'FROM users WHERE username = ?').get(username);
    if (row && row.multi_ledger && row.role !== 'admin' && (row.share_from || row.down)) return mineKey(username);
  }
  return dataOwner(username);
}
function shareMembers(owner) {
  return db.prepare("SELECT username, name, created_at FROM users WHERE share_from = ? AND status <> 'deleted' ORDER BY created_at").all(owner);
}

function readLedger(username, mine) {
  const row = db.prepare('SELECT data FROM ledgers WHERE username = ?').get(ledgerKeyOf(username, mine));
  if (!row) return null;
  try { return JSON.parse(row.data); } catch (e) { return null; }
}

/* ---------- 变更日志：新旧台账 diff 出字段级明细 ---------- */
const FIELD_LABELS = {
  name: '客户名称', regionId: '所属区域', province: '省份', city: '城市', addr: '地址',
  lng: '经度', lat: '纬度', freq: '巡检频率', contact: '联系人', phone: '联系电话', note: '备注',
  by: '巡检人', date: '巡检日期', mode: '巡检方式', result: '巡检结果'
};
function fmtVal(v) {
  if (v === undefined || v === null || v === '') return '空';
  if (Array.isArray(v)) return '[' + (v.length) + ' 个附件]';
  if (typeof v === 'object') return '…';
  const s = String(v);
  return s.length > 40 ? s.slice(0, 40) + '…' : s;
}
function byId(arr) { const m = {}; (arr || []).forEach(function (x) { if (x && x.id) m[x.id] = x; }); return m; }
function diffLedgerLogs(oldD, newD) {
  const logs = [];
  oldD = oldD || { regions: [], customers: [], visits: [] };
  const cname = (d, id) => { const c = d.customers.filter(function (x) { return x.id === id; })[0]; return c ? c.name : id; };

  const oc = byId(oldD.customers), nc = byId(newD.customers);
  Object.keys(nc).forEach(function (id) {
    if (!oc[id]) { logs.push({ kind: 'customer', action: 'add', target: nc[id].name || id, detail: '' }); return; }
    const diffs = [];
    Object.keys(nc[id]).forEach(function (k) {
      if (JSON.stringify(oc[id][k]) !== JSON.stringify(nc[id][k])) {
        diffs.push((FIELD_LABELS[k] || k) + '：' + fmtVal(oc[id][k]) + ' → ' + fmtVal(nc[id][k]));
      }
    });
    if (diffs.length) logs.push({ kind: 'customer', action: 'update', target: nc[id].name || id, detail: diffs.join('；') });
  });
  Object.keys(oc).forEach(function (id) {
    if (!nc[id]) logs.push({ kind: 'customer', action: 'delete', target: oc[id].name || id, detail: '' });
  });

  const ov = byId(oldD.visits), nv = byId(newD.visits);
  /* 通知需要带出「巡检结论」和「附件名」：差分本身只关心字段变化，
     但推送文案要能展示这两项，因此随日志一并携带（删除时取旧记录的值）。 */
  const vAtts = function (x) {
    return (Array.isArray(x && x.atts) ? x.atts : [])
      .map(function (a) { return a && a.name ? String(a.name) : ''; })
      .filter(Boolean);
  };
  Object.keys(nv).forEach(function (id) {
    const v = nv[id];
    const label = cname(newD, v.customerId) + ' · ' + (v.date || '');
    /* 卡片明细要展示巡检人 / 时间 / 方式 / 备注，随日志一并带出；
       删除时用旧记录的值（见下方 delete 分支）。 */
    const extra = {
      result: v.result || '', atts: vAtts(v),
      by: v.by || '', date: v.date || '', mode: v.mode || '', note: v.note || ''
    };
    if (!ov[id]) {
      logs.push(Object.assign({ kind: 'visit', action: 'add', target: label, detail: (v.by ? '巡检人 ' + v.by : '') }, extra));
      return;
    }
    const diffs = [];
    Object.keys(v).forEach(function (k) {
      if (JSON.stringify(ov[id][k]) !== JSON.stringify(v[k])) {
        diffs.push((FIELD_LABELS[k] || k) + '：' + fmtVal(ov[id][k]) + ' → ' + fmtVal(v[k]));
      }
    });
    if (diffs.length) logs.push(Object.assign({ kind: 'visit', action: 'update', target: label, detail: diffs.join('；') }, extra));
  });
  Object.keys(ov).forEach(function (id) {
    if (!nv[id]) {
      logs.push({
        kind: 'visit', action: 'delete',
        target: cname(oldD, ov[id].customerId) + ' · ' + (ov[id].date || ''),
        detail: '',
        result: ov[id].result || '',
        atts: vAtts(ov[id]),
        by: ov[id].by || '', date: ov[id].date || '', mode: ov[id].mode || '', note: ov[id].note || ''
      });
    }
  });

  const org = byId(oldD.regions), nrg = byId(newD.regions);
  Object.keys(nrg).forEach(function (id) {
    if (!org[id]) logs.push({ kind: 'region', action: 'add', target: nrg[id].name || id, detail: '' });
    else if (org[id].name !== nrg[id].name) {
      logs.push({ kind: 'region', action: 'update', target: nrg[id].name || id, detail: '名称：' + fmtVal(org[id].name) + ' → ' + fmtVal(nrg[id].name) });
    }
  });
  Object.keys(org).forEach(function (id) {
    if (!nrg[id]) logs.push({ kind: 'region', action: 'delete', target: org[id].name || id, detail: '' });
  });
  return logs;
}
function pruneLogs() {
  const row = db.prepare('SELECT COUNT(*) AS n FROM ledger_logs').get();
  if (row.n > 5000) {
    db.prepare('DELETE FROM ledger_logs WHERE id <= (SELECT id FROM ledger_logs ORDER BY id DESC LIMIT 1 OFFSET 5000)').run();
  }
}
function writeLedger(username, data, by, mine) {
  const owner = ledgerKeyOf(username, mine);
  const oldData = readLedger(owner);
  db.prepare(
    'INSERT INTO ledgers (username, data, updated_at, updated_by) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(username) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, updated_by = excluded.updated_by'
  ).run(owner, JSON.stringify(data), nowIso(), by);
  /* 只在真正有变化时记日志（800ms 防抖的重推大多是内容未变） */
  const logs = oldData ? diffLedgerLogs(oldData, data) : [{ kind: 'init', action: 'add', target: '台账', detail: '初始化台账' }];
  if (logs.length) {
    const at = nowIso();
    logs.forEach(function (l) {
      db.prepare('INSERT INTO ledger_logs (username, actor, kind, action, target, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(owner, by, l.kind, l.action, l.target || '', l.detail || '', at);
    });
    pruneLogs();
  }
  return logs;
}
function sanitizeLedger(d) {
  d = d || {};
  return {
    regions: Array.isArray(d.regions) ? d.regions : [],
    customers: Array.isArray(d.customers) ? d.customers : [],
    visits: Array.isArray(d.visits) ? d.visits : []
  };
}

/* ---------------- 企业微信通知：投递与触发 ----------------
   触发点是 writeLedger 的差分结果（kind=visit 的 add/update/delete）。
   投递失败只记流水，绝不影响台账保存 —— 调用方一律 .catch 兜住。 */
let wxModCache = null;
function loadWxMod() {
  if (!wxModCache) {
    wxModCache = import('./wecom-notify.mjs').catch(function () {
      return import('../../worker/wecom-notify.mjs');
    });
  }
  return wxModCache;
}
function wxLogAdd(username, kind, ok, type, summary, err) {
  try {
    db.prepare('INSERT INTO wx_logs (username, at, kind, ok, target, summary, err) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(username, nowIso(), kind, ok ? 1 : 0, type || '', String(summary || '').slice(0, 200), String(err || '').slice(0, 300));
    db.prepare('DELETE FROM wx_logs WHERE username = ? AND id NOT IN ' +
      '(SELECT id FROM wx_logs WHERE username = ? ORDER BY id DESC LIMIT 200)').run(username, username);
  } catch (e) { /* 流水失败不影响主流程 */ }
}
function siteOrigin(req) {
  const host = (req && req.headers && req.headers.host) || '';
  const proto = (req && req.socket && req.socket.encrypted) ? 'https' : 'http';
  /* 反代（nginx）会带 x-forwarded-proto，优先用它 */
  const xf = (req && req.headers && req.headers['x-forwarded-proto']) || '';
  return (xf ? String(xf).split(',')[0].trim() : proto) + '://' + host;
}
function displayNameOf(username) {
  const r = db.prepare('SELECT name, name_cn FROM users WHERE username = ?').get(username);
  if (!r) return username;
  return (r.name_cn || '').trim() || r.name || username;
}
/* 卡片之后的 @ 提醒已取消（2026-11-19）：勾选「@ 归属人」后主消息直接走带 @ 的文本，
   不再发卡片，也就没有第二条。sendMention 仍保留在模块里供自检 / 未来复用。 */
/* 台账变更 → 给数据归属者推一条消息。同一个客户的多条变更合并成一行。 */
async function notifyVisitChange(ownerName, actor, logs, req) {
  try {
    const vs = (logs || []).filter(function (l) { return l.kind === 'visit' && l.action; });
    if (!vs.length) return;
    const row = db.prepare('SELECT username, name, name_cn, wx_enabled, wx_cfg FROM users WHERE username = ?').get(ownerName);
    if (!row || !row.wx_enabled) return;
    const cfg = parseCfg(row.wx_cfg);
    /* 「自己操作不通知」：适合自己录完不想再被打扰的账号 */
    if (cfg.skipSelf && actor === row.username) return;
    /* 触发动作权限：只保留勾选的变更类型（未配置 acts 的旧数据按全选处理） */
    const picked = vs.filter(function (l) { return wxNormActs(undefined, cfg.acts).indexOf(l.action) >= 0; });
    if (!picked.length) return;

    const byCust = new Map();
    picked.forEach(function (l) {
      const name = String(l.target || '').split(' · ')[0] || '未知客户';
      const it = byCust.get(name) || {
        customer: name, add: 0, upd: 0, del: 0,
        results: [], files: [], bys: [], modes: [], notes: [], dates: []
      };
      if (l.action === 'add') it.add++;
      else if (l.action === 'update') it.upd++;
      else if (l.action === 'delete') it.del++;
      /* 结论与附件按出现顺序去重：一次改多条时合并展示，不重复刷同一句话 */
      if (l.result && it.results.indexOf(l.result) < 0) it.results.push(l.result);
      (l.atts || []).forEach(function (n) { if (it.files.indexOf(n) < 0) it.files.push(n); });
      /* 巡检人 / 方式 / 备注 / 日期：一次变更可能涉及多条记录，先原样收集，
         跨客户汇总时再由 byModeText / noteText / latestDate 去重合并。 */
      if (l.by) it.bys.push(l.by);
      if (l.mode) it.modes.push(l.mode);
      if (l.note) it.notes.push(l.note);
      if (l.date) it.dates.push(l.date);
      byCust.set(name, it);
    });
    const items = Array.from(byCust.values());
    const mod = await loadWxMod();
    const now = nowIso();
    const summary = mod.summaryOf(items);
    const actorName = displayNameOf(actor);
    /* 卡片要跳到该客户的详情：从台账里按客户名找 id，找不到就退化为看板首页 */
    let custId = '';
    try {
      const d = readLedger(ownerName, false) || {};
      const hit = (Array.isArray(d.customers) ? d.customers : [])
        .filter(function (c) { return c && String(c.name || '') === items[0].customer; })[0];
      if (hit && hit.id) custId = String(hit.id);
    } catch (e) { custId = ''; }
    const link = siteOrigin(req) + '/inspection-dashboard.html' + (custId ? '?cust=' + encodeURIComponent(custId) : '');
    /* 结果 / 附件 / 巡检人 / 方式 / 备注 / 日期：跨客户合并，卡片明细行与模板变量共用同一份文本 */
    const allResults = [], allFiles = [], allBys = [], allModes = [], allNotes = [], allDates = [];
    items.forEach(function (i) {
      (i.results || []).forEach(function (x) { if (allResults.indexOf(x) < 0) allResults.push(x); });
      (i.files || []).forEach(function (x) { if (allFiles.indexOf(x) < 0) allFiles.push(x); });
      (i.bys || []).forEach(function (x) { allBys.push(x); });
      (i.modes || []).forEach(function (x) { allModes.push(x); });
      (i.notes || []).forEach(function (x) { allNotes.push(x); });
      (i.dates || []).forEach(function (x) { allDates.push(x); });
    });
    const resultTxt = mod.resultText(allResults);
    const filesTxt = mod.filesText(allFiles);
    const byModeTxt = mod.byModeText(allBys, allModes);
    /* 备注最多 30 字，超出省略；多条取最长的一条（信息量最大） */
    const noteTxt = mod.noteText(allNotes, 30);
    /* 巡检时间取最新那条的日期；老记录没有日期时显示「—」 */
    const vtimeTxt = mod.latestDate(allDates) || '—';
    const vars = {
      summary: summary,
      customer: items.map(function (i) { return i.customer; }).join('、'),
      changes: summary,
      actor: actorName,
      time: mod.fmtTime(now),
      date: mod.fmtTime(now, true),
      link: link,
      count: String(picked.length),
      result: resultTxt,
      files: filesTxt,
      inspector: mod.inspectorText(allBys),
      vtime: vtimeTxt,
      mode: mod.modeText(allModes),
      note: noteTxt
    };
    const cardTitle = items.length === 1
      ? (items[0].customer + ' · 巡检台账已更新')
      : ('巡检台账已更新 · ' + items.length + ' 个客户');
    vars.title = cardTitle;
    const content = mod.fillTpl(cfg.tpl, vars);
    /* 卡片结构也来自同一模板：含 {title} 的行做标题、五个明细键的行摘成
       horizontal_content_list、其余行是正文；{link} 置空（链接挂在卡片跳转上）。 */
    const cd = mod.buildCard(cfg.tpl, Object.assign({}, vars, { link: '' }), cardTitle);
    const card = {
      title: cd.title,
      desc: cd.desc,
      url: link,
      /* 模板里没写明细行（改造前的老配置）→ 回退标准五行，行为不变。
         明细只放巡检本身的信息：谁巡检的、什么时候、结果、备注、附件（上限 6 行）。 */
      rows: cd.rows.length ? cd.rows : [
        { key: '巡检人', val: byModeTxt },
        { key: '巡检时间', val: vtimeTxt },
        { key: '巡检结果', val: resultTxt },
        { key: '备注', val: noteTxt },
        { key: '附件', val: filesTxt }
      ]
    };
    /* 「@ 归属人」勾选后主消息改走文本、不再发卡片 —— 卡片没有 @ 位，发卡片还得再补一条
       内容重复的文本。手机号留空视为没配，仍走卡片；是否真 @ 看台账有没有共享出去。 */
    const atPhone = String(cfg.phone || '').trim();
    const atOn = cfg.type === 'robot' && cfg.atOwner && atPhone;
    const atList = (atOn && hasSharedTo(row.username)) ? [atPhone] : [];
    /* 勾了就按纯文本发（fmt 临时改 text），否则卡片被拿掉时会掉进 markdown 兜底 */
    const wcfg = atOn ? Object.assign({}, cfg, { fmt: 'text' }) : cfg;
    const r = await mod.deliver(wcfg, content, { card: atOn ? null : card, atPhones: atList });
    wxLogAdd(row.username, 'notify', r.ok, cfg.type, String(summary).split('\n')[0], r.err);
  } catch (e) {
    console.error('[wx] 巡检通知失败：' + (e && e.message));
  }
}

/* ---------- 敏感字段（客户联系人 / 电话）按用户隐藏 ----------
   hide_sensitive=1 的账号：下发台账时把客户的 contact/phone 一律替换为 ****；
   详细地址不属于敏感项，照常下发。
   写入时对已存在的客户回填库内原值（防止把 **** 写回破坏数据）。
   打码在服务端完成，客户端（列表 / 详情 / CSV / 本地镜像）全程拿不到明文。 */
const HIDDEN_TEXT = '****';
function maskLedgerSensitive(d) {
  d = d || {};
  return {
    regions: d.regions || [],
    visits: d.visits || [],
    customers: (Array.isArray(d.customers) ? d.customers : []).map(function (c) {
      if (!c) return c;
      return Object.assign({}, c, {
        contact: c.contact ? HIDDEN_TEXT : '',
        phone: c.phone ? HIDDEN_TEXT : ''
      });
    })
  };
}
function bundleFor(u) {
  const isAdmin = u.role === 'admin';
  const srvMap = serversMap();
  let users;
  if (isAdmin) {
    users = db.prepare('SELECT ' + USER_COLS + ' FROM users ORDER BY created_at').all()
      .map(function (r) { return mapUser(r, srvMap); });
  } else {
    users = [mapUser(u, srvMap)];
  }
  attachBindings(users);
  users.forEach(function (x) { x.sharedWith = shareMembers(x.username).map(function (m) { return m.username; }); });
  /* 下家清单必须先算：台账「已被共享给别人」的账号同样可以开第二份台账 */
  const meRec = users.filter(function (x) { return x.username === u.username; })[0];
  if (meRec) u.sharedWith = meRec.sharedWith;
  const multi = isAdmin ? false : hasMultiLedger(u);
  const ledgers = {};
  const hideSens = !!u.hideSensitive;
  const mask = function (d) { return hideSens ? maskLedgerSensitive(d) : d; };
  if (isAdmin) {
    users.forEach(function (r) {
      const d = readLedger(r.username);           /* 共享成员解析到 owner 的数据 */
      if (d) ledgers[r.username] = mask(d);
      /* 多台账账号的个人台账：单独一个键，超管汇总时当作独立数据集各计一次 */
      if (hasMultiLedger(r)) {
        const p = readLedger(r.username, true);
        if (p) ledgers[mineKey(r.username)] = mask(p);
      }
    });
  } else {
    const d = readLedger(u.username);
    if (d) ledgers[u.username] = mask(d);
    if (multi) {
      const p = readLedger(u.username, true);
      if (p) ledgers[mineKey(u.username)] = mask(p);
    }
  }
  /* 失效附件标记：台账 JSON 里引用了、但 attachments 表里已无实体的附件，
     前端据此置灰显示「文件已缺失」。readLedger 每次 JSON.parse 出新对象，
     这里打标不会污染库里的原始 JSON（PUT 回写不会带上 miss）。 */
  const aliveAtt = new Set(db.prepare('SELECT id FROM attachments').all().map(function (r) { return r.id; }));
  Object.keys(ledgers).forEach(function (k) {
    ((ledgers[k] || {}).visits || []).forEach(function (v) {
      (v.atts || []).forEach(function (a) { if (a && a.id && !aliveAtt.has(a.id)) a.miss = true; });
    });
  });
  return {
    user: mapUser(u, srvMap), users: users, ledgers: ledgers, admin: isAdmin,
    canWrite: canWriteUser(u), attachMax: ATTACH_MAX,
    /* 本端支持把 Office 附件转 PDF 做「原样预览」（内网容器装了 LibreOffice）。
       公网 Worker 跑不了二进制，不返回该字段，前端据此隐藏相关入口。 */
    officePreview: true,
    /* 当前账号的台账形态：multi=true 时前端才显示「公共 / 我的」切换 */
    ledger: {
      multi: multi,
      mineKey: mineKey(u.username),
      shareFrom: (u.shareFrom != null ? u.shareFrom : (u.share_from || '')),
      sharedTo: (u.sharedWith || []).slice()
    },
    /* 认证服务器清单只给超管（含配置，密钥仅标记是否已设置） */
    authServers: isAdmin ? listServers() : []
  };
}
function activeAdminCount(exclude) {
  const row = exclude
    ? db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active' AND username <> ?").get(exclude)
    : db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'").get();
  return row ? row.n : 0;
}

/* ---------------- 响应 helper ---------------- */
function sendJson(res, data, status) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status || 200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': body.length
  });
  res.end(body);
}
function ok(res, data) { sendJson(res, { ok: true, data: data === undefined ? null : data }); }
function bad(res, msg, status) { sendJson(res, { ok: false, error: msg || '请求无效' }, status || 400); }

/* ---------------- 免认证登录（OIDC）公共件 ----------------
   回调失败一律 302 回登录页并带 sso_err，由前端 toast 呈现；平台侧多是整页跳转，
   直接吐 JSON 会留下白页。 */
function ssoOrigin(req) {
  const fwd = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = fwd || (req.socket && req.socket.encrypted ? 'https' : 'http');
  const host = String(req.headers['x-forwarded-host'] || req.headers['host'] || '').split(',')[0].trim();
  return proto + '://' + host;
}
function redirectTo(res, location) {
  res.writeHead(302, { location: location, 'cache-control': 'no-store' });
  res.end();
}
function ssoFail(res, origin, msg) {
  redirectTo(res, origin + '/inspection-dashboard.html?sso_err=' + encodeURIComponent(String(msg || '登录失败')));
}
/* 一次性凭据兜底清理（异常中断会留下僵尸行） */
function ssoPurge() {
  const cut = new Date(Date.now() - 3600 * 1000).toISOString();
  try { db.prepare('DELETE FROM sso_states WHERE created_at < ?').run(cut); } catch (e) {}
  try { db.prepare('DELETE FROM sso_tickets WHERE created_at < ?').run(cut); } catch (e) {}
}
/* OIDC 端点：手工配置优先，缺项时取平台配置文档 */
async function oidcEndpointsOf(cfg, F) {
  let P = null;
  try { P = await loadProtocols(); } catch (e) {
    return { ok: false, ep: {}, err: '认证模块未加载：' + (e && e.message ? e.message : String(e)), P: null };
  }
  let doc = null;
  let err = '';
  if (!cfg.authorizeUrl || !cfg.tokenUrl || !cfg.jwksUri) {
    const d = await P.oidcDiscovery(cfg, { fetch: F });
    if (d.ok) doc = d.doc;
    else err = d.message;
  }
  const ep = P.oidcEndpoints(cfg, doc);
  return { ok: !!(ep.authorize && ep.token), ep: ep, err: err, P: P };
}
/* 内网统一身份平台多用私有 CA 签发的证书，Node 内置 fetch 会报
   UNABLE_TO_VERIFY_LEAF_SIGNATURE。认证源勾了「跳过证书校验」时改用
   https.request 的最小替身（仅关闭链校验，仍走 TLS 加密）。 */
function insecureFetch(url, init) {
  init = init || {};
  return new Promise(function (resolve, reject) {
    let u = null;
    try { u = new URL(String(url)); } catch (e) { return reject(e); }
    if (u.protocol !== 'https:') {
      if (!globalThis.fetch) return reject(new Error('fetch 不可用'));
      return globalThis.fetch(url, init).then(resolve, reject);
    }
    const req = https.request(u, {
      method: init.method || 'GET',
      headers: init.headers || {},
      rejectUnauthorized: false,
      timeout: 10000
    }, function (r) {
      const chunks = [];
      r.on('data', function (c) { chunks.push(c); });
      r.on('end', function () {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: r.statusCode >= 200 && r.statusCode < 300,
          status: r.statusCode,
          text: async function () { return text; },
          json: async function () { return JSON.parse(text); }
        });
      });
    });
    req.on('timeout', function () { req.destroy(new Error('连接超时')); });
    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}
function oidcFetchOf(cfg) { return (cfg && cfg.insecure) ? insecureFetch : undefined; }

function readBody(req) {
  return new Promise(function (resolve, reject) {
    const chunks = [];
    let size = 0;
    req.on('data', function (c) {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () { resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}

/* ---------------- 首页照片存储 ---------------- */
const PHOTO_EXTS = ['.jpg', '.png', '.webp'];
const PHOTO_MIME = { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const PHOTO_MAX = 8 * 1024 * 1024;

/* 按文件头判断真实格式，不信任前端声明的 MIME */
function sniffImage(buf) {
  if (!buf || buf.length < 16) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return null;
}

/* 当前生效的上传照片（至多一张；清掉其它扩展名，避免探测命中旧图） */
function findStoredPhoto() {
  for (let i = 0; i < PHOTO_EXTS.length; i++) {
    const fp = path.join(PHOTO_DIR, 'hero' + PHOTO_EXTS[i]);
    try {
      const st = fs.statSync(fp);
      if (st.isFile() && st.size > 0) return { file: fp, ext: PHOTO_EXTS[i], size: st.size, mtimeMs: st.mtimeMs };
    } catch (e) {}
  }
  return null;
}

function sendPhoto(req, res, p) {
  const st = p.mtimeMs + ':' + p.size;
  const etag = 'W/"photo-' + Math.floor(p.mtimeMs).toString(16) + '-' + p.size.toString(16) + '"';
  const headers = {
    'content-type': PHOTO_MIME[p.ext] || 'application/octet-stream',
    'cache-control': 'no-cache',
    'etag': etag,
    'x-content-type-options': 'nosniff'
  };
  const inm = req.headers['if-none-match'];
  if (inm && inm.split(',').some(function (v) { return v.trim() === etag || v.trim() === '*'; })) {
    res.writeHead(304, headers);
    return res.end();
  }
  let buf;
  try { buf = fs.readFileSync(p.file); } catch (e) {
    return sendJson(res, { ok: false, error: '照片读取失败' }, 500);
  }
  headers['content-length'] = buf.length;
  headers['x-photo-stamp'] = st;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : buf);
}

/* ---------------- 巡检附件 ---------------- */
/* 附件按「不可猜的随机 id」存放并对外只读：<img src> / <iframe src> 无法携带
   Authorization 头，所以读取接口不校验登录；id 为 24 位随机十六进制（96 bit），
   不泄露即不可枚举。只有上传/删除需要登录。 */
const ATTACH_MAX = 100 * 1024 * 1024;
const ATTACH_MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.log': 'text/plain; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  /* WPS 文字（.wps/.wpt）与 RTF：前端用内置解析器预览 */
  '.wps': 'application/vnd.ms-works', '.wpt': 'application/vnd.ms-works',
  '.rtf': 'application/rtf',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip', '.rar': 'application/vnd.rar', '.7z': 'application/x-7z-compressed',
  '.eml': 'message/rfc822'
};
/* 可在浏览器内直接打开的类型（其余一律以附件形式下载，避免 html/svg 之类被 inline 执行） */
const INLINE_MIME = /^(image\/(jpeg|png|webp|gif)|application\/pdf|text\/(plain|csv))/;

function attachExtOf(name, mime) {
  const byName = path.extname(String(name || '')).toLowerCase();
  if (ATTACH_MIME[byName]) return byName;
  const hit = Object.keys(ATTACH_MIME).filter(function (e) { return ATTACH_MIME[e].split(';')[0] === mime; })[0];
  return hit || '';
}
function safeFileName(name) {
  const base = path.basename(String(name || 'file')).replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').slice(0, 120);
  return base || 'file';
}
function contentDisposition(kind, name) {
  const ascii = safeFileName(name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return kind + '; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(safeFileName(name));
}
/* 附件在磁盘上的真实扩展名。不能只看文件名后缀：
   前端会把图片统一重编码成 JPEG（文件名可能仍是 xx.png），服务端按文件头存成 .jpg，
   所以「存盘用的 ext」必须持久化，读取时优先用它，否则会去找不存在的 <id>.png。 */
function attachExtResolve(row) {
  const stored = String(row.ext || '').toLowerCase();
  if (stored && ATTACH_MIME[stored]) return stored;
  return attachExtOf(row.name, String(row.mime || '').split(';')[0]) || '';
}
/* 定位附件文件：先按记录里的 ext，再按 mime 推断，最后扫目录兜底（兼容历史脏数据） */
function findAttachFile(row) {
  const tries = [];
  const byRow = attachExtResolve(row);
  if (byRow) tries.push(byRow);
  const byMime = Object.keys(ATTACH_MIME).filter(function (e) {
    return ATTACH_MIME[e].split(';')[0] === String(row.mime || '').split(';')[0];
  })[0];
  if (byMime && tries.indexOf(byMime) < 0) tries.push(byMime);
  for (let i = 0; i < tries.length; i++) {
    const fp = path.join(UPLOAD_DIR, row.id + tries[i]);
    try { if (fs.statSync(fp).isFile()) return fp; } catch (e) {}
  }
  try {
    const hit = fs.readdirSync(UPLOAD_DIR).filter(function (f) { return f.indexOf(row.id + '.') === 0; })[0];
    if (hit) return path.join(UPLOAD_DIR, hit);
  } catch (e) {}
  return '';
}
function serveAttachment(req, res, row) {
  const fp = findAttachFile(row);
  if (!fp) return sendJson(res, { ok: false, error: '附件已不存在' }, 404);
  let st;
  try { st = fs.statSync(fp); } catch (e) { return sendJson(res, { ok: false, error: '附件已不存在' }, 404); }
  const realExt = path.extname(fp).toLowerCase();
  const mime = ATTACH_MIME[realExt] || row.mime || 'application/octet-stream';
  const inline = INLINE_MIME.test(mime);
  const etag = 'W/"att-' + row.id + '-' + st.size.toString(16) + '"';
  /* 下载文件名跟随真实扩展名，避免「下了个 .png 打不开」 */
  let dlName = safeFileName(row.name);
  if (realExt && ATTACH_MIME[realExt] && path.extname(dlName).toLowerCase() !== realExt) {
    dlName = dlName.replace(/\.[^.]*$/, '') + realExt;
  }
  const headers = {
    'content-type': mime,
    'cache-control': 'private, max-age=86400',
    'etag': etag,
    'x-content-type-options': 'nosniff',
    'content-disposition': contentDisposition(inline ? 'inline' : 'attachment', dlName)
  };
  /* 文本类附件再补一道 CSP：即便浏览器把 .txt 当 HTML 打开，也没有执行面。
     图片与 PDF 不加——PDF 由浏览器内建阅读器渲染，套 default-src 'none'
     有概率让阅读器白屏，而它本来也不是 HTML 执行面。 */
  if (!/^(image\/|application\/pdf)/.test(mime)) {
    headers['content-security-policy'] = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";
  }
  const inm = req.headers['if-none-match'];
  if (inm && inm.split(',').some(function (v) { return v.trim() === etag; })) {
    res.writeHead(304, headers);
    return res.end();
  }
  let buf;
  try { buf = fs.readFileSync(fp); } catch (e) { return sendJson(res, { ok: false, error: '附件读取失败' }, 500); }
  headers['content-length'] = buf.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : buf);
}

/* ---------------- Office 文档转 PDF（在线预览） ----------------
   浏览器没有 Office 渲染引擎，前端解析出来的永远只是「近似排版」。
   要让 Word / Excel / PPT 像微信里那样「内容完整、格式不变」，只能由服务端
   用 LibreOffice 转成 PDF，再交给浏览器自带的 PDF 阅读器渲染。

   设计要点：
   - 缓存：DATA_DIR/preview/<attId>.pdf。源附件更新（mtime 变新）才重转。
   - 并发：LibreOffice 不支持多实例同时起，统一走串行队列。
   - 去重：同一附件同时被多人打开，只转一次，其余等同一个 Promise。
   - 隔离：每次转换用独立 UserInstallation 目录，避免 profile 锁冲突；
     转换完连同临时目录一起删掉，不在磁盘留垃圾。 */
const SOFFICE_BIN = process.env.SOFFICE_BIN || '/usr/bin/soffice';
const PREVIEW_TIMEOUT = 90 * 1000;
/* 这些扩展名交给 LibreOffice；图片 / PDF / 纯文本本身浏览器就能原样展示，不必转换 */
const PDF_CONVERT_EXT = {
  '.doc': 1, '.docx': 1, '.dot': 1, '.dotx': 1,
  '.wps': 1, '.wpt': 1, '.rtf': 1,
  '.xls': 1, '.xlsx': 1, '.xlt': 1, '.xltx': 1, '.et': 1, '.ett': 1,
  '.ppt': 1, '.pptx': 1, '.pps': 1, '.ppsx': 1, '.pot': 1, '.potx': 1, '.dps': 1, '.dpt': 1,
  '.odt': 1, '.ods': 1, '.odp': 1
};

function previewFileOf(id) { return path.join(PREVIEW_DIR, id + '.pdf'); }

/* 单槽串行队列：保证同一时刻只有一个 soffice 在跑 */
let sofficeChain = Promise.resolve();
const previewInflight = new Map();

/* 选导出过滤器：表格走 calc_pdf_Export，其余（Writer / Impress）走 writer_pdf_Export。
   表格保持文件自身的打印设置与分页，不强行压成一页 —— 那会把字号缩到看不清。
   宽表更适合前端的「表格视图」（可横向滚动），原样视图用于核对打印效果。 */
function pdfFilterOf(ext) {
  return ext === '.xls' || ext === '.xlsx' || ext === '.xlt' || ext === '.xltx' ||
    ext === '.et' || ext === '.ett' || ext === '.ods'
    ? 'calc_pdf_Export' : 'writer_pdf_Export';
}

/* 把 srcFile 转成 PDF，返回 PDF 文件路径（缓存命中直接返回）。 */
function convertToPdf(attId, srcFile) {
  const out = previewFileOf(attId);
  let srcSt;
  try { srcSt = fs.statSync(srcFile); } catch (e) { return Promise.reject(new Error('附件已不存在')); }
  try {
    const pvSt = fs.statSync(out);
    if (pvSt.size > 0 && pvSt.mtimeMs >= srcSt.mtimeMs) return Promise.resolve(out);
  } catch (e) { /* 没有缓存，继续转 */ }

  if (previewInflight.has(attId)) return previewInflight.get(attId);

  const job = sofficeChain.then(function () {
    /* 出队后可能已被别人转好（等待期间），再查一次缓存 */
    try {
      const pvSt = fs.statSync(out);
      if (pvSt.size > 0 && pvSt.mtimeMs >= srcSt.mtimeMs) return out;
    } catch (e) {}
    const ext = path.extname(srcFile).toLowerCase();
    /* soffice 靠扩展名判断输入格式，临时文件名必须保留原扩展名 */
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insp-pv-'));
    const tmpSrc = path.join(tmpDir, 'src' + (ext || '.docx'));
    try {
      fs.copyFileSync(srcFile, tmpSrc);
    } catch (e) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e2) {}
      throw new Error('源文件复制失败：' + (e && e.message ? e.message : ''));
    }
    const fmt = pdfFilterOf(ext);
    /* 只用实测通过的最小参数集。多带 --nodefault / --nofileext / --norecent 之类
       会让 soffice 以非零码退出（参数不被识别），转换本身却是好的。 */
    const args = [
      '--headless', '--norestore', '--nolockcheck',
      '-env:UserInstallation=file://' + path.join(tmpDir, 'profile'),
      '--convert-to', 'pdf:' + fmt,
      '--outdir', tmpDir, tmpSrc
    ];
    return new Promise(function (resolve, reject) {
      execFile(SOFFICE_BIN, args, { timeout: PREVIEW_TIMEOUT, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 },
        function (err, stdout, stderr) {
          const outPdf = path.join(tmpDir, 'src.pdf');
          const cleanup = function () {
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
          };
          /* 以产物是否存在为准，而不是退出码：soffice 常带无关键告警
             （如 javaldx 找不到 java）退出非 0，PDF 却是好的。 */
          let buf = null;
          try { buf = fs.readFileSync(outPdf); } catch (e) { buf = null; }
          if (!buf || !buf.length) {
            cleanup();
            const msg = String(stderr || '')
              .split('\n')
              .map(function (s) { return s.trim(); })
              .filter(function (s) { return s && !/javaldx|Java may not function/i.test(s); })
              .pop()
              || (err && err.message) || '转换未产出 PDF（该文件可能已损坏或受密码保护）';
            return reject(new Error(msg.slice(0, 300)));
          }
          try {
            /* 先写临时文件再改名：避免并发读到写了一半的 PDF */
            const tmpOut = out + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
            fs.writeFileSync(tmpOut, buf);
            fs.renameSync(tmpOut, out);
          } catch (e) {
            cleanup();
            return reject(new Error('预览缓存写入失败：' + (e && e.message ? e.message : '')));
          }
          cleanup();
          resolve(out);
        });
    });
  });

  /* 队列不能因为一次失败就断掉 */
  sofficeChain = job.then(function () {}, function () {});
  const tracked = job.then(function (v) {
    previewInflight.delete(attId);
    return v;
  }, function (e) {
    previewInflight.delete(attId);
    throw e;
  });
  previewInflight.set(attId, tracked);
  return tracked;
}

function dropPreview(attId) {
  try { fs.unlinkSync(previewFileOf(attId)); } catch (e) {}
}

/* 启动时清理没有对应附件的孤儿 PDF（历史上附件删除失败可能残留） */
function sweepPreviewCache() {
  let names = [];
  try { names = fs.readdirSync(PREVIEW_DIR); } catch (e) { return; }
  let removed = 0;
  names.forEach(function (n) {
    if (!/\.pdf$/.test(n)) return;
    const id = n.replace(/\.pdf$/, '');
    try {
      const hit = db.prepare('SELECT 1 FROM attachments WHERE id = ? LIMIT 1').get(id);
      if (!hit) { fs.unlinkSync(path.join(PREVIEW_DIR, n)); removed++; }
    } catch (e) {}
  });
  if (removed) console.log('[preview] 清理孤儿预览缓存 ' + removed + ' 个');
}

/* 附件预览：把 Office 文档转成 PDF 返回，供前端 iframe 内嵌。
   鉴权口径与 /api/attach/:id 一致 —— 附件 id 不可猜，公开可读。 */
function servePreview(req, res, row) {
  const src = findAttachFile(row);
  if (!src) return sendJson(res, { ok: false, error: '附件已不存在' }, 404);
  const ext = path.extname(src).toLowerCase();
  if (!PDF_CONVERT_EXT[ext]) {
    return sendJson(res, { ok: false, error: '该类型无需转换' }, 400);
  }
  const started = Date.now();
  convertToPdf(row.id, src).then(function (pdfFile) {
    let st;
    try { st = fs.statSync(pdfFile); } catch (e) { return sendJson(res, { ok: false, error: '预览文件不存在' }, 404); }
    const etag = 'W/"pv-' + row.id + '-' + st.size.toString(16) + '"';
    const headers = {
      'content-type': 'application/pdf',
      'cache-control': 'private, max-age=3600',
      'etag': etag,
      'x-content-type-options': 'nosniff',
      'content-disposition': 'inline; filename="preview.pdf"'
    };
    const inm = req.headers['if-none-match'];
    if (inm && inm.split(',').some(function (v) { return v.trim() === etag; })) {
      res.writeHead(304, headers);
      return res.end();
    }
    let buf;
    try { buf = fs.readFileSync(pdfFile); } catch (e) { return sendJson(res, { ok: false, error: '预览读取失败' }, 500); }
    headers['content-length'] = buf.length;
    console.log('[preview] ' + row.name + ' → PDF ' + Math.round(buf.length / 1024) + 'KB / ' + (Date.now() - started) + 'ms');
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : buf);
  }).catch(function (e) {
    console.warn('[preview] 转换失败 ' + row.name + '：' + (e && e.message));
    sendJson(res, { ok: false, error: '预览转换失败：' + ((e && e.message) || '未知错误') }, 500);
  });
}

/* ---------------- API 路由 ---------------- */
/* ================= 备份与恢复（2026-11-25） =================
 *
 * 关键约束：
 *   1. 同一时刻只允许一个备份任务（tar 压 190MB，两个并发会打满磁盘 IO）。
 *   2. 恢复时置 RESTORING，除备份接口外全部 API 返回 503；db 需要 close → 换文件 → 重开，
 *      这三步必须在一个 tick 内完成（node:sqlite 是同步 API）。
 *   3. 附件不复制直接打包：tar 用多个 -C 从 /data 取 uploads。
 *   4. 凭据加密密钥落在 /data/.backup-key，随容器挂载保留。
 */
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
fs.mkdirSync(BACKUP_DIR, { recursive: true });
const BACKUP_KEY_FILE = path.join(DATA_DIR, '.backup-key');
const MAX_RESTORE = 2 * 1024 * 1024 * 1024;   /* 备份包上传上限 2GB */

let RESTORING = false;
let BK_BUSY = false;
let BK_PROGRESS = { running: false, phase: '', started: 0, message: '' };
let BK_KEY = null;
function bkKey() { if (!BK_KEY) BK_KEY = BK.loadKey(BACKUP_KEY_FILE); return BK_KEY; }

function logBackup(kind, scope, file, size, ok, actor, detail) {
  try {
    db.prepare('INSERT INTO backup_runs (at, kind, scope, file, size, ok, actor, detail) VALUES (?,?,?,?,?,?,?,?)')
      .run(nowIso(), kind, scope || '', file || '', size || 0, ok ? 1 : 0, actor || '', String(detail || '').slice(0, 500));
    db.prepare('DELETE FROM backup_runs WHERE id <= (SELECT id FROM backup_runs ORDER BY id DESC LIMIT 1 OFFSET 500)').run();
  } catch (e) { /* 日志失败不影响主流程 */ }
}
function mapTarget(r) {
  return {
    id: r.id, name: r.name, proto: r.proto, host: r.host, port: r.port, user: r.user,
    auth: r.auth, hasSecret: !!r.secret, remoteDir: r.remote_dir, enabled: !!r.enabled,
    lastAt: r.last_at, lastOk: r.last_ok == null ? null : !!r.last_ok, lastMsg: r.last_msg
  };
}
function mapTask(r) {
  return {
    id: r.id, name: r.name, includeDb: !!r.include_db, includeFiles: !!r.include_files,
    freq: r.freq, weekday: r.weekday, atTime: r.at_time, keep: r.keep,
    targetIds: String(r.target_ids || '').split(',').filter(Boolean), enabled: !!r.enabled,
    lastRunAt: r.last_run_at, lastResult: r.last_result, nextAt: r.next_at
  };
}
/* 传输依赖自检：镜像里缺哪个包，界面上要直接告诉管理员，而不是等下发失败才猜 */
function whichCmd(name) {
  const dirs = ['/usr/bin/', '/bin/', '/usr/local/bin/', '/usr/sbin/', '/sbin/'];
  for (let i = 0; i < dirs.length; i++) {
    try { fs.accessSync(dirs[i] + name, fs.constants.X_OK); return true; } catch (e) {}
  }
  return false;
}
function backupToolsAvailable() {
  return {
    tar: whichCmd('tar'), gzip: whichCmd('gzip'),
    scp: whichCmd('scp'), sftp: whichCmd('sftp'), tftp: whichCmd('tftp'), sshpass: whichCmd('sshpass')
  };
}
function backupSizes() {
  let dbBytes = 0;
  try { dbBytes = fs.statSync(DB_FILE).size; } catch (e) {}
  return { dbBytes: dbBytes, filesBytes: BK.dirStats(path.join(DATA_DIR, 'uploads')) };
}

function listLocalBackups() {
  let names = [];
  try { names = fs.readdirSync(BACKUP_DIR); } catch (e) {}
  return names
    .filter(function (f) { return /^inspection-\d{8}-\d{4}-(config|full|files)\.tar\.gz$/.test(f); })
    .map(function (f) {
      const fp = path.join(BACKUP_DIR, f);
      let st = null;
      try { st = fs.statSync(fp); } catch (e) {}
      const m = /^inspection-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})-(config|full|files)\.tar\.gz$/.exec(f);
      return {
        name: f, size: st ? st.size : 0, mtime: st ? st.mtimeMs : 0, scope: m ? m[6] : '',
        at: m ? m[1] + '-' + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5] : ''
      };
    })
    .sort(function (a, b) { return b.mtime - a.mtime; });
}

/* 执行一次备份：打包 → 逐个目标下发 → 记日志。scope: config | files | full */
async function runBackupOnce(o) {
  const opts = o || {};
  const scope = opts.scope === 'full' ? 'full' : (opts.scope === 'files' ? 'files' : 'config');
  const includeDb = scope !== 'files';
  const includeFiles = scope !== 'config';
  const name = BK.backupName(scope);
  const outFile = path.join(BACKUP_DIR, name);
  BK_BUSY = true;
  BK_PROGRESS = { running: true, phase: 'pack', started: Date.now(), message: '正在生成备份包…' };
  try {
    const r = await BK.packBackup({
      db: db, dataDir: DATA_DIR, outFile: outFile,
      includeDb: includeDb, includeFiles: includeFiles,
      tmpDir: path.join(BACKUP_DIR, '.tmp'), host: 'inspection'
    });
    if (!r.ok) { logBackup(opts.kind, scope, '', 0, false, opts.actor, r.msg); return r; }

    /* 只下发被勾选且仍启用的目标 */
    const want = (opts.targetIds || []).filter(Boolean);
    const targets = want.length
      ? db.prepare('SELECT * FROM backup_targets WHERE enabled = 1').all().filter(function (t) { return want.indexOf(t.id) >= 0; })
      : [];
    const pushed = [];
    for (const t of targets) {
      BK_PROGRESS = { running: true, phase: 'push', started: Date.now(), message: '正在下发到 ' + (t.name || t.host) + '…' };
      const secret = BK.decSecret(bkKey(), t.secret);
      const pr = await BK.pushToTarget({
        proto: t.proto, host: t.host, port: t.port, user: t.user,
        auth: t.auth, remote_dir: t.remote_dir
      }, outFile, secret);
      try {
        db.prepare('UPDATE backup_targets SET last_at = ?, last_ok = ?, last_msg = ? WHERE id = ?')
          .run(nowIso(), pr.ok ? 1 : 0, String(pr.msg || '').slice(0, 300), t.id);
      } catch (e) {}
      pushed.push({ id: t.id, name: t.name || t.host, ok: pr.ok, msg: pr.msg });
      logBackup(opts.kind, scope, name, r.size, pr.ok, opts.actor, (t.name || t.host) + '：' + pr.msg);
    }
    /* 台账导出是包内的人可读副本：条数与缺失原件数写进运行日志，便于事后核对 */
    const ex = (r.manifest && r.manifest.export) || {};
    const exNote = ex.error
      ? '，台账导出失败：' + ex.error
      : (ex.visits ? '，台账 ' + ex.visits + ' 条' + (ex.missingAtt ? '（缺原件 ' + ex.missingAtt + '）' : '') : '');
    logBackup(opts.kind, scope, name, r.size, true, opts.actor,
      '包 ' + Math.round(r.size / 1048576 * 10) / 10 + 'MB' + exNote + (pushed.length ? '，下发 ' + pushed.length + ' 台' : ''));
    return { ok: true, file: name, size: r.size, scope: scope, targets: pushed, export: ex };
  } catch (e) {
    logBackup(opts.kind, scope, '', 0, false, opts.actor, e && e.message);
    return { ok: false, msg: (e && e.message) || '备份失败' };
  } finally {
    BK_BUSY = false;
    BK_PROGRESS = { running: false, phase: '', started: 0, message: '' };
  }
}

/* 恢复：解包 → 校验 → 留回滚点 → 换库 → 换附件 → 清会话 */
async function restoreFromFile(srcFile, actor) {
  const tmp = path.join(BACKUP_DIR, '.restore-' + Date.now());
  RESTORING = true;
  try {
    const u = await BK.unpackBackup(srcFile, tmp);
    if (!u.ok) return { ok: false, msg: u.msg };

    /* 回滚点：当前数据先留一份，恢复错了还能退回去 */
    const rollbackDir = path.join(BACKUP_DIR, 'rollback');
    fs.mkdirSync(rollbackDir, { recursive: true });
    try {
      const rb = path.join(rollbackDir, 'pre-restore-' + BK.stampLocal(new Date()) + '.db');
      db.exec("VACUUM INTO '" + rb.replace(/'/g, "''") + "'");
    } catch (e) { console.log('[backup] 回滚点生成失败：' + e.message); }

    if (u.dbPath) {
      db.close();
      try {
        try { fs.unlinkSync(DB_FILE + '-wal'); } catch (e) {}
        try { fs.unlinkSync(DB_FILE + '-shm'); } catch (e) {}
        fs.copyFileSync(u.dbPath, DB_FILE);
      } catch (e) {
        openDb();                                   /* 换库失败必须立刻把连接开回来 */
        return { ok: false, msg: '替换数据库失败：' + (e && e.message) };
      }
      openDb();
      /* 备份包里的会话早已失效/不属于当前环境，全部清空强制重新登录 */
      try { db.prepare('DELETE FROM sessions').run(); } catch (e) {}
    }

    if (u.filesDir) {
      const live = path.join(DATA_DIR, 'uploads');
      const aside = path.join(DATA_DIR, 'uploads.pre-restore-' + Date.now());
      try {
        if (fs.existsSync(live)) fs.renameSync(live, aside);
        fs.renameSync(u.filesDir, live);
        fs.rmSync(aside, { recursive: true, force: true });
      } catch (e) {
        /* 换目录失败时把原目录挪回去，保证不丢数据 */
        try { if (!fs.existsSync(live) && fs.existsSync(aside)) fs.renameSync(aside, live); } catch (e2) {}
        return { ok: false, msg: '替换附件目录失败：' + (e && e.message) };
      }
      /* 预览缓存与恢复后的附件不匹配，清空后按需重新转 */
      try { fs.rmSync(PREVIEW_DIR, { recursive: true, force: true }); fs.mkdirSync(PREVIEW_DIR, { recursive: true }); } catch (e) {}
    }
    logBackup('restore', (u.manifest && u.manifest.scope) || '', path.basename(srcFile), 0, true, actor,
      '恢复完成；含数据库=' + (!!u.dbPath) + '，含附件=' + (!!u.filesDir));
    return { ok: true, manifest: u.manifest, hasDb: !!u.dbPath, hasFiles: !!u.filesDir };
  } catch (e) {
    logBackup('restore', '', path.basename(srcFile), 0, false, actor, e && e.message);
    return { ok: false, msg: (e && e.message) || '恢复失败' };
  } finally {
    RESTORING = false;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
}

/* 调度：每分钟 tick，命中即执行一个任务后跳出（避免并发压缩） */
async function backupTick() {
  if (RESTORING || BK_BUSY) return;
  let rows;
  try { rows = db.prepare('SELECT * FROM backup_tasks WHERE enabled = 1').all(); } catch (e) { return; }
  const now = new Date();
  for (const t of rows) {
    let due = t.next_at ? new Date(t.next_at) : null;
    if (!due || isNaN(due.getTime())) {
      /* 首次启用：以当前时刻为基准排下一个点，避免刚建任务就立刻跑一次 */
      const nx = BK.nextRunOf(t, now);
      try { db.prepare('UPDATE backup_tasks SET next_at = ? WHERE id = ?').run(nx.toISOString(), t.id); } catch (e) {}
      continue;
    }
    if (due.getTime() > now.getTime()) continue;
    const scope = BK.scopeOf(!!t.include_db, !!t.include_files);
    const targetIds = String(t.target_ids || '').split(',').filter(Boolean);
    const r = await runBackupOnce({ scope: scope, targetIds: targetIds, actor: '定时任务', kind: 'schedule' });
    if (r.ok && t.keep) BK.pruneLocal(BACKUP_DIR, t.keep);
    const nx = BK.nextRunOf(t, now);
    try {
      db.prepare('UPDATE backup_tasks SET last_run_at = ?, last_result = ?, next_at = ? WHERE id = ?')
        .run(nowIso(), (r.ok ? '成功 ' : '失败 ') + (r.file || r.msg || ''), nx.toISOString(), t.id);
    } catch (e) {}
    break;
  }
}

async function handleApi(req, res, url) {
  const p = url.pathname.replace(/\/+$/, '') || '/api';
  const method = req.method.toUpperCase();

  /* 备份包上传走原始二进制流：若按 JSON 解析，190MB 包会变成 250MB base64
     且整体驻留内存。因此必须在请求体解析之前拦截。 */
  if (p === '/api/backup/restore-upload' && method === 'POST') {
    const meUp = currentUser(req);
    if (!meUp || meUp.role !== 'admin') { req.resume(); return bad(res, '仅超级管理员可执行恢复。', 403); }
    if (RESTORING) { req.resume(); return bad(res, '已有恢复任务在执行，请稍后再试。', 409); }
    const up = path.join(BACKUP_DIR, '.upload-' + Date.now() + '.tar.gz');
    const ws = fs.createWriteStream(up);
    let size = 0, done = false;
    const fail = function (code, msg) {
      if (done) return;
      done = true;
      try { ws.destroy(); } catch (e) {}
      try { fs.unlinkSync(up); } catch (e) {}
      return sendJson(res, { ok: false, error: msg }, code);
    };
    req.on('data', function (c) {
      size += c.length;
      if (size > MAX_RESTORE) { req.destroy(); fail(413, '备份包超过 2GB 上限'); }
    });
    req.on('aborted', function () { fail(499, '上传中断'); });
    ws.on('error', function (e) { fail(500, '写入临时文件失败：' + (e && e.message)); });
    ws.on('finish', async function () {
      if (done) return;
      done = true;
      if (!size) { try { fs.unlinkSync(up); } catch (e) {} return sendJson(res, { ok: false, error: '未收到文件内容' }, 400); }
      const r = await restoreFromFile(up, meUp.username);
      try { fs.unlinkSync(up); } catch (e) {}
      if (!r.ok) return sendJson(res, { ok: false, error: r.msg }, 400);
      return sendJson(res, {
        ok: true, msg: '恢复完成，所有会话已失效，请重新登录。',
        manifest: r.manifest, hasDb: r.hasDb, hasFiles: r.hasFiles
      });
    });
    req.pipe(ws);
    return;
  }

  let body = {};
  if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    try {
      const raw = await readBody(req);
      body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    } catch (e) { return bad(res, '请求体不是合法 JSON'); }
  }

  /* 恢复期间除备份接口外一律拒绝，避免读到「数据库已换、附件还没换」的中间态 */
  if (RESTORING && p.indexOf('/api/backup') !== 0) {
    return sendJson(res, { ok: false, error: '系统正在恢复数据，请稍候刷新页面…' }, 503);
  }

  /* --- 登录 --- */
  if (p === '/api/auth/login' && method === 'POST') {
    const username = normName(body.username);
    const password = String(body.password || '');
    if (!username || !password) return bad(res, '请输入用户名与密码。');
    /* 防爆破：先看来源是否被限流，再看该账号是否在锁定期内。
       顺序不能反——来源限流是全局兜底，账号锁定只保护单个账号。 */
    const ip = clientIp(req);
    const ipLeft = guardWaitMs('ip:' + ip);
    if (ipLeft) return tooMany(res, ipLeft, '来源地址');
    const acctLeft = guardWaitMs('u:' + username);
    if (acctLeft) return tooMany(res, acctLeft, '该账号');
    const u = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    /* 账号不存在与密码错误统一提示，避免账号枚举；不存在的账号只计来源，不占账号额度 */
    if (!u) { failIp(ip); return bad(res, '用户名或密码不正确。', 401); }
    /* 口令路径：按绑定表逐个尝试口令型认证源（主源优先）。免认证型绑定不参与
       口令校验，一个可用口令源都没有时给出统一身份入口提示；无绑定 = 本地口令。 */
    const binds = bindingsOf(u.username);
    const pwBinds = binds.filter(function (b) { return !isSsoType(b.type); });
    if (!binds.length) {
      if (hashPwd(password, u.salt) !== u.hash) {
        failAccount(username); failIp(ip);
        return bad(res, '用户名或密码不正确。', 401);
      }
    } else {
      /* 远程账号先判停用，避免拿已停用账号去撞认证服务器（可能触发锁定计数） */
      if (u.status !== 'active') return bad(res, '该账号已停用，请联系超级管理员。', 403);
      if (!pwBinds.length) {
        const t = binds[0].type;
        return bad(res, '该账号使用「' + (AUTH_LABEL[t] || t) + '」免认证登录，请使用登录页的「统一身份登录」入口。', 400);
      }
      let pass = null, offline = null, enabledAny = false;
      for (const b of pwBinds) {
        if (!b.enabled) continue;
        enabledAny = true;
        const r = await remoteAuth({ type: b.type, host: b.host, port: b.port, cfg: b.cfg }, u.username, password);
        if (r.ok) { pass = b; break; }
        /* 只有明确的「口令不对」才继续试下一个源；连不上/密钥不匹配属于配置问题 */
        if (r.code !== 'reject' && r.code !== 'nouser' && !offline) offline = { b: b, r: r };
      }
      if (!pass) {
        if (!enabledAny) return bad(res, '认证服务暂时不可用，请联系超级管理员。', 503);
        if (offline) {
          console.warn('[auth] 远程认证失败 ' + username + ' @' + offline.b.type + ':' + offline.b.host + ' → ' + offline.r.code + ' ' + offline.r.message);
          return bad(res, '认证服务暂时不可用（' + offline.r.message + '），请联系超级管理员。', 502);
        }
        /* 明确的「口令不对」才计数；上面的 502/503 是配置故障，不能算到用户头上 */
        failAccount(username); failIp(ip);
        return bad(res, '用户名或密码不正确。', 401);
      }
    }
    if (u.status !== 'active') return bad(res, '该账号已停用，请联系超级管理员。', 403);

    /* 登录成功即清空该账号与来源的失败计数 */
    loginGuard.delete('u:' + username);
    loginGuard.delete('ip:' + ip);

    const token = newToken();
    /* 远程账号（RADIUS/TACACS+/LDAP）的口令由认证服务器掌管，本系统不存在
       「首登改密」。历史遗留的 must_change=1 在登录时自动校正，否则登录后
       会弹出改密弹窗且该账号永远无法完成。 */
    if (binds.length && u.must_change) {
      try { db.prepare('UPDATE users SET must_change = 0 WHERE username = ?').run(u.username); } catch (e) {}
      u.must_change = 0;
    }
    const mins = normSessionMins(u.session_mins);
    const exp = new Date(Date.now() + mins * 60000).toISOString();
    db.prepare('INSERT INTO sessions (token, username, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(token, u.username, nowIso(), exp);
    db.prepare('UPDATE users SET last_login = ? WHERE username = ?').run(nowIso(), u.username);
    try { db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(nowIso()); } catch (e) {}

    const payload = bundleFor(u);
    payload.token = token;
    return ok(res, payload);
  }

  /* --- 免认证登录（OIDC 授权码 + PKCE） ---
     登录页 → /oidc/start（302 到平台）→ 平台 → /oidc/callback（校验并签发一次性票据）
            → 302 回页面 ?sso=<ticket> → 页面 POST /sso/exchange 换正式会话。 */

  if (p === '/api/auth/sso/sources' && method === 'GET') {
    let list = [];
    try {
      list = db.prepare('SELECT id, name, type FROM auth_servers WHERE enabled = 1 ORDER BY created_at').all()
        .filter(function (s) { return isSsoType(s.type); })
        .map(function (s) { return { id: s.id, name: s.name, type: s.type, label: AUTH_LABEL[s.type] || s.type }; });
    } catch (e) { /* 表未建立时按无免认证源处理 */ }
    return ok(res, { sources: list });
  }

  if (p === '/api/auth/oidc/start' && method === 'GET') {
    const sid = String(url.searchParams.get('server') || '').trim();
    let srv = null;
    if (sid) srv = db.prepare('SELECT * FROM auth_servers WHERE id = ?').get(sid);
    else srv = db.prepare("SELECT * FROM auth_servers WHERE enabled = 1 AND type = 'oidc' ORDER BY created_at").get();
    if (!srv) return bad(res, '没有可用的 OIDC 认证源，请联系管理员在「认证管理」页配置', 404);
    if (srv.type !== 'oidc') return bad(res, '该认证源不是 OIDC 类型，无法发起统一身份登录', 400);
    if (!srv.enabled) return bad(res, '该认证源已停用', 403);

    const cfg = parseCfg(srv.cfg);
    const origin = ssoOrigin(req);
    const redirectUri = cfg.redirectUri || (origin + '/api/auth/oidc/callback');
    const F = oidcFetchOf(cfg);
    const epv = await oidcEndpointsOf(cfg, F);
    if (!epv.ok) return bad(res, 'OIDC 端点不可用：' + (epv.err || '缺少授权或令牌地址'), 502);

    ssoPurge();
    const state = epv.P.oidcState();
    const nonce = epv.P.oidcNonce();
    const usePkce = !(cfg.pkce === 0 || cfg.pkce === '0' || cfg.pkce === false);
    const verifier = usePkce ? epv.P.oidcVerifier() : '';
    const challenge = verifier ? await epv.P.oidcChallenge(verifier) : '';
    db.prepare('INSERT INTO sso_states (state, server_id, nonce, verifier, redirect_uri, return_to, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(state, srv.id, nonce, verifier, redirectUri, origin, nowIso());
    const target = epv.P.oidcAuthorizeUrl(epv.ep, cfg, {
      redirectUri: redirectUri, state: state, nonce: nonce, challenge: challenge
    });
    return redirectTo(res, target);
  }

  /* 回调地址：正式路径是 /api/auth/oidc/callback；早期界面生成过
     /api/auth/sso/callback 的占位地址并可能已登记到平台，两个都接受。 */
  if ((p === '/api/auth/oidc/callback' || p === '/api/auth/sso/callback') && method === 'GET') {
    const state = String(url.searchParams.get('state') || '');
    const st = state ? db.prepare('SELECT * FROM sso_states WHERE state = ?').get(state) : null;
    /* state 一次性：取到就删，重复回调直接失败 */
    if (st) { try { db.prepare('DELETE FROM sso_states WHERE state = ?').run(state); } catch (e) {} }
    if (!st) return ssoFail(res, ssoOrigin(req), '登录请求已失效（state 不匹配或已使用），请重新发起统一身份登录。');
    const origin = st.return_to || ssoOrigin(req);
    const platformErr = url.searchParams.get('error');
    if (platformErr) {
      return ssoFail(res, origin, '平台返回错误：' + String(url.searchParams.get('error_description') || platformErr));
    }
    if (Date.now() - (Date.parse(st.created_at) || 0) > 10 * 60000) {
      return ssoFail(res, origin, '登录请求已超时（超过 10 分钟），请重新发起。');
    }
    const code = String(url.searchParams.get('code') || '');
    if (!code) return ssoFail(res, origin, '平台未返回授权码，请重新发起。');

    const srv = db.prepare('SELECT * FROM auth_servers WHERE id = ?').get(st.server_id);
    if (!srv || !srv.enabled) return ssoFail(res, origin, '该免认证源已停用或被删除，请联系管理员。');
    const cfg = parseCfg(srv.cfg);
    const F = oidcFetchOf(cfg);
    const epv = await oidcEndpointsOf(cfg, F);
    if (!epv.ok) return ssoFail(res, origin, 'OIDC 端点不可用：' + (epv.err || '缺少授权或令牌地址'));

    const ex = await epv.P.oidcExchange(cfg, epv.ep, {
      code: code, redirectUri: st.redirect_uri, verifier: st.verifier, fetch: F
    });
    if (!ex.ok) return ssoFail(res, origin, ex.message);

    const vf = await epv.P.oidcVerifyIdToken(cfg, epv.ep, ex.idToken, {
      issuer: epv.ep.issuer, clientId: cfg.clientId, nonce: st.nonce, fetch: F
    });
    if (!vf.ok) return ssoFail(res, origin, '身份令牌校验失败：' + vf.message);

    const claim = cfg.accountClaim || 'preferred_username';
    const account = epv.P.claimValue(vf.claims, claim);
    if (!account) return ssoFail(res, origin, '平台未返回账号标识（Claim「' + claim + '」为空），请联系管理员核对配置。');

    /* 自动按登录名匹配：先原样，再兼容「域\账号」与 UPN 两种写法 */
    const cands = (function (raw) {
      const out = [];
      const push = function (v) { const x = normName(v); if (x && out.indexOf(x) < 0) out.push(x); };
      push(raw);
      const s = String(raw || '').trim();
      const bar = s.lastIndexOf('\\');
      if (bar >= 0) push(s.slice(bar + 1));
      const at = s.indexOf('@');
      if (at > 0) push(s.slice(0, at));
      return out;
    })(account);
    let u = null;
    for (let i = 0; i < cands.length && !u; i++) u = db.prepare('SELECT * FROM users WHERE username = ?').get(cands[i]);
    if (!u) return ssoFail(res, origin, '统一身份账号「' + account + '」在本系统没有对应账号，请联系管理员。');
    if (u.status !== 'active') return ssoFail(res, origin, '账号「' + u.username + '」已停用，请联系超级管理员。');
    /* 必须已绑定该免认证源：绑定表才是权限边界，不能仅凭同名放行 */
    const bind = db.prepare('SELECT server_id FROM user_auth_sources WHERE username = ? AND server_id = ?')
      .get(u.username, srv.id);
    if (!bind) {
      return ssoFail(res, origin, '账号「' + u.username + '」未开通「' + srv.name + '」统一身份登录，请联系管理员绑定认证源。');
    }

    const token = newToken();
    const mins = normSessionMins(u.session_mins);
    const exp = new Date(Date.now() + mins * 60000).toISOString();
    db.prepare('INSERT INTO sessions (token, username, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(token, u.username, nowIso(), exp);
    try { db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(nowIso()); } catch (e) {}
    const ticket = newToken();
    db.prepare('INSERT INTO sso_tickets (ticket, token, username, created_at) VALUES (?, ?, ?, ?)')
      .run(ticket, token, u.username, nowIso());
    return redirectTo(res, origin + '/inspection-dashboard.html?sso=' + encodeURIComponent(ticket));
  }

  if (p === '/api/auth/sso/exchange' && method === 'POST') {
    const ticket = String(body.ticket || '').trim();
    if (!ticket) return bad(res, '缺少登录票据');
    const t = db.prepare('SELECT * FROM sso_tickets WHERE ticket = ?').get(ticket);
    if (!t) return bad(res, '登录票据已失效，请重新登录。', 401);
    /* 一次性：兑换即删，URL 里的 ticket 泄漏也无二次利用价值 */
    try { db.prepare('DELETE FROM sso_tickets WHERE ticket = ?').run(ticket); } catch (e) {}
    if (Date.now() - (Date.parse(t.created_at) || 0) > 2 * 60000) {
      return bad(res, '登录票据已过期（超过 2 分钟），请重新登录。', 401);
    }
    const u = db.prepare('SELECT * FROM users WHERE username = ?').get(t.username);
    if (!u) return bad(res, '账号不存在', 401);
    if (u.status !== 'active') return bad(res, '该账号已停用，请联系超级管理员。', 403);
    if (!db.prepare('SELECT token FROM sessions WHERE token = ?').get(t.token)) {
      return bad(res, '登录状态已失效，请重新登录。', 401);
    }
    db.prepare('UPDATE users SET last_login = ? WHERE username = ?').run(nowIso(), u.username);
    const payload = bundleFor(u);
    payload.token = t.token;
    payload.sso = true;
    return ok(res, payload);
  }

  /* --- 首页照片：读取 / 上传 / 移除 ---
     首页本身没有账号体系，故不要求登录；但仅接受同源请求（校验 Origin），
     且只接受文件头合法的 jpg/png/webp。照片存 DATA_DIR/photo（挂载卷），
     重建镜像不丢；前端不做任何本机缓存，换图后所有设备刷新即生效。 */
  if (p === '/api/photo/current' && (method === 'GET' || method === 'HEAD')) {
    const cur = findStoredPhoto();
    if (!cur) return sendJson(res, { ok: false, error: '未设置照片' }, 404);
    return sendPhoto(req, res, cur);
  }

  if (p === '/api/photo' && method === 'POST') {
    const origin = String(req.headers.origin || '');
    if (origin) {
      let oh = '';
      try { oh = new URL(origin).host; } catch (e) { oh = ''; }
      if (oh !== String(req.headers.host || '')) return bad(res, '仅允许本站页面上传照片', 403);
    }
    const m = /^data:image\/(?:png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(body.data || ''));
    if (!m) return bad(res, '不是有效的图片数据（需为 jpg / png / webp）');
    const buf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
    if (buf.length < 1024) return bad(res, '图片数据过小，已忽略');
    if (buf.length > PHOTO_MAX) return bad(res, '图片超过 8MB，请压缩后再上传');
    const ext = sniffImage(buf);
    if (!ext) return bad(res, '文件内容不是有效的 jpg / png / webp 图片');
    try {
      PHOTO_EXTS.forEach(function (e) {
        if (e === ext) return;
        try { fs.unlinkSync(path.join(PHOTO_DIR, 'hero' + e)); } catch (err) {}
      });
      /* 先写临时文件再改名，避免读到写了一半的图 */
      const tmp = path.join(PHOTO_DIR, 'hero' + ext + '.tmp');
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, path.join(PHOTO_DIR, 'hero' + ext));
      cache.clear();
    } catch (e) {
      return bad(res, '保存失败：' + (e && e.message ? e.message : '磁盘写入错误'), 500);
    }
    return ok(res, { url: '/api/photo/current', size: buf.length, ext: ext, at: Date.now() });
  }

  if (p === '/api/photo' && method === 'DELETE') {
    const cur = findStoredPhoto();
    if (!cur) return ok(res, { removed: false });
    try { fs.unlinkSync(cur.file); } catch (e) { return bad(res, '删除失败：' + (e && e.message ? e.message : '磁盘错误'), 500); }
    cache.clear();
    return ok(res, { removed: true });
  }

  /* --- 附件读取（公开、按不可猜 id） --- */
  const ma = /^\/api\/attach\/([A-Za-z0-9]{8,40})$/.exec(p);
  if (ma && (method === 'GET' || method === 'HEAD')) {
    const row = db.prepare('SELECT id, name, mime, size, ext FROM attachments WHERE id = ?').get(ma[1]);
    if (!row) return sendJson(res, { ok: false, error: '附件已删除' }, 404);
    return serveAttachment(req, res, row);
  }

  /* --- Office 附件转 PDF 预览（同上，公开、按不可猜 id） --- */
  const mp = /^\/api\/preview\/([A-Za-z0-9]{8,40})$/.exec(p);
  if (mp && (method === 'GET' || method === 'HEAD')) {
    const row = db.prepare('SELECT id, name, mime, size, ext FROM attachments WHERE id = ?').get(mp[1]);
    if (!row) return sendJson(res, { ok: false, error: '附件已删除' }, 404);
    return servePreview(req, res, row);
  }

  /* --- 以下均需登录 --- */
  const me = currentUser(req);
  if (!me) return bad(res, '登录已失效，请重新登录。', 401);
  const isAdmin = me.role === 'admin';

  if (p === '/api/auth/me' && method === 'GET') return ok(res, bundleFor(me));

  if (p === '/api/auth/logout' && method === 'POST') {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(me.token);
    return ok(res, null);
  }

  /* ---------------- 备份与恢复（仅超级管理员） ----------------
     内容两档：config=全库快照（配置 + 台账，不含报告实体）；files=巡检报告实体；
     full=两者合并。备份完成可直接下发到已配置的 scp/sftp/tftp 目标，
     也可下载到本机；任何一包都可以反向还原（restore / restore-upload）。 */
  if (p.indexOf('/api/backup') === 0) {
    if (!isAdmin) return bad(res, '仅超级管理员可管理备份与恢复。', 403);

    if (p === '/api/backup/overview' && method === 'GET') {
      const sizes = backupSizes();
      return ok(res, {
        dir: BACKUP_DIR,
        busy: BK_BUSY, restoring: RESTORING, progress: BK_PROGRESS,
        tools: backupToolsAvailable(),
        sizes: sizes,
        targets: db.prepare('SELECT * FROM backup_targets ORDER BY created_at').all().map(mapTarget),
        tasks: db.prepare('SELECT * FROM backup_tasks ORDER BY created_at').all().map(mapTask),
        files: listLocalBackups(),
        runs: db.prepare('SELECT * FROM backup_runs ORDER BY id DESC LIMIT 30').all()
      });
    }

    if (p === '/api/backup/progress' && method === 'GET') {
      return ok(res, {
        busy: BK_BUSY, restoring: RESTORING, progress: BK_PROGRESS,
        files: listLocalBackups(),
        runs: db.prepare('SELECT * FROM backup_runs ORDER BY id DESC LIMIT 8').all()
      });
    }

    /* 立即备份：异步执行，前端轮询 progress 看结果（190MB 打包可达数十秒） */
    if (p === '/api/backup/run' && method === 'POST') {
      if (RESTORING) return bad(res, '系统正在恢复数据，请稍后再试。', 409);
      if (BK_BUSY) return bad(res, '已有备份任务在执行，请稍候。', 409);
      const scope = body.scope === 'full' ? 'full' : (body.scope === 'files' ? 'files' : 'config');
      const targetIds = Array.isArray(body.targetIds) ? body.targetIds.map(String) : [];
      if (scope === 'files' && !fs.existsSync(path.join(DATA_DIR, 'uploads'))) {
        return bad(res, '附件目录不存在，无法备份巡检报告。', 400);
      }
      runBackupOnce({ scope: scope, targetIds: targetIds, actor: me.name || me.username, kind: 'manual' })
        .then(function (r) { console.log('[backup] 手动备份 ' + (r.ok ? '成功 ' + r.file : '失败 ' + r.msg)); });
      return ok(res, { started: true, scope: scope });
    }

    /* 目标服务器：新增 / 修改。secret 为空表示「不修改已保存的密码或私钥」 */
    if (p === '/api/backup/targets' && method === 'POST') {
      const proto = String(body.proto || 'scp').toLowerCase();
      if (['scp', 'sftp', 'tftp'].indexOf(proto) < 0) return bad(res, '协议只支持 scp / sftp / tftp。');
      const host = String(body.host || '').trim();
      if (!host) return bad(res, '请填写主机地址。');
      const auth = body.auth === 'key' ? 'key' : 'password';
      const port = proto === 'tftp' ? (Number(body.port) || 69) : (Number(body.port) || 22);
      const name = String(body.name || '').trim() || host;
      const remoteDir = String(body.remoteDir || body.remote_dir || '').trim().replace(/\/+$/, '');
      const enabled = body.enabled === false ? 0 : 1;
      const secretPlain = typeof body.secret === 'string' ? body.secret : '';
      const id = String(body.id || '');
      if (id) {
        const row = db.prepare('SELECT * FROM backup_targets WHERE id = ?').get(id);
        if (!row) return bad(res, '目标服务器不存在。', 404);
        const secret = secretPlain ? BK.encSecret(bkKey(), secretPlain) : row.secret;
        db.prepare('UPDATE backup_targets SET name=?, proto=?, host=?, port=?, user=?, auth=?, secret=?, remote_dir=?, enabled=? WHERE id=?')
          .run(name, proto, host, port, String(body.user || '').trim(), auth, secret, remoteDir, enabled, id);
        return ok(res, mapTarget(db.prepare('SELECT * FROM backup_targets WHERE id = ?').get(id)));
      }
      const newId = 'bt' + crypto.randomBytes(5).toString('hex');
      db.prepare('INSERT INTO backup_targets (id, name, proto, host, port, user, auth, secret, remote_dir, enabled, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(newId, name, proto, host, port, String(body.user || '').trim(), auth,
          secretPlain ? BK.encSecret(bkKey(), secretPlain) : '', remoteDir, enabled, nowIso());
      return ok(res, { id: newId });
    }

    /* 连通性测试：用几百字节的探针文件试传，绝不把整包推出去 */
    if (p === '/api/backup/targets/test' && method === 'POST') {
      const row = db.prepare('SELECT * FROM backup_targets WHERE id = ?').get(String(body.id || ''));
      if (!row) return bad(res, '目标服务器不存在。', 404);
      const probe = path.join(BACKUP_DIR, '.probe-' + Date.now() + '.txt');
      try { fs.writeFileSync(probe, 'inspection backup connectivity test ' + new Date().toISOString() + '\n'); } catch (e) {}
      const r = await BK.pushToTarget({
        proto: row.proto, host: row.host, port: row.port, user: row.user,
        auth: row.auth, remote_dir: row.remote_dir
      }, probe, BK.decSecret(bkKey(), row.secret));
      try { fs.unlinkSync(probe); } catch (e) {}
      db.prepare('UPDATE backup_targets SET last_at = ?, last_ok = ?, last_msg = ? WHERE id = ?')
        .run(nowIso(), r.ok ? 1 : 0, String(r.msg || '').slice(0, 300), row.id);
      return r.ok ? ok(res, { msg: r.msg }) : bad(res, r.msg, 400);
    }

    let m = /^\/api\/backup\/targets\/([A-Za-z0-9]{4,40})$/.exec(p);
    if (m && method === 'DELETE') {
      db.prepare('DELETE FROM backup_targets WHERE id = ?').run(m[1]);
      return ok(res, null);
    }

    /* 定时任务：includeDb / includeFiles 自由组合，周期与保留份数逐条可配 */
    if (p === '/api/backup/tasks' && method === 'POST') {
      const includeDb = body.includeDb === false ? 0 : 1;
      const includeFiles = body.includeFiles ? 1 : 0;
      if (!includeDb && !includeFiles) return bad(res, '至少选择一种备份内容。');
      const freq = body.freq === 'weekly' ? 'weekly' : 'daily';
      const weekday = Math.max(0, Math.min(6, Number(body.weekday) || 0));
      const atTime = String(body.atTime || '02:30').trim();
      if (!/^\d{1,2}:\d{2}$/.test(atTime)) return bad(res, '备份时间格式应为 HH:MM。');
      const keep = Math.max(1, Math.min(365, Number(body.keep) || 7));
      const targetIds = Array.isArray(body.targetIds) ? body.targetIds.map(String).filter(Boolean) : [];
      const name = String(body.name || '').trim() || (includeFiles ? '含报告全量' : '配置与台账');
      const enabled = body.enabled === false ? 0 : 1;
      const id = String(body.id || '');
      if (id) {
        const row = db.prepare('SELECT * FROM backup_tasks WHERE id = ?').get(id);
        if (!row) return bad(res, '定时任务不存在。', 404);
        /* 时间/周期改动后重算下次执行点；仅改名称不重置 */
        const changed = row.freq !== freq || row.weekday !== weekday || row.at_time !== atTime || !!!row.enabled !== !!enabled;
        const nextAt = changed || !row.next_at
          ? BK.nextRunOf({ freq: freq, weekday: weekday, at_time: atTime }, new Date()).toISOString()
          : row.next_at;
        db.prepare('UPDATE backup_tasks SET name=?, include_db=?, include_files=?, freq=?, weekday=?, at_time=?, keep=?, target_ids=?, enabled=?, next_at=? WHERE id=?')
          .run(name, includeDb, includeFiles, freq, weekday, atTime, keep, targetIds.join(','), enabled, nextAt, id);
        return ok(res, mapTask(db.prepare('SELECT * FROM backup_tasks WHERE id = ?').get(id)));
      }
      const newId = 'bk' + crypto.randomBytes(5).toString('hex');
      const nextAt = BK.nextRunOf({ freq: freq, weekday: weekday, at_time: atTime }, new Date()).toISOString();
      db.prepare('INSERT INTO backup_tasks (id, name, include_db, include_files, freq, weekday, at_time, keep, target_ids, enabled, created_at, next_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(newId, name, includeDb, includeFiles, freq, weekday, atTime, keep, targetIds.join(','), enabled, nowIso(), nextAt);
      return ok(res, { id: newId, nextAt: nextAt });
    }

    m = /^\/api\/backup\/tasks\/([A-Za-z0-9]{4,40})$/.exec(p);
    if (m && method === 'DELETE') {
      db.prepare('DELETE FROM backup_tasks WHERE id = ?').run(m[1]);
      return ok(res, null);
    }

    /* 下载到本机 */
    if (p === '/api/backup/download' && method === 'GET') {
      const name = String(url.searchParams.get('name') || '');
      if (!/^inspection-\d{8}-\d{4}-(config|full|files)\.tar\.gz$/.test(name)) return bad(res, '文件名不合法。', 400);
      const fp = path.join(BACKUP_DIR, name);
      let st;
      try { st = fs.statSync(fp); } catch (e) { return bad(res, '备份文件不存在。', 404); }
      res.writeHead(200, {
        'content-type': 'application/gzip',
        'content-length': st.size,
        'content-disposition': 'attachment; filename="' + name + '"',
        'cache-control': 'no-store'
      });
      fs.createReadStream(fp).pipe(res);
      return;
    }

    /* 用服务器上已有的备份包还原 */
    if (p === '/api/backup/restore' && method === 'POST') {
      if (RESTORING) return bad(res, '已有恢复任务在执行，请稍后再试。', 409);
      const name = String(body.name || '');
      if (!/^inspection-\d{8}-\d{4}-(config|full|files)\.tar\.gz$/.test(name)) return bad(res, '文件名不合法。', 400);
      const fp = path.join(BACKUP_DIR, name);
      if (!fs.existsSync(fp)) return bad(res, '备份文件不存在。', 404);
      const r = await restoreFromFile(fp, me.name || me.username);
      if (!r.ok) return bad(res, r.msg, 400);
      return ok(res, { msg: '恢复完成，所有会话已失效，请重新登录。', manifest: r.manifest, hasDb: r.hasDb, hasFiles: r.hasFiles });
    }

    /* 删除本地备份包 */
    if (p === '/api/backup/file' && method === 'DELETE') {
      const name = String(url.searchParams.get('name') || '');
      if (!/^inspection-\d{8}-\d{4}-(config|full|files)\.tar\.gz$/.test(name)) return bad(res, '文件名不合法。', 400);
      try { fs.unlinkSync(path.join(BACKUP_DIR, name)); } catch (e) { return bad(res, '删除失败：' + (e && e.message), 500); }
      return ok(res, null);
    }

    return bad(res, '未知的备份接口：' + p, 404);
  }

  if (p === '/api/auth/password' && method === 'POST') {
    const oldPwd = String(body.oldPassword || '');
    const newPwd = String(body.newPassword || '');
    if (pwdProblem(newPwd)) return bad(res, pwdProblem(newPwd));
    /* 远程账号的口令由 RADIUS / TACACS+ / LDAP 掌管，本系统改不了 */
    if ((me.source || 'local') !== 'local') {
      return bad(res, '该账号使用「' + (AUTH_LABEL[me.source] || me.source) + '」认证，密码请到对应的认证系统修改。', 400);
    }
    const row = db.prepare('SELECT salt, hash FROM users WHERE username = ?').get(me.username);
    if (!row) return bad(res, '账号不存在', 404);
    if (hashPwd(oldPwd, row.salt) !== row.hash) return bad(res, '当前密码不正确');
    const salt = newSalt();
    db.prepare('UPDATE users SET salt = ?, hash = ?, must_change = 0 WHERE username = ?')
      .run(salt, hashPwd(newPwd, salt), me.username);
    /* 保留当前会话，踢掉其它设备上的会话 */
    db.prepare('DELETE FROM sessions WHERE username = ? AND token <> ?').run(me.username, me.token);
    return ok(res, null);
  }

  /* --- 巡检附件：上传 / 删除（需登录；读取见上方公开路由） --- */
  if (p === '/api/attach' && method === 'POST') {
    /* 附件归属「人」而不是某一份台账：有多台账权限的账号至少有一份可写台账，允许上传 */
    if (!canWriteUser(me) && !hasMultiLedger(me)) return bad(res, '当前账号为只读权限，不能上传附件。', 403);
    const name = safeFileName(body.name);
    const mime = String(body.mime || '').toLowerCase().split(';')[0].trim();
    const raw = String(body.data || '');
    const m = /^data:[^,]*,([A-Za-z0-9+/=\s]+)$/.exec(raw) || /^([A-Za-z0-9+/=\s]+)$/.exec(raw);
    if (!m) return bad(res, '附件数据格式不正确');
    const buf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
    if (!buf.length) return bad(res, '附件内容为空');
    if (buf.length > ATTACH_MAX) {
      return bad(res, '单个附件不能超过 ' + Math.round(ATTACH_MAX / 1024 / 1024) + 'MB');
    }
    /* 图片按文件头纠正类型与扩展名，防止把任意内容伪装成图片/PDF 内联执行 */
    const sniffed = sniffImage(buf);
    let finalMime, ext;
    if (sniffed) {
      finalMime = PHOTO_MIME[sniffed];
      ext = sniffed;
    } else {
      ext = attachExtOf(name, mime);
      if (!ext) return bad(res, '不支持的文件类型（支持图片、PDF、Office、文本、压缩包）');
      finalMime = ATTACH_MIME[ext].split(';')[0];
    }
    const id = randHex(12);
    try {
      fs.writeFileSync(path.join(UPLOAD_DIR, id + ext), buf);
      db.prepare('INSERT INTO attachments (id, name, mime, size, owner, created_at, ext) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, name, finalMime, buf.length, me.username, nowIso(), ext);
    } catch (e) {
      return bad(res, '附件保存失败：' + (e && e.message ? e.message : '磁盘错误'), 500);
    }
    return ok(res, {
      id: id, name: name, mime: finalMime,
      size: buf.length, url: '/api/attach/' + id
    });
  }

  const mAt = /^\/api\/attach\/([A-Za-z0-9]{8,40})$/.exec(p);
  if (mAt && method === 'DELETE') {
    if (!canWriteUser(me) && !hasMultiLedger(me)) return bad(res, '当前账号为只读权限，不能删除附件。', 403);
    const row = db.prepare('SELECT id, name, mime, owner, ext FROM attachments WHERE id = ?').get(mAt[1]);
    if (!row) return ok(res, { removed: false });
    if (!isAdmin && row.owner !== me.username) return bad(res, '无权删除该附件', 403);
    const fp = findAttachFile(row);
    if (fp) { try { fs.unlinkSync(fp); } catch (e) {} }
    dropPreview(row.id);
    db.prepare('DELETE FROM attachments WHERE id = ?').run(row.id);
    return ok(res, { removed: true });
  }

  /* --- 台账读写：scope = 用户名；超管可读写任何人 --- */
  if (p === '/api/ledger' && method === 'GET') return ok(res, bundleFor(me));

  if (p === '/api/ledger' && method === 'PUT') {
    /* mine=true 表示写「我的台账」：只属于本人，任何时候都可写（不受账号只读限制）；
       公共台账仍按账号权限判定，语义不变 */
    const wantMine = !!body.mine;
    if (!wantMine && !canWriteUser(me)) return bad(res, '当前账号为只读权限，不能修改台账。', 403);
    const scope = normName(body.scope) || (wantMine ? me.username : '');
    if (!scope) return bad(res, '缺少数据范围');
    if (!isAdmin && scope !== me.username) return bad(res, '无权写入该账号的台账', 403);
    if (wantMine && !hasMultiLedger(me)) return bad(res, '当前账号没有多台账权限', 403);
    if (isAdmin && !wantMine) {
      const exists = db.prepare('SELECT 1 AS x FROM users WHERE username = ?').get(scope);
      if (!exists) return bad(res, '目标账号不存在', 404);
    }
    const newData = sanitizeLedger(body.data);
    /* 借入方（share_from 指向他人 = 引用别人的数据）不得删除客户。
       台账是整份覆盖式保存，服务端看不到「删除动作」，只能比对客户 id：
       旧数据里有、新数据里没有 → 视为删除请求，整份拒绝（个人台账是自己的数据，不受限）。 */
    const borrowFrom = isAdmin ? '' : String(me.shareFrom || me.share_from || '');
    let oldSnap = null;
    if (borrowFrom && !wantMine) {
      oldSnap = readLedger(scope);
      const newIds = {};
      (newData.customers || []).forEach(function (c) { if (c && c.id) newIds[c.id] = 1; });
      const gone = ((oldSnap && oldSnap.customers) || []).filter(function (c) {
        return c && c.id && !newIds[c.id];
      });
      if (gone.length) {
        return bad(res, '当前台账由他人共享，不能删除客户（' + (gone[0].name || '未命名') + '）。', 403);
      }
    }
    /* 敏感字段隐藏的账号：已存在客户的 contact/phone 回填库内原值，
       防止前端把 **** 占位（或清空值）写回破坏数据；新建客户占位值不落库 */
    if (me.hideSensitive) {
      const oldD = oldSnap || readLedger(scope, wantMine);
      const om = {};
      ((oldD && oldD.customers) || []).forEach(function (c) { if (c && c.id) om[c.id] = c; });
      const stripMask = function (v) { return /^\*{2,}$/.test(String(v == null ? '' : v).trim()) ? '' : v; };
      newData.customers = (newData.customers || []).map(function (c) {
        if (!c) return c;
        if (c.id && om[c.id]) {
          return Object.assign({}, c, {
            contact: om[c.id].contact || '', phone: om[c.id].phone || ''
          });
        }
        return Object.assign({}, c, {
          contact: stripMask(c.contact), phone: stripMask(c.phone)
        });
      });
    }
    const chLogs = writeLedger(scope, newData, me.username, wantMine);
    /* 巡检记录增删改 → 给数据归属者推企业微信（个人台账是私人数据，不推送）。
       不 await：投递再慢也不能拖住 800ms 防抖的保存请求。 */
    if (!wantMine) notifyVisitChange(ledgerKeyOf(scope, false), me.username, chLogs, req);
    return ok(res, { scope: scope, mine: wantMine, updatedAt: nowIso() });
  }

  /* --- 数据变更日志：按数据归属（共享数据集共用一份历史）查询 --- */
  if (p === '/api/logs' && method === 'GET') {
    const req = normName(url.searchParams.get('username') || me.username);
    if (!db.prepare('SELECT 1 AS x FROM users WHERE username = ?').get(req)) return bad(res, '用户不存在', 404);
    if (!isAdmin && req !== me.username) return bad(res, '无权查看该账号的数据日志', 403);
    const wantMine = url.searchParams.get('mine') === '1';
    if (wantMine && !isAdmin && !hasMultiLedger(me)) return bad(res, '当前账号没有多台账权限', 403);
    const owner = ledgerKeyOf(req, wantMine);
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '200', 10) || 200, 500);
    const rows = db.prepare('SELECT actor, kind, action, target, detail, at FROM ledger_logs WHERE username = ? ORDER BY id DESC LIMIT ?')
      .all(owner, limit);
    return ok(res, { owner: owner, logs: rows });
  }

  /* --- 认证服务器管理（仅超管）：远程用户的账号校验由此类服务器完成 --- */
  if (p === '/api/auth-servers' && method === 'GET') {
    if (!isAdmin) return bad(res, '仅超级管理员可查看认证服务器', 403);
    return ok(res, { servers: listServers() });
  }

  if (p === '/api/auth-servers' && method === 'POST') {
    if (!isAdmin) return bad(res, '仅超级管理员可新增认证服务器', 403);
    const v = ensureServerInput(body, null);
    if (v.err) return bad(res, v.err);
    const id = 'srv' + randHex(5);
    db.prepare(
      'INSERT INTO auth_servers (id, name, type, host, port, enabled, cfg, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(id, v.row.name, v.row.type, v.row.host, v.row.port, v.row.enabled, v.row.cfg, nowIso(), nowIso());
    return ok(res, { server: serverView(db.prepare('SELECT * FROM auth_servers WHERE id = ?').get(id), 0) });
  }

  /* 测试连接：既支持「已保存的服务器 id」，也支持用弹窗里尚未保存的配置直接试 */
  if (p === '/api/auth-servers/test' && method === 'POST') {
    if (!isAdmin) return bad(res, '仅超级管理员可测试认证服务器', 403);
    const sid = String(body.id || '').trim();
    const base = sid ? db.prepare('SELECT * FROM auth_servers WHERE id = ?').get(sid) : null;
    if (sid && !base) return bad(res, '认证服务器不存在', 404);
    const v = ensureServerInput(body, base);
    if (v.err) return bad(res, v.err);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!username || !password) return bad(res, '请填写用于测试的账号与密码');
    const r = await remoteAuth({
      type: v.row.type, host: v.row.host, port: v.row.port, cfg: v.row.cfg
    }, username, password);
    console.log('[auth-test] ' + v.row.type + '://' + v.row.host + ':' + v.row.port +
      ' user=' + username + ' → ' + (r.ok ? 'OK' : 'FAIL ' + r.code));
    return ok(res, { ok: !!r.ok, code: r.code, message: r.message });
  }

  /* 免认证源自检：拉配置文档 / Metadata / 登录页，验证参数能不能用。
     只做连通性与自洽性检查，不发起真实登录（真实登录要浏览器参与）。 */
  if (p === '/api/auth-servers/probe' && method === 'POST') {
    if (!isAdmin) return bad(res, '仅超级管理员可自检免认证源', 403);
    const psid = String(body.id || '').trim();
    const pbase = psid ? db.prepare('SELECT * FROM auth_servers WHERE id = ?').get(psid) : null;
    if (psid && !pbase) return bad(res, '认证服务器不存在', 404);
    const pv = ensureServerInput(body, pbase);
    if (pv.err) return bad(res, pv.err);
    if (!isSsoType(pv.row.type)) return bad(res, '该类型是口令校验型，请用「测试」校验账号口令');
    const pr = await probeSso(pv.row.type, parseCfg(pv.row.cfg));
    console.log('[sso-probe] ' + pv.row.type + ' ' + pv.row.host + ' → ' + (pr.ok ? 'OK' : 'FAIL'));
    return ok(res, pr);
  }

  const msv = /^\/api\/auth-servers\/([A-Za-z0-9_-]{4,40})$/.exec(p);
  if (msv) {
    if (!isAdmin) return bad(res, '仅超级管理员可修改认证服务器', 403);
    const srow = db.prepare('SELECT * FROM auth_servers WHERE id = ?').get(msv[1]);
    if (!srow) return bad(res, '认证服务器不存在', 404);

    if (method === 'PATCH') {
      const v = ensureServerInput(body, srow);
      if (v.err) return bad(res, v.err);
      db.prepare('UPDATE auth_servers SET name = ?, type = ?, host = ?, port = ?, enabled = ?, cfg = ?, updated_at = ? WHERE id = ?')
        .run(v.row.name, v.row.type, v.row.host, v.row.port, v.row.enabled, v.row.cfg, nowIso(), srow.id);
      /* 类型变了要同步改绑该服务器的账号来源标记，否则登录会走错分支 */
      if (v.row.type !== srow.type) {
        db.prepare('UPDATE users SET source = ? WHERE server_id = ?').run(v.row.type, srow.id);
      }
      return ok(res, { server: serverView(db.prepare('SELECT * FROM auth_servers WHERE id = ?').get(srow.id), 0) });
    }

    if (method === 'DELETE') {
      /* 按绑定表计数：主源与附加源都要拦，否则删掉后附加绑定会变成悬空记录。
         已删除的账号（status=deleted）不再拦截——它不能登录，绑定额随源一起清掉。 */
      const n = db.prepare("SELECT COUNT(*) AS n FROM user_auth_sources s JOIN users u ON u.username = s.username WHERE s.server_id = ? AND u.status <> 'deleted'").get(srow.id).n;
      if (n > 0) return bad(res, '仍有 ' + n + ' 个账号使用该认证服务器，请先改绑或删除这些账号');
      db.prepare('DELETE FROM user_auth_sources WHERE server_id = ?').run(srow.id);
      db.prepare('DELETE FROM auth_servers WHERE id = ?').run(srow.id);
      return ok(res, null);
    }
    return bad(res, '不支持的请求方法', 405);
  }

  /* ---------------- 运营中心（项目技术信息，仅超管） ---------------- */
  if (p === '/api/op/config' && method === 'GET') {
    if (!isAdmin) return bad(res, '仅超级管理员可使用该功能', 403);
    const c = readOpConfig();
    const O = await loadOp();
    const info = O.opTokenInfo(c.token);
    return ok(res, {
      configured: !!c.token, username: info.username,
      expAt: info.exp ? new Date(info.exp * 1000).toISOString() : '', leftSec: info.leftSec,
      updatedAt: c.updatedAt, intervalHours: c.intervalHours, auto: c.auto, owner: c.owner,
      lastSyncAt: c.lastSyncAt, lastResult: c.lastResult, progress: c.progress
    });
  }
  if (p === '/api/op/config' && method === 'PUT') {
    if (!isAdmin) return bad(res, '仅超级管理员可使用该功能', 403);
    const c = readOpConfig();
    if (body.token !== undefined) {
      const token = String(body.token || '').trim();
      const O = await loadOp();
      const info = O.opTokenInfo(token);
      if (token && !info.ok) return bad(res, '令牌格式不正确：应粘贴运营中心登录后 localStorage 里的 AccessToken（JWT）');
      c.token = token; c.updatedAt = nowIso();
    }
    if (body.intervalHours !== undefined) c.intervalHours = Math.max(1, Math.min(720, parseInt(body.intervalHours, 10) || c.intervalHours));
    if (body.auto !== undefined) c.auto = !!body.auto;
    if (body.owner !== undefined) c.owner = String(body.owner || '').trim();
    saveOpConfig(c);
    return ok(res, { configured: !!c.token, intervalHours: c.intervalHours, auto: c.auto, owner: c.owner });
  }
  if (p === '/api/op/test' && method === 'POST') {
    if (!isAdmin) return bad(res, '仅超级管理员可使用该功能', 403);
    const c = readOpConfig();
    const token = body.token !== undefined ? String(body.token || '').trim() : c.token;
    if (!token) return bad(res, '请先粘贴运营中心访问令牌');
    const O = await loadOp();
    const r = await O.opListAccount({ token: token }, String(body.keyword || '中国银行'), { fetch: fetch });
    if (!r.ok) return ok(res, { ok: false, code: r.code, message: r.message });
    return ok(res, {
      ok: true, total: r.total,
      sample: (r.list || []).slice(0, 3).map(function (x) { return x.accountName; }),
      message: '连通正常：检索到 ' + r.total + ' 个客户'
    });
  }
  if (p === '/api/op/run' && method === 'POST') {
    if (!isAdmin) return bad(res, '仅超级管理员可使用该功能', 403);
    const c = readOpConfig();
    const owner = String(body.owner || c.owner || '').trim();
    if (!owner) return bad(res, '请先选择基准用户');
    const r = await runOpBatch(owner, !!body.reset);
    return ok(res, r);
  }
  if (p === '/api/op/status' && method === 'GET') {
    if (!isAdmin) return bad(res, '仅超级管理员可使用该功能', 403);
    const c = readOpConfig();
    const owner = String(url.searchParams.get('owner') || c.owner || '').trim();
    const row = owner ? db.prepare('SELECT * FROM op_sync WHERE owner = ?').get(owner) : null;
    let data = null;
    if (row) { try { data = JSON.parse(row.data || '{}'); } catch (e) { data = null; } }
    return ok(res, {
      owner: owner, updatedAt: row ? row.updated_at : '', error: row ? row.error : '',
      lastSyncAt: c.lastSyncAt, lastResult: c.lastResult, progress: c.progress,
      auto: c.auto, intervalHours: c.intervalHours,
      customers: data ? (data.customers || []).length : 0,
      failed: data ? (data.failed || []) : []
    });
  }
  if (p === '/api/op/rows' && method === 'GET') {
    if (!isAdmin) return bad(res, '仅超级管理员可使用该功能', 403);
    const c = readOpConfig();
    const owner = String(url.searchParams.get('owner') || c.owner || '').trim();
    if (!owner) return bad(res, '请先选择基准用户');
    const row = db.prepare('SELECT * FROM op_sync WHERE owner = ?').get(owner);
    if (!row) return ok(res, { owner: owner, updatedAt: '', customers: [], failed: [], total: 0 });
    let data = {};
    try { data = JSON.parse(row.data || '{}') || {}; } catch (e) {}
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const field = String(url.searchParams.get('field') || '').trim();
    /* 客户级字段（项目名 / 维护人A / 维护人B）与设备行字段分开取值 */
    const ALL = ['name', 'maintainerA', 'maintainerB', 'env', 'product', 'version', 'os', 'module', 'ha', 'note'];
    const custVal = function (cus, k) {
      if (k === 'name') return cus.name;
      if (k === 'maintainerA') return cus.mainA;
      if (k === 'maintainerB') return cus.mainB;
      if (k === 'accountName') return cus.accountName;
      return '';
    };
    const rowVal = function (r, k) { return r[k]; };
    const hitRow = function (r, cus) {
      if (!q) return true;
      const pick = function (k) {
        const cv = custVal(cus, k);
        return cv !== '' && cv != null ? cv : rowVal(r, k);
      };
      if (!field || field === 'all') {
        return ALL.some(function (k) { return String(pick(k) || '').toLowerCase().indexOf(q) >= 0; });
      }
      return String(pick(field) || '').toLowerCase().indexOf(q) >= 0;
    };
    const customers = (data.customers || []).map(function (cus) {
      const rows = (cus.rows || []).filter(function (r) { return hitRow(r, cus); });
      if (!rows.length) return null;
      return { name: cus.name, accountName: cus.accountName, mainA: cus.mainA, mainB: cus.mainB,
        rows: rows, total: rows.reduce(function (s, r) { return s + (Number(r.count) || 0); }, 0) };
    }).filter(Boolean);
    return ok(res, {
      owner: owner, updatedAt: row.updated_at,
      customers: customers, failed: data.failed || [],
      total: customers.reduce(function (s, x) { return s + (x.rows || []).length; }, 0)
    });
  }

  /* --- 用户管理（仅超管） --- */
  /* ---------------- AI 分析报告（2026-12-25） ----------------
     aiAllowed：超管恒可用；普通用户需在用户管理里被分配（users.ai_enabled=1）。 */
  const aiAllowed = isAdmin || !!me.aiEnabled;
  if (p === '/api/ai/status' && method === 'GET') {
    const c = readAiConfig();
    const def = db.prepare('SELECT id, name FROM ai_prompts WHERE is_default = 1').get() || null;
    return ok(res, {
      enabled: aiAllowed, admin: isAdmin, configured: aiConfigured(c), model: c.model || '',
      defaultPrompt: def ? { id: def.id, name: def.name } : null,
      promptCount: db.prepare('SELECT COUNT(*) AS n FROM ai_prompts').get().n
    });
  }
  if (p === '/api/ai/config' && method === 'GET') {
    if (!isAdmin) return bad(res, '仅超级管理员可查看 AI 接口配置', 403);
    return ok(res, aiConfigView(readAiConfig()));
  }
  if (p === '/api/ai/config' && method === 'PUT') {
    if (!isAdmin) return bad(res, '仅超级管理员可修改 AI 接口配置', 403);
    const c = readAiConfig();
    if (body.baseUrl !== undefined) {
      const u = String(body.baseUrl || '').trim().replace(/\/+$/, '');
      if (u && !/^https?:\/\/[^\s/]+/i.test(u)) return bad(res, '接口地址需以 http:// 或 https:// 开头');
      if (u.length > 300) return bad(res, '接口地址过长');
      c.baseUrl = u;
    }
    /* apiKey 只落库不回传：传了非空值即更新；留空表示不修改；clearKey=true 才清空 */
    if (body.apiKey !== undefined) {
      const k = String(body.apiKey || '').trim();
      if (k) c.apiKey = k.slice(0, 300);
      else if (body.clearKey) c.apiKey = '';
    }
    if (body.model !== undefined) c.model = String(body.model || '').trim().slice(0, 100);
    if (body.provider !== undefined) {
      const pid = String(body.provider || '').trim().slice(0, 40);
      if (pid && !aiProviderDef(pid)) return bad(res, '未知的模型服务商');
      c.provider = pid;
    }
    if (body.temperature !== undefined) c.temperature = aiNum(body.temperature, c.temperature, 0, 2);
    if (body.maxTokens !== undefined) c.maxTokens = Math.round(aiNum(body.maxTokens, c.maxTokens, 256, 8192));
    if (body.timeoutSec !== undefined) c.timeoutSec = Math.round(aiNum(body.timeoutSec, c.timeoutSec, 10, 300));
    if (c.baseUrl && !c.model) return bad(res, '请填写模型名称');
    saveAiConfig(c);
    console.log('[ai] ' + me.username + ' 更新了 AI 接口配置（' + (c.model || '未填模型') + '）');
    return ok(res, aiConfigView(c));
  }
  /* 按各平台开放接口拉取可用模型列表并缓存到 ai_config.models（仅超管） */
  if (p === '/api/ai/models/sync' && method === 'POST') {
    if (!isAdmin) return bad(res, '仅超级管理员可更新模型列表', 403);
    const c = readAiConfig();
    const pid = String(body.provider || c.provider || 'custom').trim();
    const def = aiProviderDef(pid) || aiProviderDef('custom');
    const baseUrl = String(body.baseUrl !== undefined ? (body.baseUrl || '') : (def.baseUrl || c.baseUrl || '')).trim().replace(/\/+$/, '');
    if (baseUrl && !/^https?:\/\/[^\s/]+/i.test(baseUrl)) return bad(res, '接口地址需以 http:// 或 https:// 开头');
    if (!baseUrl) return bad(res, '请先填写接口地址 Base URL');
    const key = String(body.apiKey || '').trim() || c.apiKey;
    const listUrl = def.listUrl
      ? def.listUrl.replace('{key}', encodeURIComponent(key || ''))
      : (baseUrl.replace(/\/chat\/completions$/i, '') + '/models');
    const headers = { accept: 'application/json' };
    if (def.listAuth === 'x-api-key') { if (key) headers['x-api-key'] = key; }
    else if (def.listAuth !== 'query' && key) headers.authorization = 'Bearer ' + key;
    if (def.listHeaders) Object.assign(headers, def.listHeaders);
    const ctrl = new AbortController();
    const timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 20000);
    try {
      const r = await fetch(listUrl, { method: 'GET', headers: headers, signal: ctrl.signal });
      const txt = await r.text();
      let j = null;
      try { j = JSON.parse(txt); } catch (e) {}
      if (!r.ok) {
        const rawMsg = (j && j.error && (j.error.message || j.error)) || ('HTTP ' + r.status);
        const msg = typeof rawMsg === 'string' ? rawMsg : JSON.stringify(rawMsg);
        return bad(res, '拉取模型列表失败（' + r.status + '）：' + msg.slice(0, 200), 502);
      }
      let raw = [];
      if (def.listParse === 'gemini') {
        raw = ((j && j.models) || []).filter(function (m) {
          const ms = m && m.supportedGenerationMethods;
          return !ms || !ms.length || ms.indexOf('generateContent') >= 0;
        }).map(function (m) { return m && m.name; });
      } else {
        raw = (j && (j.data || j.models)) || [];
        if (!Array.isArray(raw)) raw = [];
        raw = raw.map(function (m) { return typeof m === 'string' ? m : (m && (m.id || m.name || m.model)); });
      }
      const list = aiModelFilter(raw).filter(function (x) { return !AI_NON_CHAT_RE.test(x); }).slice(0, 300);
      if (!list.length) return bad(res, '平台返回的模型列表为空（该平台可能不提供 /models，请手动填写模型名称）', 502);
      const cache = aiModelsCache(c);
      cache[pid] = { list: list, at: nowIso() };
      c.models = cache;
      if (!c.provider && aiProviderDef(pid)) c.provider = pid;
      saveAiConfig(c);
      console.log('[ai] ' + me.username + ' 更新了「' + def.name + '」模型列表（' + list.length + ' 个）');
      const view = aiProviderView(def, cache);
      return ok(res, { provider: pid, models: view.models, fetched: list.length, fetchedAt: cache[pid].at, note: def.note || '' });
    } catch (e) {
      const aborted = e && (e.name === 'AbortError' || e.code === 'ABORT_ERR');
      return bad(res, aborted ? '拉取模型列表超时（20 秒）' : ('拉取模型列表失败：' + (e && e.message ? e.message : '网络异常')), 502);
    } finally { clearTimeout(timer); }
  }
  if (p === '/api/ai/test' && method === 'POST') {
    if (!isAdmin) return bad(res, '仅超级管理员可测试 AI 接口', 403);
    const c = readAiConfig();
    const cfg = {
      baseUrl: (body.baseUrl !== undefined && String(body.baseUrl).trim()) ? String(body.baseUrl).trim() : c.baseUrl,
      apiKey: (body.apiKey !== undefined && String(body.apiKey).trim()) ? String(body.apiKey).trim() : c.apiKey,
      model: (body.model !== undefined && String(body.model).trim()) ? String(body.model).trim() : c.model,
      provider: c.provider || '',
      temperature: 0, maxTokens: 64, timeoutSec: 30
    };
    if (!cfg.baseUrl || !cfg.model) return bad(res, '请先填写接口地址与模型名称');
    const r = await aiChat(cfg, [{ role: 'user', content: '请只回复四个字：连接正常' }]);
    if (!r.ok) return bad(res, '连接失败：' + r.error, 502);
    return ok(res, { reply: String(r.content || '').slice(0, 80), latencyMs: r.ms });
  }
  if (p === '/api/ai/prompts' && method === 'GET') {
    if (!aiAllowed) return bad(res, '没有使用 AI 分析的权限', 403);
    const rows = db.prepare('SELECT * FROM ai_prompts ORDER BY is_default DESC, updated_at DESC').all();
    return ok(res, { items: rows.map(aiPromptView) });
  }
  if (p === '/api/ai/prompts' && method === 'POST') {
    if (!isAdmin) return bad(res, '仅超级管理员可维护提示词版本', 403);
    const name = String(body.name || '').trim().slice(0, 60);
    const content = String(body.content || '').trim();
    if (!name) return bad(res, '请填写版本名称');
    if (content.length < 10) return bad(res, '提示词内容过短（至少 10 个字）');
    if (content.length > 20000) return bad(res, '提示词内容过长（最多 20000 字）');
    const at = nowIso();
    const id = 'p' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
    const wantDefault = !!body.isDefault || db.prepare('SELECT COUNT(*) AS n FROM ai_prompts').get().n === 0;
    if (wantDefault) db.prepare('UPDATE ai_prompts SET is_default = 0').run();
    db.prepare('INSERT INTO ai_prompts (id, name, content, is_default, created_at, updated_at, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, name, content, wantDefault ? 1 : 0, at, at, me.username, me.username);
    return ok(res, { id: id, isDefault: wantDefault });
  }
  const mpr = /^\/api\/ai\/prompts\/([A-Za-z0-9_-]{3,40})$/.exec(p);
  if (mpr) {
    if (!isAdmin) return bad(res, '仅超级管理员可维护提示词版本', 403);
    const row = db.prepare('SELECT * FROM ai_prompts WHERE id = ?').get(mpr[1]);
    if (!row) return bad(res, '提示词版本不存在', 404);
    if (method === 'PUT') {
      const name = body.name === undefined ? row.name : String(body.name || '').trim().slice(0, 60);
      const content = body.content === undefined ? row.content : String(body.content || '').trim();
      if (!name) return bad(res, '请填写版本名称');
      if (content.length < 10) return bad(res, '提示词内容过短（至少 10 个字）');
      if (content.length > 20000) return bad(res, '提示词内容过长（最多 20000 字）');
      let isDef = row.is_default ? 1 : 0;
      if (body.isDefault === true) { db.prepare('UPDATE ai_prompts SET is_default = 0').run(); isDef = 1; }
      else if (body.isDefault === false) isDef = 0;
      db.prepare('UPDATE ai_prompts SET name = ?, content = ?, is_default = ?, updated_at = ?, updated_by = ? WHERE id = ?')
        .run(name, content, isDef, nowIso(), me.username, row.id);
      return ok(res, { id: row.id, isDefault: !!isDef });
    }
    if (method === 'DELETE') {
      if (row.is_default) return bad(res, '默认版本不能删除，请先把其他版本设为默认');
      db.prepare('DELETE FROM ai_prompts WHERE id = ?').run(row.id);
      return ok(res, { deleted: true });
    }
    return bad(res, '方法不支持', 405);
  }
  const mpd = /^\/api\/ai\/prompts\/([A-Za-z0-9_-]{3,40})\/default$/.exec(p);
  if (mpd) {
    if (!isAdmin) return bad(res, '仅超级管理员可设置默认提示词', 403);
    if (method !== 'POST') return bad(res, '方法不支持', 405);
    const row = db.prepare('SELECT id FROM ai_prompts WHERE id = ?').get(mpd[1]);
    if (!row) return bad(res, '提示词版本不存在', 404);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE ai_prompts SET is_default = 0').run();
      db.prepare('UPDATE ai_prompts SET is_default = 1, updated_at = ?, updated_by = ? WHERE id = ?').run(nowIso(), me.username, row.id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return ok(res, { id: row.id, isDefault: true });
  }
  if (p === '/api/ai/analyze' && method === 'POST') {
    if (!aiAllowed) return bad(res, '没有使用 AI 分析的权限', 403);
    const cfg = readAiConfig();
    if (!aiConfigured(cfg)) return bad(res, 'AI 接口尚未配置，请联系超级管理员');
    const customerId = String(body.customerId || '');
    /* 登记 id 在汇总/多台账视图下同样带「台账键::」前缀，解析时去掉 */
    const visitIds = (Array.isArray(body.visitIds) ? body.visitIds : []).map(function (x) {
      const s = String(x || '');
      const j = s.lastIndexOf('::');
      return j > 0 ? s.slice(j + 2) : s;
    }).filter(Boolean);
    if (!customerId) return bad(res, '请选择项目');
    if (!visitIds.length) return bad(res, '请至少选择一条登记记录');
    const tgt = aiResolveTarget(me, isAdmin, body.scope, customerId, body.mine);
    if (!tgt) return bad(res, '无权分析该台账的项目', 403);
    const led = readLedger(tgt.owner, tgt.mine) || { regions: [], customers: [], visits: [] };
    const rawCid = tgt.rawId;
    const cust = (led.customers || []).filter(function (c) { return c && c.id === rawCid; })[0];
    if (!cust) return bad(res, '项目不存在（台账可能已更新，请刷新页面）', 404);
    const visits = (led.visits || []).filter(function (v) {
      return v && v.customerId === rawCid && visitIds.indexOf(v.id) >= 0;
    }).sort(function (a, b) { return String(b.date || '').localeCompare(String(a.date || '')); });
    if (!visits.length) return bad(res, '所选登记记录不存在（可能已被删除）', 404);
    let promptText = '', promptId = '', promptName = '';
    if (body.promptText !== undefined && String(body.promptText || '').trim()) {
      promptText = String(body.promptText).trim();
      if (promptText.length > 20000) return bad(res, '自定义提示词过长（最多 20000 字）');
      promptName = '自定义提示词';
    } else {
      const pid = String(body.promptId || '');
      let row = pid ? db.prepare('SELECT * FROM ai_prompts WHERE id = ?').get(pid) : null;
      if (!row) row = db.prepare('SELECT * FROM ai_prompts WHERE is_default = 1').get();
      if (!row) return bad(res, '尚未配置默认提示词，请先在「AI 分析配置」中设置');
      promptId = row.id; promptName = row.name; promptText = row.content;
    }
    const region = (led.regions || []).filter(function (r) { return r && r.id === cust.regionId; })[0];
    const crmRow = db.prepare('SELECT status, data FROM crm_matches WHERE customer_name = ?').get(cust.name) || null;
    const today = new Date().toISOString().slice(0, 10);
    const materials = aiBuildMaterials(cust, region ? region.name : '', visits, crmRow, cust.units);
    const sys = promptText
      .replace(/\{\{\s*customer_name\s*\}\}/g, cust.name || '')
      .replace(/\{\{\s*region\s*\}\}/g, (region && region.name) || '资料未提供')
      .replace(/\{\{\s*date\s*\}\}/g, today);
    const messages = [{ role: 'system', content: sys }];
    if (/\{\{\s*materials\s*\}\}/.test(sys)) {
      messages[0].content = sys.replace(/\{\{\s*materials\s*\}\}/g, materials);
    } else {
      messages.push({ role: 'user', content: materials + '\n\n【任务】请依据以上资料，撰写《' + cust.name + ' 巡检分析报告》。' });
    }
    const r = await aiChat(cfg, messages);
    if (!r.ok) return bad(res, 'AI 分析失败：' + r.error, 502);
    const id = 'r' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    const at = nowIso();
    const vids = visits.map(function (v) { return v.id; });
    db.prepare('INSERT INTO ai_reports (id, username, customer_id, customer_name, visit_ids, visit_count, prompt_id, prompt_name, prompt_text, model, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, me.username, tgt.canonical, cust.name, JSON.stringify(vids), visits.length, promptId, promptName, promptText, cfg.model, r.content, at);
    console.log('[ai] ' + me.username + ' 生成分析报告：' + cust.name + '（' + visits.length + ' 条登记，' + cfg.model + '，' + r.ms + 'ms）');
    return ok(res, {
      report: {
        id: id, customerId: tgt.canonical, customerName: cust.name, visitIds: vids, visitCount: visits.length,
        promptId: promptId, promptName: promptName, promptText: promptText, model: cfg.model,
        content: r.content, createdAt: at, username: me.username
      }
    });
  }
  if (p === '/api/ai/reports' && method === 'GET') {
    if (!aiAllowed) return bad(res, '没有使用 AI 分析的权限', 403);
    const cidIn = String(url.searchParams.get('customerId') || '');
    const qTgt = cidIn ? aiResolveTarget(me, isAdmin, url.searchParams.get('scope'), cidIn, false) : null;
    const cid = qTgt ? qTgt.canonical : cidIn;
    const rows = cid
      ? db.prepare('SELECT id, customer_id, customer_name, visit_count, prompt_name, model, created_at FROM ai_reports WHERE username = ? AND customer_id = ? ORDER BY created_at DESC LIMIT 50').all(me.username, cid)
      : db.prepare('SELECT id, customer_id, customer_name, visit_count, prompt_name, model, created_at FROM ai_reports WHERE username = ? ORDER BY created_at DESC LIMIT 50').all(me.username);
    return ok(res, {
      items: rows.map(function (x) {
        return {
          id: x.id, customerId: x.customer_id, customerName: x.customer_name, visitCount: x.visit_count,
          promptName: x.prompt_name, model: x.model, createdAt: x.created_at
        };
      })
    });
  }
  const mrp = /^\/api\/ai\/reports\/([A-Za-z0-9_-]{4,40})$/.exec(p);
  if (mrp) {
    if (!aiAllowed) return bad(res, '没有使用 AI 分析的权限', 403);
    const row = db.prepare('SELECT * FROM ai_reports WHERE id = ? AND username = ?').get(mrp[1], me.username);
    if (!row) return bad(res, '报告不存在或无权查看', 404);
    if (method === 'DELETE') {
      db.prepare('DELETE FROM ai_reports WHERE id = ? AND username = ?').run(row.id, me.username);
      return ok(res, { deleted: true });
    }
    if (method !== 'GET') return bad(res, '方法不支持', 405);
    let vids = [];
    try { vids = JSON.parse(row.visit_ids || '[]') || []; } catch (e) {}
    return ok(res, {
      report: {
        id: row.id, customerId: row.customer_id, customerName: row.customer_name, visitIds: vids,
        visitCount: row.visit_count, promptId: row.prompt_id, promptName: row.prompt_name,
        promptText: row.prompt_text, model: row.model, content: row.content,
        createdAt: row.created_at, username: row.username
      }
    });
  }

  /* ---------------- CRM 台账关联（询盘云/销售易） ---------------- */
  if (p === '/api/crm/config' && method === 'GET') {
    if (!isAdmin) return bad(res, '仅超级管理员可查看 CRM 配置', 403);
    const c = readCrmConfig();
    return ok(res, {
      configured: !!(c.loginName && c.password), loginName: c.loginName,
      intervalHours: c.intervalHours, lastSyncAt: c.lastSyncAt,
      lastResult: c.lastResult, running: crmSyncing
    });
  }
  if (p === '/api/crm/config' && method === 'PUT') {
    if (!isAdmin) return bad(res, '仅超级管理员可修改 CRM 配置', 403);
    const c = readCrmConfig();
    if (body.loginName !== undefined && !String(body.loginName || '').trim()) return bad(res, 'CRM 登录账号不能为空');
    if (body.password !== undefined && !String(body.password || '')) return bad(res, 'CRM 登录密码不能为空');
    const loginName = body.loginName !== undefined ? String(body.loginName).trim() : c.loginName;
    /* 密码不回显：前端只传新值时更新，传空串表示保留 */
    const password = body.password !== undefined ? String(body.password) : c.password;
    const intervalHours = Math.max(1, Math.min(168, parseInt(body.intervalHours, 10) || c.intervalHours));
    c.loginName = loginName; c.password = password; c.intervalHours = intervalHours;
    if (body.resetSession) c.session = null;
    saveCrmConfig(c);
    return ok(res, { configured: !!(c.loginName && c.password) });
  }
  if (p === '/api/crm/test' && method === 'POST') {
    if (!isAdmin) return bad(res, '仅超级管理员可测试 CRM 连通性', 403);
    const c = readCrmConfig();
    const loginName = body.loginName !== undefined ? String(body.loginName || '').trim() : c.loginName;
    const password = body.password !== undefined ? String(body.password || '') : c.password;
    if (!loginName || !password) return bad(res, '请先填写 CRM 账号与密码');
    let P;
    try { P = await loadCrm(); } catch (e) { return bad(res, 'CRM 模块 crm-client.mjs 未加载：' + (e && e.message), 500); }
    const lr = await P.xsyLogin({ loginName: loginName, password: password }, {
      fetchImpl: fetch, log: function (m) { console.log('[crm:test] ' + m); }
    });
    if (!lr.ok) return ok(res, { ok: false, stage: 'login', code: lr.code, message: lr.message });
    const fr = await P.fetchAllOpportunities(lr.session, {
      fetchImpl: fetch, maxPages: 1, pageSize: 200, log: function (m) { console.log('[crm:test] ' + m); }
    });
    if (!fr.ok) return ok(res, { ok: false, stage: 'fetch', code: fr.code, message: fr.message });
    return ok(res, { ok: true, oppCount: fr.records.length, message: '连通正常：登录成功，拉取到 ' + fr.records.length + ' 条商机' });
  }
  if (p === '/api/crm/sync' && method === 'POST') {
    if (!isAdmin) return bad(res, '仅超级管理员可触发 CRM 检索', 403);
    if (!crmConfigured()) return bad(res, '请先保存 CRM 账号配置');
    if (crmSyncing) return ok(res, { started: false, message: '上一轮检索仍在进行中' });
    doCrmSync('manual').catch(function (e) { console.error('[crm] 手动同步异常：' + (e && e.message)); });
    return ok(res, { started: true });
  }
  if (p === '/api/crm/status' && method === 'GET') {
    if (!isAdmin) return bad(res, '仅超级管理员可查看 CRM 匹配状态', 403);
    const c = readCrmConfig();
    const map = {};
    db.prepare('SELECT * FROM crm_matches').all().forEach(function (r) { map[r.customer_name] = r; });
    return ok(res, {
      lastSyncAt: c.lastSyncAt, lastResult: c.lastResult, running: crmSyncing,
      progress: crmProgress,
      items: collectCustomerNames().sort().map(function (n) {
        const r = map[n];
        let data = {};
        try { data = JSON.parse((r && r.data) || '{}') || {}; } catch (e) {}
        return {
          name: n, status: r ? r.status : 'pending', level: r ? r.level : 0,
          multi: r ? !!r.multi : false, updatedAt: r ? r.updated_at : '',
          hitCount: (data.projects || []).length || (data.maintenance && data.maintenance.length ? 1 : 0),
          projects: (data.projects || []).map(function (pj) { return pj.name || ''; }),
          error: data.error || null, warranty: data.warranty || null
        };
      })
    });
  }
  /* 客户名称候选：CRM 项目名去掉「技术专用-」前缀（2026-12-07）。
     只回名字与对应 CRM 客户名，不含维保 / 销售等业务信息，登录用户均可查；
     空关键字只回总数，避免一次把上万条全下发。 */
  if (p === '/api/crm/projects' && method === 'GET') {
    const q = String(url.searchParams.get('q') || '').trim();
    const limit = Math.max(1, Math.min(50, parseInt(url.searchParams.get('limit'), 10) || 30));
    const total = db.prepare('SELECT COUNT(*) AS n FROM crm_projects').get().n;
    if (!q) {
      const at = db.prepare('SELECT MAX(updated_at) AS t FROM crm_projects').get().t || '';
      return ok(res, { items: [], total: total, updatedAt: at });
    }
    /* 用户可能照着 CRM 原文敲「技术专用-xxx」，raw 也要参与匹配 */
    const like = '%' + q.replace(/[\\%_]/g, function (m) { return '\\' + m; }) + '%';
    const rows = db.prepare(
      "SELECT name, customer, raw FROM crm_projects WHERE name LIKE ? ESCAPE '\\' OR raw LIKE ? ESCAPE '\\' ORDER BY name LIMIT ?"
    ).all(like, like, limit);
    return ok(res, { items: rows, total: total, q: q });
  }
  if (p === '/api/crm/data' && method === 'GET') {
    /* 普通用户读 CRM 快照：只返回自己台账里的客户。
       crm_visible 只管「非我负责的现网信息」；「我负责的项目」（维护人A = 本人中文名）
       对全员开放，关闭开关也要回，否则「我负责的项目」会被误判成空（2026-11-06 调整）。
       注意：me 已由 mapUser 转成驼峰字段（crmVisible / nameCn），不要再读下划线列名 */
    const mineOnly = !me.crmVisible && me.role !== 'admin';
    /* 多台账：客户端可指定按哪一份台账的客户清单过滤（?mine=1 为「我的台账」），
       默认公共台账，与旧行为一致 */
    const wantMine = url.searchParams.get('mine') === '1';
    let allow = null;
    if (me.role !== 'admin') {
      allow = {};
      const d = readLedger(me.username, wantMine && hasMultiLedger(me));
      (d && Array.isArray(d.customers) ? d.customers : []).forEach(function (c) { if (c && c.name) allow[c.name] = true; });
    }
    const myName = String(me.nameCn || '').trim();
    const matches = {};
    db.prepare('SELECT * FROM crm_matches').all().forEach(function (r) {
      if (allow && !allow[r.customer_name]) return;
      let data = {};
      try { data = JSON.parse(r.data || '{}') || {}; } catch (e) {}
      if (mineOnly) {
        /* 只放行「维护人A = 自己」的命中；没填中文名则无从比对，回空 */
        const owner = String((data.opp && data.opp['维护人A']) || '').trim();
        if (!myName || r.status !== 'ok' || owner !== myName) return;
      }
      matches[r.customer_name] = {
        status: r.status, recordId: r.record_id, level: r.level, multi: !!r.multi,
        opp: data.opp || null, maintenance: data.maintenance || [],
        projects: data.projects || [], hitCount: (data.projects || []).length || 1,
        warranty: data.warranty || null, updatedAt: r.updated_at
      };
    });
    return ok(res, {
      crmVisible: !mineOnly, mineOnly: mineOnly, matches: matches, nameCn: myName
    });
  }

  /* --- 区域统计（按战区聚合 CRM 全域项目 / 型号台数） ---
     读：超管 + 被授予 stat_visible 的账号；触发检索：仅超管（全量拉取耗时长，避免多人重复跑） */
  if (p === '/api/crm/stat/meta' && method === 'GET') {
    if (!isAdmin && !me.statVisible) return bad(res, '没有区域统计的查看权限', 403);
    const cached = db.prepare('SELECT region, updated_at, data FROM crm_stat').all().map(function (r) {
      let d = {};
      try { d = JSON.parse(r.data || '{}') || {}; } catch (e) {}
      return { region: r.region, updatedAt: r.updated_at, stats: d.stats || null };
    });
    return ok(res, {
      regions: readStatRegions(), cached: cached,
      running: crmStatRunning, region: crmStatRegion, progress: crmStatProgress
    });
  }
  if (p === '/api/crm/stat/data' && method === 'GET') {
    if (!isAdmin && !me.statVisible) return bad(res, '没有区域统计的查看权限', 403);
    const region = String(url.searchParams.get('region') || '').trim();
    if (!region) return bad(res, '缺少区域名称');
    const d = readStatCache(region);
    return ok(res, d ? Object.assign({ found: true }, d) : { region: region, found: false });
  }
  if (p === '/api/crm/stat/run' && method === 'POST') {
    if (!isAdmin) return bad(res, '仅超级管理员可触发区域统计检索', 403);
    if (!crmConfigured()) return bad(res, '请先保存 CRM 账号配置');
    const region = String(body.region || '').trim();
    if (!region) return bad(res, '请选择区域名称');
    if (crmStatRunning) {
      return ok(res, { started: false, message: '上一轮统计仍在进行中', progress: crmStatProgress });
    }
    doRegionStat(region).catch(function (e) {
      console.error('[crm:stat] 后台任务异常：' + (e && e.message));
    });
    return ok(res, { started: true, progress: crmStatProgress });
  }
  if (p === '/api/crm/stat/stop' && method === 'POST') {
    if (!isAdmin) return bad(res, '仅超级管理员可停止区域统计检索', 403);
    if (!crmStatRunning) return ok(res, { stopping: false, message: '当前没有正在进行的检索' });
    crmStatCancel = true;
    if (crmStatProgress) {
      crmStatProgress.stopping = true;
      crmStatProgress.updatedAt = nowIso();
      crmStatProgress.message = '正在停止：本轮项目拉取完当前这一个就收尾…';
    }
    console.log('[crm:stat] 收到停止请求：' + crmStatRegion);
    return ok(res, { stopping: true, region: crmStatRegion, progress: crmStatProgress });
  }
  if (p === '/api/crm/stat/status' && method === 'GET') {
    if (!isAdmin && !me.statVisible) return bad(res, '没有区域统计的查看权限', 403);
    return ok(res, { running: crmStatRunning, region: crmStatRegion, progress: crmStatProgress });
  }

  if (p === '/api/users' && method === 'GET') {
    if (!isAdmin) return bad(res, '仅超级管理员可查看用户列表', 403);
    const smap = serversMap();
    const users = attachBindings(db.prepare('SELECT ' + USER_COLS + ' FROM users ORDER BY created_at').all()
      .map(function (r) { return mapUser(r, smap); }))
      /* 登录锁定是进程内存态，只在超管列表里附带快照，供「解锁」按钮判断 */
      .map(function (u) { u.loginLock = lockSnapshot(u.username); return u; });
    return ok(res, { users: users });
  }

  if (p === '/api/users' && method === 'POST') {
    if (!isAdmin) return bad(res, '仅超级管理员可创建用户', 403);
    const username = normName(body.username);
    const name = String(body.name || '').trim();
    const role = body.role === 'admin' ? 'admin' : 'user';
    if (!validUsername(username)) return bad(res, '用户名需为 3–32 位字母、数字、下划线、点或连字符');
    if (!name) return bad(res, '请填写显示名称');
    /* 同名账号若是「已删除」状态，按恢复处理（复用原行、沿用创建时间）；
       台账 / 附件 / 日志本就没删，账号一恢复数据即回来。 */
    const prev = db.prepare('SELECT created_at, status FROM users WHERE username = ?').get(username);
    if (prev && prev.status !== 'deleted') {
      return bad(res, '用户名「' + username + '」已存在');
    }
    /* 权限：只读 ro 不能改台账；超管恒为读写 */
    const perm = role === 'admin' ? 'rw' : (body.perm === 'ro' ? 'ro' : 'rw');
    /* 认证源：serverIds 数组，第一条为主源；类型取服务器自身的 type（不信任前端传值） */
    const rs = resolveServers(normServerIds(body) || []);
    if (rs.err) return bad(res, rs.err);
    const primary = rs.servers[0] || null;
    const source = primary ? primary.type : 'local';
    const serverId = primary ? primary.id : '';

    /* 数据集：shareFrom = 与该用户共用同一份台账（双向同步），不复制数据；
       来源本身也是共享成员时，直接挂到数据归属者，避免链式引用 */
    let shareFrom = '';
    if (body.shareFrom) {
      const src = normName(body.shareFrom);
      const srcRow = db.prepare('SELECT * FROM users WHERE username = ?').get(src);
      if (!srcRow) return bad(res, '要共享数据的来源用户不存在');
      shareFrom = srcRow.share_from || src;
      if (role === 'admin' && shareFrom !== username) {
        return bad(res, '超级管理员维护全局数据，不参与共享数据集');
      }
    }

    /* 迁移路径：带 salt+hash 表示沿用原口令（本地旧版迁入），不需要重新设密码 */
    const legacySalt = String(body.salt || '');
    const legacyHash = String(body.hash || '');
    const isLegacy = /^[A-Za-z0-9]{4,64}$/.test(legacySalt) && /^[0-9a-f]{64}$/.test(legacyHash);

    let salt = '', hash = '', mustChange = 0;
    if (source === 'local') {
      if (isLegacy) {
        salt = legacySalt; hash = legacyHash; mustChange = 0;
      } else {
        const pwd = String(body.password || '');
        if (pwdProblem(pwd)) return bad(res, pwdProblem(pwd));
        salt = newSalt();
        hash = hashPwd(pwd, salt);
        mustChange = 1;
      }
    } else if (body.password) {
      return bad(res, isSsoType(source)
        ? '该账号使用「' + (AUTH_LABEL[source] || source) + '」免认证登录，不需要在本站设置密码'
        : '远程账号的密码由「' + AUTH_LABEL[source] + '」服务器校验，请不要在本地设置密码');
    }

    /* 多台账：处在共享关系里的账号才有第二份台账（借入 = 设了共享来源；借出 = 有下家指向它）。
       超管维护全局数据，不参与共享数据集，永远没有第二份台账。 */
    const hasDown = (role !== 'admin' && !shareFrom) ? hasSharedTo(username) : false;
    const multiLedger = (role !== 'admin' && body.multiLedger && (shareFrom || hasDown)) ? 1 : 0;
    /* 企业微信通知：新建时一并写入（可先存半成品，enabled 时才校验完整性） */
    const wxIn = ensureWxInput(body.wx, null);
    if (wxIn.err) return bad(res, wxIn.err);
    if (prev) db.prepare('DELETE FROM users WHERE username = ?').run(username);
    db.prepare(
      'INSERT INTO users (username, name, role, status, note, salt, hash, must_change, created_at, source, perm, server_id, share_from, session_mins, hide_sensitive, name_cn, crm_visible, stat_visible, multi_ledger, wx_enabled, wx_cfg, ai_enabled) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(username, name, role, 'active', String(body.note || ''), salt, hash, mustChange, (prev && prev.created_at) || nowIso(), source, perm, serverId, shareFrom, normSessionMins(body.sessionMins), body.hideSensitive ? 1 : 0, String(body.nameCn || '').trim(), body.crmVisible ? 1 : 0, body.statVisible ? 1 : 0, multiLedger, wxIn.enabled, JSON.stringify(wxIn.cfg), body.aiEnabled ? 1 : 0);
    setBindings(username, rs.servers);
    /* 共享成员不写数据（用的是 owner 的台账）；普通初始化才落 body.data */
    if (!shareFrom && body.data) writeLedger(username, sanitizeLedger(body.data), me.username);
    return ok(res, {
      user: attachBindings([mapUser(db.prepare('SELECT ' + USER_COLS + ' FROM users WHERE username = ?').get(username), serversMap())])[0]
    });
  }

  /* 超管一键解除登录锁定：连续失败 5 次后会自动解锁（5 分钟起，最久 30 分钟），
     但现场着急用时等不了，这里给一个立即解除的出口。
     只清账号维度；来源 IP 限流是另一套计数，不受此操作影响。 */
  const mlock = /^\/api\/users\/([^/]+)\/unlock$/.exec(p);
  if (mlock) {
    if (!isAdmin) return bad(res, '仅超级管理员可解除登录锁定', 403);
    if (method !== 'POST') return bad(res, '方法不支持', 405);
    const target = normName(decodeURIComponent(mlock[1]));
    const left = guardWaitMs('u:' + target);
    loginGuard.delete('u:' + target);
    if (left > 0) {
      console.log('[auth] ' + me.username + ' 解除了 ' + target + ' 的登录锁定（剩余 ' + Math.ceil(left / 1000) + ' 秒）');
    }
    return ok(res, { unlocked: left > 0, leftMs: left });
  }

  /* 企业微信：发送测试消息 / 查询最近推送流水（均限超管） */
  const mwx = /^\/api\/users\/([^/]+)\/wx-(test|log)$/.exec(p);
  if (mwx) {
    if (!isAdmin) return bad(res, '仅超级管理员可操作企业微信通知', 403);
    const target = normName(decodeURIComponent(mwx[1]));
    const row = db.prepare('SELECT * FROM users WHERE username = ?').get(target);
    if (!row) return bad(res, '用户不存在', 404);
    if (mwx[2] === 'log') {
      const list = db.prepare('SELECT at, kind, ok, target, summary, err FROM wx_logs WHERE username = ? ORDER BY id DESC LIMIT 10').all(target);
      return ok(res, { logs: list });
    }
    if (method !== 'POST') return bad(res, '方法不支持', 405);
    /* 支持用弹窗里尚未保存的配置直接测：body.wx 传表单值，缺省则用库内已保存的 */
    const base = parseCfg(row.wx_cfg);
    /* 测试消息与「触发动作」无关：三个都没勾时按沿用旧值 / 全选处理，不因此拦住自检 */
    const testIn = body.wx ? Object.assign({ enabled: 1 }, body.wx) : null;
    if (testIn && Array.isArray(testIn.acts) && !testIn.acts.length) delete testIn.acts;
    const v = testIn ? ensureWxInput(testIn, base) : { cfg: base, enabled: 1 };
    if (v.err) return bad(res, v.err);
    const mod = await loadWxMod();
    const now = nowIso();
    const content = mod.fillTpl(v.cfg.tpl, {
      title: '测试客户 · 巡检台账已更新',
      summary: '这是一条测试消息，说明通知链路已打通。',
      customer: '（测试）',
      changes: '（测试）',
      actor: displayNameOf(me.username),
      time: mod.fmtTime(now),
      date: mod.fmtTime(now, true),
      link: siteOrigin(req) + '/inspection-dashboard.html',
      count: '0',
      /* 测试消息给示例值，避免自定义模板里的变量原样露出来 */
      result: '正常',
      files: '巡检报告.pdf',
      inspector: '潘超',
      vtime: '2026-11-18',
      mode: '现场',
      note: '测一测备注会不会被截断成三十个字以内'
    });
    const r = await mod.deliver(v.cfg, content);
    wxLogAdd(target, 'test', r.ok, v.cfg.type, '测试消息', r.err);
    if (!r.ok) return bad(res, '发送失败：' + (r.err || '未知原因'), 502);
    return ok(res, { message: v.cfg.type === 'app' ? '测试消息已发送到接收人' : '测试消息已发送到该群' });
  }

  const mu = /^\/api\/users\/([^/]+)$/.exec(p);
  if (mu) {
    const target = normName(decodeURIComponent(mu[1]));
    if (!isAdmin) return bad(res, '仅超级管理员可修改用户', 403);
    const row = db.prepare('SELECT * FROM users WHERE username = ?').get(target);
    if (!row) return bad(res, '用户不存在', 404);

    if (method === 'PATCH') {
      const name = body.name == null ? row.name : String(body.name).trim();
      const role = body.role == null ? row.role : (body.role === 'admin' ? 'admin' : 'user');
      const status = body.status == null ? row.status : (body.status === 'disabled' ? 'disabled' : 'active');
      const note = body.note == null ? (row.note || '') : String(body.note);
      const perm = role === 'admin' ? 'rw' : (body.perm == null ? (row.perm || 'rw') : (body.perm === 'ro' ? 'ro' : 'rw'));
      const losingAdmin = row.role === 'admin' && row.status === 'active' && (role !== 'admin' || status !== 'active');
      if (losingAdmin && activeAdminCount(target) === 0) {
        return bad(res, '至少需要保留一个启用的超级管理员');
      }

      /* 来源变更：serverIds 数组为空表示改回本地账号；未传表示不动 */
      let source = row.source || 'local';
      let serverId = row.server_id || '';
      let sourceChanged = false;
      let nextServers = null;
      const nextIds = normServerIds(body);
      if (nextIds !== null) {
        const rs = resolveServers(nextIds);
        if (rs.err) return bad(res, rs.err);
        nextServers = rs.servers;
        source = nextServers.length ? nextServers[0].type : 'local';
        serverId = nextServers.length ? nextServers[0].id : '';
        sourceChanged = (source !== (row.source || 'local')) || (serverId !== (row.server_id || ''));
      }
      /* 从远程改回本地时必须给一个本地口令，否则这个账号将无法登录 */
      const wantsLocalWithoutPwd = source === 'local' && !row.hash && !(body.password && String(body.password).length);
      if (wantsLocalWithoutPwd) return bad(res, '改为本地账号时需要设置初始密码（至少 8 位）');
      if (source !== 'local' && body.password) {
        return bad(res, isSsoType(source)
          ? '该账号使用「' + (AUTH_LABEL[source] || source) + '」免认证登录，不需要在本站设置密码'
          : '远程账号的密码由「' + AUTH_LABEL[source] + '」服务器校验，不能在本地重置');
      }

      /* 多台账：既没有共享来源、也没有下家指向它，或降级为超管时自动关掉
         （个人台账数据保留，重新开启可继续用） */
      const stillShared = !!(row.share_from || '').length || hasSharedTo(target);
      const multiNow = stillShared && role !== 'admin'
        ? (body.multiLedger == null ? (row.multi_ledger ? 1 : 0) : (body.multiLedger ? 1 : 0))
        : 0;
      /* 企业微信通知：未传 wx 表示不动；传了则与库内旧配置合并（密钥留空 = 不改） */
      let wxNow;
      if (body.wx === undefined) {
        wxNow = { enabled: row.wx_enabled ? 1 : 0, cfg: parseCfg(row.wx_cfg) };
      } else {
        wxNow = ensureWxInput(body.wx, parseCfg(row.wx_cfg));
        if (wxNow.err) return bad(res, wxNow.err);
      }
      db.prepare('UPDATE users SET name = ?, role = ?, status = ?, note = ?, perm = ?, source = ?, server_id = ?, session_mins = ?, hide_sensitive = ?, name_cn = ?, crm_visible = ?, stat_visible = ?, multi_ledger = ?, wx_enabled = ?, wx_cfg = ?, ai_enabled = ? WHERE username = ?')
        .run(name, role, status, note, perm, source, serverId, normSessionMins(body.sessionMins == null ? row.session_mins : body.sessionMins), body.hideSensitive == null ? (row.hide_sensitive ? 1 : 0) : (body.hideSensitive ? 1 : 0), body.nameCn == null ? (row.name_cn || '') : String(body.nameCn).trim(), body.crmVisible == null ? (row.crm_visible ? 1 : 0) : (body.crmVisible ? 1 : 0), body.statVisible == null ? (row.stat_visible ? 1 : 0) : (body.statVisible ? 1 : 0), multiNow, wxNow.enabled, JSON.stringify(wxNow.cfg), body.aiEnabled == null ? (row.ai_enabled ? 1 : 0) : (body.aiEnabled ? 1 : 0), target);
      if (nextServers !== null) setBindings(target, nextServers);
      if (body.password != null && String(body.password).length) {
        const np = String(body.password);
        if (pwdProblem(np)) return bad(res, pwdProblem(np));
        const salt = newSalt();
        db.prepare('UPDATE users SET salt = ?, hash = ?, must_change = 1 WHERE username = ?')
          .run(salt, hashPwd(np, salt), target);
        db.prepare('DELETE FROM sessions WHERE username = ?').run(target);
      } else if (sourceChanged) {
        /* 换了认证来源后旧会话的权限语义已变，强制重新登录 */
        db.prepare('DELETE FROM sessions WHERE username = ? AND username <> ?').run(target, me.username);
        if (source !== 'local') {
          /* 改为远程认证后本系统无法改密，遗留的强制改密标记一并清掉 */
          db.prepare('UPDATE users SET salt = ?, hash = ?, must_change = 0 WHERE username = ?').run('', '', target);
        }
      }
      return ok(res, {
        user: attachBindings([mapUser(db.prepare('SELECT ' + USER_COLS + ' FROM users WHERE username = ?').get(target), serversMap())])[0]
      });
    }

    if (method === 'DELETE') {
      if (target === me.username) return bad(res, '不能删除当前登录账号');
      if (row.role === 'admin' && row.status === 'active' && activeAdminCount(target) === 0) {
        return bad(res, '至少保留一个启用的超级管理员，无法删除');
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        /* 2026-11-25「数据以客户为基准」：删号不再删任何业务数据。
           台账 / 巡检记录 / 附件记录与实体文件 / 变更日志 / 个人台账一律保留，
           只把账号本身标记为已删除（status=deleted，登录与鉴权都要求 active，立即失效）。
           超管可再次「启用」恢复该账号，或用同名账号重新创建（POST 会复用原行）。 */
        if (!(row.share_from || '').length) {
          /* 共享数据集仍按旧规则把归属转给最早成员：数据继续可编辑，
             也让成员的权限语义保持清晰（仅移动归属，不删数据） */
          const members = shareMembers(target);
          if (members.length) {
            const heir = members[0].username;
            db.prepare('UPDATE ledgers SET username = ? WHERE username = ?').run(heir, target);
            db.prepare('UPDATE ledger_logs SET username = ? WHERE username = ?').run(heir, target);
            db.prepare('UPDATE users SET share_from = ? WHERE share_from = ?').run(heir, target);
            /* 归属者本人不再指向别人 */
            db.prepare("UPDATE users SET share_from = '' WHERE username = ?").run(heir);
          }
        }
        db.prepare("UPDATE users SET status = 'deleted' WHERE username = ?").run(target);
        db.prepare('DELETE FROM sessions WHERE username = ?').run(target);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return ok(res, null);
    }
    return bad(res, '不支持的请求方法', 405);
  }

  /* --- 高德地图 WebService 代理（地点搜索 / 地理编码） ---
     restapi.amap.com 不返回跨域头，浏览器无法直连，由服务端代为请求；
     返回结构与原腾讯 WS 保持一致（status:0 + data/result），前端契约不变：
       suggestion → 高德 inputtips（提示检索）
       geocode    → 高德 geocode/geo（地理编码）
     AMap status 为字符串 "1"/"0"，infocode 10000=成功；错误时给出可读中文。 */
  if (p === '/api/place/search' && method === 'GET') {
    const akey = process.env.AMAP_KEY || DEFAULT_AMAP_KEY;
    const type = url.searchParams.get('type') === 'geocode' ? 'geocode' : 'suggestion';
    const amapParams = new URLSearchParams({ key: akey });
    let kwText = '';
    if (type === 'geocode') {
      kwText = String(url.searchParams.get('address') || '').trim().slice(0, 120);
      if (!kwText) return bad(res, '请输入地址');
      amapParams.set('address', kwText);
    } else {
      kwText = String(url.searchParams.get('keyword') || '').trim().slice(0, 100);
      if (!kwText) return bad(res, '请输入关键词');
      amapParams.set('keywords', kwText);
      const region = String(url.searchParams.get('region') || '').trim().slice(0, 40);
      if (region) { amapParams.set('city', region); amapParams.set('citylimit', 'false'); }
    }
    const amapPath = type === 'geocode' ? '/v3/geocode/geo' : '/v3/assistant/inputtips';
    const ctrl = new AbortController();
    const timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 10000);
    try {
      const r = await fetch('https://restapi.amap.com' + amapPath + '?' + amapParams.toString(), { signal: ctrl.signal });
      const j = await r.json();
      if (String(j.status) !== '1') {
        return ok(res, { status: 1, message: amapErrMsg(j.infocode, j.info) });
      }
      if (type === 'geocode') {
        const g = (j.geocodes || [])[0];
        if (!g || !g.location) return ok(res, { status: 1, message: '未找到匹配地址' });
        const ll = String(g.location || '').split(',');
        return ok(res, {
          status: 0,
          result: {
            title: g.formatted_address || kwText,
            address: g.formatted_address || '',
            location: { lng: Number(ll[0]), lat: Number(ll[1]) }
          }
        });
      }
      const list = (j.tips || [])
        .filter(function (t) { return t && t.location && typeof t.location === 'string' && t.location.indexOf(',') >= 0; })
        .map(function (t) {
          const ll = t.location.split(',');
          return {
            title: t.name || '未命名地点',
            address: t.address && typeof t.address === 'string' ? t.address : (t.district || ''),
            location: { lng: Number(ll[0]), lat: Number(ll[1]) }
          };
        });
      return ok(res, { status: 0, data: list });
    } catch (e) {
      return bad(res, '检索服务连接失败，请稍后重试', 502);
    } finally {
      clearTimeout(timer);
    }
  }

  return bad(res, '接口不存在', 404);
}

/* ---------------- 地图资源中转（/_tmap/<host>/<path>） ----------------
   内网终端访问不到外网时，浏览器地图改走本代理：
   SDK 脚本经本代理返回时会把硬编码的地图域名整体改写为「页面同源主机 + /_tmap/<host>/」，
   后续样式 / 瓦片 / 接口请求自动落回本站，由服务器转发（实时转发不落盘，
   地图数据始终取自官方，规避离线打包的数据许可与更新问题）。
   2026-10 换用高德：新增 amap.com / autonavi.com 白名单；高德瓦片模板含
   webrd0{1,2,3,4} 动态展开与 "://" 字符串拼接，改写必须带上页面主机做成绝对地址。 */
const TMAP_HOST_RE = /^([a-z0-9-]+\.)*(qq\.com|gtimg\.com|qpic\.cn|amap\.com|autonavi\.com)$/;
function tmapTargetOf(url) {
  const rest = url.pathname.slice('/_tmap/'.length);
  const slash = rest.indexOf('/');
  if (slash < 1) return null;
  const host = rest.slice(0, slash).toLowerCase();
  if (!TMAP_HOST_RE.test(host)) return null;
  return { host: host, path: rest.slice(slash) + url.search };
}
/* JS 文本中的地图域名改写。pageHost = 当前请求的页面主机（req.headers.host）。
   腾讯写法（https:// 与 //host）沿用相对路径改写；高德写法（"://" 拼接、
   webrd0{1,2,3,4}.is.autonavi.com 模板）改写为页面同源绝对地址，保证
   Blob Worker 内的相对路径也能解析。 */
function tmapRewriteJs(text, pageHost) {
  const ph = String(pageHost || '').replace(/[^a-zA-Z0-9.\-:]/g, '') || 'localhost';
  /* ① 绝对地址 http(s)://host → 页面同源绝对地址（高德 Blob Worker 内也能解析） */
  text = text.replace(
    /(https?:\/\/)((?:[a-z0-9{},\-]+\.)+(?:qq\.com|gtimg\.com|qpic\.cn|amap\.com|autonavi\.com))/gi,
    function (m0, sch, host) { return 'https://' + ph + '/_tmap/' + host; });
  /* ② 协议相对 //host → 站内相对路径（主线程场景） */
  text = text.replace(
    /([^:\/])\/\/((?:[a-z0-9{},\-]+\.)*(?:qq\.com|gtimg\.com|qpic\.cn|amap\.com|autonavi\.com))/gi,
    function (m0, c, host) { return c + '/_tmap/' + host; });
  /* ③ 高德字符串拼接 ji+"://webrd0{1,2,3,4}.is.autonavi.com → 保留 scheme、替换主机 */
  text = text.replace(
    /(:\/\/)((?:[a-z0-9{},\-]+\.)+(?:amap\.com|autonavi\.com))/g,
    function (m0, c, host) { return c + ph + '/_tmap/' + host; });
  return text;
}
async function tmapGljs(req, res, url) {
  const key = String(url.searchParams.get('key') || '').trim();
  const target = 'https://map.qq.com/api/gljs?v=1.exp&libraries=service' +
    (key ? '&key=' + encodeURIComponent(key) : '');
  const r = await fetch(target, { headers: { referer: 'https://map.qq.com/' } });
  let text = await r.text();
  text = tmapRewriteJs(text, req.headers.host);
  const buf = Buffer.from(text, 'utf8');
  res.writeHead(r.status, {
    'content-type': 'application/javascript; charset=utf-8',
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff'
  });
  res.end(buf);
}
async function tmapProxy(req, res, url) {
  const t = tmapTargetOf(url);
  if (!t) return bad(res, '代理目标不在允许的域名清单内', 403);
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') {
    return bad(res, 'Method Not Allowed', 405);
  }
  const headers = {
    host: t.host,
    referer: 'https://' + t.host + '/',
    'user-agent': req.headers['user-agent'] || 'inspection-ledger-tmap-proxy'
  };
  if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
  const ctrl = new AbortController();
  const timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 30000);
  try {
    const r = await fetch('https://' + t.host + t.path, {
      method: req.method === 'HEAD' ? 'GET' : req.method,
      headers: headers,
      body: req.method === 'POST' ? await readBody(req) : undefined,
      signal: ctrl.signal
    });
    const h = { 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' };
    const ct = r.headers.get('content-type');
    if (ct) h['content-type'] = ct;
    if (req.method === 'HEAD') { res.writeHead(r.status, h); return res.end(); }
    const ab = await r.arrayBuffer();
    let buf = Buffer.from(ab);
    /* JS 资源同样做域名改写：SDK 主包运行时会按硬编码域名拼瓦片/样式请求 */
    if (ct && /javascript/i.test(ct) && buf.length < 20 * 1024 * 1024) {
      let text = tmapRewriteJs(buf.toString('utf8'), req.headers.host);
      buf = Buffer.from(text, 'utf8');
      h['content-length'] = String(buf.length);
    }
    res.writeHead(r.status, h);
    res.end(buf);
  } catch (e) {
    if (!res.headersSent) bad(res, '地图资源转发失败：' + (e && e.message ? e.message : '网络不可达'), 502);
    else res.end();
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- 静态资源 ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8'
};
const COMPRESSIBLE = /^(text\/|application\/(javascript|json)|image\/svg)/;
const BLOCKED = /^\/(server\.js|healthcheck\.js|auth-protocols\.mjs|crm-client\.mjs|wecom-notify\.mjs|package(-lock)?\.json|Dockerfile|docker-compose\.yml|\.dockerignore|data\/|node_modules\/|\.git\/|tests\/|worker\/)/;

const cache = new Map(); // key: file:mtime:size -> { buf, gz, br }
const CACHE_MAX = 40;

function cacheGet(fp, st) {
  const key = fp + ':' + st.mtimeMs + ':' + st.size;
  let hit = cache.get(key);
  if (hit) return hit;
  const buf = fs.readFileSync(fp);
  hit = { buf: buf, gz: null, br: null };
  if (buf.length > 1024) {
    try {
      hit.gz = zlib.gzipSync(buf, { level: 6 });
      hit.br = zlib.brotliCompressSync(buf, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length }
      });
    } catch (e) {}
  }
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(key, hit);
  return hit;
}

function pickEncoding(req, hit) {
  const ae = String(req.headers['accept-encoding'] || '');
  if (/\bbr\b/.test(ae) && hit.br) return 'br';
  if (/\bgzip\b/.test(ae) && hit.gz) return 'gz';
  return null;
}

async function serveStatic(req, res, url) {
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch (e) { rel = '/'; }
  /* 2026-11-25：内网入口直接进巡检系统（登录页），不再经个人主页中转——
     打开 https://<ip>/ 就是登录框，登录后原地进入看板。
     个人主页保留在 /index.html（看板账号菜单里的「返回站点首页」仍指向它）。
     只改内网版；公网 Worker 的根路径依旧给个人主页对外展示。 */
  if (rel === '/' || rel === '') {
    res.writeHead(302, { location: '/inspection-dashboard.html' + (url.search || ''), 'cache-control': 'no-store' });
    return res.end();
  }
  if (!path.extname(rel)) rel += '.html';       /* 与 Cloudflare 行为一致：/x → /x.html */
  if (BLOCKED.test(rel)) return serve404(req, res);

  const fp = path.resolve(APP_DIR, '.' + rel);
  if (fp !== APP_DIR && !fp.startsWith(APP_DIR + path.sep)) return serve404(req, res);

  let st;
  try {
    st = await fsp.stat(fp);
    if (!st.isFile()) return serve404(req, res);
  } catch (e) {
    return serve404(req, res);
  }

  const ext = path.extname(fp).toLowerCase();
  const mime = MIME[ext] || 'application/octet-stream';
  const hit = cacheGet(fp, st);
  const etag = 'W/"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';

  /* 页面必须回源校验（304 只几十字节），静态资源短缓存，便于内部改版即时生效 */
  const IMG_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.svg', '.ico'];
  const cc = ext === '.html'
    ? 'no-cache'
    : (IMG_EXT.indexOf(ext) >= 0 ? 'no-cache'                       /* 图片换图即时生效，靠 ETag 304 省流量 */
      : (rel.indexOf('/assets/') === 0 ? 'public, max-age=31536000, immutable'  /* 带 ?v= 的数据文件走长缓存 */
        : 'public, max-age=3600'));

  const headers = {
    'content-type': mime,
    'cache-control': cc,
    'etag': etag,
    'last-modified': st.mtime.toUTCString(),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'permissions-policy': 'geolocation=(), microphone=(), camera=(), payment=(), usb=()'
  };

  const inm = req.headers['if-none-match'];
  if (inm && inm.split(',').some(function (v) { return v.trim() === etag || v.trim() === '*'; })) {
    res.writeHead(304, headers);
    return res.end();
  }

  const enc = COMPRESSIBLE.test(mime) ? pickEncoding(req, hit) : null;
  let body = hit.buf;
  if (enc === 'br') { body = hit.br; headers['content-encoding'] = 'br'; }
  else if (enc === 'gz') { body = hit.gz; headers['content-encoding'] = 'gzip'; }
  headers['content-length'] = body.length;
  if (enc) headers['vary'] = 'accept-encoding';

  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  res.end(body);
}

function serve404(req, res) {
  fs.readFile(path.join(APP_DIR, '404.html'), function (err, buf) {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    res.writeHead(404, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff'
    });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

/* ---------------- 服务器 ---------------- */
let TLS_ON = false;
let tlsOpts = null;
try {
  if (fs.existsSync(TLS_CERT) && fs.existsSync(TLS_KEY)) {
    tlsOpts = {
      cert: fs.readFileSync(TLS_CERT),
      key: fs.readFileSync(TLS_KEY),
      minVersion: 'TLSv1.2',
      honorCipherOrder: true
    };
    TLS_ON = true;
  }
} catch (e) {
  console.error('[tls] 证书读取失败，退回 HTTP：' + (e && e.message));
}

/* ---------------- 安全响应头 ----------------
   CSP 的首要目的不是挡 XSS（页面有 6 段内联脚本，只能保留 unsafe-inline），
   而是封住两条低成本攻击：① 被外部站点 iframe 套壳做点击劫持；② 通过 <base>
   或 object/embed 改写资源基准与执行面。
   图片与连接放开 https:：高德瓦片域名随版本在 webrd0x/wprd0x.is.autonavi.com
   之间变动，逐个列举必然漏；图片与请求本来就不是脚本执行面。
   第三方地图脚本走 /_tmap 代理时原样透传，不套自家策略。 */
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://webapi.amap.com https://map.qq.com",
  "style-src 'self' 'unsafe-inline' https://webapi.amap.com",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self' https:",
  "frame-src 'self' blob:",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'"
].join('; ');

function securityHeaders(pathname, res) {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
  res.setHeader('x-frame-options', 'SAMEORIGIN');
  res.setHeader('permissions-policy', 'geolocation=(), microphone=(), camera=(), payment=(), usb=()');
  if (pathname.indexOf('/_tmap/') === 0) return;
  if (pathname === '/api' || pathname.indexOf('/api/') === 0) return;
  res.setHeader('content-security-policy', CSP);
}

function handler(req, res) {
  const started = Date.now();
  const url = new URL(req.url, (TLS_ON ? 'https' : 'http') + '://' + (req.headers.host || 'localhost'));

  /* 强制 HTTPS（1 年）：TLS 终止在本进程，无需代理头协商 */
  if (TLS_ON) res.setHeader('strict-transport-security', 'max-age=31536000');
  securityHeaders(url.pathname, res);

  res.on('finish', function () {
    const line = req.method + ' ' + url.pathname + ' ' + res.statusCode + ' ' + (Date.now() - started) + 'ms';
    if (res.statusCode >= 400) console.log('[warn] ' + line); else console.log(line);
  });

  /* 只回存活与运行时长：DB 绝对路径属于内部信息，公开探针不应泄露 */
  if (url.pathname === '/healthz') {
    return sendJson(res, { ok: true, uptime: Math.round(process.uptime()) });
  }

  if (url.pathname === '/_tmap/gljs') {
    return tmapGljs(req, res, url).catch(function (e) {
      console.error('[error] tmap-gljs ' + (e && e.stack ? e.stack : e));
      if (!res.headersSent) bad(res, '地图引导脚本转发失败', 502);
      else res.end();
    });
  }
  if (url.pathname.indexOf('/_tmap/') === 0) {
    return tmapProxy(req, res, url).catch(function (e) {
      console.error('[error] tmap-proxy ' + (e && e.stack ? e.stack : e));
      if (!res.headersSent) bad(res, '地图资源转发失败', 502);
      else res.end();
    });
  }

  if (url.pathname === '/api' || url.pathname.indexOf('/api/') === 0) {
    return handleApi(req, res, url).catch(function (e) {
      console.error('[error] ' + (e && e.stack ? e.stack : e));
      /* 只回固定文案：堆栈与 e.message 里可能带 SQL、绝对路径、表名，属于内部信息。
         真实原因保留在服务端日志（上一行），排障不受影响。 */
      if (!res.headersSent) bad(res, '服务器内部错误，请稍后重试；若持续出现请联系管理员。', 500);
      else res.end();
    });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' });
    return res.end('Method Not Allowed');
  }
  serveStatic(req, res, url).catch(function (e) {
    console.error('[error] static ' + (e && e.stack ? e.stack : e));
    if (!res.headersSent) serve404(req, res); else res.end();
  });
}

const server = TLS_ON ? https.createServer(tlsOpts, handler) : http.createServer(handler);
server.keepAliveTimeout = 65000;
server.headersTimeout = 70000;

/* 首启预填候选名：crm_projects 为空但已有匹配快照时，从快照回填。
   新部署后不必等下一轮 CRM 同步就能在下拉里选到名字；
   下次同步会整体替换成全量清单，这里只是过渡。 */
function seedCrmProjects() {
  try {
    if (db.prepare('SELECT COUNT(*) AS n FROM crm_projects').get().n) return 0;
    const list = [];
    db.prepare("SELECT data FROM crm_matches WHERE status = 'ok'").all().forEach(function (r) {
      let d = {};
      try { d = JSON.parse(r.data || '{}') || {}; } catch (e) { return; }
      const cust = String((d.opp && d.opp['客户名称']) || '').trim();
      (d.projects || []).forEach(function (pj) {
        const pn = String((pj && pj.name) || '').trim();
        if (pn) list.push({ f: { '项目名称': pn, '客户名称': cust } });
      });
    });
    if (!list.length) return 0;
    const n = replaceCrmProjects(list);
    console.log('[crm] 候选名已从匹配快照预填 ' + n + ' 条（下次同步替换为全量）');
    return n;
  } catch (e) {
    console.warn('[crm] 候选名预填失败：' + (e && e.message));
    return 0;
  }
}
seedCrmProjects();

server.listen(PORT, '0.0.0.0', function () {
  console.log('巡检台账服务已启动: ' + (TLS_ON ? 'https' : 'http') + '://0.0.0.0:' + PORT +
    '  APP_DIR=' + APP_DIR + '  DB=' + DB_FILE + (TLS_ON ? '  TLS=on' : '  TLS=off（未找到证书）'));
  /* 备份调度：每分钟检查一次定时任务是否到点。容器重启后靠库里的 next_at 续上，
     不会因为停机而漏掉一整天的任务，也不会重复执行。 */
  setInterval(function () {
    backupTick().catch(function (e) { console.error('[backup] 调度检查失败：' + (e && e.message)); });
  }, 60 * 1000).unref();
  setTimeout(function () {
    backupTick().catch(function (e) { console.error('[backup] 首次调度检查失败：' + (e && e.message)); });
  }, 20 * 1000).unref();
});

/* 明文入口只做跳转，避免用户按 IP 直接访问时停在 http 上 */
let redirectServer = null;
if (REDIRECT_PORT) {
  const suffix = HTTPS_PORT === 443 ? '' : ':' + HTTPS_PORT;
  redirectServer = http.createServer(function (req, res) {
    const host = String(req.headers.host || '').split(':')[0] || 'localhost';
    res.writeHead(301, {
      location: 'https://' + host + suffix + (req.url || '/'),
      'cache-control': 'no-store',
      'content-length': 0
    });
    res.end();
  });
  redirectServer.listen(REDIRECT_PORT, '0.0.0.0', function () {
    console.log('HTTP 跳转已启用: http://0.0.0.0:' + REDIRECT_PORT + ' → https://…' + suffix);
  });
}

/* 启动 3 秒后清理孤儿预览缓存（延后执行，不拖慢启动） */
setTimeout(sweepPreviewCache, 3000).unref();

function shutdown(sig) {
  console.log('[shutdown] 收到 ' + sig + '，正在关闭…');
  try { if (redirectServer) redirectServer.close(); } catch (e) {}
  server.close(function () {
    try { db.close(); } catch (e) {}
    process.exit(0);
  });
  setTimeout(function () { process.exit(0); }, 8000).unref();
}
process.on('SIGTERM', function () { shutdown('SIGTERM'); });
process.on('SIGINT', function () { shutdown('SIGINT'); });
process.on('uncaughtException', function (e) { console.error('[fatal] ' + (e && e.stack ? e.stack : e)); });
/* ============================================================================
 * 测试脚手架（服务端版）
 * 台账改造后，前端改为向 /api/* 取数与写数。jsdom 里没有 fetch，
 * 因此这里在 makeDom 的 beforeParse 阶段注入一个「内存版服务端」，
 * 行为与 worker/index.js 对齐（同一套 hashPwd、同一套权限判定）。
 *
 * 用法：把测试文件里的 require('./test-helpers') 换成 require('./test-helpers-server')。
 * ==========================================================================*/

const H = require('./test-helpers');

const TOKEN_KEY = 'inspection_board_token_v1';
const DATA_PREFIX = 'inspection_board_v1::';

function jsonRes(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });
}
function ok(d) { return jsonRes({ ok: true, data: d === undefined ? null : d }); }
function bad(msg, st) { return jsonRes({ ok: false, error: msg }, st || 400); }

function userView(u) {
  return {
    id: u.id || u.username,
    username: u.username,
    name: u.name,
    role: u.role || 'user',
    status: u.status || 'active',
    note: u.note || '',
    mustChange: !!u.mustChange,
    createdAt: u.createdAt || '',
    lastLogin: u.lastLogin || '',
    source: u.source || 'local',
    perm: u.perm === 'ro' ? 'ro' : 'rw',
    serverId: u.serverId || '',
    serverName: u.serverName || '',
    serverType: u.serverType || '',
    shareFrom: u.shareFrom || '',
    sessionMins: Number(u.sessionMins) > 0 ? Number(u.sessionMins) : 30,
    hideSensitive: !!u.hideSensitive,
    nameCn: u.nameCn || '',
    crmVisible: !!u.crmVisible,
    statVisible: !!u.statVisible,
    multiLedger: !!u.multiLedger,
    aiEnabled: !!u.aiEnabled,
    /* 企业微信通知：桩里存明文，接口侧按真实服务端口径脱敏后回传 */
    wx: (function () {
      const w = u.wx || {};
      const type = w.type === 'app' ? 'app' : 'robot';
      const to = w.to || '';
      return {
        enabled: !!w.enabled,
        type: type,
        hook: maskWxHook(w.hook),
        hasHook: !!w.hook,
        corpid: w.corpid || '',
        agentid: w.agentid || '',
        hasSecret: !!w.secret,
        to: to,
        phone: w.phone || '',
        atOwner: w.atOwner !== undefined ? !!w.atOwner : true,
        tpl: w.tpl || '',
        skipSelf: !!w.skipSelf,
        fmt: (w.fmt === 'text' || w.fmt === 'markdown') ? w.fmt : 'card',
        acts: (Array.isArray(w.acts) && w.acts.length) ? w.acts.slice() : ['add', 'update', 'delete'],
        ready: !!(w.enabled && (type === 'app'
          ? !!(w.corpid && w.secret && w.agentid && to)
          : /^https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=/.test(w.hook || '')))
      };
    })()
  };
}

/* 与 worker/wecom-notify.mjs 的 maskHook 同口径：key 只留前 4 位 */
function maskWxHook(hook) {
  const h = String(hook || '');
  if (!h) return '';
  const m = /^(.*[?&]key=)(.+)$/.exec(h);
  if (!m) return h.slice(0, 12) + '****';
  return m[1] + (m[2].length > 4 ? m[2].slice(0, 4) + '****' : '****');
}

/* 与真实服务端 ensureWxInput 同口径：密钥留空 = 沿用旧值，掩码 hook = 未修改 */
function applyWx(base, input) {
  const b = base || {};
  const cfg = {
    enabled: !!b.enabled,
    type: b.type === 'app' ? 'app' : 'robot',
    hook: b.hook || '', corpid: b.corpid || '', secret: b.secret || '',
    agentid: b.agentid || '', to: b.to || '', tpl: b.tpl || '', skipSelf: !!b.skipSelf,
    phone: b.phone || '', atOwner: b.atOwner !== undefined ? !!b.atOwner : true,
    fmt: (b.fmt === 'text' || b.fmt === 'markdown') ? b.fmt : 'card',
    acts: (Array.isArray(b.acts) && b.acts.length) ? b.acts.slice() : ['add', 'update', 'delete']
  };
  input = input || {};
  if (input.type !== undefined) cfg.type = input.type === 'app' ? 'app' : 'robot';
  if (input.enabled !== undefined) cfg.enabled = !!input.enabled;
  if (input.hook !== undefined) {
    const h = String(input.hook || '').trim();
    if (h.indexOf('****') < 0) {
      if (h && !/^https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[A-Za-z0-9_-]+$/.test(h)) return { err: 'Webhook 地址格式不正确' };
      cfg.hook = h;
    }
  }
  if (input.corpid !== undefined) cfg.corpid = String(input.corpid || '').trim();
  if (input.agentid !== undefined) cfg.agentid = String(input.agentid || '').trim();
  if (input.secret) cfg.secret = String(input.secret).trim();
  if (input.to !== undefined) cfg.to = String(input.to || '').trim();
  if (input.phone !== undefined) cfg.phone = String(input.phone || '').replace(/[\s()（）-]/g, '');
  if (input.atOwner !== undefined) cfg.atOwner = !!input.atOwner;
  if (input.tpl !== undefined) cfg.tpl = String(input.tpl || '');
  if (input.skipSelf !== undefined) cfg.skipSelf = !!input.skipSelf;
  if (input.fmt !== undefined) cfg.fmt = (input.fmt === 'text' || input.fmt === 'markdown') ? input.fmt : 'card';
  if (input.acts !== undefined) {
    cfg.acts = (Array.isArray(input.acts) ? input.acts : String(input.acts || '').split(/[,，;；\s]+/))
      .map(function (s) { return String(s).trim().toLowerCase(); })
      .filter(function (a) { return ['add', 'update', 'delete'].indexOf(a) >= 0; });
  }
  if (cfg.enabled) {
    if (cfg.type === 'robot' && !cfg.hook) return { err: '启用前请填写群机器人 Webhook 地址' };
    if (cfg.type === 'app' && (!cfg.corpid || !cfg.secret || !cfg.agentid || !cfg.to)) return { err: '自建应用配置不完整' };
    if (!cfg.acts.length) return { err: '请至少勾选一个触发动作（新增 / 修改 / 删除）' };
  }
  return { wx: cfg };
}

function installApiStub(window, opts) {
  opts = opts || {};
  const ls = window.localStorage;

  let reg = null;
  try { reg = JSON.parse(ls.getItem(H.USERS_KEY)); } catch (e) {}
  const srv = {
    users: (reg && reg.users) ? reg.users.slice() : [],
    ledgers: {},
    logs: [],                 /* 台账变更日志：{username(owner), actor, kind, action, target, detail, at} */
    attachments: {},          /* id -> {id,name,mime,size,data(base64),owner} */
    servers: (opts.servers || []).slice(),  /* 认证服务器（远程用户用） */
    crmMatches: opts.crmMatches || {},      /* CRM 快照：{ 客户名: {status, opp, maintenance, warranty} } */
    crmProjects: opts.crmProjects || [],    /* CRM 项目名候选：[{name, customer, raw}]（客户名下拉用例） */
    crmProjectsFail: !!opts.crmProjectsFail, /* true = 该接口返回 404（模拟公网 Worker 版） */
    crmProgress: opts.crmProgress || null,  /* 检索进度：{running, stage, done, total, ...}（进度条用例） */
    crmStat: opts.crmStat || null,          /* 区域统计：{regions, cache:{region:{...}}, progress} */
    crmConfig: { loginName: '', password: '', intervalHours: 12 },
    /* AI 分析（2026-12-25）：接口配置 / 提示词版本 / 报告 / 故障开关 */
    ai: {
      config: { baseUrl: '', apiKey: '', model: '', provider: '', models: {}, temperature: 0.3, maxTokens: 2048, timeoutSec: 120 },
      providers: [
        { id: 'deepseek', name: 'DeepSeek 深度求索', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat', 'deepseek-reasoner'], defaultModel: 'deepseek-chat', builtinCount: 2, fetchedCount: 0, fetchedAt: '', docs: 'https://api-docs.deepseek.com/zh-cn/', keyUrl: 'https://platform.deepseek.com/api_keys', note: 'mock 预置服务商' },
        { id: 'custom', name: '自定义（OpenAI 兼容）', baseUrl: '', models: [], defaultModel: '', builtinCount: 0, fetchedCount: 0, fetchedAt: '', docs: '', keyUrl: '', note: 'mock 自定义' }
      ],
      syncModels: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v3-latest'], syncFail: false,
      prompts: [{
        id: 'pdefault', name: '通用巡检分析（预置）', isDefault: true, updatedAt: '2026-12-25T09:00:00.000Z', updatedBy: 'system',
        content: '你是巡检分析顾问。客户名称：{{customer_name}}，所属区域：{{region}}。依据客户现网信息、巡检登记信息与附件清单撰写报告。'
      }],
      reports: [], analyzeFail: false, testFail: false
    },
    calls: []                               /* 调用记录：{path, method, body}（断言请求方法用） */
  };
  srv.wxLogs = {};                          /* 企业微信推送流水：username -> [{at,kind,ok,target,summary,err}] */
  for (let i = 0; i < ls.length; i++) {
    const k = ls.key(i);
    if (k && k.indexOf(DATA_PREFIX) === 0) {
      try { srv.ledgers[k.slice(DATA_PREFIX.length)] = JSON.parse(ls.getItem(k)); } catch (e) {}
    }
  }
  /* 暴露给用例：可直接断言「服务端」侧的数据 */
  window.__SRV__ = srv;

  const TOKEN = 'test-token';
  let me = (opts.sessionUser === null) ? null : (opts.sessionUser || 'demo');
  /* 旧的「会话」键已废弃（会话改由服务端签发的 Token 承载），清掉以免旧用例断言被残留值干扰 */
  try { ls.removeItem(H.SESSION_KEY); } catch (e) {}
  /* 2026-10-26 起令牌只存 sessionStorage（不再「记住登录」） */
  if (me) {
    window.sessionStorage.setItem(TOKEN_KEY, TOKEN);
    ls.removeItem(TOKEN_KEY);
  }

  const findUser = (name) => {
    const n = String(name == null ? '' : name).trim().toLowerCase();
    return srv.users.filter(x => String(x.username).toLowerCase() === n)[0];
  };
  const writeMirror = () => {
    ls.setItem(H.USERS_KEY, JSON.stringify({ version: 2, users: srv.users }));
  };
  const currentUser = () => {
    if (!me) return null;
    let tk = '';
    try { tk = ls.getItem(TOKEN_KEY) || window.sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) {}
    if (tk !== TOKEN) return null;
    const u = findUser(me);
    if (!u || (u.status || 'active') !== 'active') return null;
    return u;
  };
  const sidsOf = (u) => Array.isArray(u.serverIds) ? u.serverIds : (u.serverId ? [u.serverId] : []);
  const viewOf = (u) => {
    const v = userView(u);
    /* 与真实服务端一致：登录锁定是进程内存态，只在超管列表里附带快照 */
    if (u.loginLock) v.loginLock = u.loginLock;
    const ids = sidsOf(u);
    const s = srv.servers.filter(x => x.id === (u.serverId || ''))[0];
    if (s) { v.serverName = s.name; v.serverType = s.type; }
    v.serverIds = ids;
    v.authSources = ids.map(function (id) {
      const x = srv.servers.filter(y => y.id === id)[0];
      return { serverId: id, name: x ? x.name : '（认证源已删除）', type: x ? x.type : '', sso: !!(x && x.sso), primary: id === ids[0] };
    });
    v.sharedWith = srv.users.filter(x => (x.shareFrom || '') === u.username).map(x => x.username);
    return v;
  };
  /* 共享数据集：成员的读写都落在数据归属者名下 */
  const dataOwner = (username) => {
    const u = findUser(username);
    return (u && u.shareFrom) ? u.shareFrom : username;
  };
  /* 多台账（与两版真实服务端同口径）：处在共享关系里（借入别的台账 / 自己的台账被共享给别人）
     且开了多台账的账号，另有一份键为 `<用户名>::mine` 的个人台账，只有本人与超管可见、恒可写 */
  const MINE_SUFFIX = '::mine';
  const mineKey = (u) => String(u) + MINE_SUFFIX;
  const isMineKey = (k) => /::mine$/.test(String(k == null ? '' : k));
  const sharedTo = (u) => srv.users.filter(x => (x.shareFrom || '') === u.username).map(x => x.username);
  const hasMulti = (u) => !!(u && u.multiLedger && u.role !== 'admin' && (u.shareFrom || sharedTo(u).length));
  const ledgerKeyOf = (username, mine) => {
    const u = findUser(username);
    if (mine && hasMulti(u)) return mineKey(u.username);
    return dataOwner(username);
  };
  /* AI 分析：把前端当前视图里的项目 id 解析成台账（与内网服务端 aiResolveTarget 同口径） */
  const aiResolveTarget = (auth, scope, customerId, mineFlag) => {
    const isAdmin = auth.role === 'admin';
    const self = auth.username;
    const cid = String(customerId || '');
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
    return { owner: owner, mine: mine, rawId: rawId, ledgerKey: lk, canonical: lk + '::' + rawId };
  };
  /* 敏感字段全隐（与两版真实服务端同口径）：hide_sensitive 账号的联系人/电话下发即 ****；地址照常 */
  const maskLedger = (d) => ({
    regions: (d && d.regions) || [],
    visits: (d && d.visits) || [],
    customers: ((d && d.customers) || []).map(c => !c ? c : Object.assign({}, c, {
      contact: c.contact ? '****' : '',
      phone: c.phone ? '****' : ''
    }))
  });

  const bundle = (u) => {
    const isAdmin = u.role === 'admin';
    const hideSens = !!u.hideSensitive;
    const ledgers = {};
    if (isAdmin) {
      srv.users.forEach(x => {
        const owner = dataOwner(x.username);
        if (srv.ledgers[owner]) ledgers[x.username] = hideSens ? maskLedger(srv.ledgers[owner]) : srv.ledgers[owner];
        /* 多台账账号的个人台账：单独一个键，汇总时作为独立数据集 */
        if (hasMulti(x)) {
          const p = srv.ledgers[mineKey(x.username)];
          if (p) ledgers[mineKey(x.username)] = hideSens ? maskLedger(p) : p;
        }
      });
    } else if (srv.ledgers[dataOwner(u.username)]) {
      ledgers[u.username] = hideSens ? maskLedger(srv.ledgers[dataOwner(u.username)]) : srv.ledgers[dataOwner(u.username)];
      if (hasMulti(u) && srv.ledgers[mineKey(u.username)]) {
        ledgers[mineKey(u.username)] = hideSens ? maskLedger(srv.ledgers[mineKey(u.username)]) : srv.ledgers[mineKey(u.username)];
      }
    } else if (hasMulti(u) && srv.ledgers[mineKey(u.username)]) {
      ledgers[mineKey(u.username)] = hideSens ? maskLedger(srv.ledgers[mineKey(u.username)]) : srv.ledgers[mineKey(u.username)];
    }
    const view = viewOf(u);
    return {
      user: view,
      users: isAdmin ? srv.users.map(viewOf) : [view],
      ledgers: ledgers,
      admin: isAdmin,
      canWrite: isAdmin || (u.perm !== 'ro'),
      /* 前端据 ledger.multi 显示「公共 / 我的」切换 */
      ledger: { multi: hasMulti(u), mineKey: mineKey(u.username), shareFrom: u.shareFrom || '', sharedTo: sharedTo(u) },
      token: TOKEN,
      attachMax: 20 * 1024 * 1024,
      /* 内网服务端会把 Office 附件转 PDF 做原样预览；公网 Worker 没有这个能力 */
      officePreview: !!opts.officePreview,
      authServers: isAdmin ? srv.servers.map(serverView) : []
    };
  };

  /* 认证服务器脱敏视图：密钥只给 hasSecret / secretKeys 标记（与两版真实服务端同口径） */
  const STUB_SSO_TYPES = ['oidc', 'oauth2', 'saml', 'cas', 'ticket', 'header'];
  const STUB_SSO_SECRETS = ['clientSecret', 'sharedSecret', 'headerSecret', 'spKey'];
  function serverView(s) {
    const cfg = s.cfg || {};
    const sso = STUB_SSO_TYPES.indexOf(s.type) >= 0;
    const out = {
      id: s.id, name: s.name, type: s.type, sso: sso, host: s.host, port: s.port,
      enabled: s.enabled !== false,
      createdAt: '2026-01-01', updatedAt: '',
      userCount: srv.users.filter(u => sidsOf(u).indexOf(s.id) >= 0).length,
      hasSecret: !!cfg.secret || STUB_SSO_SECRETS.some(k => !!cfg[k]),
      secretKeys: sso ? STUB_SSO_SECRETS.filter(k => !!cfg[k]) : [],
      cfg: null
    };
    if (sso) {
      const c = {};
      Object.keys(cfg).forEach(k => { if (STUB_SSO_SECRETS.indexOf(k) < 0) c[k] = cfg[k]; });
      out.cfg = c;
    } else {
      out.cfg = {
        timeout: cfg.timeout || 5, nasId: cfg.nasId || '', plain: cfg.plain || 0,
        bindPattern: cfg.bindPattern || '', baseDn: cfg.baseDn || '', userAttr: cfg.userAttr || '',
        tls: cfg.tls || 0, verifyTls: cfg.verifyTls || 0
      };
    }
    return out;
  }
  /* 桩里的「远程认证」：只要口令等于 remote-ok 就算通过，否则拒绝。
     桩不跑真实网络协议（那部分见 tests/test-protocols.mjs 与 test-worker-api.mjs）。 */
  const REMOTE_PASSWORD = opts.remotePassword || 'remote-ok';

  /* 台账 diff 日志（与两版真实服务端同口径，供用例断言 actor / 明细） */
  const FL = { name: '客户名称', regionId: '所属区域', province: '省份', city: '城市', addr: '地址',
    lng: '经度', lat: '纬度', freq: '巡检频率', contact: '联系人', phone: '联系电话', note: '备注',
    by: '巡检人', date: '巡检日期', mode: '巡检方式', result: '巡检结果' };
  const fmtV = (v) => (v === undefined || v === null || v === '') ? '空' : String(v);
  const byIdM = (arr) => { const m = {}; (arr || []).forEach(x => { if (x && x.id) m[x.id] = x; }); return m; };
  function diffLogs(oldD, newD) {
    const out = [];
    oldD = oldD || { regions: [], customers: [], visits: [] };
    const cname = (d, id) => { const c = (d.customers || []).filter(x => x.id === id)[0]; return c ? c.name : id; };
    const oc = byIdM(oldD.customers), nc = byIdM(newD.customers);
    Object.keys(nc).forEach(id => {
      if (!oc[id]) { out.push({ kind: 'customer', action: 'add', target: nc[id].name || id, detail: '' }); return; }
      const df = [];
      Object.keys(nc[id]).forEach(k => {
        if (JSON.stringify(oc[id][k]) !== JSON.stringify(nc[id][k])) df.push((FL[k] || k) + '：' + fmtV(oc[id][k]) + ' → ' + fmtV(nc[id][k]));
      });
      if (df.length) out.push({ kind: 'customer', action: 'update', target: nc[id].name || id, detail: df.join('；') });
    });
    Object.keys(oc).forEach(id => { if (!nc[id]) out.push({ kind: 'customer', action: 'delete', target: oc[id].name || id, detail: '' }); });
    const ov = byIdM(oldD.visits), nv = byIdM(newD.visits);
    Object.keys(nv).forEach(id => {
      const v = nv[id], label = cname(newD, v.customerId) + ' · ' + (v.date || '');
      if (!ov[id]) { out.push({ kind: 'visit', action: 'add', target: label, detail: v.by ? '巡检人 ' + v.by : '' }); return; }
      const df = [];
      Object.keys(v).forEach(k => {
        if (JSON.stringify(ov[id][k]) !== JSON.stringify(v[k])) df.push((FL[k] || k) + '：' + fmtV(ov[id][k]) + ' → ' + fmtV(v[k]));
      });
      if (df.length) out.push({ kind: 'visit', action: 'update', target: label, detail: df.join('；') });
    });
    Object.keys(ov).forEach(id => {
      if (!nv[id]) out.push({ kind: 'visit', action: 'delete', target: cname(oldD, ov[id].customerId) + ' · ' + (ov[id].date || ''), detail: '' });
    });
    const org = byIdM(oldD.regions), nrg = byIdM(newD.regions);
    Object.keys(nrg).forEach(id => {
      if (!org[id]) out.push({ kind: 'region', action: 'add', target: nrg[id].name || id, detail: '' });
    });
    Object.keys(org).forEach(id => { if (!nrg[id]) out.push({ kind: 'region', action: 'delete', target: org[id].name || id, detail: '' }); });
    return out;
  }
  const pushLogs = (owner, actor, oldData, newData) => {
    const list = oldData ? diffLogs(oldData, newData) : [{ kind: 'init', action: 'add', target: '台账', detail: '初始化台账' }];
    if (!list.length) return;
    const at = new Date().toISOString();
    list.forEach(l => srv.logs.push({
      username: owner, actor: actor, kind: l.kind, action: l.action, target: l.target || '', detail: l.detail || '', at: at
    }));
  };

  function route(p, method, body) {
    /* 免认证登录：登录页拉入口清单 → 回跳票据兑换会话 */
    if (p === '/auth/sso/sources' && method === 'GET') {
      return ok({
        sources: srv.servers.filter(s => STUB_SSO_TYPES.indexOf(s.type) >= 0 && s.enabled !== false)
          .map(s => ({ id: s.id, name: s.name, type: s.type, label: s.type.toUpperCase() }))
      });
    }
    if (p === '/auth/sso/exchange' && method === 'POST') {
      /* 桩约定：ticket 就是用户名，便于用例直接指定「谁回调成功」 */
      const u = findUser(String(body.ticket || ''));
      if (!u) return bad('登录票据已失效，请重新登录。', 401);
      me = u.username;
      window.sessionStorage.setItem(TOKEN_KEY, TOKEN);
      const b = bundle(u);
      b.sso = true;
      return ok(b);
    }
    if (p === '/auth/login' && method === 'POST') {      const u = findUser(body.username);
      if (!u) return bad('用户名或密码不正确。', 401);
      const src = u.source || 'local';
      const ids = sidsOf(u);
      if (!ids.length) {
        if (H.hashPwd(String(body.password || ''), u.salt) !== u.pwd) return bad('用户名或密码不正确。', 401);
      } else {
        const list = ids.map(id => srv.servers.filter(x => x.id === id)[0]).filter(Boolean);
        const pw = list.filter(x => x.enabled !== false && !x.sso);
        if (!pw.length) return bad('该账号使用「' + ((list[0] && list[0].type) || src) + '」免认证登录，请使用登录页的「统一身份登录」入口。', 400);
        if (String(body.password || '') !== REMOTE_PASSWORD) return bad('用户名或密码不正确。', 401);
      }
      if ((u.status || 'active') !== 'active') return bad('该账号已停用，请联系超级管理员。', 403);
      /* 与两版真实服务端同口径：远程账号口令由认证服务器掌管，登录成功即校正
         历史遗留的 mustChange=true（否则登录后弹改密弹窗且永远无法完成） */
      if (ids.length && u.mustChange) u.mustChange = false;
      me = u.username;
      window.sessionStorage.setItem(TOKEN_KEY, TOKEN);
      return ok(bundle(u));
    }

    /* 附件读取：公开（<img>/<iframe> 带不了 Authorization），id 不可猜 */
    const ma = /^\/attach\/([A-Za-z0-9]+)$/.exec(p);
    if (ma && (method === 'GET' || method === 'HEAD')) {
      const rec = srv.attachments[ma[1]];
      if (!rec) return jsonRes({ ok: false, error: '附件已删除' }, 404);
      return new Response(Buffer.from(rec.data, 'base64'), {
        status: 200,
        headers: { 'content-type': rec.mime }
      });
    }

    /* Office 附件转 PDF（内网容器装了 LibreOffice 才有）。
       桩不真跑转换，只按 officePreview 开关回一个占位 PDF，
       用于验证前端「能用则切原样视图、不能用则回落本地解析」。 */
    const mpv = /^\/preview\/([A-Za-z0-9]+)$/.exec(p);
    if (mpv && (method === 'GET' || method === 'HEAD')) {
      if (!opts.officePreview) return jsonRes({ ok: false, error: '该类型无需转换' }, 400);
      if (!srv.attachments[mpv[1]]) return jsonRes({ ok: false, error: '附件已删除' }, 404);
      return new Response(method === 'HEAD' ? null : Buffer.from('%PDF-1.4\n%%EOF\n'), {
        status: 200,
        headers: { 'content-type': 'application/pdf' }
      });
    }

    const auth = currentUser();
    if (!auth) return bad('登录已失效，请重新登录。', 401);

    if (p === '/attach' && method === 'POST') {
      if (auth.role !== 'admin' && auth.perm === 'ro' && !hasMulti(auth)) return bad('当前账号为只读权限，不能上传附件。', 403);
      const data = String(body.data || '');
      if (!data) return bad('附件内容为空');
      const size = Buffer.from(data, 'base64').length;
      const id = 'att' + (Object.keys(srv.attachments).length + 1) + Date.now().toString(36);
      srv.attachments[id] = {
        id: id, name: String(body.name || 'file'), mime: String(body.mime || 'application/octet-stream'),
        size: size, data: data, owner: auth.username
      };
      return ok({ id: id, name: srv.attachments[id].name, mime: srv.attachments[id].mime, size: size, url: '/api/attach/' + id });
    }
    const md = /^\/attach\/([A-Za-z0-9]+)$/.exec(p);
    if (md && method === 'DELETE') {
      if (!srv.attachments[md[1]]) return ok({ removed: false });
      delete srv.attachments[md[1]];
      return ok({ removed: true });
    }

    if (p === '/auth/me' && method === 'GET') return ok(bundle(auth));
    if (p === '/auth/logout') { ls.removeItem(TOKEN_KEY); window.sessionStorage.removeItem(TOKEN_KEY); me = null; return ok(null); }

    if (p === '/auth/password' && method === 'POST') {
      if ((auth.source || 'local') !== 'local') return bad('该账号使用远程认证，密码请到对应的认证系统修改。', 400);
      if (H.hashPwd(String(body.oldPassword || ''), auth.salt) !== auth.pwd) return bad('当前密码不正确');
      auth.salt = 'salt-' + auth.username + '-new';
      auth.pwd = H.hashPwd(String(body.newPassword || ''), auth.salt);
      auth.mustChange = false;
      writeMirror();
      return ok(null);
    }

    /* CRM 台账关联（超管）：配置 / 连通性 / 手动检索 / 状态列表 */
    if (p === '/crm/config' && method === 'GET') {
      if (auth.role !== 'admin') return bad('仅超级管理员可查看 CRM 配置', 403);
      const c = srv.crmConfig;
      return ok({
        configured: !!(c.loginName && c.password), loginName: c.loginName,
        intervalHours: c.intervalHours, lastSyncAt: '', lastResult: null, running: false
      });
    }
    if (p === '/crm/config' && method === 'PUT') {
      if (auth.role !== 'admin') return bad('仅超级管理员可修改 CRM 配置', 403);
      if (body.loginName !== undefined) srv.crmConfig.loginName = String(body.loginName || '').trim();
      if (body.password) srv.crmConfig.password = String(body.password);
      if (body.intervalHours) srv.crmConfig.intervalHours = Math.max(1, Math.min(168, Number(body.intervalHours) || 12));
      return ok({ configured: !!(srv.crmConfig.loginName && srv.crmConfig.password) });
    }
    if (p === '/crm/test' && method === 'POST') {
      if (auth.role !== 'admin') return bad('仅超级管理员可测试 CRM 连通性', 403);
      /* 密码留空沿用已保存值（与真实服务端同口径） */
      const pwd = body.password !== undefined ? String(body.password) : srv.crmConfig.password;
      if (!body.loginName || !pwd) return bad('请先填写 CRM 账号与密码');
      return ok({ ok: true, oppCount: 2, message: '连通正常：登录成功，拉取到 2 条商机' });
    }
    if (p === '/crm/sync' && method === 'POST') {
      if (auth.role !== 'admin') return bad('仅超级管理员可触发 CRM 检索', 403);
      return ok({ started: true });
    }
    /* 客户名候选：按 name / raw 过滤，空关键字只回总数（与真实服务端同口径） */
    if (p.indexOf('/crm/projects') === 0 && method === 'GET') {
      if (srv.crmProjectsFail) return bad('接口不存在', 404);   /* 模拟公网版无此接口 */
      const qs = p.indexOf('?') >= 0 ? p.slice(p.indexOf('?') + 1) : '';
      let kw = '';
      qs.split('&').forEach(function (kv) {
        const i = kv.indexOf('=');
        if (i > 0 && kv.slice(0, i) === 'q') kw = decodeURIComponent(kv.slice(i + 1));
      });
      const all = srv.crmProjects || [];
      const hit = kw ? all.filter(function (x) {
        return String(x.name || '').indexOf(kw) >= 0 || String(x.raw || '').indexOf(kw) >= 0;
      }) : [];
      return ok({ items: hit.slice(0, 30), total: all.length, q: kw });
    }
    if (p === '/crm/status' && method === 'GET') {      if (auth.role !== 'admin') return bad('仅超级管理员可查看 CRM 匹配状态', 403);
      return ok({ lastSyncAt: '', lastResult: null, running: !!(srv.crmProgress && srv.crmProgress.running),
        progress: srv.crmProgress || null, items: [] });
    }

    /* 区域统计：读 = 超管 + stat_visible 账号；触发检索 = 仅超管 */
    if (p.indexOf('/crm/stat/') === 0) {
      const canRead = auth.role === 'admin' || !!auth.statVisible;
      const pathOnly0 = p.split('?')[0];
      if (pathOnly0 === '/crm/stat/run' || pathOnly0 === '/crm/stat/stop') {
        if (auth.role !== 'admin') return bad('仅超级管理员可触发区域统计检索', 403);
      } else if (!canRead) {
        return bad('没有区域统计的查看权限', 403);
      }
      if (!srv.crmStat) srv.crmStat = { regions: [], cache: {}, progress: null, region: '' };
      const st = srv.crmStat;
      const qs = p.split('?')[1] || '';
      const pathOnly = p.split('?')[0];
      const q = new URLSearchParams(qs);
      if (pathOnly === '/crm/stat/meta' && method === 'GET') {
        const cached = Object.keys(st.cache || {}).map(k => ({
          region: k, updatedAt: st.cache[k].updatedAt || '', stats: st.cache[k].stats || null
        }));
        return ok({
          regions: st.regions || [], cached: cached,
          running: !!(st.progress && st.progress.running), region: st.region || '', progress: st.progress || null
        });
      }
      if (pathOnly === '/crm/stat/data' && method === 'GET') {
        const region = q.get('region') || '';
        const d = (st.cache || {})[region];
        return ok(d ? Object.assign({ found: true, region: region }, d) : { found: false, region: region });
      }
      if (pathOnly === '/crm/stat/run' && method === 'POST') {
        const region = String(body.region || '').trim();
        if (!region) return bad('请选择区域名称');
        st.region = region;
        st.progress = {
          running: true, region: region, stage: 'devices', message: '正在拉取项目维保（0/2）：A项目',
          done: 0, total: 2, current: 'A项目', startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(), finishedAt: '', ok: null, error: ''
        };
        return ok({ started: true, progress: st.progress });
      }
      if (pathOnly === '/crm/stat/status' && method === 'GET') {
        return ok({ running: !!(st.progress && st.progress.running), region: st.region || '', progress: st.progress || null });
      }
      /* 停止：协作式中断 → 立刻产出「部分结果」终态（真实服务端是当前项目拉完才收尾） */
      if (pathOnly === '/crm/stat/stop' && method === 'POST') {
        if (!st.progress || !st.progress.running) {
          return ok({ stopping: false, message: '当前没有正在进行的检索' });
        }
        const region = st.region || st.progress.region || '';
        const cur = (st.cache || {})[region];
        if (cur) {
          cur.partial = true;
          cur.scanned = 1;
          cur.total = 2;
        }
        st.progress = {
          running: false, ok: true, cancelled: true, stage: 'stopped', region: region,
          message: '已停止：保留已扫的 1/2 个项目，3 台设备（部分结果）',
          done: 1, total: 2, devices: 3,
          startedAt: st.progress.startedAt, updatedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(), error: ''
        };
        return ok({ stopping: true, region: region, progress: st.progress });
      }
    }

    /* CRM 现网信息快照：与两版真实服务端同口径 —— crm_visible=0 时只回「维护人A = 本人」的项目
       （我负责的项目对全员开放，2026-11-06） */
    if (p === '/crm/data' && method === 'GET') {
      const mineOnly = !auth.crmVisible && auth.role !== 'admin';
      const all = srv.crmMatches || {};
      const matches = {};
      const wantMine = (p.split('?')[1] || '').indexOf('mine=1') >= 0;
      let allow = null;
      if (auth.role !== 'admin') {
        allow = {};
        ((srv.ledgers[ledgerKeyOf(auth.username, wantMine)] || {}).customers || []).forEach(c => { if (c && c.name) allow[c.name] = true; });
      }
      const myName = String(auth.nameCn || '').trim();
      Object.keys(all).forEach(k => {
        if (allow && !allow[k]) return;
        const m = all[k] || {};
        if (mineOnly) {
          const owner = String((m.opp && m.opp['维护人A']) || '').trim();
          if (!myName || m.status !== 'ok' || owner !== myName) return;
        }
        matches[k] = m;
      });
      return ok({ crmVisible: !mineOnly, mineOnly: mineOnly, matches: matches, nameCn: myName });
    }

    if (p === '/ledger' && method === 'GET') return ok(bundle(auth));
    if (p === '/ledger' && method === 'PUT') {
      /* mine=true：写「我的台账」，只属于本人，恒可写（不受只读限制） */
      const wantMine = !!body.mine;
      if (!wantMine && auth.role !== 'admin' && auth.perm === 'ro') return bad('当前账号为只读权限，不能修改台账。', 403);
      const scope = String(body.scope || (wantMine ? auth.username : '')).toLowerCase();
      if (auth.role !== 'admin' && scope !== auth.username) return bad('无权写入该账号的台账', 403);
      if (wantMine && !hasMulti(auth)) return bad('当前账号没有多台账权限', 403);
      const owner = ledgerKeyOf(scope, wantMine);
      const newData = body.data || { regions: [], customers: [], visits: [] };
      /* 借入方（引用他人数据）不得删除客户：旧有新无即视为删除请求 */
      if (auth.role !== 'admin' && auth.shareFrom && !wantMine) {
        const newIds = {};
        (newData.customers || []).forEach(c => { if (c && c.id) newIds[c.id] = 1; });
        const gone = ((srv.ledgers[owner] && srv.ledgers[owner].customers) || [])
          .filter(c => c && c.id && !newIds[c.id]);
        if (gone.length) return bad('当前台账由他人共享，不能删除客户（' + (gone[0].name || '未命名') + '）。', 403);
      }
      /* 敏感字段隐藏的账号：已存在客户的 contact/phone 回填库内原值（防 **** 写回） */
      if (auth.hideSensitive) {
        const om = {};
        ((srv.ledgers[owner] && srv.ledgers[owner].customers) || []).forEach(c => { if (c && c.id) om[c.id] = c; });
        const stripMask = v => /^\*{2,}$/.test(String(v == null ? '' : v).trim()) ? '' : v;
        newData.customers = (newData.customers || []).map(c => {
          if (!c) return c;
          if (c.id && om[c.id]) {
            return Object.assign({}, c, {
              contact: om[c.id].contact || '', phone: om[c.id].phone || ''
            });
          }
          return Object.assign({}, c, { contact: stripMask(c.contact), phone: stripMask(c.phone) });
        });
      }
      const oldData = srv.ledgers[owner] || null;
      srv.ledgers[owner] = newData;
      pushLogs(owner, auth.username, oldData, srv.ledgers[owner]);
      ls.setItem(DATA_PREFIX + owner, JSON.stringify(srv.ledgers[owner]));
      return ok({ scope: scope, mine: wantMine });
    }

    /* 数据变更日志：按数据归属查询（共享数据集共用一份历史；mine=1 查个人台账） */
    if (p.split('?')[0] === '/logs' && method === 'GET') {
      const qp = new URLSearchParams(p.split('?')[1] || '');
      const req = String(qp.get('username') || auth.username).toLowerCase();
      if (!findUser(req)) return bad('用户不存在', 404);
      const wantMine = qp.get('mine') === '1';
      if (wantMine && auth.role !== 'admin' && !hasMulti(auth)) return bad('当前账号没有多台账权限', 403);
      /* 共享数据集按归属解析：成员查看归属者的日志与查看本人日志等价（与 Worker 版一致） */
      if (auth.role !== 'admin' && !wantMine && dataOwner(req) !== dataOwner(auth.username)) return bad('无权查看该账号的数据日志', 403);
      if (auth.role !== 'admin' && wantMine && req !== auth.username) return bad('无权查看该账号的数据日志', 403);
      const owner = ledgerKeyOf(req, wantMine);
      return ok({ owner: owner, logs: srv.logs.filter(l => l.username === owner).slice(-300).reverse() });
    }

    /* --- 认证服务器（远程用户） --- */
    if (p === '/auth-servers' && method === 'GET') {
      if (auth.role !== 'admin') return bad('仅超级管理员可查看认证服务器', 403);
      return ok({ servers: srv.servers.map(serverView) });
    }
    if (p === '/auth-servers' && method === 'POST') {
      if (auth.role !== 'admin') return bad('仅超级管理员可新增认证服务器', 403);
      if (!body.name) return bad('请填写认证源名称');
      /* 免认证登录源：host 由各协议地址解析，必填项按类型区分 */
      if (STUB_SSO_TYPES.indexOf(body.type) >= 0) {
        const c = body.cfg || {};
        if (body.type === 'oidc' && !c.issuer) return bad('OIDC 需要填写 Issuer');
        if (body.type === 'oidc' && !c.clientSecret) return bad('OIDC 需要填写 Client Secret');
        if (body.type === 'oauth2' && !c.authorizeUrl) return bad('请填写授权地址');
        if (body.type === 'saml' && !c.idpSsoUrl && !c.idpMetadataUrl) return bad('SAML 需填写 IdP SSO 地址');
        if (body.type === 'cas' && !c.casServerUrl) return bad('请填写 CAS 服务器地址');
        if (body.type === 'ticket' && !c.ticketValidateUrl) return bad('请填写票据校验地址');
        const m = /^https?:\/\/([^\/:?#]+)/i.exec(c.issuer || c.authorizeUrl || c.idpSsoUrl || c.casServerUrl || c.ticketValidateUrl || '');
        const id = 'srv' + (srv.servers.length + 1);
        srv.servers.push({
          id: id, name: body.name, type: body.type, host: m ? m[1] : '', port: 0,
          enabled: body.enabled === 0 ? false : true, cfg: c
        });
        return ok({ server: serverView(srv.servers[srv.servers.length - 1]) });
      }
      if (!body.host) return bad('请填写服务器地址');
      const type = ['radius', 'tacacs', 'ldap'].indexOf(body.type) >= 0 ? body.type : '';
      if (!type) return bad('认证类型需为 RADIUS / TACACS+ / LDAP 之一');
      const cfg = body.cfg || {};
      if (type !== 'ldap' && !cfg.secret) return bad('RADIUS / TACACS+ 需要填写共享密钥（secret）');
      const id = 'srv' + (srv.servers.length + 1);
      srv.servers.push({
        id: id, name: body.name, type: type, host: body.host,
        port: body.port || (type === 'radius' ? 1812 : (type === 'tacacs' ? 49 : 389)),
        enabled: body.enabled === 0 ? false : true, cfg: cfg
      });
      return ok({ server: serverView(srv.servers[srv.servers.length - 1]) });
    }
    /* 免认证源自检：桩不发起网络探测，只回固定步骤 */
    if (p === '/auth-servers/probe' && method === 'POST') {
      if (auth.role !== 'admin') return bad('仅超级管理员可自检免认证源', 403);
      if (!body.name) return bad('请填写认证源名称');
      if (STUB_SSO_TYPES.indexOf(body.type) < 0) return bad('该类型是口令校验型，请用「测试」校验账号口令');
      return ok({ ok: true, steps: [{ label: '参数自洽性', ok: true, detail: '桩：不发起网络探测' }] });
    }
    if (p === '/auth-servers/test' && method === 'POST') {
      if (auth.role !== 'admin') return bad('仅超级管理员可测试认证服务器', 403);
      if (!body.username || !body.password) return bad('请填写用于测试的账号与密码');
      const okAuth = String(body.password) === REMOTE_PASSWORD;
      return ok({ ok: okAuth, code: okAuth ? 'accept' : 'reject', message: okAuth ? '认证通过' : '认证被拒绝（用户名或密码不正确）' });
    }
    const msv = /^\/auth-servers\/([A-Za-z0-9_-]{4,40})$/.exec(p);
    if (msv) {
      if (auth.role !== 'admin') return bad('仅超级管理员可修改认证服务器', 403);
      const s = srv.servers.filter(x => x.id === msv[1])[0];
      if (!s) return bad('认证服务器不存在', 404);
      if (method === 'PATCH') {
        ['name', 'type', 'host', 'port', 'enabled'].forEach(k => { if (body[k] != null) s[k] = body[k]; });
        if (body.cfg) {
          const cfg = Object.assign({}, s.cfg);
          Object.keys(body.cfg).forEach(k => { cfg[k] = body.cfg[k]; });
          s.cfg = cfg;
        }
        return ok({ server: serverView(s) });
      }
      if (method === 'DELETE') {
        const n = srv.users.filter(u => sidsOf(u).indexOf(s.id) >= 0).length;
        if (n > 0) return bad('仍有 ' + n + ' 个账号使用该认证服务器，请先改绑或删除这些账号');
        srv.servers = srv.servers.filter(x => x.id !== s.id);
        return ok(null);
      }
    }

    /* ---------- AI 分析报告（2026-12-25） ---------- */
    const aiOn = auth.role === 'admin' || !!auth.aiEnabled;
    const aiPath = p.split('?')[0];
    if (aiPath === '/ai/status' && method === 'GET') {
      const c = srv.ai.config;
      const def = srv.ai.prompts.filter(x => x.isDefault)[0] || null;
      return ok({
        enabled: aiOn, admin: auth.role === 'admin', configured: !!(c.baseUrl && c.model), model: c.model || '',
        defaultPrompt: def ? { id: def.id, name: def.name } : null, promptCount: srv.ai.prompts.length
      });
    }
    if (aiPath === '/ai/config') {
      if (auth.role !== 'admin') return bad('仅超级管理员可查看 AI 接口配置', 403);
      const c = srv.ai.config;
      const view = () => ({
        baseUrl: c.baseUrl, model: c.model, provider: c.provider || '', temperature: c.temperature, maxTokens: c.maxTokens, timeoutSec: c.timeoutSec,
        configured: !!(c.baseUrl && c.model), hasKey: !!c.apiKey,
        keyHint: c.apiKey ? ('已设置（尾号 ' + c.apiKey.slice(-4) + '）') : '未设置',
        providers: srv.ai.providers.map(p => {
          const cc = c.models && c.models[p.id];
          const fetched = cc && Array.isArray(cc.list) ? cc.list : [];
          const merged = [];
          (p.models || []).concat(fetched).forEach(m => { if (m && merged.indexOf(m) < 0) merged.push(m); });
          return Object.assign({}, p, {
            models: merged, builtinCount: (p.models || []).length,
            fetchedCount: fetched.length, fetchedAt: (cc && cc.at) || ''
          });
        })
      });
      if (method === 'GET') return ok(view());
      if (method === 'PUT') {
        if (body.baseUrl !== undefined) c.baseUrl = String(body.baseUrl || '').trim().replace(/\/+$/, '');
        if (body.apiKey !== undefined && String(body.apiKey).trim()) c.apiKey = String(body.apiKey).trim();
        else if (body.clearKey) c.apiKey = '';
        if (body.model !== undefined) c.model = String(body.model || '').trim();
        if (body.provider !== undefined) c.provider = String(body.provider || '').trim();
        if (body.temperature !== undefined) c.temperature = Number(body.temperature);
        if (body.maxTokens !== undefined) c.maxTokens = Number(body.maxTokens);
        if (body.timeoutSec !== undefined) c.timeoutSec = Number(body.timeoutSec);
        srv.calls.push({ path: p, method: method, body: body });
        return ok(view());
      }
      return bad('方法不支持', 405);
    }
    if (aiPath === '/ai/models/sync' && method === 'POST') {
      if (auth.role !== 'admin') return bad('仅超级管理员可更新模型列表', 403);
      if (srv.ai.syncFail) return bad('拉取模型列表失败（401）：mock invalid key', 502);
      const pid = String(body.provider || srv.ai.config.provider || 'custom');
      const pv = srv.ai.providers.filter(x => x.id === pid)[0] || srv.ai.providers[0];
      const list = srv.ai.syncModels.slice();
      srv.ai.config.models = srv.ai.config.models || {};
      srv.ai.config.models[pid] = { list: list, at: '2026-12-25T16:00:00.000Z' };
      srv.calls.push({ path: aiPath, method: method, body: body });
      return ok({
        provider: pid, fetched: list.length, fetchedAt: '2026-12-25T16:00:00.000Z',
        models: (pv.models || []).concat(list.filter(m => (pv.models || []).indexOf(m) < 0))
      });
    }
    if (aiPath === '/ai/test' && method === 'POST') {
      if (auth.role !== 'admin') return bad('仅超级管理员可测试 AI 接口', 403);
      const c = srv.ai.config;
      if (!(body.baseUrl || c.baseUrl) || !(body.model || c.model)) return bad('请先填写接口地址与模型名称');
      if (srv.ai.testFail) return bad('连接失败：mock 不可达', 502);
      return ok({ reply: '连接正常', latencyMs: 12 });
    }
    if (aiPath === '/ai/prompts' && method === 'GET') {
      if (!aiOn) return bad('没有使用 AI 分析的权限', 403);
      const sorted = srv.ai.prompts.slice().sort((a, b) => (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0));
      return ok({ items: sorted.map(x => Object.assign({}, x)) });
    }
    if (aiPath === '/ai/prompts' && method === 'POST') {
      if (auth.role !== 'admin') return bad('仅超级管理员可维护提示词版本', 403);
      const name = String(body.name || '').trim();
      const content = String(body.content || '').trim();
      if (!name) return bad('请填写版本名称');
      if (content.length < 10) return bad('提示词内容过短（至少 10 个字）');
      const wantDef = !!body.isDefault || !srv.ai.prompts.length;
      if (wantDef) srv.ai.prompts.forEach(x => { x.isDefault = false; });
      const id = 'p' + Date.now().toString(36) + srv.ai.prompts.length;
      srv.ai.prompts.push({ id: id, name: name, content: content, isDefault: wantDef, updatedAt: '2026-12-25T10:00:00.000Z', updatedBy: auth.username });
      srv.calls.push({ path: p, method: method, body: body });
      return ok({ id: id, isDefault: wantDef });
    }
    const mpr = /^\/ai\/prompts\/([A-Za-z0-9_-]+)$/.exec(aiPath);
    if (mpr) {
      if (auth.role !== 'admin') return bad('仅超级管理员可维护提示词版本', 403);
      const row = srv.ai.prompts.filter(x => x.id === mpr[1])[0];
      if (!row) return bad('提示词版本不存在', 404);
      if (method === 'PUT') {
        if (body.name !== undefined && String(body.name).trim()) row.name = String(body.name).trim();
        if (body.content !== undefined && String(body.content).trim()) row.content = String(body.content).trim();
        if (body.isDefault === true) { srv.ai.prompts.forEach(x => { x.isDefault = false; }); row.isDefault = true; }
        else if (body.isDefault === false) row.isDefault = false;
        row.updatedAt = '2026-12-25T11:00:00.000Z';
        return ok({ id: row.id, isDefault: !!row.isDefault });
      }
      if (method === 'DELETE') {
        if (row.isDefault) return bad('默认版本不能删除，请先把其他版本设为默认');
        srv.ai.prompts = srv.ai.prompts.filter(x => x.id !== row.id);
        return ok({ deleted: true });
      }
    }
    const mpd = /^\/ai\/prompts\/([A-Za-z0-9_-]+)\/default$/.exec(aiPath);
    if (mpd && method === 'POST') {
      if (auth.role !== 'admin') return bad('仅超级管理员可设置默认提示词', 403);
      const row = srv.ai.prompts.filter(x => x.id === mpd[1])[0];
      if (!row) return bad('提示词版本不存在', 404);
      srv.ai.prompts.forEach(x => { x.isDefault = false; });
      row.isDefault = true;
      return ok({ id: row.id, isDefault: true });
    }
    if (aiPath === '/ai/analyze' && method === 'POST') {
      if (!aiOn) return bad('没有使用 AI 分析的权限', 403);
      const c = srv.ai.config;
      if (!(c.baseUrl && c.model)) return bad('AI 接口尚未配置，请联系超级管理员');
      const cid = String(body.customerId || '');
      const vids = (Array.isArray(body.visitIds) ? body.visitIds : []).map(x => {
        const s = String(x || '');
        const j = s.lastIndexOf('::');
        return j > 0 ? s.slice(j + 2) : s;
      }).filter(Boolean);
      if (!vids.length) return bad('请至少选择一条登记记录');
      const tgt = aiResolveTarget(auth, body.scope, cid, body.mine);
      if (!tgt) return bad('无权分析该台账的项目', 403);
      const led = srv.ledgers[tgt.ledgerKey] || { regions: [], customers: [], visits: [] };
      const cust = (led.customers || []).filter(x => x.id === tgt.rawId)[0];
      if (!cust) return bad('项目不存在（台账可能已更新，请刷新页面）', 404);
      const visits = (led.visits || []).filter(v => v.customerId === tgt.rawId && vids.indexOf(v.id) >= 0)
        .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
      if (!visits.length) return bad('所选登记记录不存在（可能已被删除）', 404);
      let pText = '', pId = '', pName = '';
      if (body.promptText !== undefined && String(body.promptText || '').trim()) {
        pText = String(body.promptText).trim(); pName = '自定义提示词';
      } else {
        const row = (body.promptId ? srv.ai.prompts.filter(x => x.id === body.promptId)[0] : null)
          || srv.ai.prompts.filter(x => x.isDefault)[0];
        if (!row) return bad('尚未配置默认提示词，请先在「AI 分析配置」中设置');
        pId = row.id; pName = row.name; pText = row.content;
      }
      if (srv.ai.analyzeFail) return bad('AI 分析失败：接口返回 500：mock upstream boom', 502);
      const id = 'r' + Date.now().toString(36) + srv.ai.reports.length;
      const content = '## 一、项目概况\n- ' + cust.name + '：共分析 ' + visits.length + ' 条登记记录\n\n## 五、后续建议\n1. 建议一';
      const rep = {
        id: id, username: auth.username, customerId: tgt.canonical, customerName: cust.name,
        visitIds: visits.map(v => v.id), visitCount: visits.length, promptId: pId, promptName: pName,
        promptText: pText, model: c.model, content: content, createdAt: '2026-12-25T10:30:00.000Z'
      };
      srv.ai.reports.unshift(rep);
      srv.calls.push({ path: p, method: method, body: body });
      return ok({ report: rep });
    }
    if (aiPath === '/ai/reports' && method === 'GET') {
      if (!aiOn) return bad('没有使用 AI 分析的权限', 403);
      const qs = p.indexOf('?') >= 0 ? p.slice(p.indexOf('?') + 1) : '';
      let cid = '', scopeQ = '';
      qs.split('&').forEach(function (kv) {
        const i = kv.indexOf('=');
        if (i <= 0) return;
        const k = kv.slice(0, i), v = decodeURIComponent(kv.slice(i + 1));
        if (k === 'customerId') cid = v;
        else if (k === 'scope') scopeQ = v;
      });
      if (cid) {
        const qt = aiResolveTarget(auth, scopeQ, cid, false);
        cid = qt ? qt.canonical : cid;
      }
      const items = srv.ai.reports
        .filter(x => x.username === auth.username && (!cid || x.customerId === cid))
        .map(x => ({ id: x.id, customerId: x.customerId, customerName: x.customerName, visitCount: x.visitCount,
          promptName: x.promptName, model: x.model, createdAt: x.createdAt }));
      return ok({ items: items });
    }
    const mrp = /^\/ai\/reports\/([A-Za-z0-9_-]+)$/.exec(aiPath);
    if (mrp) {
      if (!aiOn) return bad('没有使用 AI 分析的权限', 403);
      const row = srv.ai.reports.filter(x => x.id === mrp[1] && x.username === auth.username)[0];
      if (!row) return bad('报告不存在或无权查看', 404);
      if (method === 'DELETE') {
        srv.ai.reports = srv.ai.reports.filter(x => x !== row);
        return ok({ deleted: true });
      }
      if (method === 'GET') return ok({ report: row });
      return bad('方法不支持', 405);
    }

    if (p === '/users' && method === 'GET') {
      if (auth.role !== 'admin') return bad('仅超级管理员可查看用户列表', 403);
      return ok({ users: srv.users.map(viewOf) });
    }
    if (p === '/users' && method === 'POST') {
      if (auth.role !== 'admin') return bad('仅超级管理员可创建用户', 403);
      const un = String(body.username || '').toLowerCase();
      if (findUser(un)) return bad('用户名「' + un + '」已存在');
      const ids = Array.isArray(body.serverIds) ? body.serverIds.slice() : (body.serverId ? [body.serverId] : []);
      const srvs = ids.map(id => srv.servers.filter(x => x.id === id)[0]);
      if (srvs.some(x => !x)) return bad('所选认证服务器不存在');
      const s = srvs[0] || null;
      const serverId = s ? s.id : '';
      const salt = 'salt-' + un;
      /* 共享数据集：shareFrom 解析到数据归属者（避免链式），不复制数据 */
      let shareFrom = '';
      if (body.shareFrom) {
        const src = findUser(body.shareFrom);
        if (!src) return bad('要共享数据的来源用户不存在');
        shareFrom = src.shareFrom || src.username;
        if ((body.role === 'admin') && shareFrom !== un) return bad('超级管理员维护全局数据，不参与共享数据集');
      }
      /* 企业微信通知：新建时按入参落库（不传则空配置） */
      let wxNew = { enabled: false, type: 'robot', hook: '', corpid: '', secret: '', agentid: '', to: '', tpl: '', skipSelf: false };
      if (body.wx) {
        const w = applyWx(null, body.wx);
        if (w.err) return bad(w.err);
        wxNew = w.wx;
      }
      const nu = {
        id: un, username: un, name: body.name,
        role: body.role === 'admin' ? 'admin' : 'user',
        status: 'active', note: body.note || '',
        source: s ? s.type : 'local',
        perm: body.role === 'admin' ? 'rw' : (body.perm === 'ro' ? 'ro' : 'rw'),
        serverId: serverId,
        serverIds: ids,
        shareFrom: shareFrom,
        salt: salt,
        pwd: s ? '' : H.hashPwd(String(body.password || ''), salt),
        mustChange: !s, createdAt: '2026-01-01', lastLogin: '',
        sessionMins: isFinite(Number(body.sessionMins)) && Number(body.sessionMins) > 0
          ? Math.min(43200, Math.max(5, Math.round(Number(body.sessionMins)))) : 30,
        hideSensitive: !!body.hideSensitive,
        nameCn: String(body.nameCn || '').trim(),
        crmVisible: !!body.crmVisible,
        statVisible: !!body.statVisible,
        /* 多台账：处在共享关系里的非超管账号才有第二份台账（借入 = 设了共享来源；借出 = 有下家） */
        multiLedger: !!(body.role !== 'admin' && body.multiLedger &&
          (shareFrom || srv.users.some(x => (x.shareFrom || '') === un))),
        wx: wxNew,
        aiEnabled: !!body.aiEnabled
      };
      srv.users.push(nu);
      if (!shareFrom && body.data) srv.ledgers[un] = body.data;
      writeMirror();
      return ok({ user: viewOf(nu) });
    }

    /* 超管应急解锁：与真实服务端同口径，只清账号维度 */
    const mlock = /^\/users\/([^/]+)\/unlock$/.exec(p);
    if (mlock) {
      if (auth.role !== 'admin') return bad('仅超级管理员可解除登录锁定', 403);
      if (method !== 'POST') return bad('方法不支持', 405);
      const tl = findUser(decodeURIComponent(mlock[1]));
      if (!tl) return bad('用户不存在', 404);
      const was = !!(tl.loginLock && tl.loginLock.locked);
      tl.loginLock = { locked: false, leftMs: 0, fails: 0 };
      srv.calls.push({ path: p, method: method, body: body });
      return ok({ unlocked: was, leftMs: 0 });
    }

    const mwx = /^\/users\/([^/]+)\/wx-(test|log)$/.exec(p);
    if (mwx) {
      if (auth.role !== 'admin') return bad('仅超级管理员可操作企业微信通知', 403);
      const tw = findUser(decodeURIComponent(mwx[1]));
      if (!tw) return bad('用户不存在', 404);
      if (mwx[2] === 'log') return ok({ logs: (srv.wxLogs[tw.username] || []).slice(0, 10) });
      /* 支持用弹窗里尚未保存的配置测试 */
      const w = body.wx ? applyWx(tw.wx, body.wx) : { wx: tw.wx };
      if (w.err) return bad(w.err);
      if (!w.wx || !w.wx.enabled) return bad('未启用企业微信通知', 400);
      const entry = { at: '2026-10-12T10:00:00.000Z', kind: 'test', ok: 1, target: w.wx.type, summary: '测试消息', err: '' };
      (srv.wxLogs[tw.username] = srv.wxLogs[tw.username] || []).unshift(entry);
      return ok({ message: w.wx.type === 'app' ? '测试消息已发送到接收人' : '测试消息已发送到该群' });
    }

    const m = /^\/users\/([^/]+)$/.exec(p);
    if (m) {
      if (auth.role !== 'admin') return bad('仅超级管理员可修改用户', 403);
      const t = findUser(decodeURIComponent(m[1]));
      if (!t) return bad('用户不存在', 404);
      if (method === 'PATCH') {
        if (body.name != null) t.name = body.name;
        if (body.role != null) t.role = body.role === 'admin' ? 'admin' : 'user';
        if (body.status != null) t.status = body.status === 'disabled' ? 'disabled' : 'active';
        if (body.note != null) t.note = body.note;
        if (body.perm != null) t.perm = body.perm === 'ro' ? 'ro' : 'rw';
        if (body.hideSensitive !== undefined) t.hideSensitive = !!body.hideSensitive;
        if (body.nameCn !== undefined) t.nameCn = String(body.nameCn || '').trim();
        if (body.crmVisible !== undefined) t.crmVisible = !!body.crmVisible;
        if (body.statVisible !== undefined) t.statVisible = !!body.statVisible;
        if (body.aiEnabled !== undefined) t.aiEnabled = !!body.aiEnabled;
        /* 多台账：既没借入也没借出，或降级为超管时强制关闭 */
        if (body.multiLedger !== undefined) {
          t.multiLedger = !!(body.multiLedger && t.role !== 'admin' && (t.shareFrom || sharedTo(t).length));
        }
        if (t.role === 'admin' || (!(t.shareFrom || '') && !sharedTo(t).length)) t.multiLedger = false;
        /* 企业微信通知：未传表示不动；传了与库内旧值合并（密钥留空 = 不改） */
        if (body.wx !== undefined) {
          const w = applyWx(t.wx, body.wx);
          if (w.err) return bad(w.err);
          t.wx = w.wx;
        }
        /* 登录超时（分钟）：与 Worker 版 normSessionMins 同口径（5–43200，非法回退 30） */
        if (body.sessionMins !== undefined) {
          const n = Math.round(Number(body.sessionMins));
          t.sessionMins = isFinite(n) ? Math.min(43200, Math.max(5, n)) : 30;
        }
        if (body.serverIds !== undefined || body.serverId !== undefined) {
          const ids = Array.isArray(body.serverIds) ? body.serverIds.slice() : (body.serverId ? [body.serverId] : []);
          const srvs = ids.map(id => srv.servers.filter(x => x.id === id)[0]);
          if (srvs.some(x => !x)) return bad('所选认证服务器不存在');
          const s = srvs[0] || null;
          t.serverIds = ids;
          t.serverId = s ? s.id : '';
          t.source = s ? s.type : 'local';
          if (!s) t.pwd = '';
          /* 改为远程认证后本系统无法改密，遗留的强制改密标记一并清除（与真实服务端同口径） */
          if (s) t.mustChange = false;
        }
        if (body.password) {
          if ((t.source || 'local') !== 'local') return bad('远程账号不能在本地重置密码');
          t.salt = 'salt-' + t.username + '-r';
          t.pwd = H.hashPwd(String(body.password), t.salt);
          t.mustChange = true;
        }
        writeMirror();
        return ok({ user: viewOf(t) });
      }
      if (method === 'DELETE') {
        if (t.username === auth.username) return bad('不能删除当前登录账号');
        /* 共享数据集：删 owner 且有成员 → 台账转给最早成员；删成员 → 数据不动 */
        if (!(t.shareFrom || '').length) {
          const members = srv.users.filter(x => (x.shareFrom || '') === t.username);
          if (members.length) {
            const heir = members[0].username;
            if (srv.ledgers[t.username]) srv.ledgers[heir] = srv.ledgers[t.username];
            srv.logs.forEach(l => { if (l.username === t.username) l.username = heir; });
            members.forEach(x => { x.shareFrom = (x.username === heir) ? '' : heir; });
          }
        }
        srv.users = srv.users.filter(x => x.username !== t.username);
        if (!(t.shareFrom || '').length) {
          const stillMembers = srv.users.filter(x => (x.shareFrom || '') === t.username);
          if (!stillMembers.length) delete srv.ledgers[t.username];
        }
        try { ls.removeItem(DATA_PREFIX + t.username); } catch (e) {}
        writeMirror();
        return ok(null);
      }
    }
    return bad('接口不存在', 404);
  }

  window.fetch = function (url, init) {
    init = init || {};
    const path = String(url).replace(/^https?:\/\/[^/]+/, '').replace(/^\/api/, '');
    const method = (init.method || 'GET').toUpperCase();
    let body = {};
    try { body = init.body ? JSON.parse(init.body) : {}; } catch (e) { body = {}; }
    window.__SRV__.calls.push({ path: path, method: method, body: body });
    return Promise.resolve().then(() => route(path, method, body));
  };
}

function makeDom(opts) {
  opts = Object.assign({}, opts);
  const prev = opts.installGlobals;
  opts.installGlobals = function (w) {
    /* 免认证自动跳转在测试里默认不导航（jsdom 无法真正跳转）；
       用例需要断言跳转地址时，用 installGlobals 覆盖 __ssoGoHook 记录即可 */
    w.__ssoGoHook = function () {};
    installApiStub(w, opts);
    if (typeof prev === 'function') prev(w);
  };
  return H.makeDom(opts);
}

/* 等待若干个微任务/宏任务，用于等前端的异步 API 流程落地 */
function tick(n) {
  n = n || 3;
  let p = Promise.resolve();
  for (let i = 0; i < n; i++) p = p.then(() => new Promise(r => setTimeout(r, 0)));
  return p;
}

module.exports = Object.assign({}, H, {
  makeDom: makeDom,
  installApiStub: installApiStub,
  tick: tick,
  TOKEN_KEY: TOKEN_KEY
});

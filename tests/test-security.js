/* 安全加固 · 集成测试
 *
 * 覆盖本次加固的四个面：
 *   1. 响应头：CSP / frame-ancestors / nosniff / healthz 不泄露内部路径
 *   2. 登录防爆破：账号渐进锁定（5 次）、429 + Retry-After、来源 IP 限流
 *   3. 口令强度：8 位下限、弱口令拒绝
 *   4. 预览净化：script / onerror / javascript: / data:text/html 全部拦掉
 *
 * 起一个真实子进程（临时 DATA_DIR + 随机端口），跑完即销毁。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { spawn } = require('child_process');
const { JSDOM } = require('jsdom');

const DIR = path.join(__dirname, '..');
const results = [];
function check(name, cond, detail) {
  results.push([cond ? 'PASS' : 'FAIL', name, detail === undefined ? '' : String(detail)]);
}

const PORT = 18100 + Math.floor(Math.random() * 600);
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'insp-sec-'));

function req(method, p, body, token) {
  return new Promise(function (resolve) {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = {};
    if (payload) { headers['content-type'] = 'application/json'; headers['content-length'] = payload.length; }
    if (token) headers.authorization = 'Bearer ' + token;
    const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method: method, headers: headers },
      function (res) {
        const chunks = [];
        res.on('data', function (c) { chunks.push(c); });
        res.on('end', function () {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(raw); } catch (e) {}
          resolve({ status: res.statusCode, headers: res.headers, text: raw, json: json });
        });
      });
    r.on('error', function (e) { resolve({ status: 0, headers: {}, text: String(e && e.message), json: null }); });
    if (payload) r.write(payload);
    r.end();
  });
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

(async function main() {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: path.join(DIR, 'deploy/internal'),
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      APP_DIR: DIR,
      DATA_DIR: DATA,
      TLS_CERT: '/nonexistent.crt',
      TLS_KEY: '/nonexistent.key',
      NODE_OPTIONS: '--disable-warning=ExperimentalWarning'
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  srv.stdout.on('data', function (c) { log += c; });
  srv.stderr.on('data', function (c) { log += c; });

  try {
    /* 等端口就绪：最多 12 秒 */
    let up = false;
    for (let i = 0; i < 60; i++) {
      const h = await req('GET', '/healthz');
      if (h.status === 200) { up = true; break; }
      await sleep(200);
    }
    check('服务在临时目录启动', up, up ? '' : log.slice(-300));
    if (!up) throw new Error('server not up');

    /* ---------- 1. 响应头 ---------- */
    const page = await req('GET', '/inspection-dashboard.html');
    const csp = String(page.headers['content-security-policy'] || '');
    check('页面返回 200', page.status === 200, page.status);
    check('页面带 CSP', !!csp);
    check('CSP 禁止被外部页面嵌套', /frame-ancestors 'self'/.test(csp), csp.slice(0, 60));
    check('CSP 禁止 object/embed', /object-src 'none'/.test(csp));
    check('CSP 锁定 base-uri', /base-uri 'self'/.test(csp));
    check('带 X-Frame-Options', page.headers['x-frame-options'] === 'SAMEORIGIN');
    check('带 nosniff', page.headers['x-content-type-options'] === 'nosniff');

    const hz = await req('GET', '/healthz');
    check('healthz 只回存活信息', hz.json && hz.json.ok === true && hz.json.db === undefined, hz.text);
    check('healthz 不泄露数据库路径', hz.text.indexOf('inspection.db') < 0 && hz.text.indexOf(DATA) < 0, hz.text);

    const apiNoAuth = await req('GET', '/api/auth/me');
    check('未登录访问 /api/auth/me 返回 401', apiNoAuth.status === 401, apiNoAuth.status);
    check('API 响应也带 nosniff', apiNoAuth.headers['x-content-type-options'] === 'nosniff');

    /* ---------- 2. 正确登录（拿到令牌做后续用例） ---------- */
    const good = await req('POST', '/api/auth/login', { username: 'admin', password: 'admin888' });
    check('初始管理员可正常登录', good.status === 200 && good.json && good.json.data && good.json.data.token,
      good.status + ' ' + good.text.slice(0, 80));
    const token = good.json && good.json.data ? good.json.data.token : '';

    /* ---------- 3. 口令强度 ---------- */
    const weak = await req('POST', '/api/users', {
      username: 'sec_weak_' + Date.now().toString(36), name: '弱口令测试', role: 'user', perm: 'rw', password: '12345678'
    }, token);
    check('常见弱口令被拒绝', weak.status === 400 && /过于常见/.test(weak.text), weak.status + ' ' + weak.text.slice(0, 90));

    const short = await req('POST', '/api/users', {
      username: 'sec_short_' + Date.now().toString(36), name: '短口令测试', role: 'user', perm: 'rw', password: 'abc123'
    }, token);
    check('不足 8 位被拒绝', short.status === 400 && /至少 8 位/.test(short.text), short.status + ' ' + short.text.slice(0, 90));

    const okUser = 'sec_ok_' + Date.now().toString(36);
    const strong = await req('POST', '/api/users', {
      username: okUser, name: '合规口令测试', role: 'user', perm: 'rw', password: 'Zx9kLm2pQ'
    }, token);
    check('8 位以上非弱口令可创建', strong.status === 200 || strong.status === 201, strong.status + ' ' + strong.text.slice(0, 90));

    /* ---------- 4. 账号渐进锁定 ----------
       用「已存在」的账号测：不存在的账号只计来源（避免随机用户名撑爆内存），
       这是刻意的设计取舍，由后面的 IP 限流用例兜住。 */
    const lockUser = okUser;
    const codes = [];
    for (let i = 0; i < 5; i++) {
      const r = await req('POST', '/api/auth/login', { username: lockUser, password: 'bad-pass' });
      codes.push(r.status);
    }
    check('前 5 次失败均为 401', codes.every(function (c) { return c === 401; }), codes.join(','));
    const locked = await req('POST', '/api/auth/login', { username: lockUser, password: 'bad-pass' });
    check('第 6 次触发锁定返回 429', locked.status === 429, locked.status);
    check('锁定响应带 Retry-After', Number(locked.headers['retry-after']) > 0, locked.headers['retry-after']);
    check('锁定提示指向来源或账号', /频繁/.test(locked.text), locked.text.slice(0, 80));

    /* 锁定期间即便口令正确也进不来——否则爆破只要猜对一次就绕过 */
    const afterLock = await req('POST', '/api/auth/login', { username: lockUser, password: 'Zx9kLm2pQ' });
    check('账号锁定后正确口令同样被拒', afterLock.status === 429, afterLock.status + ' ' + afterLock.text.slice(0, 70));

    /* ---------- 4.1 超管应急解锁 ---------- */
    const listBefore = await req('GET', '/api/users', null, token);
    const lkRow = (listBefore.json && listBefore.json.data && listBefore.json.data.users || [])
      .filter(function (x) { return x.username === lockUser; })[0];
    check('用户列表下发 loginLock 并标记已锁', !!(lkRow && lkRow.loginLock && lkRow.loginLock.locked === true),
      lkRow && lkRow.loginLock ? JSON.stringify(lkRow.loginLock) : '缺 loginLock 字段');
    check('loginLock 带剩余锁定毫秒', !!(lkRow && lkRow.loginLock && lkRow.loginLock.leftMs > 0),
      lkRow && lkRow.loginLock ? String(lkRow.loginLock.leftMs) : '');

    /* 普通账号不得解锁 */
    const roUser = 'sec_ro_' + Date.now().toString(36);
    await req('POST', '/api/users', { username: roUser, name: '只读测试', role: 'user', perm: 'ro', password: 'Zx9kLm2pQ' }, token);
    const roLogin = await req('POST', '/api/auth/login', { username: roUser, password: 'Zx9kLm2pQ' });
    const roToken = roLogin.json && roLogin.json.data ? roLogin.json.data.token : '';
    const forbidden = await req('POST', '/api/users/' + encodeURIComponent(lockUser) + '/unlock', null, roToken);
    check('普通账号调用解锁返回 403', forbidden.status === 403, forbidden.status + ' ' + forbidden.text.slice(0, 70));

    /* 超管解锁后立刻可以登录 */
    const unlock = await req('POST', '/api/users/' + encodeURIComponent(lockUser) + '/unlock', null, token);
    check('超管解锁返回 unlocked=true',
      unlock.status === 200 && unlock.json && unlock.json.data && unlock.json.data.unlocked === true,
      unlock.status + ' ' + unlock.text.slice(0, 90));
    const afterUnlock = await req('POST', '/api/auth/login', { username: lockUser, password: 'Zx9kLm2pQ' });
    check('解锁后正确口令可正常登录',
      afterUnlock.status === 200 && afterUnlock.json && afterUnlock.json.data && afterUnlock.json.data.token,
      afterUnlock.status + ' ' + afterUnlock.text.slice(0, 80));

    /* 重复解锁：明确回报未锁定，而不是报错 */
    const unlock2 = await req('POST', '/api/users/' + encodeURIComponent(lockUser) + '/unlock', null, token);
    check('未锁定时解锁返回 unlocked=false',
      unlock2.status === 200 && unlock2.json && unlock2.json.data && unlock2.json.data.unlocked === false,
      unlock2.status + ' ' + unlock2.text.slice(0, 80));

    /* 不存在的账号：只累计来源，不产生账号锁 */
    const ghost = 'ghost_' + Date.now().toString(36);
    const ghostCodes = [];
    for (let i = 0; i < 6; i++) {
      const r = await req('POST', '/api/auth/login', { username: ghost, password: 'bad-pass' });
      ghostCodes.push(r.status);
    }
    check('不存在的账号不产生账号级锁定', ghostCodes.every(function (c) { return c === 401; }), ghostCodes.join(','));

    /* ---------- 5. 来源 IP 限流 ---------- */
    let ipBlocked = false, hitAt = 0;
    for (let i = 0; i < 40; i++) {
      const r = await req('POST', '/api/auth/login', { username: 'probe_' + i, password: 'x' });
      if (r.status === 429 && /来源地址/.test(r.text)) { ipBlocked = true; hitAt = i + 1; break; }
    }
    check('同一来源连续失败触发限流', ipBlocked, hitAt ? '第 ' + hitAt + ' 次' : '40 次内未触发');
  } catch (e) {
    check('测试执行未抛异常', false, e && e.message);
  } finally {
    try { srv.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (e) {}
  }

  /* ---------- 6. 预览 HTML 净化（jsdom） ---------- */
  (function sanitizeTests() {
    const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
    dom.window.eval(fs.readFileSync(path.join(DIR, 'assets/sanitize.js'), 'utf8'));
    const S = dom.window.sanitizeDocHtml;
    check('净化器已挂到 window', typeof S === 'function');

    const out1 = S('<p>正文<img src="x" onerror="alert(1)"></p>');
    check('剥离 onerror 事件属性', /onerror/i.test(out1) === false && /正文/.test(out1), out1);

    const out2 = S('<script>alert(1)<\/script><p>保留</p>');
    check('删除 script 标签', /<script/i.test(out2) === false && /保留/.test(out2), out2);

    const out3 = S('<a href="javascript:alert(1)">点我</a>');
    check('拒绝 javascript: 链接', /javascript:/i.test(out3) === false && /点我/.test(out3), out3);

    const out4 = S('<a href="https://example.com">正常</a>');
    check('正常链接补 rel=noopener', /rel="noopener noreferrer"/.test(out4), out4);

    const out5 = S('<img src="data:text/html;base64,PHNjcmlwdD4=">');
    check('拒绝 data:text/html 图片', /data:text\/html/i.test(out5) === false, out5);

    const out6 = S('<p style="background:url(javascript:alert(1))">x</p>');
    check('含 url() 的内联样式被清掉', /url\(/i.test(out6) === false, out6);

    const out7 = S('<iframe src="https://evil"></iframe><p>后</p>');
    check('删除 iframe 且保留后续内容', /<iframe/i.test(out7) === false && /后/.test(out7), out7);
  })();

  /* ---------- 汇总 ---------- */
  let pass = 0;
  results.forEach(function (r) {
    if (r[0] === 'PASS') pass++;
    else console.log('  FAIL  ' + r[1] + (r[2] ? '  [' + r[2] + ']' : ''));
  });
  console.log('通过 ' + pass + ' / 共 ' + results.length);
  process.exit(pass === results.length ? 0 : 1);
})();

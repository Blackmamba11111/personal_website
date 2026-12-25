/* ============================================================
   test-ai.js —— AI 分析报告（2026-12-25）· 服务端集成测试
     · 起真实 server.js 子进程（临时 DATA_DIR + 随机端口）
     · 起本地 mock LLM（OpenAI 兼容 /v1/chat/completions），验证请求形态与资料脱敏
     · 覆盖：预置提示词、接口配置（key 不回显）、测试连接、版本管理/设默认、
       用户分配、生成报告（含占位符/自定义提示词）、落库与回看、权限与失败兜底
   ============================================================ */
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { spawn } = require('child_process');

const DIR = path.join(__dirname, '..');
const results = [];
function check(name, cond, detail) {
  results.push([cond ? 'PASS' : 'FAIL', name, detail === undefined ? '' : String(detail)]);
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

const PORT = 18800 + Math.floor(Math.random() * 600);
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'insp-ai-'));

function req(method, p, body, token) {
  return new Promise(function (resolve) {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = {};
    if (payload) { headers['content-type'] = 'application/json'; headers['content-length'] = payload.length; }
    if (token) headers.authorization = 'Bearer ' + token;
    const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method: method, headers: headers }, function (res) {
      const chunks = [];
      res.on('data', c => chunks.push(c));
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

/* ---------- mock LLM：OpenAI 兼容 ---------- */
const llm = { reqs: [], mode: 'ok' };
const llmServer = http.createServer(function (rq, rs) {
  let raw = '';
  rq.on('data', c => { raw += c; });
  rq.on('end', function () {
    let body = {};
    try { body = JSON.parse(raw); } catch (e) {}
    llm.reqs.push({ url: rq.url, headers: rq.headers, body: body });
    if (rq.method === 'GET' && /\/models$/.test(rq.url)) {
      if (llm.mode === 'fail') {
        rs.writeHead(401, { 'content-type': 'application/json' });
        rs.end(JSON.stringify({ error: { message: 'mock invalid api key' } }));
        return;
      }
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'mock-model' }, { id: 'mock-chat-v2' },
          { id: 'text-embedding-3-small' }, { id: 'tts-1' }
        ]
      }));
      return;
    }
    if (llm.mode === 'fail') {
      rs.writeHead(500, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({ error: { message: 'mock upstream boom' } }));
      return;
    }
    rs.writeHead(200, { 'content-type': 'application/json' });
    rs.end(JSON.stringify({
      id: 'mock-1', object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: '## 一、项目概况\n- 测试报告正文\n\n## 五、后续建议\n1. 建议一' }, finish_reason: 'stop' }]
    }));
  });
});

(async function main() {
  await new Promise(function (r) { llmServer.listen(0, '127.0.0.1', r); });
  const LLM_PORT = llmServer.address().port;
  const LLM_URL = 'http://127.0.0.1:' + LLM_PORT + '/v1';

  const srv = spawn(process.execPath, ['server.js'], {
    cwd: path.join(DIR, 'deploy/internal'),
    env: Object.assign({}, process.env, {
      PORT: String(PORT), APP_DIR: DIR, DATA_DIR: DATA,
      TLS_CERT: '/nonexistent.crt', TLS_KEY: '/nonexistent.key',
      NODE_OPTIONS: '--disable-warning=ExperimentalWarning'
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  srv.stdout.on('data', c => { log += c; });
  srv.stderr.on('data', c => { log += c; });

  try {
    let up = false;
    for (let i = 0; i < 60; i++) {
      const h = await req('GET', '/healthz');
      if (h.status === 200) { up = true; break; }
      await sleep(200);
    }
    check('服务在临时目录启动', up, up ? '' : log.slice(-300));
    if (!up) throw new Error('server not up');

    const lg = await req('POST', '/api/auth/login', { username: 'admin', password: 'admin888' });
    const token = lg.json && lg.json.data ? lg.json.data.token : '';
    check('管理员登录成功', !!token, lg.status + ' ' + lg.text.slice(0, 80));
    if (!token) throw new Error('no admin token');

    /* ---------- 1. 预置提示词与初始状态 ---------- */
    const st0 = await req('GET', '/api/ai/status', undefined, token);
    check('超管默认可用 AI 分析', st0.json && st0.json.data.enabled === true && st0.json.data.admin === true, st0.text.slice(0, 120));
    check('初始未配置接口', st0.json && st0.json.data.configured === false);
    check('预置 1 个默认提示词版本', st0.json && st0.json.data.promptCount === 1 && !!st0.json.data.defaultPrompt,
      st0.text.slice(0, 160));

    const pl0 = await req('GET', '/api/ai/prompts', undefined, token);
    const pre = pl0.json && pl0.json.data && pl0.json.data.items && pl0.json.data.items[0];
    check('预置提示词为默认版本', !!pre && pre.isDefault === true, pre && pre.id);
    check('预置提示词覆盖三类资料（现网/登记/附件）',
      !!pre && /客户现网信息/.test(pre.content) && /巡检登记信息/.test(pre.content) && /附件清单/.test(pre.content));
    check('预置提示词带占位符', !!pre && /\{\{customer_name\}\}/.test(pre.content) && /\{\{region\}\}/.test(pre.content));

    /* ---------- 2. 接口配置 ---------- */
    const cfg0 = await req('GET', '/api/ai/config', undefined, token);
    check('配置读取不含明文 key', cfg0.json && cfg0.json.data.hasKey === false && cfg0.json.data.apiKey === undefined,
      cfg0.text.slice(0, 120));

    const putCfg = await req('PUT', '/api/ai/config', {
      baseUrl: LLM_URL, apiKey: 'sk-test-abcdef123456', model: 'mock-model', temperature: 0.2, maxTokens: 1024, timeoutSec: 30
    }, token);
    check('保存接口配置成功', putCfg.json && putCfg.json.ok && putCfg.json.data.configured === true, putCfg.text.slice(0, 160));
    check('保存后不回显明文 key', putCfg.text.indexOf('sk-test-abcdef123456') < 0, putCfg.text.slice(0, 160));
    check('key 只给尾号提示', putCfg.json && putCfg.json.data.hasKey === true && /3456/.test(putCfg.json.data.keyHint || ''),
      putCfg.json && putCfg.json.data.keyHint);

    const badUrl = await req('PUT', '/api/ai/config', { baseUrl: 'ftp://x' }, token);
    check('非法接口地址被拒绝', badUrl.status === 400, badUrl.status);

    /* ---------- 2b. 预置服务商与模型列表同步 ---------- */
    const cfgProv = await req('GET', '/api/ai/config', undefined, token);
    const provs = (cfgProv.json && cfgProv.json.data && cfgProv.json.data.providers) || [];
    check('配置返回预置服务商清单',
      provs.length >= 10 && provs.some(p => p.id === 'deepseek') && provs.some(p => p.id === 'dashscope') &&
      provs.some(p => p.id === 'siliconflow') && provs.some(p => p.id === 'custom'),
      provs.map(p => p.id).join(','));
    const dsk = provs.filter(p => p.id === 'deepseek')[0] || {};
    check('服务商带 Base URL / 内置模型 / 文档与 Key 入口',
      /^https:\/\/api\.deepseek\.com$/.test(dsk.baseUrl || '') &&
      (dsk.models || []).indexOf('deepseek-v4-pro') >= 0 && (dsk.models || []).indexOf('deepseek-flash') >= 0 &&
      !!dsk.docs && !!dsk.keyUrl,
      JSON.stringify(dsk).slice(0, 160));
    const gem = provs.filter(p => p.id === 'gemini')[0] || {};
    check('Gemini 预置 OpenAI 兼容 Base URL 与模型', /\/v1beta\/openai$/.test(gem.baseUrl || '') && (gem.models || []).length >= 2,
      gem.baseUrl);

    llm.reqs.length = 0;
    const sync1 = await req('POST', '/api/ai/models/sync', { provider: 'custom', baseUrl: LLM_URL }, token);
    check('按平台 /models 拉取模型列表成功', sync1.json && sync1.json.ok && sync1.json.data.fetched === 2, sync1.text.slice(0, 200));
    check('拉取结果过滤向量 / 语音类模型',
      sync1.json && (sync1.json.data.models || []).indexOf('mock-chat-v2') >= 0 &&
      (sync1.json.data.models || []).indexOf('text-embedding-3-small') < 0 &&
      (sync1.json.data.models || []).indexOf('tts-1') < 0,
      sync1.json && JSON.stringify(sync1.json.data.models));
    const msReq = llm.reqs.filter(x => /\/v1\/models$/.test(x.url))[0];
    check('拉取请求使用已保存的 Key（Bearer）', !!msReq && msReq.headers.authorization === 'Bearer sk-test-abcdef123456',
      msReq && msReq.headers.authorization);
    const cfgCache = await req('GET', '/api/ai/config', undefined, token);
    const cprov = ((cfgCache.json && cfgCache.json.data.providers) || []).filter(p => p.id === 'custom')[0] || {};
    check('拉取结果缓存到配置（刷新后仍在）',
      (cprov.models || []).indexOf('mock-chat-v2') >= 0 && cprov.fetchedCount === 2 && !!cprov.fetchedAt,
      JSON.stringify(cprov).slice(0, 200));

    const syncFail = await req('POST', '/api/ai/models/sync', { provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1' }, token);
    check('拉取失败返回明确错误 502',
      syncFail.status === 502 && /拉取模型列表失败/.test((syncFail.json && syncFail.json.error) || ''),
      syncFail.status + ' ' + syncFail.text.slice(0, 140));

    const putProv = await req('PUT', '/api/ai/config', { provider: 'deepseek' }, token);
    check('保存服务商标识', putProv.json && putProv.json.ok && putProv.json.data.provider === 'deepseek', putProv.text.slice(0, 120));
    const badProv = await req('PUT', '/api/ai/config', { provider: 'nope' }, token);
    check('未知服务商被拒绝 400', badProv.status === 400, badProv.status);

    /* Anthropic Claude 5 系已移除 temperature 参数，传了会 400：本系统应自动省略 */
    await req('PUT', '/api/ai/config', { provider: 'anthropic' }, token);
    llm.reqs.length = 0;
    const tstA = await req('POST', '/api/ai/test', {}, token);
    const rA = llm.reqs[0];
    check('Anthropic 服务商请求不携带 temperature',
      tstA.json && tstA.json.ok && !!rA && !('temperature' in rA.body), rA && JSON.stringify(rA.body).slice(0, 120));
    await req('PUT', '/api/ai/config', { provider: 'deepseek' }, token);

    /* ---------- 3. 测试连接 ---------- */
    llm.reqs.length = 0;
    const tst = await req('POST', '/api/ai/test', {}, token);
    check('测试连接返回成功', tst.json && tst.json.ok && tst.json.data && typeof tst.json.data.latencyMs === 'number', tst.text.slice(0, 160));
    const r0 = llm.reqs[0];
    check('请求发往 /chat/completions', !!r0 && /\/v1\/chat\/completions$/.test(r0.url), r0 && r0.url);
    check('带 Bearer 鉴权', !!r0 && r0.headers.authorization === 'Bearer sk-test-abcdef123456', r0 && r0.headers.authorization);
    check('请求体带模型名', !!r0 && r0.body.model === 'mock-model', r0 && r0.body.model);

    /* ---------- 4. 提示词版本管理 ---------- */
    const p2 = await req('POST', '/api/ai/prompts', {
      name: '简报 v2', content: '自定义模板：客户 {{customer_name}}（{{region}}）请输出三条建议。', isDefault: true
    }, token);
    check('新建提示词版本', p2.json && p2.json.ok && p2.json.data.isDefault === true, p2.text.slice(0, 140));
    const pid2 = p2.json && p2.json.data ? p2.json.data.id : '';
    const pl1 = await req('GET', '/api/ai/prompts', undefined, token);
    const items1 = (pl1.json && pl1.json.data && pl1.json.data.items) || [];
    check('版本数变为 2 且仅一个默认', items1.length === 2 && items1.filter(x => x.isDefault).length === 1,
      items1.map(x => x.name + (x.isDefault ? '*' : '')).join(','));
    check('新版本成为默认', items1[0].id === pid2 && items1[0].isDefault === true, items1[0].name);

    const delDef = await req('DELETE', '/api/ai/prompts/' + pid2, undefined, token);
    check('默认版本不可删除', delDef.status === 400, delDef.status + ' ' + delDef.text.slice(0, 80));

    const setDef = await req('POST', '/api/ai/prompts/' + pre.id + '/default', {}, token);
    check('切换默认版本', setDef.json && setDef.json.ok, setDef.text.slice(0, 100));
    const pl2 = await req('GET', '/api/ai/prompts', undefined, token);
    const items2 = (pl2.json && pl2.json.data && pl2.json.data.items) || [];
    check('默认回到预置版本', items2.filter(x => x.isDefault).length === 1 && items2.filter(x => x.isDefault)[0].id === pre.id);

    const upd = await req('PUT', '/api/ai/prompts/' + pid2, { name: '简报 v2.1', content: '更新后的内容：请输出三条建议并标注优先级。' }, token);
    check('编辑提示词版本', upd.json && upd.json.ok, upd.text.slice(0, 100));
    const delOk = await req('DELETE', '/api/ai/prompts/' + pid2, undefined, token);
    check('删除非默认版本', delOk.json && delOk.json.ok && delOk.json.data.deleted === true, delOk.text.slice(0, 100));

    /* ---------- 5. 用户分配 ---------- */
    const uname = 'aiu_' + Date.now().toString(36);
    const mk = await req('POST', '/api/users', {
      username: uname, name: 'AI 测试用户', role: 'user', perm: 'rw', password: 'Zx9kLm2pQ'
    }, token);
    check('创建普通用户', mk.status === 200 || mk.status === 201, mk.status + ' ' + mk.text.slice(0, 100));
    check('新用户默认无 AI 权限', mk.json && mk.json.data && mk.json.data.user && mk.json.data.user.aiEnabled === false,
      mk.json && mk.json.data && mk.json.data.user && mk.json.data.user.aiEnabled);

    const uLogin = await req('POST', '/api/auth/login', { username: uname, password: 'Zx9kLm2pQ' });
    const utok = uLogin.json && uLogin.json.data ? uLogin.json.data.token : '';
    check('普通用户登录', !!utok, uLogin.status + ' ' + uLogin.text.slice(0, 80));

    const stU0 = await req('GET', '/api/ai/status', undefined, utok);
    check('未分配用户 status.enabled=false', stU0.json && stU0.json.data.enabled === false && stU0.json.data.admin === false, stU0.text.slice(0, 120));
    const noPerm = await req('POST', '/api/ai/analyze', { customerId: 'c1', visitIds: ['v1'] }, utok);
    check('未分配用户生成被拒 403', noPerm.status === 403, noPerm.status + ' ' + noPerm.text.slice(0, 80));
    const noCfg = await req('GET', '/api/ai/config', undefined, utok);
    check('普通用户不可读接口配置 403', noCfg.status === 403, noCfg.status);
    const noPrompt = await req('POST', '/api/ai/prompts', { name: 'x', content: '一二三四五六七八九十' }, utok);
    check('普通用户不可维护提示词 403', noPrompt.status === 403, noPrompt.status);
    const noSync = await req('POST', '/api/ai/models/sync', { provider: 'custom', baseUrl: LLM_URL }, utok);
    check('普通用户不可同步模型列表 403', noSync.status === 403, noSync.status);

    const grant = await req('PATCH', '/api/users/' + uname, { aiEnabled: true }, token);
    check('超管分配 AI 权限', grant.json && grant.json.ok && grant.json.data.user.aiEnabled === true, grant.text.slice(0, 140));
    const stU1 = await req('GET', '/api/ai/status', undefined, utok);
    check('分配后 status.enabled=true', stU1.json && stU1.json.data.enabled === true, stU1.text.slice(0, 120));

    /* 台账：一个客户、两条登记（含附件、明文手机号） */
    const ledger = {
      regions: [{ id: 'r1', name: '华北片区', color: '#2563EB', provinces: ['河北'] }],
      customers: [{
        id: 'c1', name: '衡水银行集团', regionId: 'r1', province: '河北', city: '衡水', addr: '人民东路 528 号',
        lng: 115.6, lat: 37.7, freq: 'y4', contact: '张工', phone: '13800138000', note: '季度巡检需提前报备'
      }],
      visits: [
        { id: 'v1', customerId: 'c1', date: '2026-11-20', by: '张三', mode: '现场', result: 'issue', note: '核心交换机告警未消除',
          atts: [{ id: 'att000001', name: '巡检报告.pdf', size: 204800, mime: 'application/pdf' }] },
        { id: 'v2', customerId: 'c1', date: '2026-08-10', by: '李四', mode: '远程', result: 'ok', note: '运行正常', atts: [] }
      ]
    };
    const putLed = await req('PUT', '/api/ledger', { scope: uname, data: ledger }, utok);
    check('写入测试台账', putLed.json && putLed.json.ok, putLed.text.slice(0, 120));

    /* ---------- 6. 生成报告（默认提示词 + 占位符 + 资料脱敏） ---------- */
    llm.reqs.length = 0;
    const an = await req('POST', '/api/ai/analyze', { customerId: 'c1', visitIds: ['v1'] }, utok);
    check('生成分析报告成功', an.json && an.json.ok && an.json.data.report && an.json.data.report.id, an.text.slice(0, 160));
    const rep = an.json && an.json.data ? an.json.data.report : {};
    check('报告正文来自模型返回', /测试报告正文/.test(rep.content || ''), (rep.content || '').slice(0, 60));
    check('报告记录条数与模型', rep.visitCount === 1 && rep.model === 'mock-model' && rep.promptName.indexOf('通用巡检分析') >= 0,
      JSON.stringify({ vc: rep.visitCount, m: rep.model, pn: rep.promptName }));
    check('报告记下所用提示词原文', /客户现网信息/.test(rep.promptText || ''), (rep.promptText || '').slice(0, 40));

    const lr = llm.reqs[0];
    const sys = lr && lr.body && lr.body.messages && lr.body.messages[0] && lr.body.messages[0].content || '';
    const usr = lr && lr.body && lr.body.messages && lr.body.messages[1] && lr.body.messages[1].content || '';
    check('系统提示词已替换 {{customer_name}}', /客户名称：衡水银行集团/.test(sys) && sys.indexOf('{{customer_name}}') < 0, sys.slice(-90));
    check('系统提示词已替换 {{region}}', /所属区域：华北片区/.test(sys), sys.slice(-90));
    check('资料含客户现网信息', /客户现网信息/.test(usr) && /人民东路 528 号/.test(usr) && /季度巡检需提前报备/.test(usr));
    check('资料含所选登记记录内容', /核心交换机告警未消除/.test(usr) && /2026-11-20/.test(usr) && /张三/.test(usr));
    check('未选中的登记记录不进资料', usr.indexOf('2026-08-10') < 0, usr.indexOf('2026-08-10'));
    check('资料含附件清单', /巡检报告\.pdf/.test(usr) && /附件清单/.test(usr) && /200 KB/.test(usr), usr.slice(-200));
    check('手机号送入模型前已脱敏', /138\*\*\*\*8000/.test(usr) && usr.indexOf('13800138000') < 0, (usr.match(/138[^\s，]*/) || [''])[0]);
    check('温度/最大 tokens 透传给模型', lr && lr.body.temperature === 0.2 && lr.body.max_tokens === 1024,
      JSON.stringify({ t: lr && lr.body.temperature, m: lr && lr.body.max_tokens }));

    /* ---------- 7. 自定义提示词 + 指定版本 ---------- */
    llm.reqs.length = 0;
    const an2 = await req('POST', '/api/ai/analyze', { customerId: 'c1', visitIds: ['v1', 'v2'], promptText: '请只输出一句话总结。' }, utok);
    check('自定义提示词可生成', an2.json && an2.json.ok && an2.json.data.report.promptName === '自定义提示词',
      an2.text.slice(0, 120));
    const lr2 = llm.reqs[0];
    check('自定义提示词作为 system 原文发送', !!lr2 && lr2.body.messages[0].content === '请只输出一句话总结。',
      lr2 && lr2.body.messages[0].content);
    check('多条登记按日期倒序进入资料', /共 2 条/.test(lr2.body.messages[1].content) &&
      lr2.body.messages[1].content.indexOf('2026-11-20') < lr2.body.messages[1].content.indexOf('2026-08-10'));

    /* ---------- 8. 落库与回看 ---------- */
    const list = await req('GET', '/api/ai/reports?customerId=c1', undefined, utok);
    check('历史报告列出 2 份', list.json && list.json.data.items.length === 2, list.text.slice(0, 160));
    const rid = rep.id;
    const one = await req('GET', '/api/ai/reports/' + rid, undefined, utok);
    check('按 id 回看报告正文', one.json && one.json.ok && /测试报告正文/.test(one.json.data.report.content), one.text.slice(0, 120));
    const adminSee = await req('GET', '/api/ai/reports/' + rid, undefined, token);
    check('他人报告不可见（含超管）', adminSee.status === 404, adminSee.status);

    /* ---------- 8b. 超管汇总视图（id 带「台账键::」前缀） ---------- */
    const anAdm = await req('POST', '/api/ai/analyze',
      { customerId: uname + '::c1', visitIds: [uname + '::v1'], scope: '__all__' }, token);
    check('超管汇总视图按前缀解析台账并生成', anAdm.json && anAdm.json.ok && anAdm.json.data.report &&
      anAdm.json.data.report.customerName === '衡水银行集团', anAdm.status + ' ' + anAdm.text.slice(0, 160));
    const admRep = anAdm.json && anAdm.json.data ? anAdm.json.data.report : {};
    check('报告落库为规范键（台账键::原始id）', admRep.customerId === uname + '::c1' &&
      admRep.visitIds.length === 1 && admRep.visitIds[0] === 'v1', JSON.stringify({ c: admRep.customerId, v: admRep.visitIds }));
    const admList = await req('GET', '/api/ai/reports?customerId=' + encodeURIComponent(uname + '::c1') + '&scope=__all__', undefined, token);
    check('超管汇总视图能查回自己的报告', admList.json && admList.json.ok && admList.json.data.items.length === 1 &&
      admList.json.data.items[0].id === admRep.id, admList.text.slice(0, 160));
    const spoof = await req('POST', '/api/ai/analyze', { customerId: 'admin::c1', visitIds: ['v1'] }, utok);
    check('普通用户冒用他人台账前缀被拒 403', spoof.status === 403, spoof.status + ' ' + spoof.text.slice(0, 80));
    await req('DELETE', '/api/ai/reports/' + admRep.id, undefined, token);

    /* ---------- 9. 参数校验与失败兜底 ---------- */
    const noVisit = await req('POST', '/api/ai/analyze', { customerId: 'c1', visitIds: [] }, utok);
    check('未勾选登记被拒 400', noVisit.status === 400, noVisit.status + ' ' + noVisit.text.slice(0, 80));
    const badCust = await req('POST', '/api/ai/analyze', { customerId: 'nope', visitIds: ['v1'] }, utok);
    check('客户不存在 404', badCust.status === 404, badCust.status);
    const badVisit = await req('POST', '/api/ai/analyze', { customerId: 'c1', visitIds: ['v-not-exist'] }, utok);
    check('登记记录不存在 404', badVisit.status === 404, badVisit.status);

    llm.mode = 'fail';
    const failAn = await req('POST', '/api/ai/analyze', { customerId: 'c1', visitIds: ['v1'] }, utok);
    check('模型接口 500 时返回 502 与可读原因', failAn.status === 502 && /AI 分析失败/.test(failAn.text) && /mock upstream boom/.test(failAn.text),
      failAn.status + ' ' + failAn.text.slice(0, 160));
    llm.mode = 'ok';
    const listAfterFail = await req('GET', '/api/ai/reports?customerId=c1', undefined, utok);
    check('失败不落库', listAfterFail.json && listAfterFail.json.data.items.length === 2,
      listAfterFail.json && listAfterFail.json.data && listAfterFail.json.data.items.length);

    /* ---------- 10. 删除报告 ---------- */
    const delRep = await req('DELETE', '/api/ai/reports/' + rid, undefined, utok);
    check('删除自己的报告', delRep.json && delRep.json.ok && delRep.json.data.deleted === true, delRep.text.slice(0, 100));
    const list2 = await req('GET', '/api/ai/reports?customerId=c1', undefined, utok);
    check('删除后剩 1 份', list2.json && list2.json.data.items.length === 1, list2.text.slice(0, 120));

    /* ---------- 11. 取消分配后立即失效 ---------- */
    await req('PATCH', '/api/users/' + uname, { aiEnabled: false }, token);
    const stU2 = await req('GET', '/api/ai/status', undefined, utok);
    check('取消分配后 status.enabled=false', stU2.json && stU2.json.data.enabled === false, stU2.text.slice(0, 120));
    const anAfterRevoke = await req('POST', '/api/ai/analyze', { customerId: 'c1', visitIds: ['v1'] }, utok);
    check('取消分配后生成被拒 403', anAfterRevoke.status === 403, anAfterRevoke.status);

    /* ---------- 12. 静态资源可达 ---------- */
    const aiJs = await req('GET', '/assets/ai.js');
    const aiCss = await req('GET', '/assets/ai.css');
    const ovJs = await req('GET', '/assets/ov-drill.js');
    check('assets/ai.js 可访问', aiJs.status === 200 && aiJs.text.length > 2000, aiJs.status + ' ' + aiJs.text.length);
    check('assets/ai.css 可访问', aiCss.status === 200 && aiCss.text.length > 1000, aiCss.status + ' ' + aiCss.text.length);
    check('assets/ov-drill.js 可访问', ovJs.status === 200 && ovJs.text.length > 500, ovJs.status + ' ' + ovJs.text.length);
    const page = await req('GET', '/inspection-dashboard.html');
    check('页面引用 ai.js / ai.css / ov-drill.js',
      /assets\/ai\.js\?v=\d+/.test(page.text) && /assets\/ai\.css\?v=\d+/.test(page.text) && /assets\/ov-drill\.js\?v=\d+/.test(page.text));
    check('页面引用登录页新资源',
      /login-art\.gif/.test(page.text) && /auth\.css\?v=\d+/.test(page.text));
    const authHtml = (page.text.match(/<div class="auth" id="authView">[\s\S]*?<div class="app">/) || [''])[0];
    check('登录页为 opLogin 风格（白卡片 + 账号登录页签 + 右侧动图）',
      /class="auth-stage"/.test(authHtml) && /class="auth-card"/.test(authHtml) &&
      /<div class="auth-tabs"><span class="on">账号登录<\/span><\/div>/.test(authHtml) &&
      /class="auth-art" src="assets\/login-art\.gif"/.test(authHtml));
    check('登录页标题为「客户巡检管理看板」且无「运营中心」',
      /<h1>客户巡检管理看板<\/h1>/.test(authHtml) && !/运营中心/.test(authHtml));
    check('登录页品牌标为 ZDNS（assets/zlogo.png），不再是「巡」方块',
      /<img class="auth-logo" src="assets\/zlogo\.png" alt="ZDNS">/.test(authHtml) && !/class="alogo"/.test(authHtml));
    check('登录卡片位于动图右侧（动图在左、卡片在右）',
      authHtml.indexOf('class="auth-art"') > 0 && authHtml.indexOf('class="auth-art"') < authHtml.indexOf('class="auth-card"'));
    const zlogo = await req('GET', '/assets/zlogo.png');
    check('assets/zlogo.png 可访问', zlogo.status === 200 && zlogo.text.length > 1000, zlogo.status + ' ' + zlogo.text.length);
    check('深色信息栏已移除（无 auth-side / 系统状态 / 底图坐标系）',
      !/auth-side/.test(authHtml) && !/系统状态/.test(authHtml) && !/底图坐标系/.test(authHtml) && !/auth-ro/.test(authHtml));
    check('登录页底部为行政区划声明条',
      /<div class="auth-foot">系统内行政区划轮廓取自公开数据并已简化，仅供内部参考，不作为权属界线的法定依据；\s*国界、领海及未定界区域以国家标准地图为准。<\/div>/.test(authHtml));
    check('登录页无版权备案栏', !/京ICP备|All rights reserved|版权所有/.test(page.text));
  } catch (e) {
    check('测试过程未抛异常', false, (e && e.stack ? e.stack : String(e)).slice(0, 400));
  }

  try { srv.kill(); } catch (e) {}
  try { llmServer.close(); } catch (e) {}
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (e) {}

  let pass = 0, fail = 0;
  results.forEach(r => { if (r[0] === 'PASS') pass++; else { fail++; console.log('  ✗ ' + r[1] + (r[2] ? '  → ' + r[2] : '')); } });
  console.log('<<通过 ' + pass + ' / 共 ' + (pass + fail) + '>>');
  process.exit(fail ? 1 : 0);
})();

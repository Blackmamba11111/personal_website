/* ============================================================
   test-ai-ui.js —— AI 分析面板 / 配置页 / 区域覆盖下钻（2026-12-25）
     · 顶栏「导出报表」右侧「AI 分析报告」按钮 → 弹窗：区域 → 项目 → 勾选登记 → 生成 → 回看历史
     · 超管配置页：接口配置保存 / 测试连接 / 提示词版本（新建·默认·删除）
     · 用户管理：按账号「可使用 AI 分析报告」开关 + 批量分配
     · 未分配权限的用户看不到顶栏按钮与入口
     · 总览「区域覆盖」点区域行 → 已完成 / 未完成巡检分组弹窗
   ============================================================ */
const fs = require('fs');
const path = require('path');
const { makeDom } = require('./test-helpers-server');
const { installTMap } = require('./tmap-stub');

const results = [];
const errors = [];
function check(l, c, e) { results.push([c ? 'PASS' : 'FAIL', l, e === undefined ? '' : String(e)]); }
const tick = ms => new Promise(r => setTimeout(r, ms || 0));

const ROOT = path.join(__dirname, '..');
const AI_JS = fs.readFileSync(path.join(ROOT, 'assets', 'ai.js'), 'utf8');
const OV_JS = fs.readFileSync(path.join(ROOT, 'assets', 'ov-drill.js'), 'utf8');

/* 固定 2026-10-12（2026Q4）：甲=已达标，乙=部分(1/2组)，丙=未达标；另有华中片区 1 家已达标 */
const DATA = {
  regions: [
    { id: 'r1', name: '华北片区', color: '#2563EB', provinces: ['河北'] },
    { id: 'r2', name: '华中片区', color: '#0EA5E9', provinces: ['湖北'] }
  ],
  customers: [
    { id: 'c1', name: '甲银行', regionId: 'r1', province: '河北', city: '衡水', addr: '人民东路 528 号', lng: 115.60, lat: 37.70, freq: 'y4', contact: '张工', phone: '13800138000', note: '季度巡检需报备', hasCoords: true },
    { id: 'c2', name: '乙银行', regionId: 'r1', province: '河北', city: '衡水', addr: '', lng: 115.61, lat: 37.71, freq: 'y4', contact: '', phone: '', note: '', hasCoords: true,
      units: [{ id: 'k1', name: '核心组', owner: '', note: '' }, { id: 'k2', name: '接入组', owner: '', note: '' }] },
    { id: 'c3', name: '丙银行', regionId: 'r1', province: '河北', city: '衡水', addr: '', lng: 115.62, lat: 37.72, freq: 'y4', contact: '', phone: '', note: '', hasCoords: true },
    { id: 'c4', name: '丁银行', regionId: 'r2', province: '湖北', city: '武汉', addr: '', lng: 114.30, lat: 30.59, freq: 'y4', contact: '', phone: '', note: '', hasCoords: true }
  ],
  visits: [
    { id: 'v1', customerId: 'c1', date: '2026-10-05', by: '张三', mode: '现场', result: 'issue', note: '核心交换机告警未消除', atts: [{ id: 'a1', name: '巡检报告.pdf', size: 204800, mime: 'application/pdf' }] },
    { id: 'v2', customerId: 'c1', date: '2026-07-08', by: '李四', mode: '远程', result: 'ok', note: '运行正常', atts: [] },
    { id: 'v3', customerId: 'c2', date: '2026-10-06', by: '', note: '', unitIds: ['k1'] },
    { id: 'v4', customerId: 'c4', date: '2026-10-07', by: '', note: '' }
  ]
};

function click(w, el) {
  el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
}

(async function () {
  const FIXED = new Date('2026-10-12T10:00:00+08:00').getTime();
  const dom = makeDom({
    sessionUser: 'admin',
    data: { admin: JSON.parse(JSON.stringify(DATA)) },
    errors,
    installGlobals: function (w) {
      installTMap(w);
      const RealDate = w.Date;
      w.Date = class extends RealDate {
        constructor(...a) { super(...(a.length ? a : [FIXED])); }
        static now() { return FIXED; }
      };
    }
  });
  const w = dom.window, d = w.document;
  await tick(420);

  /* 外置脚本手动注入（jsdom 不自动加载 defer 脚本） */
  w.eval(AI_JS);
  w.eval(OV_JS);
  await tick(200);

  const id = x => d.getElementById(x);
  const srv = w.__SRV__;
  const ai = w.__ai;
  /* 多台账模式下服务端快照里的 id 带账号前缀（admin::c1），统一从快照解析 */
  const snap0 = w.__aiBridge.snapshot();
  const cidOf = name => (snap0.customers.filter(c => c.name === name)[0] || {}).id;
  const vidOf = (cid, date) => (snap0.visits.filter(v => v.customerId === cid && v.date === date)[0] || {}).id;
  const C1 = cidOf('甲银行'), C2 = cidOf('乙银行');
  const V1 = vidOf(C1, '2026-10-05'), V2 = vidOf(C1, '2026-07-08');

  /* ---------- 1. 入口与弹窗注入 ---------- */
  check('超管菜单注入「AI 分析报告」入口', !!id('umAi') && /AI 分析/.test(id('umAi').textContent));
  check('超管菜单注入「AI 分析配置」入口', !!id('umAiCfg'));
  const topBtn = id('btnAiReport');
  check('顶栏「导出报表」右侧注入 AI 分析报告按钮', !!topBtn && topBtn.previousElementSibling === id('btnExport') && /AI 分析报告/.test(topBtn.textContent));
  check('总览页不再内嵌 AI 分析卡片', !d.querySelector('#overviewView .page-body #aiCard'));
  check('AI 弹窗默认关闭', !!id('maskAiReport') && !id('maskAiReport').classList.contains('on'));
  click(w, topBtn);
  await tick(100);
  check('点顶栏按钮打开 AI 分析弹窗', id('maskAiReport').classList.contains('on') && !!id('maskAiReport').querySelector('#aiCard'));
  const card = id('aiCard');
  check('卡片含区域/搜索/项目/登记/提示词/生成按钮',
    !!id('aiRegion') && !!id('aiSearch') && !!id('aiProjs') && !!id('aiVisits') && !!id('aiPromptSel') && !!id('aiRun'));
  check('未配置接口时给出提示', /尚未配置/.test(id('aiCardHint').textContent), id('aiCardHint').textContent);
  check('未配置时生成按钮禁用', id('aiRun').disabled === true);

  /* ---------- 2. 区域 / 项目列表 ---------- */
  const regOpts = Array.prototype.map.call(id('aiRegion').options, o => o.textContent);
  check('区域下拉含全部区域与两个片区', regOpts.length === 3 && regOpts[0] === '全部区域' && regOpts.indexOf('华北片区') >= 0 && regOpts.indexOf('华中片区') >= 0, regOpts.join(','));
  check('项目列表列出全部 4 个项目', id('aiProjs').querySelectorAll('.ai-proj').length === 4, id('aiProjs').querySelectorAll('.ai-proj').length);
  check('项目行带本季度巡检状态标签', /已巡检|部分|未巡检/.test(id('aiProjs').textContent), id('aiProjs').textContent.slice(0, 60));

  id('aiRegion').value = '华中片区';
  id('aiRegion').dispatchEvent(new w.Event('change', { bubbles: true }));
  await tick(60);
  check('按区域筛选后只剩该区域项目', id('aiProjs').querySelectorAll('.ai-proj').length === 1 &&
    /丁银行/.test(id('aiProjs').textContent), id('aiProjs').textContent);
  id('aiRegion').value = '';
  id('aiRegion').dispatchEvent(new w.Event('change', { bubbles: true }));
  await tick(60);

  id('aiSearch').value = '甲';
  id('aiSearch').dispatchEvent(new w.Event('input', { bubbles: true }));
  await tick(60);
  check('搜索关键字过滤项目', id('aiProjs').querySelectorAll('.ai-proj').length === 1 && /甲银行/.test(id('aiProjs').textContent),
    id('aiProjs').textContent.slice(0, 40));
  id('aiSearch').value = '';
  id('aiSearch').dispatchEvent(new w.Event('input', { bubbles: true }));
  await tick(60);

  /* ---------- 3. 选中项目 → 历次登记 ---------- */
  const projBtn = Array.prototype.filter.call(id('aiProjs').querySelectorAll('.ai-proj'), b => b.getAttribute('data-cid') === C1)[0];
  check('存在甲银行项目按钮', !!projBtn);
  click(w, projBtn);
  await tick(120);
  check('选中后显示项目工作区', id('aiWork').hidden === false && id('aiProjName').textContent === '甲银行', id('aiProjName').textContent);
  const vcb = () => id('aiVisits').querySelectorAll('input[type=checkbox]');
  check('列出该项目 2 条历次登记', vcb().length === 2, vcb().length);
  check('登记按日期倒序（2026-10-05 在前）', /2026-10-05/.test(id('aiVisits').textContent) &&
    id('aiVisits').textContent.indexOf('2026-10-05') < id('aiVisits').textContent.indexOf('2026-07-08'));
  check('登记行显示结果标签/巡检人/备注/附件', /异常/.test(id('aiVisits').textContent) && /张三/.test(id('aiVisits').textContent) &&
    /核心交换机告警未消除/.test(id('aiVisits').textContent) && /附件 1 个/.test(id('aiVisits').textContent),
    id('aiVisits').textContent.slice(0, 80));
  check('初始未勾选时生成按钮禁用', vcb()[0].checked === false && id('aiRun').disabled === true);

  click(w, id('aiPickAll'));
  await tick(60);
  check('全选后两条均勾选且生成可用（配置后）', vcb()[0].checked && vcb()[1].checked);
  click(w, id('aiPickNone'));
  await tick(60);
  check('清空后全部取消', !vcb()[0].checked && !vcb()[1].checked);
  click(w, id('aiModalClose'));
  await tick(40);
  check('点关闭按钮关闭 AI 弹窗', !id('maskAiReport').classList.contains('on'));

  /* ---------- 4. 管理页：接口配置 ---------- */
  click(w, id('umAiCfg'));
  await tick(200);
  check('打开 AI 分析配置页', id('aiCfgView').classList.contains('on'));
  check('配置页回填默认值', id('aiCfgTemp').value === '0.3' && id('aiCfgMax').value === '2048' && id('aiCfgTimeout').value === '120',
    [id('aiCfgTemp').value, id('aiCfgMax').value, id('aiCfgTimeout').value].join(','));
  check('配置页提示尚未配置', /尚未配置/.test(id('aiCfgStatus').textContent), id('aiCfgStatus').textContent);

  /* 预置服务商：选中即填 Base URL / 默认模型，并可按平台接口更新模型列表 */
  check('配置页有服务商下拉且含预置项',
    !!id('aiCfgProvider') && id('aiCfgProvider').options.length >= 2 && /DeepSeek/.test(id('aiCfgProvider').textContent),
    id('aiCfgProvider').textContent.slice(0, 60));
  id('aiCfgProvider').value = 'deepseek';
  id('aiCfgProvider').dispatchEvent(new w.Event('change', { bubbles: true }));
  await tick(40);
  check('选服务商自动填 Base URL 与默认模型',
    id('aiCfgUrl').value === 'https://api.deepseek.com' && id('aiCfgModel').value === 'deepseek-v4-pro',
    id('aiCfgUrl').value + ' / ' + id('aiCfgModel').value);
  check('模型候选含内置模型', id('aiCfgModelList').querySelectorAll('option').length >= 2,
    id('aiCfgModelList').querySelectorAll('option').length);
  check('展示开放平台 Key 与文档链接',
    !!id('aiCfgProvHint').querySelector('a[href*="deepseek"]') && /获取 API Key/.test(id('aiCfgProvHint').textContent),
    id('aiCfgProvHint').innerHTML.slice(0, 120));
  id('aiCfgKey').value = 'sk-test-abcdef123456';
  click(w, id('aiCfgSyncModels'));
  await tick(150);
  const syncCall = srv.calls.filter(c => c.path === '/ai/models/sync').slice(-1)[0];
  check('点更新模型列表调用同步接口并带服务商与 key',
    !!syncCall && syncCall.body.provider === 'deepseek' && syncCall.body.apiKey === 'sk-test-abcdef123456',
    syncCall && JSON.stringify(syncCall.body));
  check('拉取后模型候选更新并提示数量',
    /deepseek-v3-latest/.test(id('aiCfgModelList').innerHTML) && /已获取 3 个/.test(id('aiCfgStatus').textContent),
    id('aiCfgStatus').textContent);
  /* 当前模型不在平台返回列表里（如旧配置填了已下线的模型名）→ 拉取后自动修正为可用模型 */
  id('aiCfgModel').value = 'deepseek';
  click(w, id('aiCfgSyncModels'));
  await tick(150);
  check('拉取后无效模型名自动修正为可用模型', id('aiCfgModel').value === 'deepseek-v4-pro', id('aiCfgModel').value);
  id('aiCfgProvider').value = 'custom';
  id('aiCfgProvider').dispatchEvent(new w.Event('change', { bubbles: true }));
  await tick(40);
  check('切回自定义清空默认模型', id('aiCfgModel').value === '', id('aiCfgModel').value);

  id('aiCfgUrl').value = 'http://127.0.0.1:9999/v1';
  id('aiCfgModel').value = 'mock-model';
  id('aiCfgKey').value = 'sk-test-abcdef123456';
  click(w, id('aiCfgSave'));
  await tick(150);
  check('保存接口配置成功', /已保存/.test(id('aiCfgStatus').textContent), id('aiCfgStatus').textContent);
  check('保存后 key 输入框清空并显示尾号提示', id('aiCfgKey').value === '' && /3456/.test(id('aiCfgKey').placeholder), id('aiCfgKey').placeholder);
  check('保存请求带 apiKey', srv.calls.some(c => c.path === '/ai/config' && c.method === 'PUT' && c.body.apiKey === 'sk-test-abcdef123456'));

  click(w, id('aiCfgTest'));
  await tick(150);
  check('测试连接显示正常', /连接正常/.test(id('aiCfgStatus').textContent), id('aiCfgStatus').textContent);

  /* ---------- 5. 管理页：提示词版本 ---------- */
  check('预置提示词列在版本清单里', id('aiPromptList').querySelectorAll('.ai-pitem').length === 1 &&
    /默认/.test(id('aiPromptList').textContent), id('aiPromptList').textContent.slice(0, 60));
  click(w, id('aiPromptNew'));
  await tick(40);
  check('点新建展开编辑区', id('aiPromptEdit').hidden === false);
  id('aiPromptName').value = '简报 v2';
  id('aiPromptContent').value = '请输出三条建议，客户：{{customer_name}}，区域：{{region}}，日期：{{date}}。';
  id('aiPromptDef').checked = true;
  click(w, id('aiPromptSave'));
  await tick(200);
  const pItems = id('aiPromptList').querySelectorAll('.ai-pitem');
  check('新建后版本数变 2', pItems.length === 2, pItems.length);
  check('新版本成为默认（带默认徽标）', /简报 v2/.test(pItems[0].textContent) && /默认/.test(pItems[0].textContent), pItems[0].textContent.slice(0, 60));
  check('编辑区收起', id('aiPromptEdit').hidden === true);

  /* 编辑版本 */
  const editBtn = Array.prototype.filter.call(id('aiPromptList').querySelectorAll('[data-pact="edit"]'), b => b.closest('.ai-pitem').textContent.indexOf('简报 v2') >= 0)[0];
  click(w, editBtn);
  await tick(40);
  check('编辑回填版本内容', id('aiPromptName').value === '简报 v2' && /三条建议/.test(id('aiPromptContent').value));
  id('aiPromptContent').value = '请输出五条建议并标注优先级，客户：{{customer_name}}。';
  click(w, id('aiPromptSave'));
  await tick(200);
  check('编辑保存后内容更新', srv.ai.prompts.some(p => p.name === '简报 v2' && /五条建议/.test(p.content)));

  /* 设默认（把预置版本设回默认） */
  const defBtn = Array.prototype.filter.call(id('aiPromptList').querySelectorAll('[data-pact="default"]'), b => b.closest('.ai-pitem').textContent.indexOf('通用巡检分析') >= 0)[0];
  check('非默认版本有「设为默认」按钮', !!defBtn);
  click(w, defBtn);
  await tick(200);
  check('设默认后预置版本重新成为默认', srv.ai.prompts.filter(p => p.isDefault).length === 1 &&
    srv.ai.prompts.filter(p => p.isDefault)[0].id === 'pdefault');

  /* 删除非默认版本（走确认框） */
  const delBtn = Array.prototype.filter.call(id('aiPromptList').querySelectorAll('[data-pact="del"]'), b => b.closest('.ai-pitem').textContent.indexOf('简报 v2') >= 0)[0];
  check('非默认版本有删除按钮', !!delBtn);
  click(w, delBtn);
  await tick(60);
  check('删除前弹确认框', id('maskConfirm').classList.contains('on'));
  click(w, id('cfOk'));
  await tick(250);
  check('确认后版本被删除', srv.ai.prompts.length === 1 && id('aiPromptList').querySelectorAll('.ai-pitem').length === 1, srv.ai.prompts.length);

  /* ---------- 6. 权限分配：AI 配置页不含用户分配，改在用户管理里按账号 / 批量分配 ---------- */
  check('AI 配置页不再有「用户分配」区块', !id('aiUserList') && !/用户分配/.test(id('aiCfgView').textContent));

  click(w, id('aiCfgBack'));
  await tick(60);
  check('返回关闭配置页', !id('aiCfgView').classList.contains('on'));

  /* 单个账号：编辑弹窗里的「可使用 AI 分析报告」 */
  click(w, id('umUsers'));
  await tick(150);
  check('打开用户管理页', id('usersView').classList.contains('on'));
  const demoRow = id('usersTableWrap').querySelector('tr[data-uid="u-demo"]');
  check('用户表含 demo 行', !!demoRow, id('usersTableWrap').querySelectorAll('tbody tr').length);
  check('未授权账号不显示 AI分析 标签', !!demoRow && !/AI分析/.test(demoRow.textContent));
  click(w, demoRow && demoRow.querySelector('[data-ua="edit"]'));
  await tick(80);
  check('编辑用户弹窗有「可使用 AI 分析报告」开关且默认未勾',
    id('maskUser').classList.contains('on') && !!id('uAiEnabled') && id('uAiEnabled').checked === false);
  id('uAiEnabled').checked = true;
  click(w, id('btnSaveUser'));
  await tick(300);
  check('保存后 PATCH 带 aiEnabled=true',
    srv.calls.some(c => c.path === '/users/demo' && c.method === 'PATCH' && c.body.aiEnabled === true),
    JSON.stringify(srv.calls.slice(-2)));
  check('服务端 demo 已置 aiEnabled', srv.users.some(u => u.username === 'demo' && u.aiEnabled === true));
  const demoRow2 = id('usersTableWrap').querySelector('tr[data-uid="u-demo"]');
  check('授权后用户表显示 AI分析 标签', !!demoRow2 && /AI分析/.test(demoRow2.textContent),
    demoRow2 && demoRow2.textContent.slice(0, 120));

  /* 批量：全选 → 批量编辑 → 应用 AI 分析权限（关闭） */
  const selAll = id('usersSelAll');
  selAll.checked = true;
  selAll.dispatchEvent(new w.Event('change', { bubbles: true }));
  await tick(40);
  check('全选后出现批量编辑按钮',
    id('btnUsersBatchEdit').style.display !== 'none' && /批量编辑（2）/.test(id('btnUsersBatchEdit').textContent),
    id('btnUsersBatchEdit').textContent);
  click(w, id('btnUsersBatchEdit'));
  await tick(80);
  check('批量编辑弹窗含 AI 分析权限项', id('maskBatchUser').classList.contains('on') && !!id('bAiOn') && !!id('bAiEnabled'));
  id('bAiOn').checked = true;
  id('bAiEnabled').value = '0';
  srv.calls.length = 0;
  click(w, id('btnSaveBatchUsers'));
  await tick(600);
  check('批量关闭对所选账号逐个 PATCH aiEnabled=false',
    srv.calls.filter(c => c.method === 'PATCH' && c.body && c.body.aiEnabled === false).length === 2,
    JSON.stringify(srv.calls.map(c => c.path + ':' + JSON.stringify(c.body && c.body.aiEnabled))));
  check('服务端 demo 已关闭 AI 权限', srv.users.some(u => u.username === 'demo' && u.aiEnabled === false));
  check('关闭后用户表不再显示 AI分析 标签',
    !/AI分析/.test((id('usersTableWrap').querySelector('tr[data-uid="u-demo"]') || {}).textContent || ''));

  /* ---------- 7. 生成分析报告 ---------- */
  click(w, id('btnAiReport'));
  await tick(100);
  check('重新打开 AI 弹窗', id('maskAiReport').classList.contains('on'));
  const projBtn2 = Array.prototype.filter.call(id('aiProjs').querySelectorAll('.ai-proj'), b => b.getAttribute('data-cid') === C1)[0];
  click(w, projBtn2);
  await tick(100);
  click(w, id('aiPickAll'));
  await tick(60);
  check('配置完成后生成按钮可用', id('aiRun').disabled === false, id('aiRun').title);
  click(w, id('aiRun'));
  await tick(250);
  check('生成后展示报告区', id('aiReport').hidden === false);
  check('报告正文渲染为结构化 HTML', !!id('aiRepBody').querySelector('h3') && /项目概况/.test(id('aiRepBody').textContent),
    id('aiRepBody').innerHTML.slice(0, 100));
  check('报告元信息含模型/提示词/条数', /mock-model/.test(id('aiRepMeta').textContent) && /2 条登记/.test(id('aiRepMeta').textContent),
    id('aiRepMeta').textContent);
  const lastAn = srv.calls.filter(c => c.path === '/ai/analyze').slice(-1)[0];
  check('请求带项目与勾选的登记 id', !!lastAn && lastAn.body.customerId === C1 &&
    lastAn.body.visitIds.length === 2 && lastAn.body.visitIds.indexOf(V1) >= 0 && lastAn.body.visitIds.indexOf(V2) >= 0,
    lastAn && JSON.stringify(lastAn.body));
  check('提示词未改动时按版本 id 发送（非自定义）', !!lastAn && lastAn.body.promptId === 'pdefault' && lastAn.body.promptText === undefined,
    lastAn && JSON.stringify(lastAn.body));
  check('历史报告列表出现 1 份', id('aiHist').querySelectorAll('.ai-hist-item').length === 1, id('aiHist').innerHTML.slice(0, 80));

  /* 修改提示词后再生成 → 以自定义发送 */
  id('aiPromptText').value = '请只输出一句话总结。';
  click(w, id('aiRun'));
  await tick(250);
  const lastAn2 = srv.calls.filter(c => c.path === '/ai/analyze').slice(-1)[0];
  check('修改提示词后按自定义发送', !!lastAn2 && lastAn2.body.promptText === '请只输出一句话总结。' && lastAn2.body.promptId === undefined,
    lastAn2 && JSON.stringify(lastAn2.body));
  check('报告标注为自定义提示词', /自定义提示词/.test(id('aiRepMeta').textContent), id('aiRepMeta').textContent);

  /* 恢复版本原文 */
  click(w, id('aiPromptReset'));
  await tick(40);
  check('恢复原文把提示词还原为默认版本', /客户现网信息/.test(id('aiPromptText').value));

  /* 历史报告回看 + 删除 */
  check('历史报告累计 2 份', id('aiHist').querySelectorAll('.ai-hist-item').length === 2, id('aiHist').querySelectorAll('.ai-hist-item').length);
  click(w, id('aiHist').querySelector('.ai-hist-item'));
  await tick(150);
  check('点历史报告可回看正文', id('aiReport').hidden === false && /共分析 2 条登记/.test(id('aiRepBody').textContent),
    id('aiRepBody').textContent.slice(0, 80));
  const delRep = id('aiHist').querySelector('.ai-hist-item .del');
  click(w, delRep);
  await tick(200);
  check('删除报告后列表减为 1 份', id('aiHist').querySelectorAll('.ai-hist-item').length === 1, id('aiHist').querySelectorAll('.ai-hist-item').length);

  /* 生成失败兜底 */
  srv.ai.analyzeFail = true;
  click(w, id('aiRun'));
  await tick(200);
  check('生成失败时状态栏给出原因', /AI 分析失败/.test(id('aiStatus').textContent) && id('aiStatus').className.indexOf('err') >= 0,
    id('aiStatus').textContent);
  srv.ai.analyzeFail = false;

  click(w, id('aiModalClose'));
  await tick(40);
  check('关闭 AI 弹窗后再切总览', !id('maskAiReport').classList.contains('on'));

  /* ---------- 8. 区域覆盖下钻 ---------- */
  const nav = d.querySelector('[data-nav="overview"]');
  click(w, nav);
  await tick(150);
  const rrows = id('ovRegions').querySelectorAll('.ov-r-row');
  check('区域覆盖行是按钮且带区域名', rrows.length === 2 && rrows[0].tagName === 'BUTTON' &&
    !!rrows[0].getAttribute('data-ovregion'), rrows.length);
  click(w, rrows[0]);
  await tick(80);
  check('点区域行打开下钻弹窗', id('maskOvDrill').classList.contains('on'));
  check('标题为区域覆盖 + 区域名', /^区域覆盖 · /.test(id('ovdTitle').textContent), id('ovdTitle').textContent);
  const grps = id('ovdList').querySelectorAll('.ovd-grp');
  check('弹窗分「已完成 / 未完成」两组', grps.length === 2 && /已完成巡检/.test(grps[0].textContent) && /未完成巡检/.test(grps[1].textContent),
    Array.prototype.map.call(grps, g => g.textContent).join(' | '));
  const firstReg = id('ovdTitle').textContent.replace('区域覆盖 · ', '');
  const dRows = id('ovdList').querySelectorAll('.ovd-row');
  check('华北片区：已完成 1 / 未完成 2', firstReg !== '华北片区' || (grps[0].textContent.indexOf('1') >= 0 && grps[1].textContent.indexOf('2') >= 0),
    firstReg + ' → ' + Array.prototype.map.call(grps, g => g.textContent).join(' | '));
  check('已完成组含甲银行，未完成组含乙/丙银行', /甲银行/.test(grps[0].textContent + id('ovdList').innerHTML) &&
    /乙银行/.test(id('ovdList').textContent) && /丙银行/.test(id('ovdList').textContent));
  check('未完成行标出部分完成 / 未巡检', /部分完成/.test(id('ovdList').textContent) && /未巡检/.test(id('ovdList').textContent),
    id('ovdList').textContent.slice(0, 120));
  check('汇总行显示完成率', /完成率/.test(id('ovdSum').textContent), id('ovdSum').textContent);
  const clickRow = id('ovdList').querySelector('.ovd-row[data-ovcid="' + C2 + '"]') || dRows[0];
  click(w, clickRow);
  await tick(120);
  check('点项目行关闭下钻弹窗', !id('maskOvDrill').classList.contains('on'));

  check('运行期无脚本异常', errors.length === 0, errors.join(' | '));

  /* ---------- 9. 未分配权限的普通用户 ---------- */
  const dom2 = makeDom({
    sessionUser: 'demo',
    data: { demo: JSON.parse(JSON.stringify(DATA)) },
    errors,
    installGlobals: function (w) { installTMap(w); }
  });
  const w2 = dom2.window, d2 = w2.document;
  await tick(420);
  w2.eval(AI_JS);
  w2.eval(OV_JS);
  await tick(200);
  check('未分配用户：顶栏无 AI 按钮、无弹窗', !d2.getElementById('btnAiReport') && !d2.getElementById('maskAiReport'));
  check('未分配用户：菜单无 AI 入口', !d2.getElementById('umAi') && !d2.getElementById('umAiCfg'));
  check('未分配用户：status.enabled=false', w2.__ai && w2.__ai.state.status && w2.__ai.state.status.enabled === false,
    JSON.stringify(w2.__ai && w2.__ai.state.status));

  /* ---------- 汇总 ---------- */
  let pass = 0, fail = 0;
  results.forEach(r => { if (r[0] === 'PASS') pass++; else { fail++; console.log('  ✗ ' + r[1] + (r[2] ? '  → ' + r[2] : '')); } });
  console.log('<<通过 ' + pass + ' / 共 ' + (pass + fail) + '>>');
  process.exit(fail ? 1 : 0);
})();

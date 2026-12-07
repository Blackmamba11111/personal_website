/* ============================================================
   test-crm-name-pick.js —— 客户名称候选下拉（2026-12-07）
     · 新建 / 编辑客户时可从 CRM 项目名中选择，名称已去掉「技术专用-」前缀
     · 输入防抖检索；↑↓ 选择、Enter 填入、Esc 关闭、清空即收起
     · 无结果时提示可直接用该名称新建
     · 公网版没有 /api/crm/projects：静默降级，不再重复请求
   ============================================================ */
const fs = require('fs');
const path = require('path');
const { makeDom } = require('./test-helpers-server');
const { installTMap } = require('./tmap-stub');

const results = [];
const errors = [];
function check(l, c, e) { results.push([c ? 'PASS' : 'FAIL', l, e === undefined ? '' : String(e)]); }
const tick = ms => new Promise(r => setTimeout(r, ms || 0));

const DATA = {
  regions: [{ id: 'r1', name: '华北片区', color: '#2563EB', provinces: ['河北'] }],
  customers: [
    { id: 'c1', name: '衡水银行集团', regionId: 'r1', province: '河北', city: '衡水', addr: '', lng: 115.60, lat: 37.70, freq: 'y4', contact: '', phone: '', note: '', hasCoords: true }
  ],
  visits: []
};

const PROJECTS = [
  { name: '衡水银行集团GSLB一期', customer: '衡水银行集团', raw: '技术专用-衡水银行集团GSLB一期' },
  { name: '衡水银行集团GSLB二期', customer: '衡水银行集团', raw: '技术专用-衡水银行集团GSLB二期' },
  { name: '中国建设银行股份有限公司', customer: '中国建设银行股份有限公司', raw: '技术专用-中国建设银行股份有限公司' }
];

const PICK_JS = fs.readFileSync(path.join(__dirname, '..', 'assets', 'crm-name-pick.js'), 'utf8');

function typeInto(w, el, v) {
  el.value = v;
  el.dispatchEvent(new w.Event('input', { bubbles: true }));
}
function key(w, el, k) {
  el.dispatchEvent(new w.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
}

(async function () {
  /* ---------- 正常链路 ---------- */
  const dom = makeDom({
    sessionUser: 'admin',
    data: { admin: JSON.parse(JSON.stringify(DATA)) },
    crmProjects: PROJECTS,
    errors,
    installGlobals: function (w) { installTMap(w); }
  });
  const w = dom.window, d = w.document;
  await tick(420);

  /* 外置脚本在 jsdom 里不会自动加载，手动注入（与页面 defer 的执行时机等价：DOM 已就绪） */
  w.eval(PICK_JS);

  const fName = d.getElementById('fName');
  const list = d.getElementById('fNameList');
  check('页面存在客户名称输入框与候选容器', !!fName && !!list);
  check('初始不显示候选面板', list.hidden === true);
  check('输入框已声明 combobox 语义', fName.getAttribute('role') === 'combobox' && fName.getAttribute('aria-expanded') === 'false');

  /* 1. 输入触发检索 */
  typeInto(w, fName, '衡水');
  await tick(420);                        /* 300ms 防抖 + 一次微任务 */
  const rows = list.querySelectorAll('.np-item');
  check('输入后弹出候选面板', list.hidden === false);
  check('命中 2 条（按 name 过滤）', rows.length === 2, String(rows.length));
  check('候选名已去掉「技术专用-」前缀',
    list.textContent.indexOf('衡水银行集团GSLB一期') >= 0 && list.textContent.indexOf('技术专用-') < 0,
    list.textContent.slice(0, 80));
  check('副行标出对应 CRM 客户名', /CRM 客户：衡水银行集团/.test(list.textContent), list.textContent.slice(0, 90));
  check('命中片段高亮', !!list.querySelector('.np-name b'), list.querySelector('.np-name') && list.querySelector('.np-name').innerHTML);
  check('aria-expanded 同步为 true', fName.getAttribute('aria-expanded') === 'true');

  /* 2. 键盘选择：↓ 选中第一条，Enter 填入 */
  key(w, fName, 'ArrowDown');
  const on = list.querySelector('.np-item.on');
  check('↓ 键高亮第一条', !!on, on && on.textContent.slice(0, 30));
  key(w, fName, 'Enter');
  check('Enter 把选中项写入输入框', fName.value === '衡水银行集团GSLB一期', fName.value);
  check('填入后面板关闭', list.hidden === true);
  check('填入后 aria-expanded 复位', fName.getAttribute('aria-expanded') === 'false');

  /* 3. Esc 关闭 */
  typeInto(w, fName, '银行');
  await tick(420);
  check('再次输入重新弹出', list.hidden === false);
  key(w, fName, 'Escape');
  check('Esc 关闭面板', list.hidden === true);

  /* 4. 无结果：提示可直接新建 */
  typeInto(w, fName, '查无此客户');
  await tick(420);
  check('无结果时给出新建提示', /可直接用这个名称新建客户/.test(list.textContent), list.textContent.slice(0, 80));
  check('无结果时没有可点条目', list.querySelectorAll('.np-item').length === 0);

  /* 5. 清空即收起 */
  typeInto(w, fName, '');
  await tick(60);
  check('清空输入后立即收起', list.hidden === true);

  /* 6. 鼠标点选（mousedown，避免失焦关面板） */
  typeInto(w, fName, '建设银行');
  await tick(420);
  const first = list.querySelector('.np-item');
  check('按 raw 也能命中（用户照抄 CRM 原文）', !!first && /中国建设银行/.test(first.textContent), first && first.textContent.slice(0, 40));
  if (first) {
    first.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  }
  check('点击条目写入输入框', fName.value === '中国建设银行股份有限公司', fName.value);
  check('点击后面板关闭', list.hidden === true);

  /* 7. 选中后原有重名校验仍生效（名称写入的是真实值，不是占位） */
  check('保存校验读到的就是候选名', d.getElementById('fName').value === '中国建设银行股份有限公司');

  check('运行期无脚本异常', errors.length === 0, errors.join(' | '));

  /* ---------- 公网降级：接口 404 ---------- */
  const dom2 = makeDom({
    sessionUser: 'admin',
    data: { admin: JSON.parse(JSON.stringify(DATA)) },
    crmProjects: PROJECTS,
    crmProjectsFail: true,
    errors,
    installGlobals: function (w) { installTMap(w); }
  });
  const w2 = dom2.window, d2 = w2.document;
  await tick(420);
  w2.eval(PICK_JS);
  const f2 = d2.getElementById('fName');
  const l2 = d2.getElementById('fNameList');
  typeInto(w2, f2, '衡水');
  await tick(420);
  check('接口 404 时不弹面板', l2.hidden === true);
  check('降级标记置位', !!(w2.__crmNamePick && w2.__crmNamePick.disabled && w2.__crmNamePick.disabled()));
  check('降级后输入框仍可正常输入', f2.value === '衡水');

  /* ---------- 清单从未同步：提示要先跑一次 CRM 检索 ---------- */
  const dom3 = makeDom({
    sessionUser: 'admin',
    data: { admin: JSON.parse(JSON.stringify(DATA)) },
    crmProjects: [],
    errors,
    installGlobals: function (w) { installTMap(w); }
  });
  const w3 = dom3.window, d3 = w3.document;
  await tick(420);
  w3.eval(PICK_JS);
  const f3 = d3.getElementById('fName');
  const l3 = d3.getElementById('fNameList');
  typeInto(w3, f3, '衡水');
  await tick(420);
  check('清单为空时提示「尚未同步」而不是「搜不到」',
    /尚未同步/.test(l3.textContent) && !/中没有匹配/.test(l3.textContent), l3.textContent.slice(0, 90));

  /* ---------- 交互回归（2026-12-07 实测反馈：只闪一下 / 滚轮一滚就没 / 接着敲也没了） ---------- */
  const dom4 = makeDom({
    sessionUser: 'admin',
    data: { admin: JSON.parse(JSON.stringify(DATA)) },
    crmProjects: PROJECTS,
    errors,
    installGlobals: function (w) { installTMap(w); }
  });
  const w4 = dom4.window, d4 = w4.document;
  await tick(420);
  w4.eval(PICK_JS);
  const f4 = d4.getElementById('fName');
  const l4 = d4.getElementById('fNameList');

  typeInto(w4, f4, '衡水');
  await tick(420);
  check('回归：首次检索能弹出', l4.hidden === false && l4.querySelectorAll('.np-item').length === 2);

  /* 1) 滚轮翻候选：列表自己的 scroll 不能把面板关掉 */
  l4.dispatchEvent(new w4.Event('scroll'));
  await tick(30);
  check('回归：列表内部滚动（滚轮翻候选）不关面板', l4.hidden === false);
  check('回归：内部滚动后候选仍在', l4.querySelectorAll('.np-item').length === 2);

  /* 2) 抽屉表单滚动：面板跟着输入框走，不是直接收起 */
  const body4 = d4.querySelector('#maskCust .modal-body');
  body4.dispatchEvent(new w4.Event('scroll'));
  await tick(40);
  check('回归：外部滚动面板跟随、不收起', l4.hidden === false);

  /* 3) 清空再重敲同一个关键词：不能因为「上次查过」就短路 */
  typeInto(w4, f4, '');
  await tick(60);
  check('回归：清空即收起', l4.hidden === true);
  typeInto(w4, f4, '衡水');
  await tick(420);
  check('回归：重敲同一关键词仍能弹出（清空已复位）', l4.hidden === false);

  /* 4) 选中后不应再自动弹一次（pick 触发的 input 事件被忽略） */
  key(w4, f4, 'ArrowDown');
  key(w4, f4, 'Enter');
  await tick(500);
  check('回归：选中填入后面板保持关闭（不会因回填再弹）', l4.hidden === true);
  check('回归：选中值正确', f4.value === '衡水银行集团GSLB一期', f4.value);

  /* 5) 一次 5xx 失败后仍可重试（以前任何失败都永久 disabled） */
  const origApi = w4.__namePick.api;
  let failedOnce = false;
  w4.__namePick.api = function (p) {
    if (!failedOnce && String(p).indexOf('/crm/projects') >= 0) {
      failedOnce = true;
      return Promise.resolve({ ok: false, status: 500, error: 'boom' });
    }
    return origApi(p);
  };
  typeInto(w4, f4, '建设');
  await tick(420);
  check('回归：单次 5xx 不弹面板', l4.hidden === true);
  check('回归：单次 5xx 不永久降级', w4.__crmNamePick.disabled() === false);
  typeInto(w4, f4, '建设银行');
  await tick(420);
  check('回归：失败后再输入仍能正常弹出', l4.hidden === false && !!l4.querySelector('.np-item'));
  w4.__namePick.api = origApi;

  /* 6) 中文输入法：组词期间不检索、不吞方向键 */
  typeInto(w4, f4, '');
  await tick(60);
  f4.dispatchEvent(new w4.Event('compositionstart'));
  f4.value = 'hengshui';
  f4.dispatchEvent(new w4.Event('input'));
  await tick(420);
  check('回归：拼音组词期间不发检索、不弹面板', l4.hidden === true);
  const composingKey = new w4.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true, isComposing: true });
  f4.dispatchEvent(composingKey);
  check('回归：组词中的方向键不被拦截', composingKey.defaultPrevented === false);
  f4.value = '衡水';
  f4.dispatchEvent(new w4.Event('compositionend'));
  await tick(300);
  check('回归：上屏后正常检索', l4.hidden === false && l4.querySelectorAll('.np-item').length === 2);

  /* ---------- 汇总 ---------- */
  let pass = 0, fail = 0;
  results.forEach(r => { if (r[0] === 'PASS') pass++; else { fail++; console.log('  ✗ ' + r[1] + (r[2] ? '  → ' + r[2] : '')); } });
  console.log('<<通过 ' + pass + ' / 共 ' + (pass + fail) + '>>');
  process.exit(fail ? 1 : 0);
})();

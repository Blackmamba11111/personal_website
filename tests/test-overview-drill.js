/* ============================================================
   test-overview-drill.js —— 总览四张 KPI 卡下钻
     · 四张读数窗均为按钮，带 data-ovk
     · 客户总数 → 全部客户；待处理 → 未达标 + 部分
     · 达标率色条绿/黄/红三段可分别下钻
     · 点清单里的客户 → 关弹窗并打开该客户详情
     · ✕ / Esc 可关闭
   ============================================================ */
const { makeDom } = require('./test-helpers-server');
const { installTMap } = require('./tmap-stub');

const results = [];
const errors = [];
function check(l, c, e) { results.push([c ? 'PASS' : 'FAIL', l, e === undefined ? '' : String(e)]); }
const tick = ms => new Promise(r => setTimeout(r, ms || 0));

/* 固定 2026-10-12（2026Q4）：甲=已达标，乙=部分(1/2组)，丙/丁=未达标 */
const DATA = {
  regions: [{ id: 'r1', name: '华北片区', color: '#2563EB', provinces: ['河北'] }],
  customers: [
    { id: 'c1', name: '甲客户', regionId: 'r1', province: '河北', city: '衡水', addr: '', lng: 115.60, lat: 37.70, freq: 'y4', contact: '', phone: '', note: '', hasCoords: true },
    { id: 'c2', name: '乙客户', regionId: 'r1', province: '河北', city: '衡水', addr: '', lng: 115.61, lat: 37.71, freq: 'y4', contact: '', phone: '', note: '', hasCoords: true,
      units: [{ id: 'k1', name: '组一', owner: '', note: '' }, { id: 'k2', name: '组二', owner: '', note: '' }] },
    { id: 'c3', name: '丙客户', regionId: 'r1', province: '河北', city: '衡水', addr: '', lng: 115.62, lat: 37.72, freq: 'y4', contact: '', phone: '', note: '', hasCoords: true },
    { id: 'c4', name: '丁客户', regionId: 'r1', province: '河北', city: '衡水', addr: '', lng: 115.63, lat: 37.73, freq: 'y4', contact: '', phone: '', note: '', hasCoords: true }
  ],
  visits: [
    { id: 'v1', customerId: 'c1', date: '2026-10-05', by: '', note: '' },
    { id: 'v2', customerId: 'c2', date: '2026-10-06', by: '', note: '', unitIds: ['k1'] }
  ]
};

(async function () {
  const FIXED = new Date('2026-10-12T10:00:00+08:00').getTime();
  const dom = makeDom({
    sessionUser: 'admin',
    data: { admin: JSON.parse(JSON.stringify(DATA)) },
    crmMatches: { '丁客户': { status: 'ok', warranty: { status: 'expired' } } },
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

  const id = x => d.getElementById(x);
  const maskOn = () => id('maskOvDrill').classList.contains('on');
  const rows = () => d.querySelectorAll('#ovdList .ovd-row');

  /* 打开总览 */
  const nav = d.querySelector('[data-nav="overview"]');
  check('总览入口存在', !!nav);
  nav.click();
  await tick(120);

  const cards = d.querySelectorAll('#ovKpis .ov-kpi');
  check('渲染出四张 KPI 卡', cards.length === 4, cards.length);
  const kinds = Array.prototype.map.call(cards, c => c.getAttribute('data-ovk'));
  check('四张卡均为按钮且带 data-ovk',
    Array.prototype.every.call(cards, c => c.tagName === 'BUTTON') &&
    ['total', 'rate', 'todo', 'risk'].every(k => kinds.indexOf(k) >= 0), kinds.join(','));

  /* 1. 客户总数 → 全部 4 家 */
  d.querySelector('#ovKpis [data-ovk="total"]').click();
  await tick(60);
  check('点客户总数打开下钻弹窗', maskOn());
  check('标题为「全部客户」', id('ovdTitle').textContent === '全部客户', id('ovdTitle').textContent);
  check('列出全部 4 家', rows().length === 4, rows().length);
  const firstRow = rows()[0];
  check('清单行含区域名', !!firstRow && /华北片区/.test(firstRow.textContent), firstRow && firstRow.textContent);
  check('未达标排在前面', !!firstRow && /未达标/.test(firstRow.textContent), firstRow && firstRow.textContent.slice(0, 40));

  /* 关闭：✕ 按钮 */
  d.querySelector('#maskOvDrill [data-close]').click();
  await tick(40);
  check('✕ 可关闭弹窗', !maskOn());

  /* 2. 待处理 → 未达标 2 + 部分 1 = 3 家 */
  d.querySelector('#ovKpis [data-ovk="todo"]').click();
  await tick(60);
  check('待处理列出 3 家', rows().length === 3, rows().length);
  check('待处理标题正确', id('ovdTitle').textContent === '待处理客户', id('ovdTitle').textContent);

  /* 3. 达标率色条分段：红段 = 未达标 2 家 */
  const barMiss = d.querySelector('#ovKpis .subbar i[data-ovk="miss"]');
  check('色条红段可点', !!barMiss);
  barMiss.click();
  await tick(60);
  check('点红段标题为「未达标客户」', id('ovdTitle').textContent === '未达标客户', id('ovdTitle').textContent);
  check('点红段列出 2 家', rows().length === 2, rows().length);

  /* 4. 绿段 = 已达标 1 家 */
  d.querySelector('#ovKpis .subbar i[data-ovk="ok"]').click();
  await tick(60);
  check('点绿段列出 1 家', rows().length === 1, rows().length);
  check('绿段内容为已达标', /已达标/.test(rows()[0].textContent), rows()[0].textContent.slice(0, 40));

  /* 5. 黄段 = 部分 1 家，且显示分组进度 1/2 */
  d.querySelector('#ovKpis .subbar i[data-ovk="part"]').click();
  await tick(60);
  check('点黄段列出 1 家', rows().length === 1, rows().length);
  check('部分完成显示分组进度', /1\/2 组/.test(rows()[0].textContent), rows()[0].textContent);

  /* 6. 点清单行 → 关弹窗 + 打开该客户详情 */
  rows()[0].click();
  await tick(260);
  check('点客户行后下钻弹窗关闭', !maskOn());
  check('点客户行后详情抽屉打开', id('maskDetail').classList.contains('on'),
    id('maskDetail').className);

  /* 7. 维保风险卡也能打开（无 CRM 时为空态，不报错） */
  id('maskDetail').classList.remove('on');
  d.querySelector('#ovKpis [data-ovk="risk"]').click();
  await tick(60);
  check('维保风险卡可打开下钻', maskOn());
  check('维保风险标题正确', id('ovdTitle').textContent === '维保风险客户', id('ovdTitle').textContent);

  /* 8. Esc 关闭 */
  d.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await tick(40);
  check('Esc 可关闭下钻弹窗', !maskOn());

  check('运行期无脚本异常', errors.length === 0, errors.slice(0, 2).join(' | '));

  let pass = 0;
  results.forEach(function (r) {
    if (r[0] === 'PASS') pass++;
    else console.log('  FAIL  ' + r[1] + (r[2] ? '  [' + r[2] + ']' : ''));
  });
  console.log('通过 ' + pass + ' / 共 ' + results.length);
  process.exit(pass === results.length ? 0 : 1);
})();

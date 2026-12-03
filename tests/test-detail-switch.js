/* ============================================================
   test-detail-switch.js —— 客户详情「双击直达巡检台账 + 单击切换」
     · 双击左侧客户卡片：打开详情并落到「登记巡检」段
     · 详情已打开时单击其他客户：台账切到该客户，仍停在同一段
     · 表单里有未保存内容时先确认，取消则不切换
   ============================================================ */
const { makeDom } = require('./test-helpers-server');
const { installTMap } = require('./tmap-stub');

const results = [];
const errors = [];
function check(l, c, e) { results.push([c ? 'PASS' : 'FAIL', l, e === undefined ? '' : String(e)]); }
const tick = ms => new Promise(r => setTimeout(r, ms));

const DATA = {
  regions: [{ id: 'r1', name: '北京片区', color: '#2563EB', provinces: ['北京'] }],
  customers: [
    { id: 'c1', name: '甲客户', regionId: 'r1', province: '北京', city: '海淀区', addr: '', lng: 116.3, lat: 39.9, freq: 'y4', contact: '', phone: '', note: '', hasCoords: true },
    { id: 'c2', name: '乙客户', regionId: 'r1', province: '北京', city: '西城区', addr: '', lng: 116.36, lat: 39.91, freq: 'y4', contact: '', phone: '', note: '', hasCoords: true }
  ],
  visits: []
};

(async function () {
  const dom = makeDom({
    sessionUser: 'admin',
    data: { admin: JSON.parse(JSON.stringify(DATA)), demo: JSON.parse(JSON.stringify(DATA)) },
    errors,
    installGlobals: installTMap
  });
  const w = dom.window, d = w.document;
  await tick(320);

  const id = x => d.getElementById(x);
  const cardOf = n => Array.prototype.filter.call(d.querySelectorAll('#custList .card-cust'),
    el => el.querySelector('.cc-name').textContent === n)[0];
  const navOn = () => {
    const b = d.querySelector('#dNav button.on');
    return b ? b.getAttribute('data-dnav') : '';
  };
  const fire = (el, type) => el.dispatchEvent(new w.MouseEvent(type, { bubbles: true, cancelable: true }));

  check('两个客户卡片已渲染', !!cardOf('甲客户') && !!cardOf('乙客户'));

  /* ---------- 双击：打开详情并直达台账 ---------- */
  fire(cardOf('甲客户'), 'dblclick');
  await tick(40);
  check('双击打开详情抽屉', id('maskDetail').classList.contains('on'));
  check('双击后落在「登记巡检」段', navOn() === 'dVisitFormBlock', navOn());
  check('详情标题为双击的客户', id('dName').textContent === '甲客户', id('dName').textContent);

  /* ---------- 单击其他客户：切换台账、保持段位 ---------- */
  fire(cardOf('乙客户'), 'click');
  await tick(320);
  check('详情开着时单击其他客户切换台账', id('dName').textContent === '乙客户', id('dName').textContent);
  check('切换后仍停在「登记巡检」段', navOn() === 'dVisitFormBlock', navOn());

  /* ---------- 有未保存内容：先确认 ---------- */
  id('dVisitBy').value = '潘超';
  fire(cardOf('甲客户'), 'click');
  await tick(320);
  check('已填写巡检内容时切换先确认', id('maskConfirm').classList.contains('on'));
  check('确认前不切换客户', id('dName').textContent === '乙客户', id('dName').textContent);
  fire(id('cfCancel'), 'click');
  await tick(80);
  check('取消后仍停在原客户', id('dName').textContent === '乙客户', id('dName').textContent);

  /* ---------- 清空后可直接切换 ---------- */
  id('dVisitBy').value = '';
  fire(cardOf('甲客户'), 'click');
  await tick(320);
  check('清空输入后直接切换', id('dName').textContent === '甲客户', id('dName').textContent);

  /* ---------- 关闭后再次双击 ---------- */
  fire(d.querySelector('#maskDetail [data-close]'), 'click');
  await tick(40);
  check('详情可正常关闭', !id('maskDetail').classList.contains('on'));
  fire(cardOf('乙客户'), 'dblclick');
  await tick(40);
  check('关闭后双击重新打开并直达台账',
    id('maskDetail').classList.contains('on') && navOn() === 'dVisitFormBlock', navOn());

  check('交互过程无脚本报错', errors.length === 0, errors.slice(0, 2).join(' | '));

  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('===== 客户详情：双击直达台账 / 单击切换 =====');
  results.forEach(r => console.log(r[0] + '  ' + r[1] + (r[2] ? '   [' + r[2] + ']' : '')));
  console.log('-----');
  console.log('通过 ' + pass + ' / 共 ' + results.length);
  process.exit(pass === results.length ? 0 : 1);
})().catch(function (e) {
  console.error('测试异常：' + (e && e.stack ? e.stack : e));
  process.exit(1);
});

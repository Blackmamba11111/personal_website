/* ============================================================
   test-unlock-ui.js —— 超管「解锁账号」按钮
     · 锁定中的账号在用户表里显示剩余时间与解锁按钮
     · 未锁定的账号不出现该按钮（不占常驻空间）
     · 点击后调用 POST /users/<name>/unlock，刷新后标记消失
   ============================================================ */
const { makeDom, fixture } = require('./test-helpers-server');

const results = [];
const errors = [];
function check(l, c, e) { results.push([c ? 'PASS' : 'FAIL', l, e === undefined ? '' : String(e)]); }
const tick = ms => new Promise(r => setTimeout(r, ms));

(async function () {
  const f = fixture();
  /* demo 处于锁定中，剩余 252 秒（4:12）；admin 正常 */
  f.users[1].loginLock = { locked: true, leftMs: 252000, fails: 0 };

  const dom = makeDom({ fixture: f, sessionUser: 'admin', errors });
  const w = dom.window, d = w.document;
  await tick(400);

  const umUsers = d.getElementById('umUsers');
  check('用户管理入口存在', !!umUsers);
  umUsers.click();
  await tick(200);

  const rowOf = uid => d.querySelector('#usersTableWrap tr[data-uid="' + uid + '"]');
  const demoRow = rowOf('u-demo');
  const adminRow = rowOf('u-admin');

  check('用户表已渲染两行', !!demoRow && !!adminRow, (demoRow ? 'demo✓ ' : 'demo✗') + (adminRow ? 'admin✓' : 'admin✗'));
  check('锁定账号显示剩余时间', !!demoRow && /锁定 4:12/.test(demoRow.textContent),
    demoRow && demoRow.textContent.replace(/\s+/g, ' ').slice(0, 110));

  const unlockBtn = demoRow && demoRow.querySelector('[data-ua="unlock"]');
  check('锁定账号出现解锁按钮', !!unlockBtn);

  check('未锁定账号不显示解锁按钮', !!adminRow && !adminRow.querySelector('[data-ua="unlock"]'));

  if (unlockBtn) {
    unlockBtn.click();
    await tick(400);
    const call = ((w.__SRV__ && w.__SRV__.calls) || [])
      .filter(c => /\/users\/demo\/unlock$/.test(c.path))[0];
    check('点击后以 POST 调用解锁接口', !!call && call.method === 'POST', call ? call.method + ' ' + call.path : '未发起请求');

    const demo2 = rowOf('u-demo');
    check('解锁后标记与按钮同时消失',
      !!demo2 && !/锁定 \d/.test(demo2.textContent) && !demo2.querySelector('[data-ua="unlock"]'),
      demo2 && demo2.textContent.replace(/\s+/g, ' ').slice(0, 110));

    const toast = d.getElementById('toast');
    check('提示已解除锁定', !!toast && /已解除/.test(toast.textContent), toast && toast.textContent);
  } else {
    check('点击后以 POST 调用解锁接口', false, '按钮不存在，跳过');
    check('解锁后标记与按钮同时消失', false, '按钮不存在，跳过');
    check('提示已解除锁定', false, '按钮不存在，跳过');
  }

  check('运行期无脚本异常', errors.length === 0, errors.slice(0, 2).join(' | '));

  let pass = 0;
  results.forEach(function (r) {
    if (r[0] === 'PASS') pass++;
    else console.log('  FAIL  ' + r[1] + (r[2] ? '  [' + r[2] + ']' : ''));
  });
  console.log('通过 ' + pass + ' / 共 ' + results.length);
  process.exit(pass === results.length ? 0 : 1);
})();

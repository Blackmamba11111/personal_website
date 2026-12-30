/* ============================================================
   test-auth.js —— V2 登录 / 权限 / 数据隔离 / 用户管理 回归测试
   ============================================================ */
const { makeDom, mkUser, fixture, dataKey, hashPwd, SCOPE_ALL } = require('./test-helpers-server');

const results = [];
const errors = [];
function check(l, c, e) { results.push([c ? 'PASS' : 'FAIL', l, e || '']); }
const tick = ms => new Promise(r => setTimeout(r, ms));

/* 构造一个小台账 */
function mkDB(n, prefix) {
  return {
    regions: [{ id: 'r1', name: '片区', color: '#2563EB', provinces: ['河北'] }],
    customers: Array.from({ length: n }, (_, i) => ({
      id: prefix + 'c' + i, name: prefix + '客户' + i, regionId: 'r1', province: '河北',
      city: '衡水', addr: '', lng: 115.7 + i * 0.01, lat: 37.7, freq: 'y4',
      contact: '', phone: '', note: '', hasCoords: true
    })),
    visits: []
  };
}
const idOf = (d, x) => d.getElementById(x);
const click = (w, el) => el && el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
const fire = (w, el, t) => el.dispatchEvent(new w.Event(t, { bubbles: true, cancelable: true }));
const submit = (w, form) => form.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
const usersOf = w => JSON.parse(w.localStorage.getItem('inspection_board_users_v1')).users;

(async function main() {

  /* ================= 1. 登录门禁 ================= */
  {
    const dom = makeDom({ sessionUser: null, errors });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);

    check('未登录时展示登录页', id('authView').classList.contains('on'));
    check('未登录时看板不渲染客户', id('stTotal').textContent === '0', id('stTotal').textContent);

    click(w, id('btnAdd'));
    check('未登录时写操作未绑定（不打开抽屉）', !id('maskCust').classList.contains('on'));

    submit(w, id('loginForm'));
    check('空用户名/密码给出提示', id('authErr').classList.contains('on')
      && id('authErr').textContent.indexOf('请输入') >= 0, id('authErr').textContent);

    id('loginUser').value = 'demo';
    id('loginPwd').value = 'wrong-password';
    submit(w, id('loginForm'));
    await tick(40);   /* 登录改走 /api/auth/login，需等异步返回 */
    check('密码错误被拒绝', id('authView').classList.contains('on')
      && id('authErr').textContent.indexOf('不正确') >= 0, id('authErr').textContent);

    id('loginUser').value = 'no-such-user';
    id('loginPwd').value = 'whatever';
    submit(w, id('loginForm'));
    await tick(40);
    check('不存在的用户名同样报「不正确」（不泄露账号是否存在）',
      id('authErr').textContent.indexOf('不正确') >= 0, id('authErr').textContent);

    id('loginUser').value = 'demo';
    id('loginPwd').value = 'demo888';
    /* 2026-10-26：登录页已移除「记住登录」，令牌固定写入 sessionStorage */
    submit(w, id('loginForm'));
    await tick(60);
    check('正确密码登录成功', !id('authView').classList.contains('on'));
    check('登录后加载到自己的台账（14 家示例客户）', id('stTotal').textContent === '14', id('stTotal').textContent);
    check('登录后持有服务端签发的会话令牌（仅 sessionStorage，不落 localStorage）',
      !!w.sessionStorage.getItem('inspection_board_token_v1')
      && !w.localStorage.getItem('inspection_board_token_v1'));
    check('普通用户账号标识正确', id('userRoleText').textContent === '普通用户', id('userRoleText').textContent);
    check('账号区显示登录名而非姓名', id('userNameText').textContent === 'demo', id('userNameText').textContent);
    w.close();
  }

  /* ================= 2. 停用账号 / 会话失效 ================= */
  {
    const fx = { version: 1, users: [
      mkUser({ username: 'admin', name: '超级管理员', role: 'admin', password: 'admin888' }),
      mkUser({ username: 'off', name: '已停用用户', role: 'user', password: 'off888', status: 'disabled' })
    ] };
    const dom = makeDom({ fixture: fx, sessionUser: null, errors });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);
    id('loginUser').value = 'off';
    id('loginPwd').value = 'off888';
    submit(w, id('loginForm'));
    await tick(40);
    check('停用账号拒绝登录并说明原因', id('authView').classList.contains('on')
      && id('authErr').textContent.indexOf('停用') >= 0, id('authErr').textContent);
    w.close();
  }
  {
    /* 会话指向已被停用的账号 → 应回落到登录页 */
    const fx = { version: 1, users: [
      mkUser({ username: 'admin', name: '超级管理员', role: 'admin', password: 'admin888' }),
      mkUser({ username: 'off', name: '已停用用户', role: 'user', password: 'off888', status: 'disabled' })
    ] };
    const dom = makeDom({ fixture: fx, sessionUser: 'off', errors });
    await tick(260);
    check('存量会话对应的账号被停用后，直接回到登录页',
      dom.window.document.getElementById('authView').classList.contains('on'));
    dom.window.close();
  }

  /* ================= 3. 普通用户权限边界 ================= */
  {
    const dom = makeDom({ sessionUser: 'demo', errors });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);

    click(w, id('userChip'));
    check('账号菜单可打开', id('userMenu').classList.contains('on'));
    check('普通用户菜单不显示「用户管理」入口', id('umUsers').style.display === 'none',
      'display=' + id('umUsers').style.display);
    check('普通用户菜单不显示「数据范围」选择器', id('umScopeWrap').style.display === 'none');
    click(w, id('umUsers'));
    check('普通用户即便触发入口也进不了用户管理页', !id('usersView').classList.contains('on'));
    w.close();
  }

  /* ================= 4. 超管：汇总视图（只读） ================= */
  {
    const dom = makeDom({
      sessionUser: 'admin',
      data: { admin: mkDB(2, 'A-'), demo: mkDB(3, 'B-') },
      errors
    });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);

    check('超管默认进入汇总视图', id('roBanner').classList.contains('on'));
    check('汇总视图合并全部账号数据（2+3=5）', id('stTotal').textContent === '5', id('stTotal').textContent);
    check('汇总视图同名区域跨账号合并（全部 + 1 个）',
      d.querySelectorAll('#regionChips .chip').length === 2,
      d.querySelectorAll('#regionChips .chip').length + ' 个 chip');
    check('汇总视图账号标识显示「汇总」', id('userRoleText').textContent === '汇总', id('userRoleText').textContent);
    check('汇总视图区域不再带账号前缀（同名合并）',
      id('custList').textContent.indexOf('片区') >= 0
      && id('custList').textContent.indexOf('超级管理员 · 片区') < 0);

    const before = {
      admin: w.localStorage.getItem(dataKey('admin')),
      demo: w.localStorage.getItem(dataKey('demo'))
    };
    click(w, id('btnAdd'));
    check('汇总视图拦截「新增客户」', !id('maskCust').classList.contains('on'));
    check('汇总视图给出只读提示', id('toast').textContent.indexOf('只读') >= 0, id('toast').textContent);
    click(w, id('btnRegions'));
    check('汇总视图拦截「区域设置」', !id('maskRegion').classList.contains('on'));
    check('拦截后各账号台账未被写入',
      w.localStorage.getItem(dataKey('admin')) === before.admin
      && w.localStorage.getItem(dataKey('demo')) === before.demo);
    w.close();
  }

  /* ================= 5. 超管：切换到具体用户（可编辑）+ 数据隔离 ================= */
  {
    const dom = makeDom({
      sessionUser: 'admin',
      data: { admin: mkDB(2, 'A-'), demo: mkDB(3, 'B-') },
      errors
    });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);

    id('scopeSel').value = 'demo';
    fire(w, id('scopeSel'), 'change');
    await tick(40);
    check('切换到具体用户后只读横幅消失', !id('roBanner').classList.contains('on'));
    check('切换到「演示用户」后数据为该用户台账（3 家）', id('stTotal').textContent === '3', id('stTotal').textContent);
    check('切换后账号标识回到角色名', id('userRoleText').textContent === '超级管理员', id('userRoleText').textContent);

    /* 在该用户台账下新增客户 → 只影响该用户存储 */
    const adminBefore = w.localStorage.getItem(dataKey('admin'));
    click(w, id('btnAdd'));
    check('切换到具体用户后可编辑（抽屉打开）', id('maskCust').classList.contains('on'));
    id('fName').value = '超管代录客户';
    click(w, id('btnSaveCust'));
    await tick(40);
    const demoDB = JSON.parse(w.localStorage.getItem(dataKey('demo')));
    check('新增写入到被切换用户的台账', demoDB.customers.length === 4, demoDB.customers.length + ' 家');
    check('新增不会污染超管自己的台账',
      w.localStorage.getItem(dataKey('admin')) === adminBefore);
    check('新增不会污染其他账号', JSON.parse(w.localStorage.getItem(dataKey('demo'))).customers
      .filter(c => c.name === '超管代录客户').length === 1);
    w.close();
  }

  /* ================= 6. 用户管理：新建 / 校验 / 唯一性 ================= */
  {
    const dom = makeDom({ sessionUser: 'admin', data: { admin: mkDB(1, 'A-') }, errors });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);

    click(w, id('userChip'));
    click(w, id('umUsers'));
    check('超管可打开用户管理页', id('usersView').classList.contains('on'));
    check('用户列表行数 = 2', d.querySelectorAll('#usersTableWrap tbody tr').length === 2,
      d.querySelectorAll('#usersTableWrap tbody tr').length + ' 行');

    /* 用户名非法 */
    click(w, id('btnNewUser'));
    check('新建用户弹窗打开', id('maskUser').classList.contains('on'));
    id('uUsername').value = 'ab';                 // 太短
    id('uName').value = '张三';
    id('uPwd').value = 'zhang888';
    click(w, id('btnSaveUser'));
    check('用户名过短被拒绝', usersOf(w).length === 2 && id('maskUser').classList.contains('on'));
    check('给出用户名规则提示', id('toast').textContent.indexOf('3–32') >= 0, id('toast').textContent);

    /* 用户名重复 */
    id('uUsername').value = 'demo';
    click(w, id('btnSaveUser'));
    check('用户名重复被拒绝', usersOf(w).length === 2);
    check('给出重名提示', id('toast').textContent.indexOf('已存在') >= 0, id('toast').textContent);

    /* 密码过短 */
    id('uUsername').value = 'zhangsan';
    id('uPwd').value = '123';
    click(w, id('btnSaveUser'));
    check('密码过短被拒绝', usersOf(w).length === 2);
    check('给出密码长度提示', id('toast').textContent.indexOf('8 位') >= 0, id('toast').textContent);

    /* 正常创建（复制示例数据） */
    id('uPwd').value = 'zhang888';
    id('uNote').value = '河北片区';
    id('uSeed').value = 'demo';
    click(w, id('btnSaveUser'));
    await tick(40);
    check('创建成功后用户数 = 3', usersOf(w).length === 3, usersOf(w).length + '');
    check('新用户角色为普通用户', usersOf(w).filter(u => u.username === 'zhangsan')[0].role === 'user');
    check('弹窗已关闭', !id('maskUser').classList.contains('on'));
    const zs = w.__SRV__.ledgers['zhangsan'];
    check('新用户台账已按选项初始化（复制示例数据 = 14 家）', zs && zs.customers.length === 14,
      zs ? zs.customers.length + ' 家' : '无台账');
    check('用户列表刷新为 3 行', d.querySelectorAll('#usersTableWrap tbody tr').length === 3);

    /* 空台账选项 */
    click(w, id('btnNewUser'));
    id('uUsername').value = 'lisi';
    id('uName').value = '李四';
    id('uPwd').value = 'lisi8888';
    id('uSeed').value = 'empty';
    click(w, id('btnSaveUser'));
    await tick(40);
    const ls = w.__SRV__.ledgers['lisi'];
    check('选择空台账时新用户数据为空', !!ls && ls.customers.length === 0 && ls.regions.length === 0);

    /* 共享现有用户数据：wangwu 与 zhangsan 共用同一份台账（双向同步） */
    click(w, id('btnNewUser'));
    await tick(60);                           /* 等来源下拉的回源刷新完成 */
    check('初始数据含「共享现有用户」选项', id('uSeed').textContent.indexOf('共享现有用户') >= 0);
    check('默认隐藏来源用户下拉', id('uSeedCopyWrap').style.display === 'none');
    id('uUsername').value = 'wangwu';
    id('uName').value = '王五';
    id('uPwd').value = 'wangw888';
    id('uSeed').value = 'copy';
    id('uSeed').dispatchEvent(new w.Event('change', { bubbles: true }));
    check('选择共享后显示来源用户下拉', id('uSeedCopyWrap').style.display === 'block');
    check('来源下拉已列出用户并带数据量', id('uSeedUser').textContent.indexOf('zhangsan') >= 0 &&
      id('uSeedUser').textContent.indexOf('14 家客户') >= 0, id('uSeedUser').textContent.slice(0, 120));
    id('uSeedUser').value = 'zhangsan';
    click(w, id('btnSaveUser'));
    await tick(60);
    check('共享创建成功（用户数 = 5）', usersOf(w).length === 5, usersOf(w).length + '');
    const wwView = usersOf(w).filter(u => u.username === 'wangwu')[0];
    check('wangwu 记录了共享来源', wwView.shareFrom === 'zhangsan', JSON.stringify(wwView.shareFrom));
    check('zhangsan 的共享成员含 wangwu',
      usersOf(w).filter(u => (u.shareFrom || '') === 'zhangsan').map(u => u.username).indexOf('wangwu') >= 0);
    check('共享不复制数据（wangwu 无独立台账）', !w.__SRV__.ledgers['wangwu']);
    check('来源用户数据不受影响', w.__SRV__.ledgers['zhangsan'].customers.length === 14);
    check('共享创建后弹窗已关闭', !id('maskUser').classList.contains('on'));

    /* 双向同步：admin 改 zhangsan 的台账后，wangwu 读取到同一份数据 */
    const zData = JSON.parse(JSON.stringify(w.__SRV__.ledgers['zhangsan']));
    zData.customers[0].phone = '13900000000';                 /* 修改 → 触发字段级明细 */
    zData.customers.push({ id: 'c-new', name: '同步测试客户', regionId: '', province: '', city: '', addr: '', lng: 114.5, lat: 38.0, freq: { type: 'month', times: 1 }, contact: '', phone: '', note: '' });
    await w.fetch('/api/ledger', { method: 'PUT', body: JSON.stringify({ scope: 'zhangsan', data: zData }), headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' } });
    const snap = await (await w.fetch('/api/ledger')).json();
    check('owner 数据已更新（15 家）', w.__SRV__.ledgers['zhangsan'].customers.length === 15);
    check('共享成员读取到同一份数据（15 家）', snap.ok && snap.data.ledgers['wangwu'] &&
      snap.data.ledgers['wangwu'].customers.length === 15,
      snap.ok ? Object.keys(snap.data.ledgers['wangwu'].customers.length ? { n: 1 } : {}).length + '' : '无');

    /* 数据日志：操作人 / 对象 / 动作 / 字段级明细 */
    const lj = await (await w.fetch('/api/logs?username=wangwu')).json();
    check('共享成员按归属者查到日志', lj.ok && lj.data.owner === 'zhangsan', JSON.stringify(lj.data && lj.data.owner));
    const addLog = lj.data.logs.filter(l => l.kind === 'customer' && l.action === 'add')[0];
    check('日志记录了新增客户与操作人', !!addLog && addLog.actor === 'admin' && addLog.target === '同步测试客户',
      JSON.stringify(addLog));
    check('日志记录了字段级明细', lj.data.logs.some(l => l.detail.indexOf('联系电话：空 → 13900000000') >= 0),
      JSON.stringify(lj.data.logs.slice(0, 3)));

    /* 数据日志页：按数据集筛选展示 */
    click(w, id('btnDataLogs'));
    await tick(40);
    check('数据日志页已打开', id('logsView').classList.contains('on'));
    id('logsScope').value = 'wangwu';         /* 成员入口 → 解析到 zhangsan 的数据集 */
    id('logsScope').dispatchEvent(new w.Event('change', { bubbles: true }));
    await tick(40);
    check('日志页解析共享归属并展示记录', id('logsSub').textContent.indexOf('zhangsan') >= 0 &&
      d.querySelectorAll('#logsTableWrap tbody tr').length >= 2,
      id('logsSub').textContent + ' / ' + d.querySelectorAll('#logsTableWrap tbody tr').length + ' 行');
    check('日志页含变更明细列', id('logsTableWrap').textContent.indexOf('客户') >= 0);

    /* 删除共享 owner：数据与成员转移给最早的成员 */
    click(w, id('btnLogsBack'));
    await tick(20);
    const rows2 = [...d.querySelectorAll('#usersTableWrap tbody tr')];
    /* 用户列表默认按显示名称排序，wangwu（王五）会排在 zhangsan（张三）前，
       且 wangwu 行含「共享自 zhangsan」字样 → 须排除共享行，精确定位来源行 */
    const zsRow2 = rows2.filter(r => r.textContent.indexOf('zhangsan') >= 0 && r.textContent.indexOf('共享自') < 0)[0];
    click(w, zsRow2.querySelector('[data-ua="del"]'));
    click(w, id('cfOk'));
    await tick(40);
    const wwAfter = usersOf(w).filter(u => u.username === 'wangwu')[0];
    check('删除 owner 后成员转正（wangwu 成为归属者）',
      !(wwAfter.shareFrom || '').length &&
      usersOf(w).filter(u => (u.shareFrom || '') === 'wangwu').length === 0,
      JSON.stringify(wwAfter.shareFrom));
    check('数据转移给成员（15 家保留）', (w.__SRV__.ledgers['wangwu'] || { customers: [] }).customers.length === 15,
      String((w.__SRV__.ledgers['wangwu'] || { customers: [] }).customers.length));
    /* 自我保护：不能删除自己 */
    const rows = [...d.querySelectorAll('#usersTableWrap tbody tr')];
    const adminRow = rows.filter(r => r.textContent.indexOf('admin') >= 0)[0];
    const selfDel = adminRow.querySelector('[data-ua="del"]');
    check('不能删除当前登录账号（按钮禁用）', selfDel.disabled === true);

    /* 删除他人：确认后连台账一起清掉 */
    const lisiRow = rows.filter(r => r.textContent.indexOf('lisi') >= 0)[0];
    click(w, lisiRow.querySelector('[data-ua="del"]'));
    check('删除用户弹出确认框', id('maskConfirm').classList.contains('on'));
    click(w, id('cfOk'));
    await tick(40);
    check('用户已删除', usersOf(w).length === 3 && !usersOf(w).some(u => u.username === 'lisi'),
      usersOf(w).map(u => u.username).join(','));
    check('被删用户的台账已清除', !w.__SRV__.ledgers['lisi']
      && w.localStorage.getItem(dataKey('lisi')) === null);
    w.close();
  }

  /* ================= 7. 最后一个超管保护 ================= */
  {
    const fx = { version: 1, users: [
      mkUser({ username: 'admin', name: '唯一超管', role: 'admin', password: 'admin888' })
    ] };
    const dom = makeDom({ fixture: fx, sessionUser: 'admin', errors });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);
    click(w, id('userChip'));
    click(w, id('umUsers'));
    const row = d.querySelector('#usersTableWrap tbody tr');
    check('唯一超管的「停用」被禁用', row.querySelector('[data-ua="toggle"]').disabled === true);
    check('唯一超管的「删除」被禁用', row.querySelector('[data-ua="del"]').disabled === true);

    /* 降级保护 */
    click(w, row.querySelector('[data-ua="edit"]'));
    id('uRole').value = 'user';
    click(w, id('btnSaveUser'));
    check('唯一超管不能被降级', usersOf(w)[0].role === 'admin');
    check('降级被拒时给出说明', id('toast').textContent.indexOf('超级管理员') >= 0, id('toast').textContent);
    w.close();
  }

  /* ================= 8. 重置密码 / 修改自己的密码 ================= */
  {
    const dom = makeDom({ sessionUser: 'admin', data: { admin: mkDB(1, 'A-') }, errors });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);

    /* 超管重置 demo 的密码 */
    click(w, id('userChip'));
    click(w, id('umUsers'));
    const demoRow = [...d.querySelectorAll('#usersTableWrap tbody tr')]
      .filter(r => r.textContent.indexOf('demo') >= 0)[0];
    click(w, demoRow.querySelector('[data-ua="pwd"]'));
    check('重置密码弹窗打开', id('maskPwd').classList.contains('on'));
    check('重置他人密码时不要求原密码', id('pwdOldField').style.display === 'none');
    id('pwdNew').value = 'newpass888';
    id('pwdNew2').value = 'mismatch';
    click(w, id('btnSavePwd'));
    check('两次新密码不一致被拒绝', id('maskPwd').classList.contains('on')
      && id('toast').textContent.indexOf('不一致') >= 0, id('toast').textContent);
    id('pwdNew2').value = 'newpass888';
    click(w, id('btnSavePwd'));
    await tick(40);
    check('重置密码成功', !id('maskPwd').classList.contains('on'));

    /* 修改自己的密码：原密码校验 */
    click(w, id('userChip'));
    click(w, id('umPwd'));
    check('修改自己的密码要求输入当前密码', id('pwdOldField').style.display === 'block');
    id('pwdOld').value = 'wrong-old';
    id('pwdNew').value = 'adminNew888';
    id('pwdNew2').value = 'adminNew888';
    click(w, id('btnSavePwd'));
    await tick(40);   /* 改密走 /api/auth/password，异步返回 */
    check('当前密码错误时拒绝修改', id('maskPwd').classList.contains('on')
      && id('toast').textContent.indexOf('当前密码不正确') >= 0, id('toast').textContent);
    id('pwdOld').value = 'admin888';
    click(w, id('btnSavePwd'));
    await tick(40);
    check('修改自己的密码成功', !id('maskPwd').classList.contains('on'));

    /* 重置行为校验：注册表中的哈希应等价于新密码（同一 DOM 内比对） */
    const reg = usersOf(w);
    const demoRec = reg.filter(u => u.username === 'demo')[0];
    check('重置后 demo 的密码哈希与新密码一致',
      demoRec.pwd === hashPwd('newpass888', demoRec.salt));
    check('重置后 demo 的旧密码哈希不再匹配',
      demoRec.pwd !== hashPwd('demo888', demoRec.salt));
    const adminRec = reg.filter(u => u.username === 'admin')[0];
    check('改密后超管的新密码哈希一致', adminRec.pwd === hashPwd('adminNew888', adminRec.salt));
    check('改密后超管旧密码不再匹配', adminRec.pwd !== hashPwd('admin888', adminRec.salt));

    /* 端到端验证：退出后用新密码重新登录 */
    click(w, id('userChip'));
    click(w, id('umLogout'));
    await tick(30);
    id('loginUser').value = 'admin';
    id('loginPwd').value = 'admin888';
    submit(w, id('loginForm'));
    await tick(40);
    check('改密后旧密码无法登录', id('authView').classList.contains('on')
      && id('authErr').textContent.indexOf('不正确') >= 0, id('authErr').textContent);
    id('loginUser').value = 'admin';
    id('loginPwd').value = 'adminNew888';
    submit(w, id('loginForm'));
    await tick(60);
    check('改密后新密码可以登录', !id('authView').classList.contains('on'));
    click(w, id('userChip'));
    click(w, id('umLogout'));
    await tick(30);
    id('loginUser').value = 'demo';
    id('loginPwd').value = 'newpass888';
    submit(w, id('loginForm'));
    await tick(60);
    check('被重置密码的账号可用新密码登录', !id('authView').classList.contains('on'));
    w.close();
  }

  /* ================= 8.5 普通用户：数据日志入口 ================= */
  {
    const dom = makeDom({
      fixture: { version: 1, users: [
        mkUser({ username: 'admin', name: '超级管理员', role: 'admin', password: 'admin888' }),
        mkUser({ username: 'zhangsan', name: '张三', password: 'zhang1234' }),
        Object.assign(mkUser({ username: 'wangwu', name: '王五', password: 'wangw888' }), { shareFrom: 'zhangsan' })
      ] },
      sessionUser: 'wangwu',
      data: { zhangsan: mkDB(3, 'Z-') },
      errors
    });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);

    /* wangwu 以自己账号写一次数据（dataOwner 解析到 zhangsan）→ 产生日志 */
    const zd = JSON.parse(JSON.stringify(w.__SRV__.ledgers['zhangsan']));
    zd.customers[0].phone = '13900000000';
    await w.fetch('/api/ledger', { method: 'PUT', body: JSON.stringify({ scope: 'wangwu', data: zd }),
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' } });
    await tick(20);

    click(w, id('userChip'));
    check('普通用户菜单显示「数据日志」入口', id('umLogs').style.display !== 'none',
      'display=' + id('umLogs').style.display);
    click(w, id('umLogs'));
    await tick(40);
    check('普通用户可打开数据日志页', id('logsView').classList.contains('on'));
    check('普通用户不显示数据范围切换', id('logsScopeWrap').style.display === 'none',
      'display=' + id('logsScopeWrap').style.display);
    check('返回按钮指向看板', id('btnLogsBack').textContent.indexOf('返回看板') >= 0,
      id('btnLogsBack').textContent);
    check('日志归属解析到共享数据集（zhangsan）', id('logsSub').textContent.indexOf('zhangsan') >= 0,
      id('logsSub').textContent);
    check('能读到该数据集的变更记录（含操作人 wangwu）',
      d.querySelectorAll('#logsTableWrap tbody tr').length >= 1
      && id('logsTableWrap').textContent.indexOf('wangwu') >= 0,
      d.querySelectorAll('#logsTableWrap tbody tr').length + ' 行');
    click(w, id('btnLogsBack'));
    await tick(20);
    check('普通用户返回后直接回看板（不进用户管理）',
      !id('logsView').classList.contains('on') && !id('usersView').classList.contains('on'));
    w.close();
  }

  /* ================= 8.6 多台账：公共台账 + 我的台账 ================= */
  {
    const fx = { version: 1, users: [
      mkUser({ username: 'admin', name: '超级管理员', role: 'admin', password: 'admin888' }),
      mkUser({ username: 'zhangsan', name: '张三', password: 'zhang1234' }),
      Object.assign(mkUser({ username: 'wangwu', name: '王五', password: 'wangw888', perm: 'ro' }),
        { shareFrom: 'zhangsan', multiLedger: true })
    ] };
    const dom = makeDom({
      fixture: fx,
      sessionUser: 'wangwu',
      data: { zhangsan: mkDB(3, 'Z-'), 'wangwu::mine': mkDB(2, 'M-') },
      errors
    });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);
    const seg = k => d.querySelector('#ledgerSeg [data-ledger="' + k + '"]');

    click(w, id('userChip'));
    check('多台账账号的菜单出现台账切换', !!id('umLedgerWrap') && id('umLedgerWrap').style.display !== 'none',
      id('umLedgerWrap') ? id('umLedgerWrap').style.display : '无节点');
    check('默认停在公共台账', seg('shared').classList.contains('on') && !seg('mine').classList.contains('on'),
      seg('shared').className);
    check('公共台账看到共享来的 3 家客户', id('stTotal').textContent === '3', id('stTotal').textContent);
    check('提示写明当前是公共台账', id('umLedgerHint').textContent.indexOf('公共台账') >= 0,
      id('umLedgerHint').textContent);

    click(w, seg('mine'));
    await tick(80);
    check('切到我的台账后显示自己的 2 家客户', id('stTotal').textContent === '2', id('stTotal').textContent);
    check('切换后两段按钮态反转', seg('mine').classList.contains('on') && !seg('shared').classList.contains('on'));
    check('只读账号看自己的台账时不再显示「只读」', id('userRoleText').textContent !== '只读',
      id('userRoleText').textContent);

    /* 只读账号在个人台账里仍可编辑（服务端也放行） */
    click(w, id('btnAdd'));
    check('个人台账可打开新增客户抽屉', id('maskCust').classList.contains('on'));
    id('fName').value = '个人新增客户';
    click(w, id('btnSaveCust'));
    await tick(60);
    check('个人台账新增客户成功（3 家）', id('stTotal').textContent === '3', id('stTotal').textContent);

    /* 防抖推送（800ms）后应只写到 ::mine，不碰公共台账 */
    await tick(900);
    const mineL = w.__SRV__.ledgers['wangwu::mine'];
    const pubL = w.__SRV__.ledgers['zhangsan'];
    check('写入落在 <用户>::mine 上', !!mineL && mineL.customers.length === 3
      && mineL.customers.some(c => c.name === '个人新增客户'),
      mineL ? mineL.customers.map(c => c.name).join(',') : '无');
    check('公共台账未被写入污染（仍 3 家原客户）', !!pubL && pubL.customers.length === 3
      && !pubL.customers.some(c => c.name === '个人新增客户'),
      pubL ? pubL.customers.map(c => c.name).join(',') : '无');

    /* 日志页跟随当前台账 */
    click(w, id('userChip'));
    click(w, id('umLogs'));
    await tick(60);
    check('日志页标明是个人台账', id('logsSub').textContent.indexOf('我的台账') >= 0, id('logsSub').textContent);
    check('能读到个人台账的变更记录', d.querySelectorAll('#logsTableWrap tbody tr').length >= 1,
      d.querySelectorAll('#logsTableWrap tbody tr').length + ' 行');
    click(w, id('btnLogsBack'));
    await tick(20);

    /* 切回公共台账：数据回到共享那份，个人台账不丢 */
    click(w, id('userChip'));
    click(w, seg('shared'));
    await tick(80);
    check('切回公共台账恢复共享数据（3 家）', id('stTotal').textContent === '3', id('stTotal').textContent);
    click(w, id('userChip'));
    click(w, seg('mine'));
    await tick(80);
    check('再切回我的台账，个人数据仍在（3 家）', id('stTotal').textContent === '3', id('stTotal').textContent);
    w.close();
  }

  /* ================= 8.8 多台账：台账被共享出去的 owner 也有第二份 ================= */
  {
    const fx = { version: 1, users: [
      mkUser({ username: 'admin', name: '超级管理员', role: 'admin', password: 'admin888' }),
      Object.assign(mkUser({ username: 'zhangsan', name: '张三', password: 'zhang1234' }),
        { multiLedger: true }),
      Object.assign(mkUser({ username: 'wangwu', name: '王五', password: 'wangw888' }),
        { shareFrom: 'zhangsan' })
    ] };
    const dom = makeDom({
      fixture: fx,
      sessionUser: 'zhangsan',
      data: { zhangsan: mkDB(3, 'Z-'), 'zhangsan::mine': mkDB(1, 'P-') },
      errors
    });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);
    const seg = k => d.querySelector('#ledgerSeg [data-ledger="' + k + '"]');

    click(w, id('userChip'));
    check('提供方也有台账切换入口', !!id('umLedgerWrap') && id('umLedgerWrap').style.display !== 'none',
      id('umLedgerWrap') ? id('umLedgerWrap').style.display : '无节点');
    check('提供方默认停在公共台账', seg('shared').classList.contains('on'), seg('shared').className);
    check('公共台账是自己的 3 家客户', id('stTotal').textContent === '3', id('stTotal').textContent);
    check('提示写明公共台账已共享给谁',
      id('umLedgerHint').textContent.indexOf('已共享给 wangwu') >= 0, id('umLedgerHint').textContent);

    click(w, seg('mine'));
    await tick(80);
    check('切到我的台账显示自己的 1 家客户', id('stTotal').textContent === '1', id('stTotal').textContent);

    click(w, id('btnAdd'));
    id('fName').value = '提供方私账客户';
    click(w, id('btnSaveCust'));
    await tick(60);
    check('提供方的个人台账可新增客户（2 家）', id('stTotal').textContent === '2', id('stTotal').textContent);

    await tick(900);
    const ownMine = w.__SRV__.ledgers['zhangsan::mine'];
    const ownPub = w.__SRV__.ledgers.zhangsan;
    check('写入落在 zhangsan::mine',
      !!ownMine && ownMine.customers.some(c => c.name === '提供方私账客户'),
      ownMine ? ownMine.customers.map(c => c.name).join(',') : '无');
    check('提供方的公共台账没有被写入（借入方看到的那份不变）',
      !!ownPub && ownPub.customers.length === 3 && !ownPub.customers.some(c => c.name === '提供方私账客户'),
      ownPub ? ownPub.customers.map(c => c.name).join(',') : '无');

    click(w, id('userChip'));
    click(w, seg('shared'));
    await tick(80);
    check('切回公共台账恢复 3 家', id('stTotal').textContent === '3', id('stTotal').textContent);
    w.close();
  }

  /* ================= 8.7 多台账：超管视角（汇总与用户管理） ================= */
  {
    const fx = { version: 1, users: [
      mkUser({ username: 'admin', name: '超级管理员', role: 'admin', password: 'admin888' }),
      mkUser({ username: 'zhangsan', name: '张三', password: 'zhang1234' }),
      mkUser({ username: 'lisi', name: '李四', password: 'lisi1234' }),
      Object.assign(mkUser({ username: 'wangwu', name: '王五', password: 'wangw888' }),
        { shareFrom: 'zhangsan', multiLedger: true })
    ] };
    const dom = makeDom({
      fixture: fx,
      sessionUser: 'admin',
      data: { admin: mkDB(1, 'A-'), zhangsan: mkDB(3, 'Z-'), 'wangwu::mine': mkDB(2, 'M-') },
      errors
    });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);

    /* 汇总 = 超管自己 1 + 公共 3 + 个人 2（个人台账作为独立数据集计入，不重复计公共） */
    check('汇总把个人台账也算进去（1+3+2=6）', id('stTotal').textContent === '6', id('stTotal').textContent);

    click(w, id('userChip'));
    click(w, id('umUsers'));
    await tick(40);
    const rows = Array.from(d.querySelectorAll('#usersTableWrap tbody tr'));
    const wRow = rows.filter(r => r.textContent.indexOf('wangwu') >= 0)[0];
    check('用户列表标出「多台账」', !!wRow && wRow.textContent.indexOf('多台账') >= 0,
      wRow ? wRow.textContent.slice(0, 80) : '无行');
    check('用户列表同时给出个人台账的数据量', !!wRow && wRow.textContent.indexOf('个人 2 家') >= 0,
      wRow ? wRow.textContent : '无行');

    click(w, wRow.querySelector('[data-ua="edit"]'));
    await tick(40);
    check('编辑多台账账号时开关为勾选且可用', id('uMultiLedger').checked === true && id('uMultiLedger').disabled === false);
    check('开关说明写明公共台账与个人台账的分工', id('uMultiLedgerHint').textContent.indexOf('我的台账') >= 0,
      id('uMultiLedgerHint').textContent);
    click(w, d.querySelector('#maskUser [data-close="maskUser"]'));
    await tick(20);

    const zsRow = rows.filter(r => r.textContent.indexOf('zhangsan') >= 0 && r.textContent.indexOf('共享自') < 0)[0];
    click(w, zsRow.querySelector('[data-ua="edit"]'));
    await tick(40);
    /* 台账被共享出去的 owner 同样处在共享关系里 → 也能开第二份台账 */
    check('台账已共享给别人的账号开关可用', id('uMultiLedger').disabled === false,
      id('uMultiLedgerHint').textContent);
    check('开关说明写明公共台账已共享给谁', id('uMultiLedgerHint').textContent.indexOf('已共享给 wangwu') >= 0,
      id('uMultiLedgerHint').textContent);
    click(w, d.querySelector('#maskUser [data-close="maskUser"]'));
    await tick(20);

    const lsRow = rows.filter(r => r.textContent.indexOf('lisi') >= 0)[0];
    click(w, lsRow.querySelector('[data-ua="edit"]'));
    await tick(40);
    check('完全独立的账号开关被禁用', id('uMultiLedger').disabled === true && id('uMultiLedger').checked === false);
    check('禁用原因有说明', id('uMultiLedgerHint').textContent.indexOf('只有一份') >= 0,
      id('uMultiLedgerHint').textContent);
    click(w, d.querySelector('#maskUser [data-close="maskUser"]'));
    await tick(20);
    w.close();
  }

  /* ================= 8.9 多台账：批量编辑里一键应用 ================= */
  {
    const fx = { version: 1, users: [
      mkUser({ username: 'admin', name: '超级管理员', role: 'admin', password: 'admin888' }),
      mkUser({ username: 'zhangsan', name: '张三', password: 'zhang1234' }),
      mkUser({ username: 'lisi', name: '李四', password: 'lisi1234' }),
      Object.assign(mkUser({ username: 'wangwu', name: '王五', password: 'wangw888' }),
        { shareFrom: 'zhangsan' })
    ] };
    const dom = makeDom({
      fixture: fx, sessionUser: 'admin',
      data: { admin: mkDB(1, 'A-'), zhangsan: mkDB(3, 'Z-') },
      errors
    });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);
    const byU = u => usersOf(w).filter(x => x.username === u)[0];
    click(w, id('userChip'));
    click(w, id('umUsers'));
    await tick(40);

    /* 行里可能出现别人的用户名（「已共享给 wangwu」），必须按 data-uid 定位 */
    const rowOf = u => d.querySelector('#usersTableWrap tbody tr[data-uid="' +
      usersOf(w).filter(x => x.username === u)[0].id + '"]');
    const check3 = ['zhangsan', 'lisi', 'wangwu'].map(rowOf);
    check('批量勾选：三个待测账号都在列表里', check3.every(Boolean), String(check3.filter(Boolean).length));
    check3.forEach(r => { const cb = r.querySelector('input[data-uchk]'); cb.checked = true; fire(w, cb, 'change'); });
    click(w, id('btnUsersBatchEdit'));
    check('批量弹窗含「应用多台账权限」', !!id('bMultiOn') && !!id('bMulti'));
    check('打开时先说明有几个账号真的能开（3 选中里 2 个）',
      id('bMultiHint').textContent.indexOf('2 个') >= 0 && id('bMultiHint').textContent.indexOf('1 个') >= 0,
      id('bMultiHint').textContent);

    id('bMultiOn').checked = true; id('bMulti').value = '1';
    click(w, id('btnSaveBatchUsers'));
    await tick(240);
    check('批量开启：台账提供方（已共享给别人）开上了', byU('zhangsan').multiLedger === true,
      JSON.stringify(byU('zhangsan').multiLedger));
    check('批量开启：台账借入方开上了', byU('wangwu').multiLedger === true,
      JSON.stringify(byU('wangwu').multiLedger));
    check('批量开启：独立账号被跳过（服务端也没被写脏）', !byU('lisi').multiLedger,
      JSON.stringify(byU('lisi').multiLedger));
    check('批量开启后列表出现「多台账」徽标', rowOf('zhangsan').textContent.indexOf('多台账') >= 0);

    /* 反向：批量关闭（数据保留，服务端只把开关置 0） */
    const cbZ = rowOf('zhangsan').querySelector('input[data-uchk]');
    cbZ.checked = true; fire(w, cbZ, 'change');
    click(w, id('btnUsersBatchEdit'));
    id('bMultiOn').checked = true; id('bMulti').value = '0';
    click(w, id('btnSaveBatchUsers'));
    await tick(240);
    check('批量关闭：开关被收回', byU('zhangsan').multiLedger === false,
      JSON.stringify(byU('zhangsan').multiLedger));
    check('批量关闭后列表不再显示「多台账」徽标', rowOf('zhangsan').textContent.indexOf('多台账') < 0);
    w.close();
  }

  /* ================= 9. 退出登录 ================= */
  {
    const dom = makeDom({ sessionUser: 'demo', errors });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);
    click(w, id('userChip'));
    click(w, id('umLogout'));
    check('退出登录后回到登录页', id('authView').classList.contains('on'));
    check('退出后会话已清除', !w.localStorage.getItem('inspection_board_token_v1')
      && !w.localStorage.getItem('inspection_board_session_v1')
      && !w.sessionStorage.getItem('inspection_board_session_v1'));
    check('退出后看板数据已清空', id('stTotal').textContent === '0', id('stTotal').textContent);
    w.close();
  }

  /* ================= 10. 密码可见性切换 ================= */
  {
    const dom = makeDom({ sessionUser: null, errors });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);
    const eye = d.querySelector('.pwd-eye[data-eye="loginPwd"]');
    const inp = id('loginPwd');
    check('登录密码框带有查看按钮', !!eye);
    check('默认为密文且按钮未激活',
      inp.getAttribute('type') === 'password' && eye.getAttribute('aria-pressed') === 'false');
    click(w, eye);
    check('点击后显示当前密码（type=text）', inp.getAttribute('type') === 'text');
    check('按钮状态与无障碍标签同步', eye.getAttribute('aria-pressed') === 'true'
      && eye.getAttribute('aria-label') === '隐藏密码');
    click(w, eye);
    check('再次点击恢复密文', inp.getAttribute('type') === 'password'
      && eye.getAttribute('aria-pressed') === 'false');
    click(w, id('btnLogin'));
    /* 填好可用凭据后再点按钮：若按钮触发了提交，这里会直接登录成功 */
    id('loginUser').value = 'demo';
    id('loginPwd').value = 'demo888';
    click(w, eye);
    await tick(80);
    check('查看按钮不触发表单提交', id('authView').classList.contains('on')
      && !w.localStorage.getItem('inspection_board_token_v1'));
    w.close();
  }

  /* ================= 11. 改密弹窗的可见性切换 ================= */
  {
    const dom = makeDom({ sessionUser: 'demo', errors });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);
    click(w, id('userChip'));
    click(w, id('umPwd'));
    await tick(40);
    const eye = d.querySelector('.pwd-eye[data-eye="pwdNew"]');
    check('改密弹窗的新密码框带有查看按钮', !!eye);
    click(w, eye);
    check('改密弹窗内可显示新密码', id('pwdNew').getAttribute('type') === 'text');
    click(w, d.querySelector('#maskPwd [data-close="maskPwd"]'));
    await tick(20);
    click(w, id('userChip'));
    click(w, id('umPwd'));
    await tick(40);
    check('重新打开弹窗时恢复为隐藏', id('pwdNew').getAttribute('type') === 'password'
      && eye.getAttribute('aria-pressed') === 'false');
    w.close();
  }

  /* ================= 12. 用户管理：列排序 / 复制配置 / 用户名加粗 ================= */
  {
    const fx = { version: 1, users: [
      mkUser({ username: 'admin', name: '管理员', role: 'admin', password: 'admin888' }),
      mkUser({ username: 'bb', name: '陈二', password: 'bb88888' }),
      mkUser({ username: 'aa', name: '白一', password: 'aa88888' })
    ] };
    const dom = makeDom({ fixture: fx, sessionUser: 'admin', data: { admin: mkDB(1, 'A-') }, errors });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);
    click(w, id('userChip'));
    click(w, id('umUsers'));
    await tick(20);
    /* 展示：主行 = 加粗的用户名；区域展示名称独立成列；头像取用户名首字母
       （jsdom 取不到 inline style，加粗用 HTML 字符串断言；用户名取主行首个文本节点） */
    const cellOf = r => r.querySelector('.uname-cell');
    const mainOf = r => cellOf(r).querySelector('div > div > div');  /* 包裹div > 加粗div */
    const userOfRow = r => {
      const m = mainOf(r);
      return m ? m.textContent.replace('当前登录', '').trim() : '';
    };
    const nameCellOf = r => r.querySelectorAll('td')[2];             /* 第 3 列 = 区域展示名称（首列为勾选框） */
    const rowsNow = () => [...d.querySelectorAll('#usersTableWrap tbody tr')];

    const firstCell = cellOf(rowsNow()[0]);
    check('主行以登录用户名展示且加粗',
      mainOf(rowsNow()[0]).textContent.trim() === 'aa' &&
      mainOf(rowsNow()[0]).outerHTML.indexOf('font-weight:600') >= 0,
      firstCell.innerHTML.slice(0, 60));
    const nameTh = d.querySelector('#usersTableWrap th[data-ukey="name"]');
    check('表头含「区域展示名称」列', !!nameTh && nameTh.textContent.indexOf('区域展示名称') >= 0,
      nameTh && nameTh.textContent);
    const aaRow = rowsNow().filter(r => userOfRow(r) === 'aa')[0];
    check('「区域展示名称」列展示该字段', !!aaRow && nameCellOf(aaRow).textContent.trim() === '白一',
      aaRow && nameCellOf(aaRow) && nameCellOf(aaRow).textContent);
    check('头像取用户名首字母（大写）', !!aaRow && aaRow.querySelector('.uavatar').textContent === 'A',
      aaRow && aaRow.querySelector('.uavatar').textContent);

    /* 列排序：默认区域展示名称升序，点表头切换升降序 */
    const orderNow = () => rowsNow().map(userOfRow).join(',');
    check('默认按区域展示名称升序（白一 < 陈二 < 管理员）', orderNow() === 'aa,bb,admin', orderNow());
    check('表头带排序标识', !!nameTh && !!nameTh.querySelector('.sort-ind.on'), nameTh && nameTh.textContent);
    click(w, nameTh);
    check('再点同一列切换为降序', orderNow() === 'admin,bb,aa', orderNow());
    click(w, d.querySelector('#usersTableWrap th[data-ukey="role"]'));
    check('切换到角色列（超管在前）', orderNow() === 'admin,aa,bb', orderNow());
    click(w, d.querySelector('#usersTableWrap th[data-ukey="role"]'));
    check('角色列再点反转（超管在后）', orderNow() === 'aa,bb,admin', orderNow());
    click(w, d.querySelector('#usersTableWrap th[data-ukey="username"]'));
    check('用户列按登录名排序', orderNow() === 'aa,admin,bb', orderNow());
    click(w, d.querySelector('#usersTableWrap th[data-ukey="name"]'));
    check('切回区域展示名称列恢复升序', orderNow() === 'aa,bb,admin', orderNow());

    /* 复制配置：预填全部配置，仅需手填用户名 */
    const bbRow = rowsNow().filter(r => userOfRow(r) === 'bb')[0];
    click(w, bbRow.querySelector('[data-ua="clone"]'));
    check('复制配置打开新建用户弹窗', id('maskUser').classList.contains('on'));
    check('弹窗标题标注复制来源', id('userModalTitle').textContent.indexOf('陈二') >= 0,
      id('userModalTitle').textContent);
    check('用户名留空待手填', id('uUsername').value === '' && !id('uUsername').disabled);
    check('区域展示名称 / 权限已预填', id('uName').value === '陈二' && id('uPerm').value === 'rw');
    check('初始数据已选「共享现有用户」且来源为被复制者',
      id('uSeed').value === 'copy' && id('uSeedUser').value === 'bb',
      id('uSeed').value + ' / ' + id('uSeedUser').value);
    id('uUsername').value = 'cc01';
    id('uPwd').value = 'cc888888';
    click(w, id('btnSaveUser'));
    await tick(60);
    check('复制配置后仅手填用户名即可创建', usersOf(w).some(u => u.username === 'cc01'));
    const cc = usersOf(w).filter(u => u.username === 'cc01')[0];
    check('新用户继承数据共享（shareFrom = bb）', cc && (cc.shareFrom || '') === 'bb',
      JSON.stringify(cc && cc.shareFrom));
    check('创建成功后弹窗关闭', !id('maskUser').classList.contains('on'));
    w.close();
  }

  /* ================= 13. 登录超时（sessionMins）配置 ================= */
  {
    const fx = { version: 1, users: [
      mkUser({ username: 'admin', name: '管理员', role: 'admin', password: 'admin888' }),
      mkUser({ username: 'bb', name: '陈二', password: 'bb88888' })
    ] };
    const dom = makeDom({ fixture: fx, sessionUser: 'admin', data: { admin: mkDB(1, 'A-') }, errors });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);
    click(w, id('userChip'));
    click(w, id('umUsers'));
    await tick(20);
    const rowsNow = () => [...d.querySelectorAll('#usersTableWrap tbody tr')];
    /* 表格每次保存后会重绘，行节点必须现取现用（旧节点已脱离文档树） */
    const bbRowNow = () => rowsNow().filter(r => r.textContent.indexOf('bb') >= 0)[0];
    const bbRow = bbRowNow();

    /* 捕获发往 /api/users 的请求体 */
    const origFetch = w.fetch;
    let lastBody = null, lastMethod = '', lastUrl = '';
    w.fetch = function (u, o) {
      try {
        o = o || {};
        if (o.body && String(u).indexOf('/api/users') >= 0) {
          lastBody = JSON.parse(o.body); lastMethod = o.method || 'GET'; lastUrl = String(u);
        }
      } catch (e) {}
      return origFetch.apply(this, arguments);
    };

    /* 编辑弹窗：超时字段存在并预填 */
    click(w, bbRow.querySelector('[data-ua="edit"]'));
    check('登录超时字段存在', !!id('uSessionMins'));
    check('旧数据用户编辑时超时预填 30', id('uSessionMins').value === '30' || id('uSessionMins').value === 30,
      id('uSessionMins').value);
    id('uSessionMins').value = '45';
    click(w, id('btnSaveUser'));
    await tick(60);
    check('保存时 PATCH 携带 sessionMins=45',
      lastBody && lastMethod === 'PATCH' && lastBody.sessionMins === 45,
      lastBody ? lastMethod + ' ' + JSON.stringify(lastBody).slice(0, 120) : '无请求');
    await tick(40);
    const bbAfter = usersOf(w).filter(u => u.username === 'bb')[0];
    check('保存后用户会话超时为 45 分钟', bbAfter && Number(bbAfter.sessionMins) === 45,
      JSON.stringify(bbAfter && bbAfter.sessionMins));

    /* 非法值拦截 */
    click(w, bbRowNow().querySelector('[data-ua="edit"]'));
    id('uSessionMins').value = '3';
    click(w, id('btnSaveUser'));
    check('超时小于 5 分钟被拦截', id('toast').textContent.indexOf('5–43200') >= 0,
      id('toast').textContent);
    check('拦截后弹窗未关闭', id('maskUser').classList.contains('on'));
    click(w, d.querySelector('#maskUser [data-close="maskUser"]'));

    /* 复制配置：超时一并复制 */
    click(w, bbRowNow().querySelector('[data-ua="clone"]'));
    check('复制配置时超时预填为来源用户值', String(id('uSessionMins').value) === '45',
      id('uSessionMins').value);
    click(w, d.querySelector('#maskUser [data-close="maskUser"]'));
    w.close();
  }

  /* ================= 14. 用户批量编辑 ================= */
  {
    const fx = { version: 1, users: [
      mkUser({ username: 'admin', name: '管理员', role: 'admin', password: 'admin888' }),
      mkUser({ username: 'bb', name: '陈二', password: 'bb88888', note: '旧备注' }),
      mkUser({ username: 'cc01', name: '张三', password: 'cc88888', note: '另一备注' })
    ] };
    const dom = makeDom({ fixture: fx, sessionUser: 'admin', data: { admin: mkDB(1, 'A-') }, errors });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);
    click(w, id('userChip'));
    click(w, id('umUsers'));
    await tick(40);
    const rowsNow2 = () => [...d.querySelectorAll('#usersTableWrap tbody tr')];
    const rowOf = un => rowsNow2().filter(r => {
      const c = r.querySelector('.uname-cell');
      if (!c) return false;
      const m = c.querySelector('div > div > div');
      return m && m.textContent.replace('当前登录', '').trim() === un;
    })[0];
    const batchBtn = () => d.getElementById('btnUsersBatchEdit');

    check('未勾选时批量编辑按钮隐藏', batchBtn().style.display === 'none', batchBtn().style.display);
    /* jsdom 合成 change 不会翻转勾选态，须先设 checked 再触发（与真实点击等价） */
    const chk = (un, on) => { const cb = rowOf(un).querySelector('input[data-uchk]'); cb.checked = !!on; fire(w, cb, 'change'); };
    /* 勾选 bb + cc01 */
    chk('bb', true); chk('cc01', true);
    check('勾选 2 个后按钮出现并计数', batchBtn().style.display !== 'none' &&
      batchBtn().textContent.indexOf('2') >= 0, batchBtn().textContent);
    const selAll = d.getElementById('usersSelAll');
    check('部分勾选时全选框为半选态', selAll.indeterminate === true && selAll.checked === false);
    selAll.checked = true; fire(w, selAll, 'change');
    check('全选后计数 = 全部账号', batchBtn().textContent.indexOf('3') >= 0, batchBtn().textContent);
    check('全选后全选框为勾选态', selAll.checked === true && selAll.indeterminate === false);
    /* 只保留 bb + cc01（取消 admin） */
    chk('admin', false);
    check('取消一个后回到半选态', selAll.indeterminate === true);

    /* 打开批量编辑弹窗：默认全部「应用」未勾选 */
    click(w, batchBtn());
    check('批量编辑弹窗打开', id('maskBatchUser').classList.contains('on'));
    check('标题含已选数量', id('batchUserTitle').textContent.indexOf('2') >= 0,
      id('batchUserTitle').textContent);
    check('应用开关默认全不勾选',
      !id('bRoleOn').checked && !id('bPermOn').checked && !id('bStatusOn').checked &&
      !id('bMinsOn').checked && !id('bNoteOn').checked);
    click(w, id('btnSaveBatchUsers'));
    check('未勾选任何字段被拦截', id('toast').textContent.indexOf('至少勾选') >= 0 &&
      id('maskBatchUser').classList.contains('on'), id('toast').textContent);

    /* 应用：perm=ro + 超时 60，其余字段不动 */
    id('bPermOn').checked = true; id('bPerm').value = 'ro';
    id('bMinsOn').checked = true; id('bSessionMins').value = '60';
    click(w, id('btnSaveBatchUsers'));
    await tick(80);
    const bb2 = usersOf(w).filter(u => u.username === 'bb')[0];
    const cc2 = usersOf(w).filter(u => u.username === 'cc01')[0];
    const ad2 = usersOf(w).filter(u => u.username === 'admin')[0];
    check('批量应用后 bb/cc01 权限变为只读', bb2.perm === 'ro' && cc2.perm === 'ro',
      bb2.perm + '/' + cc2.perm);
    check('批量应用后 bb/cc01 超时变为 60 分钟',
      Number(bb2.sessionMins) === 60 && Number(cc2.sessionMins) === 60,
      JSON.stringify(bb2.sessionMins) + '/' + JSON.stringify(cc2.sessionMins));
    check('未勾选的字段（角色/备注）保持原值',
      bb2.role === 'user' && bb2.note === '旧备注' && cc2.note === '另一备注',
      bb2.note + '/' + cc2.note);
    check('admin 未被波及（未勾选）', ad2.perm !== 'ro');
    check('成功提示已更新 2 个账号', id('toast').textContent.indexOf('2 个账号') >= 0,
      id('toast').textContent);
    check('应用后勾选清空、按钮隐藏', batchBtn().style.display === 'none');

    /* 最后一管理员保护：仅勾选 admin 且应用降级 → 跳过 */
    chk('admin', true);
    click(w, batchBtn());
    id('bRoleOn').checked = true; id('bRole').value = 'user';
    click(w, id('btnSaveBatchUsers'));
    await tick(80);
    check('最后一个超管降级被跳过并提示', id('toast').textContent.indexOf('超级管理员') >= 0,
      id('toast').textContent);
    check('admin 角色未变', usersOf(w).filter(u => u.username === 'admin')[0].role === 'admin');
    check('跳过后无成功计数提示「未更新任何账号」', id('toast').textContent.indexOf('未更新任何账号') >= 0,
      id('toast').textContent);
    w.close();
  }

  /* ================= 15. 批量编辑：区域展示名称模板 + 账号类型切换 ================= */
  {
    const fx = { version: 1, users: [
      mkUser({ username: 'admin', name: '管理员', role: 'admin', password: 'admin888' }),
      mkUser({ username: 'bb', name: '陈二', password: 'bb88888' }),
      Object.assign(mkUser({ username: 'rr', name: '远程户', password: 'rr88888' }),
        { source: 'radius', serverId: 'srv1' })
    ] };
    const dom = makeDom({
      fixture: fx, sessionUser: 'admin', data: { admin: mkDB(1, 'A-') }, errors,
      servers: [
        { id: 'srv1', name: '主RADIUS', type: 'radius', host: '10.0.0.2', port: 1812, cfg: { secret: 's3cret' } },
        { id: 'srv2', name: '域LDAP', type: 'ldap', host: '10.0.0.9', port: 389, cfg: {} }
      ]
    });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);
    click(w, id('userChip'));
    click(w, id('umUsers'));
    await tick(40);
    const rowsNow3 = () => [...d.querySelectorAll('#usersTableWrap tbody tr')];
    const rowOf3 = un => rowsNow3().filter(r => {
      const c = r.querySelector('.uname-cell');
      if (!c) return false;
      const m = c.querySelector('div > div > div');
      return m && m.textContent.replace('当前登录', '').trim() === un;
    })[0];
    const chk3 = (un, on) => { const cb = rowOf3(un).querySelector('input[data-uchk]'); cb.checked = !!on; fire(w, cb, 'change'); };

    /* 名称模板：{username} 逐账号展开 */
    chk3('bb', true); chk3('rr', true);
    click(w, id('btnUsersBatchEdit'));
    id('bNameOn').checked = true; id('bName').value = '{username}（华北）';
    click(w, id('btnSaveBatchUsers'));
    await tick(80);
    const bbN = usersOf(w).filter(u => u.username === 'bb')[0];
    const rrN = usersOf(w).filter(u => u.username === 'rr')[0];
    check('名称模板逐账号展开（bb）', bbN.name === 'bb（华北）', bbN.name);
    check('名称模板逐账号展开（rr）', rrN.name === 'rr（华北）', rrN.name);
    check('模板展开成功提示', id('toast').textContent.indexOf('2 个账号') >= 0, id('toast').textContent);

    /* 账号类型 → 本地：远程账号 rr 切回，本地账号 bb 跳过 */
    chk3('bb', true); chk3('rr', true);
    click(w, id('btnUsersBatchEdit'));
    id('bSourceOn').checked = true;
    fire(w, id('bSourceOn'), 'change');
    check('应用账号类型后出现附加区', id('bSourceExtra').style.display === 'block');
    check('默认本地类型显示统一初始密码框', id('bSourcePwdWrap').style.display === 'block' &&
      id('bServerList').style.display === 'none');
    click(w, id('btnSaveBatchUsers'));
    check('切回本地密码缺失被拦截', id('toast').textContent.indexOf('初始密码') >= 0 &&
      id('maskBatchUser').classList.contains('on'), id('toast').textContent);
    id('bSourcePwd').value = 'batch6688';
    click(w, id('btnSaveBatchUsers'));
    await tick(80);
    const bbL = usersOf(w).filter(u => u.username === 'bb')[0];
    const rrL = usersOf(w).filter(u => u.username === 'rr')[0];
    check('远程账号已切回本地', rrL.source === 'local' && rrL.serverId === '', rrL.source + '/' + rrL.serverId);
    check('本地账号被跳过（已是本地）', id('toast').textContent.indexOf('已是本地账号') >= 0, id('toast').textContent);
    check('跳过账号配置未变', bbL.source === 'local');

    /* 账号类型 → 远程：bb 绑定 srv1；对已在该服务器的账号重复应用 → 跳过 */
    chk3('bb', true);
    click(w, id('btnUsersBatchEdit'));
    id('bSourceOn').checked = true;
    id('bSourceType').value = 'remote';
    fire(w, id('bSourceType'), 'change');
    check('远程类型显示认证源勾选列表', id('bServerList').style.display === 'block' &&
      id('bSourcePwdWrap').style.display === 'none');
    check('认证源列表含夹具服务器', id('bServerList').textContent.indexOf('主RADIUS') >= 0,
      id('bServerList').textContent);
    click(w, id('btnSaveBatchUsers'));
    await tick(80);
    const bbR = usersOf(w).filter(u => u.username === 'bb')[0];
    check('本地账号已切为远程认证', bbR.source === 'radius' && bbR.serverId === 'srv1',
      bbR.source + '/' + bbR.serverId);
    /* 已在该服务器上的账号重复应用 → 跳过 */
    chk3('bb', true);
    click(w, id('btnUsersBatchEdit'));
    id('bSourceOn').checked = true;
    id('bSourceType').value = 'remote';
    click(w, id('btnSaveBatchUsers'));
    await tick(80);
    check('已是该认证服务器的账号被跳过', id('toast').textContent.indexOf('已由该认证服务器校验') >= 0 &&
      id('toast').textContent.indexOf('未更新任何账号') >= 0, id('toast').textContent);

    /* 批量里可勾选多个认证源（此前只有单选下拉，只能应用一个） */
    chk3('bb', true);
    click(w, id('btnUsersBatchEdit'));
    id('bSourceOn').checked = true;
    id('bSourceType').value = 'remote';
    fire(w, id('bSourceType'), 'change');
    const boxB = id('bServerList');
    const ckSrv2 = boxB.querySelector('input[data-sid="srv2"]');
    ckSrv2.checked = true;
    fire(w, boxB, 'change');
    check('批量弹窗可同时勾选多个认证源',
      boxB.querySelectorAll('input[data-sid]:checked').length === 2,
      String(boxB.querySelectorAll('input[data-sid]:checked').length));
    check('批量弹窗主源单选与单个弹窗不同名（避免互相取消）',
      !!boxB.querySelector('input[name="bSrvPri"]'),
      boxB.querySelector('input[name="bSrvPri"]') ? 'bSrvPri' : '(missing)');
    check('勾选两个源后提示按顺序尝试', id('bSourceHint').textContent.indexOf('2 个源') >= 0,
      id('bSourceHint').textContent);
    click(w, id('btnSaveBatchUsers'));
    await tick(80);
    const bbMulti = usersOf(w).filter(u => u.username === 'bb')[0];
    check('批量保存后账号带上两个认证源',
      (bbMulti.serverIds || []).join(',') === 'srv1,srv2', JSON.stringify(bbMulti.serverIds));

    /* 主源可切换：把第二个源设为主源，保存后它排到第一位 */
    chk3('bb', true);
    click(w, id('btnUsersBatchEdit'));
    id('bSourceOn').checked = true;
    id('bSourceType').value = 'remote';
    fire(w, id('bSourceType'), 'change');
    id('bServerList').querySelector('input[data-sid="srv2"]').checked = true;
    fire(w, id('bServerList'), 'change');
    const pri2 = id('bServerList').querySelector('input[name="bSrvPri"][value="srv2"]');
    pri2.checked = true;
    fire(w, id('bServerList'), 'change');
    click(w, id('btnSaveBatchUsers'));
    await tick(80);
    const bbPri = usersOf(w).filter(u => u.username === 'bb')[0];
    check('批量里选的主源排到第一位',
      (bbPri.serverIds || [])[0] === 'srv2', JSON.stringify(bbPri.serverIds));
    check('主源变更后账号来源快照同步',
      bbPri.source === 'ldap', bbPri.source);
    w.close();
  }

  /* ================= 16. 敏感字段可见性：单个编辑 + 批量编辑 + 列表标记 ================= */
  {
    const fx = { version: 1, users: [
      mkUser({ username: 'admin', name: '管理员', role: 'admin', password: 'admin888' }),
      Object.assign(mkUser({ username: 'hh', name: '隐藏户', password: 'hh88888' }), { hideSensitive: true }),
      mkUser({ username: 'vv', name: '可见户', password: 'vv88888' })
    ] };
    const dom = makeDom({ fixture: fx, sessionUser: 'admin', data: { admin: mkDB(1, 'A-') }, errors });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);
    click(w, id('userChip'));
    click(w, id('umUsers'));
    await tick(40);

    /* 列表：隐藏敏感账号带标记 */
    const rowH = [...d.querySelectorAll('#usersTableWrap tbody tr')]
      .filter(r => r.textContent.indexOf('hh') >= 0)[0];
    check('隐藏敏感账号在列表带「隐藏敏感」标记', !!rowH && rowH.textContent.indexOf('隐藏敏感') >= 0,
      rowH && rowH.textContent.slice(0, 60));
    const rowV = [...d.querySelectorAll('#usersTableWrap tbody tr')]
      .filter(r => r.textContent.indexOf('vv') >= 0)[0];
    check('普通账号无「隐藏敏感」标记', !!rowV && rowV.textContent.indexOf('隐藏敏感') < 0);

    /* 单个编辑：回显开关，取消后保存 */
    const editH = rowH.querySelector('button[data-ua="edit"]');
    click(w, editH);
    check('编辑弹窗回显隐藏敏感开关（勾选）', id('uHideSens').checked === true);
    id('uHideSens').checked = false;
    click(w, id('btnSaveUser'));
    await tick(80);
    check('取消勾选后账号敏感字段恢复可见',
      usersOf(w).filter(u => u.username === 'hh')[0].hideSensitive === false);

    /* 批量编辑：勾选「应用敏感字段可见性」= 隐藏 */
    const rowV2 = [...d.querySelectorAll('#usersTableWrap tbody tr')]
      .filter(r => r.textContent.indexOf('vv') >= 0)[0];
    const cbV = rowV2.querySelector('input[data-uchk]');
    cbV.checked = true; fire(w, cbV, 'change');
    click(w, id('btnUsersBatchEdit'));
    check('批量弹窗含「应用敏感字段可见性」开关', !!id('bHideSensOn') && !!id('bHideSens'));
    id('bHideSensOn').checked = true; id('bHideSens').value = '1';
    click(w, id('btnSaveBatchUsers'));
    await tick(80);
    const vv2 = usersOf(w).filter(u => u.username === 'vv')[0];
    check('批量应用后账号敏感字段变为隐藏', vv2.hideSensitive === true, JSON.stringify(vv2.hideSensitive));

    /* 批量编辑：CRM 现网信息可见性（与单个用户弹窗同一开关，2026-11-06 补） */
    const rowV3 = [...d.querySelectorAll('#usersTableWrap tbody tr')]
      .filter(r => r.textContent.indexOf('vv') >= 0)[0];
    const cbV3 = rowV3.querySelector('input[data-uchk]');
    cbV3.checked = true; fire(w, cbV3, 'change');
    click(w, id('btnUsersBatchEdit'));
    check('批量弹窗含「应用 CRM 现网信息可见性」开关', !!id('bCrmOn') && !!id('bCrmVisible'));
    id('bCrmOn').checked = true; id('bCrmVisible').value = '1';
    click(w, id('btnSaveBatchUsers'));
    await tick(80);
    const vv3 = usersOf(w).filter(u => u.username === 'vv')[0];
    check('批量应用后账号可查看 CRM 现网信息', vv3.crmVisible === true, JSON.stringify(vv3.crmVisible));

    /* 保存后会清空勾选并重绘列表，重新勾选才能再开弹窗 */
    const rowV4 = [...d.querySelectorAll('#usersTableWrap tbody tr')]
      .filter(r => r.textContent.indexOf('vv') >= 0)[0];
    const cbV4 = rowV4.querySelector('input[data-uchk]');
    cbV4.checked = true; fire(w, cbV4, 'change');
    click(w, id('btnUsersBatchEdit'));
    id('bCrmOn').checked = true; id('bCrmVisible').value = '0';
    click(w, id('btnSaveBatchUsers'));
    await tick(80);
    const vv4 = usersOf(w).filter(u => u.username === 'vv')[0];
    check('批量可反向关闭 CRM 现网信息', vv4.crmVisible === false, JSON.stringify(vv4.crmVisible));

    /* 批量编辑：区域统计可见性（只读权限，2026-11-06 补） */
    const rowV5 = [...d.querySelectorAll('#usersTableWrap tbody tr')]
      .filter(r => r.textContent.indexOf('vv') >= 0)[0];
    const cbV5 = rowV5.querySelector('input[data-uchk]');
    cbV5.checked = true; fire(w, cbV5, 'change');
    click(w, id('btnUsersBatchEdit'));
    check('批量弹窗含「应用区域统计可见性」开关', !!id('bStatOn') && !!id('bStatVisible'));
    id('bStatOn').checked = true; id('bStatVisible').value = '1';
    click(w, id('btnSaveBatchUsers'));
    await tick(80);
    const vv5 = usersOf(w).filter(u => u.username === 'vv')[0];
    check('批量应用后账号可查看区域统计', vv5.statVisible === true, JSON.stringify(vv5.statVisible));
    /* 权限列必须把授权显示出来（否则开了也看不出，2026-11-06 修复） */
    const permCellBefore = rowV5.children[4] ? rowV5.children[4].textContent : '';
    const rowV5b = [...d.querySelectorAll('#usersTableWrap tbody tr')]
      .filter(r => r.textContent.indexOf('vv') >= 0)[0];
    const permCellAfter = rowV5b.children[4] ? rowV5b.children[4].textContent : '';
    check('授权前「权限」列没有区域统计徽标', permCellBefore.indexOf('区域统计') < 0, permCellBefore);
    check('授权后「权限」列显示「区域统计」徽标', permCellAfter.indexOf('区域统计') >= 0, permCellAfter);

    /* 超管：默认具备全部权限，权限列不再逐项罗列 */
    const adminRow = [...d.querySelectorAll('#usersTableWrap tbody tr')]
      .filter(r => r.textContent.indexOf('admin') >= 0 || r.textContent.indexOf('超级管理员') >= 0)[0];
    const adminPermCell = adminRow && adminRow.children[4] ? adminRow.children[4].textContent : '';
    check('超管「权限」列只显示「全部权限」',
      adminPermCell.indexOf('全部权限') >= 0 && adminPermCell.indexOf('读写') < 0 &&
      adminPermCell.indexOf('区域统计') < 0 && adminPermCell.indexOf('CRM可见') < 0,
      adminPermCell);
    w.close();
  }

  /* ================= 15. 远程账号登录：不弹强制改密 ================= */
  {
    /* 历史脏数据：账号先按本地创建（mustChange=true）后被改为 LDAP 认证 */
    const fx = { version: 1, users: [
      mkUser({ username: 'admin', name: '超级管理员', role: 'admin', password: 'admin888' }),
      Object.assign(mkUser({ username: 'ldapuser', name: 'LDAP用户', password: 'x' }), {
        source: 'ldap', serverId: 'srvL1', pwd: '', mustChange: true
      })
    ] };
    const dom = makeDom({
      fixture: fx, sessionUser: null, errors,
      servers: [{ id: 'srvL1', name: '主LDAP', type: 'ldap', host: '10.0.0.3', port: 389, cfg: { secret: 's' } }]
    });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);
    id('loginUser').value = 'ldapuser';
    id('loginPwd').value = 'remote-ok';            /* 桩的远程口令 */
    click(w, id('btnLogin'));
    await tick(160);
    check('[远程] LDAP 账号登录成功', !id('authView').classList.contains('on'));
    check('[远程] 登录后不弹强制改密弹窗', !id('maskPwd').classList.contains('on'));
    check('[远程] 强制改密横幅不显示', (id('forcePwdTip') || {}).style === undefined || id('forcePwdTip').style.display !== 'block');
    await tick(60);
    check('[远程] 会话内用户为 LDAP 来源', (d.body.textContent.match(/LDAP用户/) || []).length > 0);
    w.close();
  }

  /* ================= 会话失效：清空浮层 ================= */
  {
    const dom = makeDom({ sessionUser: 'demo', errors });
    const w = dom.window, d = w.document;
    await tick(260);
    const id = x => idOf(d, x);
    id('maskDetail').classList.add('on');
    id('maskViewer').classList.add('on');
    id('maskCust').classList.add('on');
    w.__authExpired('登录状态已失效，请重新登录。');
    await tick(40);
    check('会话失效后关闭登记详情抽屉', !id('maskDetail').classList.contains('on'));
    check('会话失效后关闭预览与表单浮层',
      !id('maskViewer').classList.contains('on') && !id('maskCust').classList.contains('on'));
    check('会话失效后回到登录页', id('authView').classList.contains('on'));
    check('会话失效后提示已失效', id('authErr').textContent.indexOf('失效') >= 0, id('authErr').textContent);
    w.close();
  }

  /* ================= 统一身份登录入口（OIDC） ================= */
  {
    /* 没有任何免认证源：入口整体隐藏，不影响口令登录 */
    const d0 = makeDom({ sessionUser: null, errors });
    await tick(120);
    check('没有免认证源时不显示统一身份入口',
      d0.window.document.getElementById('ssoWrap').style.display === 'none',
      d0.window.document.getElementById('ssoWrap').style.display);

    /* 只有一个源：显示按钮，文案不带数量 */
    const d1 = makeDom({
      sessionUser: null, errors,
      servers: [{ id: 'sso1', name: '集团统一身份', type: 'oidc', enabled: true, cfg: {} }]
    });
    await tick(160);
    const w1 = d1.window, n1 = w1.document;
    check('有免认证源时显示统一身份入口',
      n1.getElementById('ssoWrap').style.display === 'block');
    check('单入口时按钮文案不带数量',
      n1.getElementById('btnSso').textContent === '统一身份登录',
      n1.getElementById('btnSso').textContent);

    /* 多个源：点击展开可选列表 */
    const d2 = makeDom({
      sessionUser: null, errors,
      servers: [
        { id: 'sso1', name: '集团统一身份', type: 'oidc', enabled: true, cfg: {} },
        { id: 'sso2', name: '备用统一身份', type: 'oidc', enabled: true, cfg: {} }
      ]
    });
    await tick(160);
    const w2 = d2.window, n2 = w2.document;
    check('多入口时按钮标出数量',
      n2.getElementById('btnSso').textContent.indexOf('2 个入口') >= 0,
      n2.getElementById('btnSso').textContent);
    click(w2, n2.getElementById('btnSso'));
    const picks = [...n2.querySelectorAll('#ssoList [data-sid]')];
    check('点击后展开入口列表', n2.getElementById('ssoList').style.display === 'block' && picks.length === 2,
      picks.length + ' 项');
    check('列表项带认证源名称与类型',
      picks[0].textContent.indexOf('集团统一身份') >= 0 && picks[0].textContent.indexOf('OIDC') >= 0,
      picks[0].textContent);

    /* 回调回跳带票据：兑换成功即进入系统，并把参数从地址栏抹掉 */
    const d3 = makeDom({
      sessionUser: null, errors,
      servers: [{ id: 'sso1', name: '集团统一身份', type: 'oidc', enabled: true, cfg: {} }],
      url: 'http://127.0.0.1:8899/inspection-dashboard.html?sso=demo'
    });
    await tick(240);
    const w3 = d3.window, n3 = w3.document;
    check('统一身份票据兑换后直接进入系统',
      !n3.getElementById('authView').classList.contains('on'));
    check('兑换后地址栏不再带 sso 参数',
      w3.location.search.indexOf('sso=') < 0, w3.location.search);
    check('免认证登录同样写入会话令牌',
      !!w3.sessionStorage.getItem('inspection_board_token_v1'));

    /* 无效票据：留在登录页并给出原因 */
    const d4 = makeDom({
      sessionUser: null, errors,
      servers: [{ id: 'sso1', name: '集团统一身份', type: 'oidc', enabled: true, cfg: {} }],
      url: 'http://127.0.0.1:8899/inspection-dashboard.html?sso=nosuchuser'
    });
    await tick(240);
    const n4 = d4.window.document;
    check('无效票据留在登录页并提示原因',
      n4.getElementById('authView').classList.contains('on') &&
      n4.getElementById('authErr').textContent.indexOf('失效') >= 0,
      n4.getElementById('authErr').textContent);

    /* 平台回调报错：原样呈现给用户 */
    const d5 = makeDom({
      sessionUser: null, errors,
      servers: [{ id: 'sso1', name: '集团统一身份', type: 'oidc', enabled: true, cfg: {} }],
      url: 'http://127.0.0.1:8899/inspection-dashboard.html?sso_err=' + encodeURIComponent('平台返回错误：access_denied')
    });
    await tick(240);
    const w5 = d5.window, n5 = w5.document;
    check('平台错误提示原样展示',
      n5.getElementById('authErr').textContent.indexOf('access_denied') >= 0,
      n5.getElementById('authErr').textContent);
    check('错误参数也从地址栏清掉', w5.location.search.indexOf('sso_err') < 0, w5.location.search);
  }

  /* ================= 打开即进系统：自动统一身份登录 ================= */
  {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const SSO_SRV = [{ id: 'sso1', name: '集团统一身份', type: 'oidc', enabled: true, cfg: {} }];
    /* track：记录跳转地址；extra 用于预置本地状态（上次登录方式 / 本标签页标记） */
    const track = (jumps, extra) => function (w) {
      w.__ssoGoHook = u => jumps.push(u);
      if (extra) extra(w);
    };
    const wasSso = w => w.localStorage.setItem('inspect.lastLogin', 'sso');
    const wasLocal = w => w.localStorage.setItem('inspect.lastLogin', 'local');

    /* 上次用统一身份登录成功过 → 打开页面直接跳，不用再点按钮 */
    const j1 = [];
    const a1 = makeDom({ sessionUser: null, errors, servers: SSO_SRV, installGlobals: track(j1, wasSso) });
    await wait(460);
    const na = a1.window.document;
    check('上次走过统一身份后，打开页面自动跳转',
      j1.length === 1 && /\/auth\/oidc\/start\?server=sso1$/.test(j1[0]), j1.join(' , '));
    check('自动跳转期间给出提示', na.getElementById('ssoAutoTip').classList.contains('on'));
    a1.window.close();

    /* 首次使用（没有登录方式记录）：保留按钮但不强行跳走，避免挡住没有中台账号的 LDAP 用户 */
    const j2 = [];
    const a2 = makeDom({ sessionUser: null, errors, servers: SSO_SRV, installGlobals: track(j2) });
    await wait(460);
    check('首次访问不强行跳转', j2.length === 0, j2.join(' , '));
    check('首次访问仍提供统一身份按钮',
      a2.window.document.getElementById('ssoWrap').style.display === 'block');
    a2.window.close();

    /* 上次用账号密码登录：不再自动跳 */
    const j3 = [];
    const a3 = makeDom({ sessionUser: null, errors, servers: SSO_SRV, installGlobals: track(j3, wasLocal) });
    await wait(460);
    check('上次用账号密码登录则不自动跳转', j3.length === 0, j3.join(' , '));
    a3.window.close();

    /* 没有免认证源：绝不自动跳转 */
    const j4 = [];
    const a4 = makeDom({ sessionUser: null, errors, installGlobals: track(j4, wasSso) });
    await wait(460);
    check('没有免认证源时不自动跳转', j4.length === 0, j4.join(' , '));
    a4.window.close();

    /* ?local=1 强制停留口令登录（本地超管用） */
    const j5 = [];
    const a5 = makeDom({
      sessionUser: null, errors, servers: SSO_SRV, installGlobals: track(j5, wasSso),
      url: 'http://127.0.0.1:8899/inspection-dashboard.html?local=1'
    });
    await wait(460);
    check('?local=1 时停在口令登录页',
      j5.length === 0 && a5.window.document.getElementById('authView').classList.contains('on'), j5.join(' , '));
    a5.window.close();

    /* 本标签页刚退出登录 / 会话超时：不再自动登回去 */
    const j6 = [];
    const a6 = makeDom({
      sessionUser: null, errors, servers: SSO_SRV,
      installGlobals: track(j6, w => { wasSso(w); w.sessionStorage.setItem('inspect.ssoAuto', '1'); })
    });
    await wait(460);
    check('退出/超时后不会被自动登回去', j6.length === 0, j6.join(' , '));
    a6.window.close();

    /* 提示条上的「改用账号密码登录」可取消本次自动跳转 */
    const j7 = [];
    const a7 = makeDom({ sessionUser: null, errors, servers: SSO_SRV, installGlobals: track(j7, wasSso) });
    await wait(120);
    const n7 = a7.window.document;
    click(a7.window, n7.getElementById('btnSsoLocal'));
    await wait(420);
    check('点「改用账号密码登录」取消自动跳转',
      j7.length === 0 && !n7.getElementById('ssoAutoTip').classList.contains('on'), j7.join(' , '));
    click(a7.window, n7.getElementById('btnSso'));
    check('取消后手动点按钮仍然跳转', j7.length === 1 && /start\?server=sso1$/.test(j7[0]), j7.join(' , '));
    a7.window.close();

    /* 平台回调报错：不自动再跳一次，避免来回打转 */
    const j8 = [];
    const a8 = makeDom({
      sessionUser: null, errors, servers: SSO_SRV, installGlobals: track(j8, wasSso),
      url: 'http://127.0.0.1:8899/inspection-dashboard.html?sso_err=' + encodeURIComponent('平台返回错误：access_denied')
    });
    await wait(460);
    check('回调报错后不再自动跳转',
      j8.length === 0 && a8.window.document.getElementById('authErr').textContent.indexOf('access_denied') >= 0,
      j8.join(' , '));
    a8.window.close();
  }

  /* ================= 「下次自动登录」勾选（默认不记住） ================= */
  {
    const quit = w => w.localStorage.getItem('inspect.lastLogin');
    const SRV = [{ id: 'sso1', name: '集团统一身份', type: 'oidc', enabled: true, cfg: {} }];

    /* 默认不勾：走统一身份登录成功，也不留自动登录标记 */
    const d1 = makeDom({
      sessionUser: null, errors, servers: SRV,
      url: 'http://127.0.0.1:8899/inspection-dashboard.html?sso=demo'
    });
    await tick(260);
    const n1 = d1.window.document;
    check('登录页提供「下次自动登录」勾选', !!n1.getElementById('rememberSso'));
    check('默认不勾选', n1.getElementById('rememberSso').checked === false);
    check('未勾选时统一身份登录成功也不记住', quit(d1.window) !== 'sso', String(quit(d1.window)));
    d1.window.close();

    /* 勾选即写标记，取消即清除 */
    const d2 = makeDom({ sessionUser: null, errors, servers: SRV });
    await tick(200);
    const w2 = d2.window, n2 = w2.document, cb = n2.getElementById('rememberSso');
    cb.checked = true; fire(w2, cb, 'change');
    check('勾选后写入自动登录标记', quit(w2) === 'sso', String(quit(w2)));
    cb.checked = false; fire(w2, cb, 'change');
    check('取消勾选后清除自动登录标记', quit(w2) === 'local', String(quit(w2)));
    w2.close();

    /* 上次记住过：复选框回显为已勾（并且自动跳转） */
    const d3 = makeDom({
      sessionUser: null, errors, servers: SRV,
      installGlobals: w => {
        w.localStorage.setItem('inspect.lastLogin', 'sso');
        w.__ssoGoHook = () => {};
      }
    });
    await tick(260);
    check('记住过则回显为已勾', d3.window.document.getElementById('rememberSso').checked === true);
    d3.window.close();

    /* 主动退出：清标记，下次必须自己登录 */
    const d4 = makeDom({
      sessionUser: 'demo', errors, servers: SRV,
      installGlobals: w => {
        w.localStorage.setItem('inspect.lastLogin', 'sso');
        w.__ssoGoHook = () => {};
      }
    });
    await tick(320);
    const w4 = d4.window;
    click(w4, w4.document.getElementById('umLogout'));
    await tick(140);
    check('退出登录后清除自动登录标记', quit(w4) === 'local', String(quit(w4)));
    w4.close();
  }

  /* ================= 汇总 ================= */
  const pass = results.filter(r => r[0] === 'PASS').length;
  results.forEach(r => console.log(r[0].padEnd(5) + ' ' + r[1] + (r[2] && r[0] === 'FAIL' ? '   => ' + r[2] : '')));
  console.log('--------------------------------');
  console.log('通过 ' + pass + ' / 共 ' + results.length + '，失败 ' + (results.length - pass));
  if (errors.length) {
    console.log('运行期错误:');
    errors.forEach(x => console.log('  ' + x));
  } else {
    console.log('运行期错误: 无');
  }
  process.exit(pass === results.length && !errors.length ? 0 : 1);
})();

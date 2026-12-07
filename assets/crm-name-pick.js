/* 客户名称候选下拉（2026-12-07，2026-12-07 修交互）
 *
 * 目的：新建 / 编辑客户时，名称可以直接从 CRM 项目名里选。
 *       客户名是 CRM 与运营中心匹配的唯一键，手打错一个字整户就匹配不上，
 *       而 CRM 的项目名形如「技术专用-衡水银行集团GSLB一期」——
 *       这里展示并填入的是去掉「技术专用-」前缀后的部分。
 *
 * 数据：GET /api/crm/projects?q=  服务端过滤（name 或 raw 命中），最多 30 条。
 *       公网 Worker 版没有该接口（404），静默降级为普通输入框，不再重试。
 *
 * 交互：输入 300ms 防抖检索；↑↓ 选择、Enter 填入、Esc 关闭、Tab 关闭；
 *       选中后写回输入框并触发 input/change，原有校验与保存逻辑无需改动。
 *
 * 2026-12-07 修的四个问题（用户实测：只闪一下、滚轮一滚就没、接着敲也没了）：
 *   1) 原来 document 上 capture 监听 scroll，任何滚动都 close()——包括列表自己
 *      滚轮翻候选。现在列表内部滚动忽略，外部滚动改为「跟着输入框重新定位」。
 *   2) 原来「清空 → 重敲同一个关键词」会被 lastQ 短路，永远不再请求；现在清空
 *      即复位，同一关键词命中缓存则直接复用。
 *   3) 原来任何一次请求失败都永久 disabled，网络抖一下就再也不弹；现在只有
 *      404/405（接口不存在）才永久降级，其余允许下次输入重试。
 *   4) 原来失焦后迟到的响应仍会 paint() 把面板弹出来（无焦点却显示），
 *      且 pick() 触发的 input 事件会再查一次、选完又弹；现在都拦掉了。
 *   另外补了中文输入法处理：拼音组合期间不检索、不吞 ↑↓/Enter。
 */
(function () {
  'use strict';

  var B = window.__namePick;
  if (!B) return;

  var input = document.getElementById('fName');
  var box = document.getElementById('fNameList');
  if (!input || !box) return;

  var DEBOUNCE = 300;
  var items = [];
  var active = -1;
  var timer = null;
  var seq = 0;
  var lastQ = '';
  var lastTotal = 0;             /* 清单总条数：0 说明从未同步过 CRM，提示要不一样 */
  var disabled = false;          /* 接口不可用（公网 404/405）后不再请求 */
  var blurred = false;           /* 失焦后迟到的响应不许再弹面板 */
  var composing = false;         /* 中文输入法组词中 */
  var suppress = false;          /* pick() 程序写入时，忽略那一次 input 事件 */
  var rafId = 0;

  function close() {
    box.hidden = true;
    box.innerHTML = '';
    box.scrollTop = 0;
    input.setAttribute('aria-expanded', 'false');
    active = -1;
  }

  function open() {
    if (blurred) return;
    box.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  }

  /* 面板是 fixed 定位：抽屉 overflow:hidden、表单区 overflow-y:auto，
     absolute 会被裁掉。这里按输入框位置贴边，空间不够就向上翻。 */
  function place() {
    if (box.hidden) return;
    var r = input.getBoundingClientRect();
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
    /* 输入框被滚出视口：面板没有贴靠目标了，收起比悬空更合理。
       r.width/r.height 为 0 说明量不到（隐藏、jsdom），不据此判断。 */
    if (vh && r.width && r.height && (r.bottom <= 0 || r.top >= vh)) { close(); return; }
    var w = Math.round(r.width) || 240;
    box.style.width = w + 'px';
    box.style.left = Math.round(r.left) + 'px';
    /* 先按向下展开量高度，再决定方向，避免向上翻时高度算错 */
    var h = Math.min(box.scrollHeight || 240, 252);
    var below = vh - r.bottom - 12;
    var above = r.top - 12;
    if (below < Math.min(h, 180) && above > below) {
      box.style.top = Math.round(Math.max(8, r.top - h - 4)) + 'px';
      box.style.maxHeight = Math.round(Math.max(120, above - 4)) + 'px';
    } else {
      box.style.top = Math.round(r.bottom + 4) + 'px';
      box.style.maxHeight = Math.round(Math.max(120, Math.min(252, below))) + 'px';
    }
  }

  /* 滚动 / 尺寸变化时重定位：一帧最多一次，避免连续滚动里反复量布局 */
  function schedulePlace() {
    if (box.hidden || rafId) return;
    var run = function () { rafId = 0; place(); };
    if (window.requestAnimationFrame) rafId = window.requestAnimationFrame(run);
    else rafId = setTimeout(run, 16);
  }

  /* 命中片段加粗：用户一眼能看出为什么这条被搜出来 */
  function mark(s, q) {
    var raw = String(s == null ? '' : s);
    var i = q ? raw.toLowerCase().indexOf(String(q).toLowerCase()) : -1;
    if (i < 0) return B.esc(raw);
    return B.esc(raw.slice(0, i)) +
      '<b>' + B.esc(raw.slice(i, i + q.length)) + '</b>' +
      B.esc(raw.slice(i + q.length));
  }

  function paint(q) {
    if (blurred) return;              /* 已经失焦，迟到的结果不弹 */
    if (!items.length) {
      /* 清单为空和「搜不到」是两回事：前者要先跑一次 CRM 检索，别让人以为是名字写错 */
      box.innerHTML = lastTotal === 0
        ? '<div class="np-tip">CRM 项目名清单尚未同步（或未配置 CRM）。可直接输入名称新建客户，同步后即可从这里选择。</div>'
        : '<div class="np-tip">CRM 中没有匹配「<em>' + B.esc(q) +
          '</em>」的项目名，可直接用这个名称新建客户。</div>';
      box.scrollTop = 0;
      open();
      place();
      return;
    }
    var html = '';
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var sub = it.customer && it.customer !== it.name ? it.customer : '';
      html += '<button type="button" class="np-item' + (i === active ? ' on' : '') +
        '" data-i="' + i + '" role="option">' +
        '<span class="np-name">' + mark(it.name, q) + '</span>' +
        (sub ? '<span class="np-sub">CRM 客户：' + B.esc(sub) + '</span>' : '') +
        '</button>';
    }
    box.innerHTML = html;
    box.scrollTop = 0;                /* 新一批结果从头看 */
    open();
    place();
  }

  function pick(i) {
    var it = items[i];
    if (!it) return;
    suppress = true;                  /* 下面这次 input 是程序写入，别再触发检索 */
    input.value = it.name;
    close();
    items = [];
    lastQ = '';
    seq++;                            /* 丢掉在途请求 */
    /* 触发原有监听：表单校验 / 变更标记都挂在这两个事件上 */
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    B.toast('已选择「' + it.name + '」');
  }

  function move(step) {
    if (box.hidden || !items.length) return;
    active = (active + step + items.length) % items.length;
    var nodes = box.querySelectorAll('.np-item');
    for (var i = 0; i < nodes.length; i++) nodes[i].classList.toggle('on', i === active);
    /* 自己算滚动量，不用 scrollIntoView：后者会把祖先滚动容器一起带着滚，
       正是「一按键面板就跟着页面跳」的来源 */
    var on = nodes[active];
    if (!on) return;
    var top = on.offsetTop;
    var bottom = top + on.offsetHeight;
    if (top < box.scrollTop) box.scrollTop = Math.max(0, top - 4);
    else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight + 4;
  }

  function search(q) {
    if (disabled) return;
    if (q === lastQ) {
      if (items.length) paint(q);     /* 同一关键词：复用上次结果，不再打一次接口 */
      return;
    }
    lastQ = q;
    var my = ++seq;
    B.api('/crm/projects?q=' + encodeURIComponent(q) + '&limit=30').then(function (r) {
      if (my !== seq) return;         /* 已有更新的请求，丢弃旧结果 */
      if (!r || !r.ok) {
        /* 只有「接口不存在」才永久降级（公网 Worker 版）；网络抖动、5xx、
           会话失效都只影响这一次，允许下次输入重试 */
        if (r && (r.status === 404 || r.status === 405)) disabled = true;
        else lastQ = '';              /* 允许同一关键词重新查 */
        return;
      }
      items = (r.data && r.data.items) || [];
      lastTotal = (r.data && r.data.total) || 0;
      active = -1;
      paint(q);
    }, function () {
      if (my === seq) lastQ = '';
    });
  }

  function query() {
    var q = String(input.value || '').trim();
    clearTimeout(timer);
    if (!q) {
      close();
      items = [];
      lastQ = '';
      seq++;
      return '';
    }
    return q;
  }

  input.addEventListener('input', function () {
    if (suppress) { suppress = false; return; }
    if (composing) return;            /* 拼音还没上屏，先别查，也别收起 */
    var q = query();
    if (!q) return;
    timer = setTimeout(function () { search(q); }, DEBOUNCE);
  });

  /* 输入法：组词结束再查一次，避免用拼音字母去搜出一堆「搜不到」 */
  input.addEventListener('compositionstart', function () { composing = true; });
  input.addEventListener('compositionend', function () {
    composing = false;
    var q = query();
    if (!q) return;
    timer = setTimeout(function () { search(q); }, 120);
  });

  input.addEventListener('keydown', function (e) {
    /* 组词中的 ↑↓/Enter 属于输入法，抢过来会选不中汉字 */
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault(); move(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault(); move(-1);
    } else if (e.key === 'Enter') {
      /* 只有真的选中了某条才拦截 Enter，否则让表单正常提交 */
      if (!box.hidden && active >= 0) { e.preventDefault(); pick(active); }
    } else if (e.key === 'Escape') {
      if (!box.hidden) { e.preventDefault(); close(); }
    } else if (e.key === 'Tab') {
      close();
    }
  });

  /* mousedown 而不是 click：避免输入框先失焦导致面板被关掉，点不中 */
  box.addEventListener('mousedown', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('.np-item') : null;
    if (!btn) return;
    e.preventDefault();
    pick(Number(btn.getAttribute('data-i')));
  });

  input.addEventListener('focus', function () {
    blurred = false;
    /* 抽屉重新打开时可能残留上一轮的面板，值已经变了就收掉 */
    if (!box.hidden && String(input.value || '').trim() !== lastQ) close();
  });

  input.addEventListener('blur', function () {
    blurred = true;
    seq++;                            /* 在途请求作废，别在无焦点时弹出来 */
    setTimeout(function () { if (blurred) close(); }, 120);
  });

  /* 列表自身的滚动是「翻候选」，不是「面板脱离输入框」——
     以前这里一律 close()，滚轮一滚菜单就没了。 */
  document.addEventListener('scroll', function (e) {
    if (box.hidden) return;
    var t = e.target;
    if (t === box || (t && t.nodeType === 1 && box.contains(t))) return;
    schedulePlace();                  /* 外部滚动：跟着输入框走，不收起 */
  }, true);

  window.addEventListener('resize', function () {
    if (!box.hidden) place();
  });

  /* 测试与调试钩子 */
  window.__crmNamePick = {
    search: search, pick: pick, close: close,
    items: function () { return items; },
    disabled: function () { return disabled; }
  };
})();

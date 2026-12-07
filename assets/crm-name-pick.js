/* 客户名称候选下拉（2026-12-07）
 *
 * 目的：新建 / 编辑客户时，名称可以直接从 CRM 项目名里选。
 *       客户名是 CRM 与运营中心匹配的唯一键，手打错一个字整户就匹配不上，
 *       而 CRM 的项目名形如「技术专用-衡水银行集团GSLB一期」——
 *       这里展示并填入的是去掉「技术专用-」前缀后的部分。
 *
 * 数据：GET /api/crm/projects?q=  服务端过滤（name 或 raw 命中），最多 30 条。
 *       公网 Worker 版没有该接口，返回失败后静默降级为普通输入框，不再重试。
 *
 * 交互：输入 300ms 防抖检索；↑↓ 选择、Enter 填入、Esc 关闭、Tab 关闭；
 *       选中后写回输入框并触发 input/change，原有校验与保存逻辑无需改动。
 */
(function () {
  'use strict';

  var B = window.__namePick;
  if (!B) return;

  var input = document.getElementById('fName');
  var box = document.getElementById('fNameList');
  if (!input || !box) return;

  var items = [];
  var active = -1;
  var timer = null;
  var seq = 0;
  var lastQ = '';
  var lastTotal = 0;             /* 清单总条数：0 说明从未同步过 CRM，提示要不一样 */
  var disabled = false;          /* 接口不可用（公网 404）后不再请求 */

  function close() {
    box.hidden = true;
    box.innerHTML = '';
    input.setAttribute('aria-expanded', 'false');
    active = -1;
  }

  function open() {
    box.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  }

  /* 面板是 fixed 定位：抽屉 overflow:hidden、表单区 overflow-y:auto，
     absolute 会被裁掉。这里按输入框位置贴边，空间不够就向上翻。 */
  function place() {
    if (box.hidden) return;
    var r = input.getBoundingClientRect();
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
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
    if (!items.length) {
      /* 清单为空和「搜不到」是两回事：前者要先跑一次 CRM 检索，别让人以为是名字写错 */
      box.innerHTML = lastTotal === 0
        ? '<div class="np-tip">CRM 项目名清单尚未同步（或未配置 CRM）。可直接输入名称新建客户，同步后即可从这里选择。</div>'
        : '<div class="np-tip">CRM 中没有匹配「<em>' + B.esc(q) +
          '</em>」的项目名，可直接用这个名称新建客户。</div>';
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
    open();
    place();
  }

  function pick(i) {
    var it = items[i];
    if (!it) return;
    input.value = it.name;
    close();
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
    var on = nodes[active];
    if (on && on.scrollIntoView) on.scrollIntoView({ block: 'nearest' });
  }

  function search(q) {
    if (disabled) return;
    if (q === lastQ) return;
    lastQ = q;
    var my = ++seq;
    B.api('/crm/projects?q=' + encodeURIComponent(q) + '&limit=30').then(function (r) {
      if (my !== seq) return;                       /* 已有更新的请求，丢弃旧结果 */
      if (!r || !r.ok) { disabled = true; return; } /* 公网版无此接口：静默降级 */
      items = (r.data && r.data.items) || [];
      lastTotal = (r.data && r.data.total) || 0;
      active = -1;
      paint(q);
    });
  }

  input.addEventListener('input', function () {
    var q = String(input.value || '').trim();
    clearTimeout(timer);
    if (!q) { close(); return; }
    timer = setTimeout(function () { search(q); }, 300);
  });

  input.addEventListener('keydown', function (e) {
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

  input.addEventListener('blur', function () {
    setTimeout(close, 120);
  });

  /* 表单区滚动 / 窗口尺寸变化时面板会脱离输入框，直接收起比跟手更稳 */
  document.addEventListener('scroll', function () {
    if (!box.hidden) close();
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

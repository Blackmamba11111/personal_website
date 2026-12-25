/* 总览 · 区域覆盖下钻（2026-12-25）
 *
 * 点区域行 → 复用总览 KPI 下钻弹窗（#maskOvDrill），分两组列出该区域项目：
 *   已完成巡检 = 当前季度达标（statusOf → ok）
 *   未完成巡检 = 部分完成（part）或未巡检（miss）
 * 点项目行沿用 #ovdList 既有委托：关弹窗并 openDetail。
 *
 * 独立成文件：主页面有 614400 B 体积守卫，这段逻辑通过 window.__aiBridge 取数。
 */
(function () {
  'use strict';

  var B = window.__aiBridge;
  if (!B) return;

  window.openOvRegionDrill = function (name) {
    var snap = B.snapshot();
    var qk = snap.quarter;
    var lastOf = function (cid) {
      var ds = snap.visits.filter(function (v) { return v.customerId === cid && v.date; })
        .map(function (v) { return v.date; }).sort();
      return ds.length ? ds[ds.length - 1] : '';
    };
    var rows = snap.customers.filter(function (c) { return B.regionNameOf(c) === name; })
      .map(function (c) { return { c: c, s: B.statusOf(c, qk), last: lastOf(c.id) }; });
    var done = rows.filter(function (x) { return x.s.status === 'ok'; })
      .sort(function (a, b) { return a.c.name.localeCompare(b.c.name, 'zh-CN'); });
    var todo = rows.filter(function (x) { return x.s.status !== 'ok'; })
      .sort(function (a, b) {
        if (a.s.status !== b.s.status) return a.s.status === 'miss' ? -1 : 1;
        return a.c.name.localeCompare(b.c.name, 'zh-CN');
      });

    document.getElementById('ovdTitle').textContent = '区域覆盖 · ' + name;
    document.getElementById('ovdSub').textContent = snap.quarterLabel + ' · 共 ' + rows.length + ' 个项目';
    document.getElementById('ovdSum').innerHTML =
      '<span>已完成巡检 <b>' + done.length + '</b></span>'
      + '<span>未完成巡检 <b>' + todo.length + '</b></span>'
      + '<span>完成率 <b>' + (rows.length ? Math.round(done.length / rows.length * 100) : 0) + '%</b></span>';

    var rowHtml = function (x) {
      var st = x.s.status;
      var tag = st === 'ok' ? 'active' : (st === 'part' ? 'ro' : 'miss');
      var txt = st === 'ok' ? '已完成' : (st === 'part' ? '部分完成' : '未巡检');
      var prog = x.s.units ? (x.s.units.done + '/' + x.s.units.total + ' 组') : '—';
      return '<button type="button" class="ovd-row ovd-region" data-ovcid="' + B.esc(x.c.id) + '">'
        + '<span><span class="ovd-name">' + B.esc(x.c.name) + '</span>'
        + '<span class="ovd-sub">最近巡检：' + (x.last ? B.esc(x.last) : '暂无记录') + '</span></span>'
        + '<span class="tag ' + tag + '">' + txt + '</span>'
        + '<span class="ovd-meta">' + prog + '</span>'
        + '</button>';
    };

    var html = '<div class="ovd-grp"><i class="ok"></i>已完成巡检（' + done.length + '）</div>'
      + (done.length ? done.map(rowHtml).join('') : '<div class="ov-empty">该区域暂无已完成巡检的项目</div>')
      + '<div class="ovd-grp miss"><i></i>未完成巡检（' + todo.length + '）</div>'
      + (todo.length ? todo.map(rowHtml).join('') : '<div class="ov-empty">该区域项目已全部完成巡检</div>');
    var list = document.getElementById('ovdList');
    list.innerHTML = html;
    list.scrollTop = 0;
    B.openModal('maskOvDrill');
  };
})();

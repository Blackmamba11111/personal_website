/* ============================================================================
   总览大屏 · 客户巡检运营中心（2026-12-30，18:40 体验优化）
   数据全部来自 window.__aiBridge.snapshot() + statusOf / warrantyBadgeOf，
   与总览下钻、看板同一份内存快照，不新增接口；定时/增删改后由主页面
   renderOverview() 调 window.__screen.render() 重绘。
   本次：按账号责任区域裁剪地图；点位按已巡检/未巡检分色闪烁且可点击；
   最近巡检横向自动滚动并显示完整项目名；重点关注/业务提醒可滚动；
   图表入场动画与悬浮反馈；面板/卡片实底无漏光。
   ========================================================================== */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var pad = function (n) { return (n < 10 ? '0' : '') + n; };
  var fmt = function (n) { return Number(n || 0).toLocaleString('zh-CN'); };
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  var raf = function (fn) {
    var f = window.requestAnimationFrame || function (cb) { return setTimeout(cb, 16); };
    return f.call(window, fn);
  };

  /* ---------------- 基础工具 ---------------- */
  function qp(qk) { var p = String(qk || '').split('Q'); return { y: +p[0] || 0, q: +p[1] || 0 }; }
  function inQ(v, p) {
    var a = String(v && v.date || '').split('-');
    if (a.length < 2) return false;
    return +a[0] === p.y && Math.floor((+a[1] - 1) / 3) + 1 === p.q;
  }
  function counted(v) { return !!v && v.result !== 'other'; }
  function mmdd(d) {
    var s = String(d || '');
    return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(5, 10) : '—';
  }
  function hm() { var d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }

  /* 省份名归一：客户 province 与 provinces.js 名称对齐（去掉「省/市/自治区」后缀再匹配） */
  var PROV_NAMES = null;
  function normProv(raw) {
    var s = String(raw || '').trim();
    if (!s) return '';
    var list = window.__PROVINCES_RAW || [];
    if (!list.length) return s;
    if (!PROV_NAMES || PROV_NAMES.length !== list.length) {
      PROV_NAMES = [];
      for (var i = 0; i < list.length; i++) PROV_NAMES.push(list[i].name);
    }
    if (!PROV_NAMES.length) return s;
    if (PROV_NAMES.indexOf(s) >= 0) return s;
    var t = s.replace(/(特别行政区|自治区|壮族|回族|维吾尔|省|市)$/g, '');
    for (var j = 0; j < PROV_NAMES.length; j++) {
      var n = PROV_NAMES[j];
      if (n.indexOf(t) >= 0 || t.indexOf(n) >= 0) return n;
    }
    return '';
  }

  /* ---------------- 汇总 ---------------- */
  function collect() {
    var snap = B().snapshot();
    var qk = snap.quarter, p = qp(qk);
    var customers = snap.customers || [], visits = snap.visits || [], regions = snap.regions || [];
    var total = customers.length, ok = 0, part = 0, miss = 0, risk = 0;
    var grouped = 0, groupedOk = 0, progSum = 0, progTarget = 0;
    var issueCount = 0, coverIds = {}, lastOf = {};

    var qVisits = [];
    for (var i = 0; i < visits.length; i++) {
      var v = visits[i];
      if (counted(v) && v.customerId) {
        if (!lastOf[v.customerId] || v.date > lastOf[v.customerId]) lastOf[v.customerId] = v.date;
      }
      if (inQ(v, p) && counted(v)) {
        qVisits.push(v);
        if (v.customerId) coverIds[v.customerId] = 1;
        if (v.result === 'issue') issueCount++;
      }
    }

    var provMap = {}, provOrder = [], cProv = {};
    var rows = customers.map(function (c) {
      var s = B().statusOf(c, qk);
      if (s.status === 'ok') ok++; else if (s.status === 'part') part++; else miss++;
      var wb = B().warrantyBadgeOf ? B().warrantyBadgeOf(c) : null;
      if (wb && wb.cls !== 'ok') risk++;
      if (s.units) {
        grouped++;
        if (s.units.done >= s.units.total) groupedOk++;
      }
      var tgt = s.target || 1;
      progSum += Math.min(s.winCount || 0, tgt);
      progTarget += tgt;
      var pn = normProv(c.province);
      if (!pn) {
        /* 客户未填省份：尝试按所属区域的省份兜底（仅用于地图着色/裁剪） */
        var rr = null;
        for (var ri = 0; ri < regions.length; ri++) if (regions[ri] && regions[ri].id === c.regionId) { rr = regions[ri]; break; }
        if (rr && rr.provinces && rr.provinces.length === 1) pn = normProv(rr.provinces[0]);
      }
      if (pn) {
        var g = provMap[pn];
        if (!g) { g = provMap[pn] = { name: pn, total: 0, ok: 0, visits: 0, rate: 0 }; provOrder.push(g); }
        g.total++;
        if (s.status === 'ok') g.ok++;
        cProv[c.id] = pn;
      }
      return { c: c, s: s, wb: wb, prov: pn };
    });
    /* 省份累计巡检条数（有效记录） */
    for (var k = 0; k < visits.length; k++) {
      var vv = visits[k];
      if (counted(vv) && cProv[vv.customerId]) provMap[cProv[vv.customerId]].visits++;
    }
    provOrder.forEach(function (g) {
      g.rate = g.total ? Math.round(g.ok / g.total * 100) : 0;
    });

    /* 近 12 个自然月（滚动，含本月） */
    var now = new Date(), months = [], idx = {};
    for (var m = 11; m >= 0; m--) {
      var d = new Date(now.getFullYear(), now.getMonth() - m, 1);
      var key = d.getFullYear() + '-' + pad(d.getMonth() + 1);
      idx[key] = months.length;
      months.push({ key: key, label: (d.getMonth() + 1) + '月', v: 0, ym: key });
    }
    for (var vi = 0; vi < visits.length; vi++) {
      var vx = visits[vi];
      if (!counted(vx)) continue;
      var mk = String(vx.date || '').slice(0, 7);
      if (idx[mk] !== undefined) months[idx[mk]].v++;
    }

    return {
      snap: snap, qk: qk, p: p, customers: customers, visits: visits, regions: regions,
      total: total, ok: ok, part: part, miss: miss, risk: risk,
      rate: total ? ok / total * 100 : 0,
      grouped: grouped, groupedOk: groupedOk,
      covered: Object.keys(coverIds).length, coverIds: coverIds,
      cover: total ? Object.keys(coverIds).length / total * 100 : 0,
      progSum: progSum, progTarget: progTarget,
      progress: progTarget ? progSum / progTarget * 100 : 0,
      issueRate: qVisits.length ? issueCount / qVisits.length * 100 : 0,
      issueCount: issueCount, qVisitCount: qVisits.length, qVisits: qVisits,
      provinces: provOrder, provMap: provMap, lastOf: lastOf,
      months: months, rows: rows
    };
  }

  /* 仪表/圆环入场由 CSS 关键帧 scr-arc 驱动（--full → --off），每次重绘自动重播；
     持续旋转/流动光点用 SMIL，确保减弱动态效果环境下仍可见。 */
  /* ---------------- 综合达标总览 ---------------- */
  function renderOverviewPanel(d) {
    var box = $('scrOverview');
    if (!box) return;
    var C = 2 * Math.PI * 48;
    var off = C * (1 - Math.max(0, Math.min(100, d.rate)) / 100);
    var item = function (val, lab, color, kind) {
      return '<div class="scr-ovi" style="--c:' + color + '" data-ovk="' + kind + '" title="查看' + lab + '客户">'
        + '<b>' + val + '</b><span><i></i>' + lab + '</span></div>';
    };
    box.innerHTML = '<div class="scr-ov">'
      + '<div class="scr-gauge" data-ovk="rate" title="综合达标率 · 点击查看达标明细">'
      + '<svg viewBox="0 0 120 120" aria-hidden="true"><defs>'
      + '<linearGradient id="scGg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#22d3ee"/><stop offset=".55" stop-color="#38bdf8"/><stop offset="1" stop-color="#34d399"/></linearGradient>'
      + '<filter id="scGf" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="1.6" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>'
      + '</defs>'
      /* 外圈虚线缓慢旋转 + 内圈反向旋转，仪表“活”起来 */
      + '<g class="sc-gspin"><circle cx="60" cy="60" r="55" fill="none" stroke="rgba(56,189,248,.42)" stroke-width="1.1" stroke-dasharray="3 8"/>'
      + '<animateTransform attributeName="transform" type="rotate" from="0 60 60" to="360 60 60" dur="18s" repeatCount="indefinite"/></g>'
      + '<g class="sc-gspin2"><circle cx="60" cy="60" r="41" fill="none" stroke="rgba(52,211,153,.3)" stroke-width=".9" stroke-dasharray="2 10"/>'
      + '<animateTransform attributeName="transform" type="rotate" from="360 60 60" to="0 60 60" dur="26s" repeatCount="indefinite"/></g>'
      + '<circle class="sc-gt" cx="60" cy="60" r="48"/>'
      + '<circle class="sc-gv" cx="60" cy="60" r="48" stroke-dasharray="' + C.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '"'
      + ' style="--full:' + C.toFixed(1) + ';--off:' + off.toFixed(1) + '"/>'
      /* 环上流光点 */
      + '<g class="sc-gdot"><circle cx="60" cy="12" r="2.3" fill="#e0f7ff" filter="url(#scGf)"/>'
      + '<animateTransform attributeName="transform" type="rotate" from="0 60 60" to="360 60 60" dur="6.5s" repeatCount="indefinite"/></g>'
      + '</svg>'
      + '<div class="sc-gc"><span class="sc-gn">' + d.rate.toFixed(1) + '<small>%</small></span><span class="sc-gl">综合达标率</span></div></div>'
      + '<div class="scr-ovlist">'
      + item(d.ok, '已达标', '#34d399', 'ok')
      + item(d.part, '部分完成', '#fbbf24', 'part')
      + item(d.miss, '未达标', '#f87171', 'miss')
      + item(d.risk, '维保风险', '#a78bfa', 'risk')
      + '</div></div>';
  }

  /* ---------------- 覆盖维度 4 环 ---------------- */
  function renderRings(d) {
    var box = $('scrRings');
    if (!box) return;
    var items = [
      { k: 'cover', l: '巡检覆盖率', v: d.cover, c: '#22d3ee', t: '本季度已有有效巡检的客户占比' },
      { k: 'group', l: '分组达标率', v: d.grouped ? d.groupedOk / d.grouped * 100 : null, c: '#34d399', t: '启用分组的客户中，分组已全部完成的占比' },
      { k: 'progress', l: '按期完成率', v: d.progress, c: '#60a5fa', t: '各客户考核窗口内完成次数 / 目标次数 的平均进度' },
      { k: 'issue', l: '异常巡检率', v: d.issueRate, c: '#a78bfa', t: '本季度巡检记录中结果为「异常」的占比' }
    ];
    var C = 2 * Math.PI * 30;
    box.innerHTML = items.map(function (r, i) {
      var has = r.v !== null && r.v !== undefined;
      var pct = has ? Math.max(0, Math.min(100, r.v)) : 0;
      var off = C * (1 - pct / 100);
      var dur = (5.5 + i * 1.4).toFixed(1);
      /* 环绕光点：偶数环顺时针，奇数环逆时针，速度各不相同 */
      var from = i % 2 ? '360 36 36' : '0 36 36';
      var to = i % 2 ? '0 36 36' : '360 36 36';
      return '<div class="scr-ring" style="--c:' + r.c + '" role="button" tabindex="0" data-ring="' + r.k + '"'
        + ' aria-label="' + esc(r.l + '：' + (has ? Math.round(r.v) + '%' : '暂无数据') + '，点击查看分析') + '"'
        + ' title="' + esc(r.t) + '（点击查看分析）">'
        + '<div class="scr-rw"><svg viewBox="0 0 72 72" aria-hidden="true">'
        + '<circle class="scr-rt" cx="36" cy="36" r="30"/>'
        + '<circle class="scr-rv" cx="36" cy="36" r="30" stroke-dasharray="' + C.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '"'
        + ' style="--full:' + C.toFixed(1) + ';--off:' + off.toFixed(1) + '"/>'
        + '<g class="scr-rgl"><circle cx="36" cy="4.6" r="1.6" fill="' + r.c + '"/>'
        + '<animateTransform attributeName="transform" type="rotate" from="' + from + '" to="' + to + '" dur="' + dur + 's" repeatCount="indefinite"/></g>'
        + '</svg><div class="scr-rn">' + (has ? Math.round(r.v) + '<small>%</small>' : '—') + '</div></div>'
        + '<div class="scr-rl">' + r.l + '</div><span class="scr-rh">点击查看分析</span></div>';
    }).join('');
  }

  /* ---------------- 4 环指标分析：点击圆环弹出分析结果 ---------------- */
  var RING_META = {
    cover: { l: '巡检覆盖率', en: 'COVERAGE', c: '#22d3ee',
      formula: '本季度已有有效巡检记录的客户数 ÷ 客户总数（结果「其他」不计入有效巡检）' },
    group: { l: '分组达标率', en: 'GROUP COMPLETION', c: '#34d399',
      formula: '启用分组考核且全部分组已完成的客户数 ÷ 启用分组考核的客户数' },
    progress: { l: '按期完成率', en: 'ON-TIME PROGRESS', c: '#60a5fa',
      formula: 'Σ min(已完成次数, 目标次数) ÷ Σ 目标次数（按各客户考核窗口汇总）' },
    issue: { l: '异常巡检率', en: 'ISSUE RATE', c: '#a78bfa',
      formula: '本季度巡检结果为「异常」的记录数 ÷ 本季度有效巡检记录总数' }
  };
  function pct1(x) { return (Math.round(x * 10) / 10).toFixed(1); }
  function regionOf(c) {
    try { return B().regionNameOf ? (B().regionNameOf(c) || '') : ''; } catch (e) { return ''; }
  }
  function periodText(d) { return d.snap && d.snap.quarterLabel ? d.snap.quarterLabel : (d.qk || '—'); }

  function analyzeRing(key, d) {
    var rows = d.rows || [], out = { meta: RING_META[key], value: null, pct: null, stats: [], conclusion: '', advice: '', listTitle: '明细', list: [], listTotal: 0, empty: '暂无明细' };
    var rateOf = function (n, t) { return t ? n / t * 100 : 0; };

    if (key === 'cover') {
      var unc = rows.filter(function (r) { return !d.coverIds[r.c.id]; });
      var cov = d.total - unc.length;
      unc.sort(function (a, b) { return regionOf(a.c).localeCompare(regionOf(b.c), 'zh-CN') || a.c.name.localeCompare(b.c.name, 'zh-CN'); });
      var top3 = unc.slice(0, 3).map(function (r) { return r.c.name; }).join('、');
      out.value = d.total ? cov / d.total * 100 : null;
      out.pct = out.value;
      out.stats = [
        { l: '已覆盖客户', v: cov, u: '家' },
        { l: '客户总数', v: d.total, u: '家' },
        { l: '未覆盖客户', v: unc.length, u: '家' }
      ];
      if (!d.total) {
        out.conclusion = '当前数据范围内暂无客户数据，暂无法评估巡检覆盖率。';
        out.advice = '请先确认账号数据范围或客户台账是否已同步。';
      } else if (!unc.length) {
        out.conclusion = '本季度 ' + d.total + ' 家客户均已产生有效巡检记录，覆盖率达到 100%，巡检触达无盲区。';
        out.advice = '保持当前巡检节奏，重点关注临近考核窗口客户的续检与复检安排。';
      } else {
        out.conclusion = '本季度 ' + d.total + ' 家客户中已有 ' + cov + ' 家产生有效巡检，覆盖率 ' + pct1(out.value) + '%；尚有 ' + unc.length
          + ' 家未覆盖（占 ' + pct1(rateOf(unc.length, d.total)) + '%）' + (top3 ? '，包括 ' + top3 + (unc.length > 3 ? ' 等' : '') : '') + '。';
        out.advice = '按区域拆分未覆盖客户清单，优先在本月内安排首次巡检，并同步排期后续复检。';
      }
      out.listTitle = '未覆盖客户'; out.listTotal = unc.length;
      out.empty = '全部客户均已产生有效巡检';
      out.list = unc.map(function (r) {
        var last = d.lastOf[r.c.id];
        return { cid: r.c.id, name: r.c.name, meta: [regionOf(r.c), r.prov, last ? '最近巡检 ' + mmdd(last) : '暂无巡检记录'].filter(Boolean).join(' · '), tag: '未巡检', tagCls: 'miss' };
      });
      return out;
    }

    if (key === 'group') {
      var gr = rows.filter(function (r) { return r.s && r.s.units; });
      var bad = gr.filter(function (r) { return r.s.units.done < r.s.units.total; })
        .sort(function (a, b) { return (b.s.units.total - b.s.units.done) - (a.s.units.total - a.s.units.done) || a.c.name.localeCompare(b.c.name, 'zh-CN'); });
      var doneOk = gr.length - bad.length, gapGroups = 0;
      bad.forEach(function (r) { gapGroups += r.s.units.total - r.s.units.done; });
      out.value = gr.length ? doneOk / gr.length * 100 : null;
      out.pct = out.value;
      out.stats = [
        { l: '启用分组客户', v: gr.length, u: '家' },
        { l: '分组全部完成', v: doneOk, u: '家' },
        { l: '分组未完成', v: bad.length, u: '家' }
      ];
      if (!gr.length) {
        out.conclusion = '当前季度没有客户启用分组考核，分组达标率暂无可比口径数据。';
        out.advice = '如需按分组考核，请在客户台账中维护分组计划与目标。';
      } else if (!bad.length) {
        out.conclusion = '启用分组考核的 ' + gr.length + ' 家客户各分组均已完成，分组达标率 100%，分组计划执行到位。';
        out.advice = '保持分组巡检计划的执行与登记，关注新增启用分组客户的首次完成。';
      } else {
        out.conclusion = '启用分组考核的 ' + gr.length + ' 家客户中，' + doneOk + ' 家全部分组已完成；其余 ' + bad.length
          + ' 家仍有分组未完成，合计缺口 ' + gapGroups + ' 组，其中「' + bad[0].c.name + '」缺 ' + (bad[0].s.units.total - bad[0].s.units.done) + ' 组。';
        out.advice = '按缺口组数倒序跟进未完成客户，核对剩余分组可安排的巡检档期。';
      }
      out.listTitle = '分组未完成客户'; out.listTotal = bad.length;
      out.empty = '启用分组考核的客户已全部分组完成';
      out.list = bad.map(function (r) {
        var u = r.s.units, gap = u.total - u.done;
        return { cid: r.c.id, name: r.c.name, meta: [regionOf(r.c), '完成 ' + u.done + '/' + u.total + ' 组'].filter(Boolean).join(' · '), tag: '缺 ' + gap + ' 组', tagCls: 'warn' };
      });
      return out;
    }

    if (key === 'progress') {
      var shortList = rows.map(function (r) {
        var tgt = r.s.target || 1, win = Math.min(r.s.winCount || 0, tgt);
        return { r: r, win: win, tgt: tgt, gap: tgt - win };
      }).filter(function (x) { return x.gap > 0; })
        .sort(function (a, b) { return b.gap - a.gap || (b.gap / b.tgt) - (a.gap / a.tgt) || a.r.c.name.localeCompare(b.r.c.name, 'zh-CN'); });
      var tgtAll = d.progTarget || 0, sumAll = d.progSum || 0, gapAll = Math.max(0, tgtAll - sumAll);
      out.value = tgtAll ? sumAll / tgtAll * 100 : null;
      out.pct = out.value;
      out.stats = [
        { l: '应完成次数', v: tgtAll, u: '次' },
        { l: '已完成次数', v: sumAll, u: '次' },
        { l: '进度缺口', v: gapAll, u: '次' }
      ];
      if (!tgtAll) {
        out.conclusion = '当前季度暂无考核窗口目标数据，按期完成率暂无法计算。';
        out.advice = '请检查客户考核周期与目标次数配置。';
      } else if (!shortList.length) {
        out.conclusion = '各客户考核窗口累计应完成 ' + tgtAll + ' 次，实际完成 ' + sumAll + ' 次，整体按期完成率 100%，全部客户均达成目标次数。';
        out.advice = '保持当前巡检排期，提前规划下一考核周期的巡检节奏。';
      } else {
        out.conclusion = '各客户考核窗口累计应完成 ' + tgtAll + ' 次，实际完成 ' + sumAll + ' 次，整体按期完成率 ' + pct1(out.value) + '%；仍有 '
          + shortList.length + ' 家客户存在进度缺口（合计 ' + gapAll + ' 次），缺口最大的是「' + shortList[0].r.c.name + '」（' + shortList[0].win + '/' + shortList[0].tgt + ' 次）。';
        out.advice = '优先跟进缺口最大的客户，确认剩余考核窗口内可安排的巡检档期并尽快登记。';
      }
      out.listTitle = '进度缺口客户'; out.listTotal = shortList.length;
      out.empty = '所有客户均已完成考核目标次数';
      out.list = shortList.map(function (x) {
        return { cid: x.r.c.id, name: x.r.c.name, meta: [regionOf(x.r.c), '完成 ' + x.win + '/' + x.tgt + ' 次'].filter(Boolean).join(' · '), tag: '缺 ' + x.gap + ' 次', tagCls: 'warn' };
      });
      return out;
    }

    if (key === 'issue') {
      var qv = (d.qVisits || []).slice();
      var issues = qv.filter(function (v) { return v.result === 'issue'; })
        .sort(function (a, b) { return a.date < b.date ? 1 : (a.date > b.date ? -1 : 0); });
      var nameOf = {}; rows.forEach(function (r) { nameOf[r.c.id] = r.c.name; });
      var hit = {}, hitN = 0;
      issues.forEach(function (v) { if (v.customerId && !hit[v.customerId]) { hit[v.customerId] = 1; hitN++; } });
      out.value = qv.length ? issues.length / qv.length * 100 : null;
      out.pct = out.value;
      out.stats = [
        { l: '有效巡检记录', v: qv.length, u: '条' },
        { l: '异常记录', v: issues.length, u: '条' },
        { l: '涉及客户', v: hitN, u: '家' }
      ];
      if (!qv.length) {
        out.conclusion = '本季度暂无有效巡检记录，异常巡检率暂无法评估。';
        out.advice = '请先完成本季度客户巡检并登记结果，再关注异常记录变化。';
      } else if (!issues.length) {
        out.conclusion = '本季度 ' + qv.length + ' 条有效巡检记录中未发现异常结果，异常巡检率 0%，巡检质量整体稳定。';
        out.advice = '保持巡检质量，对历史异常客户的复检结果持续跟踪。';
      } else {
        out.conclusion = '本季度 ' + qv.length + ' 条有效巡检记录中发现异常 ' + issues.length + ' 条，异常巡检率 ' + pct1(out.value) + '%，涉及 ' + hitN + ' 家客户。';
        out.advice = '对异常记录逐条复核，明确整改责任与复检时间，必要时升级为专项整改。';
      }
      out.listTitle = '异常巡检记录'; out.listTotal = issues.length;
      out.empty = '本季度未发现异常巡检记录';
      out.list = issues.map(function (v) {
        var nm = nameOf[v.customerId] || '（已删除客户）';
        var row = rows.filter(function (r) { return r.c.id === v.customerId; })[0];
        return { cid: v.customerId, name: nm, meta: [String(v.date || '').slice(0, 10), v.by ? '巡检人 ' + v.by : '', row ? regionOf(row.c) : ''].filter(Boolean).join(' · '), tag: '异常', tagCls: 'miss' };
      });
      return out;
    }
    return out;
  }

  function ringRowHtml(x) {
    var main = '<span class="scr-mr-main"><b>' + esc(x.name) + '</b>' + (x.meta ? '<i>' + esc(x.meta) + '</i>' : '') + '</span>';
    var tag = x.tag ? '<span class="scr-mrtag ' + (x.tagCls || 'info') + '">' + esc(x.tag) + '</span>' : '';
    if (x.cid) {
      return '<button type="button" class="scr-mrow" data-ringcid="' + esc(x.cid) + '" title="查看 ' + esc(x.name) + ' 详情">' + main + tag + '</button>';
    }
    return '<div class="scr-mrow">' + main + tag + '</div>';
  }

  var RING_TRIGGER = null;
  function ensureRingModal() {
    var m = $('scrRingModal');
    if (m) return m;
    var host = $('overviewView');
    if (!host) return null;
    m = document.createElement('div');
    m.id = 'scrRingModal';
    m.className = 'scr-modal';
    m.setAttribute('role', 'dialog');
    m.setAttribute('aria-modal', 'true');
    m.setAttribute('aria-labelledby', 'scrRmTitle');
    m.innerHTML = '<div class="scr-mbox" role="document">'
      + '<div class="scr-mhd"><span class="scr-mbar"></span>'
      + '<div class="scr-mt"><h3 id="scrRmTitle"></h3><em id="scrRmEn"></em></div>'
      + '<span class="scr-mtag">指标分析</span>'
      + '<button type="button" class="scr-mx" id="scrRmClose" aria-label="关闭分析弹窗">✕</button></div>'
      + '<div class="scr-mbody" id="scrRmBody"></div></div>';
    host.appendChild(m);
    return m;
  }
  function closeRing() {
    var m = $('scrRingModal');
    if (!m || !m.classList.contains('on')) return;
    m.classList.remove('on');
    if (RING_TRIGGER && RING_TRIGGER.focus) { try { RING_TRIGGER.focus({ preventScroll: true }); } catch (e) { try { RING_TRIGGER.focus(); } catch (e2) {} } }
    RING_TRIGGER = null;
  }
  function openRing(key, trigger) {
    if (!RING_META[key]) return;
    RING_TRIGGER = trigger || null;
    var m = ensureRingModal();
    if (!m) return;
    var d = collect();
    var a = analyzeRing(key, d), meta = a.meta;
    var bar = m.querySelector('.scr-mbar');
    if (bar) { bar.style.background = meta.c; bar.style.boxShadow = '0 0 10px ' + meta.c; }
    m.style.setProperty('--c', meta.c);
    var title = $('scrRmTitle'), en = $('scrRmEn');
    if (title) title.textContent = meta.l;
    if (en) en.textContent = meta.en;
    var hasVal = a.value !== null && a.value !== undefined;
    var valHtml = hasVal ? pct1(a.value) + '<small>%</small>' : '—';
    var html = '<div class="scr-mhero"><div class="scr-mval">' + valHtml + '</div>'
      + '<div class="scr-mhl"><b>指标口径</b><span>' + esc(meta.formula) + '</span></div></div>';
    if (hasVal) html += '<div class="scr-mbar2"><i style="width:' + Math.max(0, Math.min(100, a.pct)).toFixed(1) + '%"></i></div>';
    html += '<div class="scr-mstats">' + a.stats.map(function (s) {
      return '<div class="scr-mstat"><span>' + esc(s.l) + '</span><b>' + esc(String(s.v)) + (s.u ? '<small>' + esc(s.u) + '</small>' : '') + '</b></div>';
    }).join('') + '</div>';
    html += '<div class="scr-mnote"><b>分析结论</b><p>' + esc(a.conclusion) + '</p>'
      + (a.advice ? '<p class="adv"><span>行动建议</span>' + esc(a.advice) + '</p>' : '') + '</div>';
    html += '<div class="scr-mlh"><b>' + esc(a.listTitle) + '</b><span>' + (a.listTotal || 0) + ' 项</span></div>';
    html += a.list.length
      ? '<div class="scr-mlist">' + a.list.slice(0, 50).map(ringRowHtml).join('') + '</div>'
      : '<div class="scr-mempty">' + esc(a.empty || '暂无明细') + '</div>';
    html += '<div class="scr-mfoot"><span>统计周期：' + esc(periodText(d)) + '</span><span>数据更新：' + esc(hm()) + '</span></div>';
    var body = $('scrRmBody');
    if (body) { body.innerHTML = html; body.scrollTop = 0; }
    m.classList.add('on');
    var close = $('scrRmClose');
    if (close) { try { close.focus({ preventScroll: true }); } catch (e) { try { close.focus(); } catch (e2) {} } }
  }

  /* ---------------- 近 12 月趋势 ---------------- */
  function renderTrend(d) {
    var svg = $('scrTrend');
    if (!svg) return;
    var vals = d.months.map(function (m) { return m.v; });
    var W = 400, H = 180, L = 28, R = 8, T = 12, B = 22;
    var mx = Math.max.apply(null, vals.concat([1]));
    var max = Math.max(4, Math.ceil(mx / 4) * 4);
    var iw = W - L - R, ih = H - T - B;
    var pts = vals.map(function (v, i) {
      return [L + iw * i / (vals.length - 1), T + ih * (1 - v / max)];
    });
    function smooth(p) {
      var s = 'M' + p[0][0].toFixed(1) + ' ' + p[0][1].toFixed(1);
      for (var i = 0; i < p.length - 1; i++) {
        var p0 = p[i - 1] || p[i], p1 = p[i], p2 = p[i + 1], p3 = p[i + 2] || p2;
        var c1x = p1[0] + (p2[0] - p0[0]) / 6, c1y = p1[1] + (p2[1] - p0[1]) / 6;
        var c2x = p2[0] - (p3[0] - p1[0]) / 6, c2y = p2[1] - (p3[1] - p1[1]) / 6;
        s += ' C' + c1x.toFixed(1) + ' ' + c1y.toFixed(1) + ',' + c2x.toFixed(1) + ' ' + c2y.toFixed(1) + ',' + p2[0].toFixed(1) + ' ' + p2[1].toFixed(1);
      }
      return s;
    }
    var line = smooth(pts);
    var area = line + ' L' + pts[pts.length - 1][0].toFixed(1) + ' ' + (T + ih) + ' L' + pts[0][0].toFixed(1) + ' ' + (T + ih) + ' Z';
    var html = '<defs>'
      + '<linearGradient id="scTg" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#3b82f6"/><stop offset=".55" stop-color="#22d3ee"/><stop offset="1" stop-color="#34d399"/></linearGradient>'
      + '<linearGradient id="scTa" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#22d3ee" stop-opacity=".36"/><stop offset="1" stop-color="#22d3ee" stop-opacity="0"/></linearGradient>'
      + '<filter id="scGlow" x="-20%" y="-40%" width="140%" height="180%"><feGaussianBlur stdDeviation="2.4" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>'
      + '</defs>';
    for (var g = 0; g <= 4; g++) {
      var y = T + ih * g / 4, val = Math.round(max - max * g / 4);
      html += '<line x1="' + L + '" y1="' + y.toFixed(1) + '" x2="' + (W - R) + '" y2="' + y.toFixed(1) + '" stroke="rgba(56,189,248,.12)" stroke-dasharray="3 4"/>'
        + '<text x="' + (L - 5) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end" font-size="8.5" fill="#4f7199" font-family="monospace">' + val + '</text>';
    }
    html += '<path class="sc-area" d="' + area + '" fill="url(#scTa)"/>'
      + '<path class="sc-line" d="' + line + '" fill="none" stroke="url(#scTg)" stroke-width="2" filter="url(#scGlow)" stroke-linecap="round"/>'
      + '<circle r="2.6" fill="#e0f7ff" opacity=".9" filter="url(#scGlow)"><animateMotion dur="4.8s" repeatCount="indefinite" path="' + line + '"/></circle>'
      + '<circle r="1.9" fill="#6ee7b7" opacity=".85"><animateMotion dur="8.2s" repeatCount="indefinite" path="' + line + '"/></circle>';
    pts.forEach(function (p, i) {
      if (i % 2 === 0) {
        html += '<text x="' + p[0].toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle" font-size="8.5" fill="#5f8ab5" font-family="monospace">' + d.months[i].label.replace('月', '') + '</text>';
      }
      html += '<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="1.9" fill="#7dd3fc" opacity=".9">'
        + '<animate attributeName="r" values="1.9;3.1;1.9" dur="2.6s" begin="' + (i * 0.19).toFixed(2) + 's" repeatCount="indefinite"/>'
        + '<animate attributeName="opacity" values=".9;.45;.9" dur="2.6s" begin="' + (i * 0.19).toFixed(2) + 's" repeatCount="indefinite"/>'
        + '</circle>';
      var bw = iw / Math.max(1, vals.length - 1);
      html += '<rect class="sc-mhit" x="' + (p[0] - bw / 2).toFixed(1) + '" y="' + T + '" width="' + bw.toFixed(1) + '" height="' + ih + '">'
        + '<title>' + esc(d.months[i].key) + '：' + vals[i] + ' 条巡检</title></rect>';
    });
    var last = pts[pts.length - 1];
    html += '<circle cx="' + last[0].toFixed(1) + '" cy="' + last[1].toFixed(1) + '" r="6" fill="none" stroke="#34d399" stroke-width="1.1" opacity=".7"><animate attributeName="r" values="3;9;3" dur="2s" repeatCount="indefinite"/><animate attributeName="opacity" values=".9;0;.9" dur="2s" repeatCount="indefinite"/></circle>'
      + '<circle cx="' + last[0].toFixed(1) + '" cy="' + last[1].toFixed(1) + '" r="3.2" fill="#6ee7b7" filter="url(#scGlow)"/>'
      + '<text x="' + Math.min(W - 34, last[0] + 2).toFixed(1) + '" y="' + Math.max(12, last[1] - 8).toFixed(1) + '" text-anchor="end" font-size="9" fill="#9fe6ff" font-family="monospace">' + vals[vals.length - 1] + '</text>';
    svg.innerHTML = html;
  }

  /* ---------------- 地图 ---------------- */
  var MAP = null;
  var PROV_LOADING = false;
  var CITY_LOADING = false, CITY_FAILED = false;
  var DOT_INFO = {};

  /* 紧凑编码解码：polys 由「|」分多边形、「~」分环，环内点以 base36 差值 ×10000 表示 lng,lat */
  function decodePolys(s) {
    if (!s) return [];
    return s.split('|').map(function (polyStr) {
      return polyStr.split('~').map(function (rs) {
        var out = [], px = 0, py = 0;
        rs.split(';').forEach(function (tok, i) {
          var a = tok.split(',');
          var dx = parseInt(a[0], 36), dy = parseInt(a[1], 36);
          if (i === 0) { px = dx; py = dy; } else { px += dx; py += dy; }
          out.push([px / 10000, py / 10000]);
        });
        return out;
      });
    });
  }

  /* 账号责任区域：非超管只展示自己区域配置里负责的省份；未配置时退回有客户的省份 */
  function allowedProvinces(d) {
    var u = B().user ? B().user() : null;
    if (u && u.role === 'admin') return null;
    var set = {}, n = 0;
    (d.regions || []).forEach(function (r) {
      (r && r.provinces || []).forEach(function (p) {
        var nm = normProv(p);
        if (nm && !set[nm]) { set[nm] = 1; n++; }
      });
    });
    if (!n) {
      (d.provinces || []).forEach(function (g) { if (g.name && !set[g.name]) { set[g.name] = 1; n++; } });
    }
    return n ? set : null;
  }

  function buildMap(raw, key) {
    var W = 900, H = 560, PAD = 24, COSF = Math.cos(35 * Math.PI / 180);
    var minLng = 999, maxLng = -999, minLat = 999, maxLat = -999;
    raw.forEach(function (p) {
      p._rings = decodePolys(p.polys);
      p._rings.forEach(function (poly) {
        poly.forEach(function (ring) {
          ring.forEach(function (pt) {
            if (pt[0] < minLng) minLng = pt[0];
            if (pt[0] > maxLng) maxLng = pt[0];
            if (pt[1] < minLat) minLat = pt[1];
            if (pt[1] > maxLat) maxLat = pt[1];
          });
        });
      });
    });
    if (minLng > maxLng) return null;
    var xr = (maxLng - minLng) * COSF, yr = (maxLat - minLat);
    var k = Math.min((W - 2 * PAD) / xr, (H - 2 * PAD) / yr);
    var ox = (W - xr * k) / 2, oy = (H - yr * k) / 2;
    return {
      key: key || '*', W: W, H: H, raw: raw,
      proj: function (lng, lat) { return [ox + (lng - minLng) * COSF * k, oy + (maxLat - lat) * k]; }
    };
  }
  function statusCls(rate) { return rate >= 88 ? 'top' : rate >= 80 ? 'good' : rate >= 70 ? 'mid' : 'low'; }

  function ensureMap(d) {
    var raw = window.__PROVINCES_RAW || [];
    if (!raw.length) return null;
    var allowed = allowedProvinces(d);
    var key = allowed ? Object.keys(allowed).sort().join('|') : '*';
    if (MAP && MAP.key === key) return MAP;
    var list = allowed ? raw.filter(function (p) { return allowed[p.name]; }) : raw.slice();
    if (!list.length) { list = raw.slice(); key = '*'; allowed = null; }
    MAP = buildMap(list, key);
    return MAP;
  }

  /* 地级市界与主要地点名称（assets/citymap.js，按需异步加载；失败则静默降级为纯省界图） */
  function ensureCityMap() {
    if (window.__CITYMAP_RAW || CITY_LOADING || CITY_FAILED) return;
    CITY_LOADING = true;
    var s = document.createElement('script');
    s.src = 'assets/citymap.js?v=20261230a';
    s.async = true;
    s.onload = function () {
      CITY_LOADING = false;
      if (MAP) MAP._cgeo = null;
      render();
    };
    s.onerror = function () { CITY_LOADING = false; CITY_FAILED = true; };
    document.head.appendChild(s);
  }

  function cityGeoOf(map) {
    var raw = window.__CITYMAP_RAW;
    if (!raw) return null;
    var sig = map.raw.map(function (p) { return p.name; }).join('|');
    if (map._cgeo && map._cgeo.sig === sig) return map._cgeo;
    var d = '', pts = [];
    map.raw.forEach(function (p) {
      var g = raw[p.name];
      if (!g) return;
      if (g.b) {
        decodePolys(g.b).forEach(function (poly) {
          poly.forEach(function (ring) {
            if (!ring || ring.length < 3) return;
            for (var i = 0; i < ring.length; i++) {
              var q = map.proj(ring[i][0], ring[i][1]);
              d += (i ? 'L' : 'M') + q[0].toFixed(1) + ' ' + q[1].toFixed(1);
            }
            d += 'Z';
          });
        });
      }
      (g.p || []).forEach(function (it) {
        var q = map.proj(it[1], it[2]);
        pts.push({ n: it[0], x: q[0], y: q[1], lv: 1 });
      });
      (g.c || []).forEach(function (it) {
        var q = map.proj(it[1], it[2]);
        pts.push({ n: it[0], x: q[0], y: q[1], lv: 2 });
      });
    });
    map._cgeo = { sig: sig, d: d, lbl: placeMapLabels(pts, map.W, map.H) };
    return map._cgeo;
  }

  /* 标签避让：地级市优先，县区填充剩余空隙；估算字宽做包围盒碰撞检测 */
  function placeMapLabels(pts, W, H) {
    if (!pts.length) return '';
    var placed = [], out = '', countyCount = 0;
    function textW(txt, fs) {
      var w = 0;
      for (var i = 0; i < txt.length; i++) w += (txt.charCodeAt(i) > 255 ? fs : fs * 0.56);
      return w;
    }
    function free(b) {
      if (b.x0 < 10 || b.x1 > W - 10 || b.y0 < 8 || b.y1 > H - 8) return false;
      for (var i = 0; i < placed.length; i++) {
        var o = placed[i];
        if (!(b.x1 < o.x0 || b.x0 > o.x1 || b.y1 < o.y0 || b.y0 > o.y1)) return false;
      }
      return true;
    }
    pts.forEach(function (p) {
      if (p.lv === 1) {
        var fs1 = 10, w1 = textW(p.n, fs1), h1 = fs1 + 2;
        var tx1 = p.x, ty1 = p.y - 7;
        var b1 = { x0: tx1 - w1 / 2 - 3, x1: tx1 + w1 / 2 + 3, y0: ty1 - h1 / 2 - 2, y1: ty1 + h1 / 2 + 2 };
        if (!free(b1)) return;
        placed.push(b1);
        out += '<circle class="sc-pld" cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="1.6"/>'
          + '<text class="sc-pl sc-pl1" x="' + tx1.toFixed(1) + '" y="' + ty1.toFixed(1) + '">' + esc(p.n) + '</text>';
      }
    });
    pts.forEach(function (p) {
      if (p.lv !== 2 || countyCount >= 220) return;
      var fs2 = 8, w2 = textW(p.n, fs2), h2 = fs2 + 1;
      var b2 = { x0: p.x - w2 / 2 - 2.2, x1: p.x + w2 / 2 + 2.2, y0: p.y - h2 / 2 - 1.4, y1: p.y + h2 / 2 + 1.4 };
      if (!free(b2)) return;
      placed.push(b2);
      countyCount++;
      out += '<text class="sc-pl sc-pl2" x="' + p.x.toFixed(1) + '" y="' + p.y.toFixed(1) + '">' + esc(p.n) + '</text>';
    });
    return out;
  }

  function renderMap(d) {
    var svg = $('scrMap');
    if (!svg) return;
    var map = ensureMap(d);
    if (!map) {
      svg.innerHTML = '<text class="sc-no" x="450" y="280" text-anchor="middle">省界数据加载中…</text>';
      ensureProv();
      return;
    }
    var allowed = allowedProvinces(d);
    var html = '<defs>'
      + '<linearGradient id="scGTop" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0d9488"/><stop offset="1" stop-color="#34d399"/></linearGradient>'
      + '<linearGradient id="scGGood" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1d4ed8"/><stop offset="1" stop-color="#22d3ee"/></linearGradient>'
      + '<linearGradient id="scGMid" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#b45309"/><stop offset="1" stop-color="#fbbf24"/></linearGradient>'
      + '<linearGradient id="scGLow" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#9f1239"/><stop offset="1" stop-color="#fb7185"/></linearGradient>'
      + '<filter id="scMglow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="2.6" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>'
      + '</defs><g class="sc-provs">';

    map.raw.forEach(function (p) {
      var dd = '';
      p._rings.forEach(function (poly) {
        poly.forEach(function (ring) {
          ring.forEach(function (pt, i) {
            var q = map.proj(pt[0], pt[1]);
            dd += (i ? 'L' : 'M') + q[0].toFixed(1) + ' ' + q[1].toFixed(1);
          });
          dd += 'Z';
        });
      });
      var info = d.provMap[p.name];
      var cls = info ? statusCls(info.rate) : 'none';
      html += '<g class="sc-pv sc-pv-' + cls + (info ? ' has' : '') + '" data-name="' + esc(p.name) + '"><path d="' + dd + '" fill-rule="evenodd"/></g>';
    });
    html += '</g>';

    /* 市界与主要地点名称（在省面之上、客户点位之下；pointer-events:none 不挡交互） */
    var cgeo = cityGeoOf(map);
    if (!cgeo) ensureCityMap();
    else {
      if (cgeo.d) html += '<g class="sc-cityb" aria-hidden="true"><path d="' + cgeo.d + '"/></g>';
      if (cgeo.lbl) html += '<g class="sc-places" aria-hidden="true">' + cgeo.lbl + '</g>';
    }

    /* 客户点位：优先真实经纬度（lng/lat），否则回退省份中心；按巡检状态分色闪烁，可点击 */
    var dots = '';
    DOT_INFO = {};
    var centerOf = {};
    map.raw.forEach(function (p) { if (p.center) centerOf[p.name] = p.center; });
    var ST = { ok: '已巡检', part: '部分完成', miss: '未巡检' };
    d.rows.forEach(function (r) {
      var c = r.c, q = null;
      if (allowed && r.prov && !allowed[r.prov]) return;
      if (typeof c.lng === 'number' && typeof c.lat === 'number' && c.lng && c.lat) q = map.proj(c.lng, c.lat);
      else if (r.prov && centerOf[r.prov]) q = map.proj(centerOf[r.prov][0], centerOf[r.prov][1]);
      if (!q) return;
      var st = r.s.status === 'ok' ? 'ok' : (r.s.status === 'part' ? 'part' : 'miss');
      DOT_INFO[c.id] = { name: c.name, st: st, stText: ST[st], last: d.lastOf[c.id] || '', region: B().regionNameOf ? B().regionNameOf(c) : '' };
      var pdur = st === 'miss' ? '1.2s' : (st === 'part' ? '1.7s' : '2.4s');
      dots += '<g class="sc-pt sc-pt-' + st + '" data-cid="' + esc(c.id) + '" data-name="' + esc(c.name) + '">'
        + '<circle class="sc-hit" cx="' + q[0].toFixed(1) + '" cy="' + q[1].toFixed(1) + '" r="11"/>'
        + '<circle class="sc-pulse ' + st + '" cx="' + q[0].toFixed(1) + '" cy="' + q[1].toFixed(1) + '" r="3.6">'
        + '<animate attributeName="r" values="3.6;10.5;3.6" dur="' + pdur + '" repeatCount="indefinite"/>'
        + '<animate attributeName="opacity" values=".85;0;.85" dur="' + pdur + '" repeatCount="indefinite"/></circle>'
        + '<circle class="sc-dot ' + st + '" cx="' + q[0].toFixed(1) + '" cy="' + q[1].toFixed(1) + '" r="3.3" filter="url(#scMglow)">'
        + '<animate attributeName="opacity" values=".68;1;.68" dur="' + pdur + '" repeatCount="indefinite"/></circle>'
        + '</g>';
    });
    svg.innerHTML = html + dots;

    /* 角标 / 图例下方信息 */
    var chips = $('scrChips');
    if (chips) {
      chips.innerHTML = '<span>覆盖省份 <b>' + d.provinces.length + '</b></span>'
        + '<span>客户总数 <b>' + d.total + '</b></span>'
        + '<span class="g">综合达标率 <b>' + d.rate.toFixed(1) + '%</b></span>';
    }
    var meta = $('scrMapMeta');
    if (meta) meta.textContent = '已同步 · ' + hm();
    var foot = $('scrMapFoot');
    if (foot) {
      foot.innerHTML = '数据更新 <b>' + hm() + '</b><br>口径 <b>' + esc(d.snap.quarterLabel || d.qk) + '</b>';
    }
    var scope = $('scrScope');
    if (scope) scope.textContent = d.provinces.length + ' 个省级区域 · ' + d.total + ' 家客户 · ' + fmt(d.visits.length) + ' 条巡检记录';
    var period = $('scrPeriod');
    if (period) period.textContent = d.snap.quarterLabel || d.qk;
    renderMap3D(d, map);
  }

  /* ================= 总览地图 3D（高德 JS API 2.0 3D 倾斜暗色视图） =================
     底图：amap://styles/dark + features=[bg,road] + showLabel=false（无 POI/路名）；
     在 3D 倾斜视角上叠加：省份达标色面 + 发光省界、地市界细线、地市/县区地名、
     按巡检状态分色的发光脉冲点位；交互沿用原 SVG：点省份下钻、点客户看详情、悬浮提示。
     高德 SDK 未就绪/创建失败时保持原 SVG 地图（runMap3D 不切 is3d 类），保证可用性。 */
  var OVMAP = null, OVMAP_FAILED = false, OVMAP_POLL = 0, OVMAP_SIG = '';
  var PROV3D = {
    top:  { fill: '#34d399', line: '#5eead4', glow: '#34d399', fo: 0.3, lo: 0.95 },
    good: { fill: '#38bdf8', line: '#7dd3fc', glow: '#22d3ee', fo: 0.26, lo: 0.9 },
    mid:  { fill: '#fbbf24', line: '#fde68a', glow: '#fbbf24', fo: 0.26, lo: 0.9 },
    low:  { fill: '#fb7185', line: '#fda4af', glow: '#fb7185', fo: 0.28, lo: 0.92 },
    none: { fill: '#1d4672', line: '#4b7cb8', glow: '#4b7cb8', fo: 0.16, lo: 0.45 }
  };

  function hideTip() { if (TIP) TIP.classList.remove('on'); }

  function placeTip(ev) {
    if (!TIP) return;
    var oe = ev && (ev.originEvent || ev.domEvent || ev) || {};
    var x = oe.clientX, y = oe.clientY;
    if (typeof x !== 'number') {
      var r = OVMAP && OVMAP.box ? OVMAP.box.getBoundingClientRect() : null;
      var px = ev && ev.pixel;
      if (r && px && px.getX) { x = r.left + px.getX(); y = r.top + px.getY(); }
    }
    if (typeof x !== 'number') { x = (window.innerWidth / 2) | 0; y = (window.innerHeight / 2) | 0; }
    var tx = x + 16, ty = y + 14;
    if (tx + 200 > window.innerWidth) tx = x - 210;
    if (ty + 130 > window.innerHeight) ty = y - 130;
    TIP.style.left = Math.max(6, tx) + 'px';
    TIP.style.top = Math.max(6, ty) + 'px';
  }

  function showProvTip(ev, name) {
    if (!TIP) return;
    var pinfo = window.__SCR_MAP_INFO && window.__SCR_MAP_INFO[name];
    TIP.innerHTML = '<b>' + esc(name) + '</b>'
      + (pinfo
        ? '<div class="row"><span>客户数</span><span>' + pinfo.total + ' 家</span></div>'
          + '<div class="row"><span>达标率</span><span>' + pinfo.rate + '%</span></div>'
          + '<div class="row"><span>累计巡检</span><span>' + fmt(pinfo.visits) + ' 条</span></div>'
        : '<div class="row"><span>暂无客户数据</span><span>—</span></div>');
    TIP.classList.add('on');
    placeTip(ev);
  }

  function showDotTip(ev, cid) {
    var info = DOT_INFO[cid];
    if (!info || !TIP) return;
    TIP.innerHTML = '<b>' + esc(info.name) + '</b>'
      + '<div class="row"><span>巡检状态</span><span><i class="st ' + info.st + '"></i>' + esc(info.stText) + '</span></div>'
      + (info.region ? '<div class="row"><span>所属区域</span><span>' + esc(info.region) + '</span></div>' : '')
      + '<div class="row"><span>最近巡检</span><span>' + esc(info.last || '暂无') + '</span></div>'
      + '<div class="row"><span>操作</span><span>点击查看详情</span></div>';
    TIP.classList.add('on');
    placeTip(ev);
  }

  function ovBounds(map) {
    var a = [999, 999, -999, -999];
    map.raw.forEach(function (p) {
      (p._rings || []).forEach(function (rings) {
        (rings || []).forEach(function (ring) {
          (ring || []).forEach(function (pt) {
            if (!pt || !isFinite(pt[0]) || !isFinite(pt[1])) return;
            if (pt[0] < a[0]) a[0] = pt[0];
            if (pt[1] < a[1]) a[1] = pt[1];
            if (pt[0] > a[2]) a[2] = pt[0];
            if (pt[1] > a[3]) a[3] = pt[1];
          });
        });
      });
    });
    return a[0] < a[2] && a[1] < a[3] ? a : null;
  }

  /* 3D 倾斜视角：按可视区与经纬跨度手算中心/级别（不含南海诸岛低纬点，避免整图缩成一小块） */
  function ovFit() {
    var o = OVMAP; if (!o || !o.bounds) return;
    var b = o.bounds;
    var W = o.box.clientWidth || 800, H = o.box.clientHeight || 600;
    var latMin = Math.max(b[1], 16);
    function merc(lat) {
      var r = lat * Math.PI / 180;
      return Math.log(Math.tan(Math.PI / 4 + r / 2)) / (2 * Math.PI);
    }
    var fx = (b[2] - b[0]) / 360;
    var fy = Math.max(0.02, Math.abs(merc(b[3]) - merc(latMin)));
    var z = Math.min(Math.log2((W * 0.92) / (256 * fx)), Math.log2((H * 0.78) / (256 * fy)));
    z = Math.max(3.2, Math.min(11, z + 0.35));
    try {
      o.amap.setZoomAndCenter(z, [(b[0] + b[2]) / 2, (latMin + b[3]) / 2 - 1.8]);
    } catch (e) {}
  }

  function ensureOvMap(stage) {
    if (OVMAP) return OVMAP;
    var box = $('scrMap3d');
    if (!box) {
      box = document.createElement('div');
      box.id = 'scrMap3d';
      box.className = 'scr-map3d';
      stage.insertBefore(box, stage.firstChild);
    }
    var am;
    try {
      am = new window.AMap.Map(box, {
        viewMode: '3D', pitch: 48, rotation: -10, zoom: 4.4, center: [104, 35.5],
        mapStyle: 'amap://styles/dark', features: ['bg', 'road'],
        showLabel: false, resizeEnable: true, dragEnable: true, zoomEnable: true,
        rotateEnable: true, pitchEnable: true, doubleClickZoom: true
      });
    } catch (e) { OVMAP_FAILED = true; return null; }
    var cv = document.createElement('canvas');
    cv.className = 'scr-ovlbl';
    stage.appendChild(cv);
    OVMAP = { amap: am, box: box, bg: [], marks: [], labels: null, bounds: null, fit: '', vig: null, cv: cv, raw: null, lblRaf: 0 };
    stage.insertAdjacentHTML('beforeend', '<div class="scr-mvig"></div>');
    OVMAP.vig = stage.querySelector('.scr-mvig');
    ['mapmove', 'move', 'zoomchange', 'rotatechange', 'pitchchange', 'resize'].forEach(function (ev) {
      try { am.on(ev, ovScheduleLabels); } catch (e) {}
    });
    try {
      am.on('complete', function () {
        if (!OVMAP) return;
        try { OVMAP.amap.resize(); } catch (e) {}
        ovFit(); ovDrawLabels();
      });
    } catch (e) {}
    window.addEventListener('resize', function () {
      if (!OVMAP) return;
      try { OVMAP.amap.resize(); } catch (e) {}
      if ($('overviewView') && $('overviewView').classList.contains('on')) ovFit();
    });
    return OVMAP;
  }

  function ovBindProv(poly, name, info) {
    poly.on('mouseover', function (e) { showProvTip(e, name); });
    poly.on('mousemove', function (e) { showProvTip(e, name); });
    poly.on('mouseout', function () { hideTip(); });
    if (info && info.total) poly.on('click', function () { hideTip(); drillProv(name); });
  }

  /* 地名叠加层：把地市/县区名称画到 2D canvas 上（像素投影 + 碰撞避让），
     不使用 LabelsLayer/上千 DOM 标记，避免拖动缩放卡顿与大覆盖物量失效 */
  function ovDrawLabels() {
    var o = OVMAP; if (!o || !o.cv || !o.amap || !o.raw) return;
    var craw = window.__CITYMAP_RAW; if (!craw) return;
    var w = o.box.clientWidth, h = o.box.clientHeight;
    if (!w || !h) return;
    var dp = window.devicePixelRatio || 1;
    if (o.cv.width !== Math.round(w * dp) || o.cv.height !== Math.round(h * dp)) {
      o.cv.width = Math.round(w * dp); o.cv.height = Math.round(h * dp);
    }
    var ctx = o.cv.getContext('2d'); if (!ctx) return;
    ctx.setTransform(dp, 0, 0, dp, 0, 0);
    ctx.clearRect(0, 0, w, h);
    var A = window.AMap;
    var pts = [];
    /* 省级名称：层级最高（先占位），样式比地市更醒目 */
    o.raw.forEach(function (p) {
      if (p.center && p.center.length === 2) pts.push({ n: p.name, lng: p.center[0], lat: p.center[1], lv: 0 });
    });
    o.raw.forEach(function (p) {
      var g = craw[p.name]; if (!g) return;
      (g.p || []).forEach(function (it) { pts.push({ n: it[0], lng: it[1], lat: it[2], lv: 1 }); });
      (g.c || []).forEach(function (it) { pts.push({ n: it[0], lng: it[1], lat: it[2], lv: 2 }); });
    });
    if (!pts.length) return;
    pts.forEach(function (pt) {
      var px;
      try { px = o.amap.lngLatToContainer(new A.LngLat(pt.lng, pt.lat)); } catch (e) { px = null; }
      if (!px) { pt.ok = false; return; }
      pt.x = px.getX ? px.getX() : px.x;
      pt.y = px.getY ? px.getY() : px.y;
      pt.ok = pt.x > -20 && pt.x < w + 20 && pt.y > -20 && pt.y < h + 20;
    });
    var placed = [], out = 0, county = 0;
    function collides(b) {
      for (var i = 0; i < placed.length; i++) {
        var p = placed[i];
        if (!(b.x1 < p.x0 || b.x0 > p.x1 || b.y1 < p.y0 || b.y0 > p.y1)) return true;
      }
      return false;
    }
    function drawLabel(pt, font, fill, strokeW) {
      ctx.font = font;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = 'rgba(2,12,26,.86)'; ctx.lineWidth = strokeW;
      ctx.strokeText(pt.n, pt.x, pt.y);
      ctx.fillStyle = fill;
      ctx.fillText(pt.n, pt.x, pt.y);
    }
    pts.forEach(function (pt) {
      if (!pt.ok || pt.lv !== 0) return;
      var tw = pt.n.length * 13.5;
      var b = { x0: pt.x - tw / 2 - 4, x1: pt.x + tw / 2 + 4, y0: pt.y - 10, y1: pt.y + 10 };
      if (b.x0 < 6 || b.x1 > w - 6 || b.y0 < 6 || b.y1 > h - 6 || collides(b)) return;
      placed.push(b);
      drawLabel({ n: pt.n, x: pt.x, y: pt.y }, '700 12.5px "PingFang SC","Microsoft YaHei",sans-serif', '#eaf6ff', 3.4);
    });
    pts.forEach(function (pt) {
      if (!pt.ok || pt.lv !== 1) return;
      var tw = pt.n.length * 11.5;
      var b = { x0: pt.x - tw / 2 - 3, x1: pt.x + tw / 2 + 3, y0: pt.y - 8, y1: pt.y + 8 };
      if (b.x0 < 6 || b.x1 > w - 6 || b.y0 < 6 || b.y1 > h - 6 || collides(b)) return;
      placed.push(b); out++;
      ctx.beginPath(); ctx.arc(pt.x, pt.y - 7, 1.4, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,.9)'; ctx.fill();
      drawLabel({ n: pt.n, x: pt.x, y: pt.y + 3 }, '600 11px "PingFang SC","Microsoft YaHei",sans-serif', '#eefaff', 3);
    });
    pts.forEach(function (pt) {
      if (!pt.ok || pt.lv !== 2 || county >= 260) return;
      var tw = pt.n.length * 9;
      var b = { x0: pt.x - tw / 2 - 2, x1: pt.x + tw / 2 + 2, y0: pt.y - 6, y1: pt.y + 6 };
      if (b.x0 < 6 || b.x1 > w - 6 || b.y0 < 6 || b.y1 > h - 6 || collides(b)) return;
      placed.push(b); county++;
      drawLabel(pt, '400 9px "PingFang SC","Microsoft YaHei",sans-serif', 'rgba(214,238,255,.8)', 2.2);
    });
  }
  function ovScheduleLabels() {
    if (!OVMAP || OVMAP.lblRaf) return;
    var f = window.requestAnimationFrame || function (cb) { return setTimeout(cb, 16); };
    OVMAP.lblRaf = f.call(window, function () { OVMAP.lblRaf = 0; ovDrawLabels(); });
  }

  function ovRebuild(d, map) {
    var o = OVMAP; if (!o) return;
    var A = window.AMap;
    if (o.bg.length) { try { o.amap.remove(o.bg); } catch (e) {} o.bg = []; }
    if (o.marks.length) { try { o.amap.remove(o.marks); } catch (e) {} o.marks = []; }
    if (o.labels) { try { o.amap.remove(o.labels); } catch (e) {} o.labels = null; }

    /* 省份达标色面 + 发光省界（辉光层低于主面，只给有客户数据的省份加） */
    map.raw.forEach(function (p) {
      var info = d.provMap[p.name];
      var st = PROV3D[info ? statusCls(info.rate) : 'none'];
      (p._rings || []).forEach(function (rings) {
        if (!rings || !rings.length) return;
        var paths = rings.map(function (ring) {
          return ring.map(function (pt) { return [pt[0], pt[1]]; });
        });
        var path = paths.length === 1 ? paths[0] : paths;
        var poly = new A.Polygon({
          path: path, fillColor: st.fill, fillOpacity: st.fo,
          strokeColor: st.line, strokeWeight: 1.1, strokeOpacity: st.lo,
          zIndex: 20, bubble: true
        });
        ovBindProv(poly, p.name, info);
        o.bg.push(poly);
        if (info && info.total) {
          var glow = new A.Polygon({
            path: path, fillOpacity: 0, strokeColor: st.glow,
            strokeWeight: 3.6, strokeOpacity: 0.3, zIndex: 19, bubble: true
          });
          ovBindProv(glow, p.name, info);
          o.bg.push(glow);
        }
      });
    });

    /* 地级市/区县边界细线（assets/citymap.js）：按省合并成一个透明填充多边形描边，
       避免上千条独立折线压垮高德画布覆盖物上限（曾导致省份填充整层不渲染） */
    var craw = window.__CITYMAP_RAW;
    if (craw) {
      map.raw.forEach(function (p) {
        var g = craw[p.name]; if (!g || !g.b) return;
        var rings = [];
        decodePolys(g.b).forEach(function (group) {
          (group || []).forEach(function (ring) {
            if (!ring || ring.length < 3) return;
            rings.push(ring.map(function (pt) { return [pt[0], pt[1]]; }));
          });
        });
        if (!rings.length) return;
        o.bg.push(new A.Polygon({
          path: rings, fillOpacity: 0, strokeColor: '#9fc7ee', strokeOpacity: 0.3,
          strokeWeight: 1, zIndex: 15, bubble: true
        }));
      });
    }
    if (o.bg.length) o.amap.add(o.bg);

    /* 地市 / 县区地名：自绘 2D canvas 叠加层（按屏幕像素投影 + 碰撞避让，随地图移动重绘） */
    if (craw) ovDrawLabels();

    /* 客户点位：中心亮点 + 双层发光圆环 + 脉冲（按状态色） */
    var centerOf = {};
    map.raw.forEach(function (p) { if (p.center) centerOf[p.name] = p.center; });
    d.rows.forEach(function (r) {
      var c = r.c;
      if (!DOT_INFO[c.id]) return;
      var lng, lat;
      if (typeof c.lng === 'number' && typeof c.lat === 'number' && c.lng && c.lat) { lng = c.lng; lat = c.lat; }
      else if (r.prov && centerOf[r.prov]) { lng = centerOf[r.prov][0]; lat = centerOf[r.prov][1]; }
      else return;
      var st = r.s.status === 'ok' ? 'ok' : (r.s.status === 'part' ? 'part' : 'miss');
      var m = new A.Marker({
        position: [lng, lat], anchor: 'center', bubble: true, zIndex: 170,
        content: '<div class="ov-pm ov-pm-' + st + '"><span class="ov-pm-r1"></span><span class="ov-pm-r2"></span><b></b></div>'
      });
      m.on('mouseover', function (e) { showDotTip(e, c.id); });
      m.on('mousemove', function (e) { showDotTip(e, c.id); });
      m.on('mouseout', function () { hideTip(); });
      m.on('click', function () { hideTip(); openCustomer(c.id); });
      o.marks.push(m);
    });
    if (o.marks.length) o.amap.add(o.marks);
  }

  function renderMap3D(d, map) {
    var stage = document.querySelector('#overviewView .scr-mapstage');
    if (!stage) return;
    if (!(window.AMap && window.AMap.Map)) {
      if (!OVMAP_FAILED && !OVMAP_POLL) {
        var tries = 0;
        OVMAP_POLL = setInterval(function () {
          if (window.AMap && window.AMap.Map) {
            clearInterval(OVMAP_POLL); OVMAP_POLL = 0;
            var v = $('overviewView');
            if (v && v.classList.contains('on')) render();
          } else if (++tries > 24) { clearInterval(OVMAP_POLL); OVMAP_POLL = 0; }
        }, 500);
      }
      return;
    }
    /* 先显示容器再建图：display:none 时建图会得到 0 尺寸画布 */
    stage.classList.add('is3d');
    var o = OVMAP || ensureOvMap(stage);
    if (!o) { stage.classList.remove('is3d'); return; }
    /* 容器由隐藏转显示后需重算画布尺寸 */
    try { o.amap.resize(); } catch (e) {}
    o.bounds = ovBounds(map);
    var fit = map.raw.map(function (p) { return p.name; }).join('|');
    o.raw = map.raw;
    if (o.fit !== fit) { o.fit = fit; ovFit(); }
    var sig = d.qk + '#' + fit + '#' + (window.__CITYMAP_RAW ? 'c' : 'n') + '#' + d.rows.map(function (r) {
      return r.c.id + ':' + r.s.status + ':' + r.c.lng + ',' + r.c.lat;
    }).join(',');
    if (sig !== OVMAP_SIG) { OVMAP_SIG = sig; ovRebuild(d, map); }
    ovScheduleLabels();
  }

  function ensureProv() {
    if (PROV_LOADING || (window.__PROVINCES_RAW && window.__PROVINCES_RAW.length)) return;
    PROV_LOADING = true;
    var s = document.createElement('script');
    s.src = 'assets/provinces.js?v=20261019a';
    s.onload = function () { PROV_LOADING = false; render(); };
    s.onerror = function () { PROV_LOADING = false; };
    (document.head || document.documentElement).appendChild(s);
  }

  /* 省份下钻：复用 #maskOvDrill 弹窗；点行由主页面既有委托打开客户详情 */
  function drillProv(name) {
    var snap = B().snapshot(), qk = snap.quarter;
    var rows = snap.customers.filter(function (c) { return normProv(c.province) === name; })
      .map(function (c) { return { c: c, s: B().statusOf(c, qk) }; });
    var rank = { miss: 0, part: 1, ok: 2 };
    rows.sort(function (a, b2) {
      return (rank[a.s.status] - rank[b2.s.status]) || a.c.name.localeCompare(b2.c.name, 'zh-CN');
    });
    var n = { ok: 0, part: 0, miss: 0 };
    rows.forEach(function (x) { n[x.s.status] = (n[x.s.status] || 0) + 1; });
    var t = $('ovdTitle'), sub = $('ovdSub'), sum = $('ovdSum'), list = $('ovdList');
    if (!t || !list) return;
    t.textContent = '省份 · ' + name;
    sub.textContent = (snap.quarterLabel || qk) + ' · 共 ' + rows.length + ' 家';
    sum.innerHTML = '<span>已达标 <b>' + n.ok + '</b></span>'
      + '<span>部分完成 <b>' + n.part + '</b></span>'
      + '<span>未达标 <b>' + n.miss + '</b></span>';
    list.innerHTML = rows.length ? rows.map(function (x) {
      var st = x.s.status;
      var tag = st === 'ok' ? 'active' : (st === 'part' ? 'ro' : 'miss');
      var txt = st === 'ok' ? '已达标' : (st === 'part' ? '部分完成' : '未达标');
      var prog = x.s.units ? (x.s.units.done + '/' + x.s.units.total + ' 组') : '—';
      return '<button type="button" class="ovd-row" data-ovcid="' + esc(x.c.id) + '">'
        + '<span><span class="ovd-name">' + esc(x.c.name) + '</span>'
        + '<span class="ovd-sub">' + esc(B().regionNameOf(x.c) || '') + '</span></span>'
        + '<span class="tag ' + tag + '">' + txt + '</span>'
        + '<span class="ovd-meta">' + prog + '</span></button>';
    }).join('') : '<div class="ov-empty">该省份暂无客户</div>';
    list.scrollTop = 0;
    B().openModal('maskOvDrill');
  }

  /* 打开客户详情：先关总览层（与「重点关注」一致），避免遮挡 */
  function openCustomer(cid) {
    if (!cid || !B().openDetail) return;
    var bk = $('btnOverviewBack');
    if (bk) { try { bk.click(); } catch (e) {} }
    B().openDetail(cid);
  }

  /* ---------------- 重点关注（全部未达标客户，可滚动） ---------------- */
  function renderTodoList(d) {
    var box = $('ovTodo');
    if (!box) return;
    var list = d.rows.filter(function (r) { return r.s.status !== 'ok'; })
      .sort(function (a, b) {
        if (a.s.status !== b.s.status) return a.s.status === 'miss' ? -1 : 1;
        return a.c.name.localeCompare(b.c.name, 'zh-CN');
      });
    if (!list.length) {
      box.innerHTML = '<div class="ov-empty">本季度所有客户均已达标</div>';
      return;
    }
    box.innerHTML = list.slice(0, 80).map(function (x) {
      var miss = x.s.status === 'miss';
      var u = x.s.units ? (' ' + x.s.units.done + '/' + x.s.units.total + ' 组') : '';
      return '<button type="button" class="ov-todo-item" data-cid="' + esc(x.c.id) + '" title="' + esc(x.c.name) + '">'
        + '<span class="ov-t-dot" style="background:' + (miss ? 'var(--danger)' : 'var(--warn)') + ';color:' + (miss ? 'var(--danger)' : 'var(--warn)') + '"></span>'
        + '<span class="ov-t-name">' + esc(x.c.name) + '</span>'
        + '<span class="ov-t-meta">' + (miss ? '未巡检' : '部分完成') + u + '</span>'
        + '</button>';
    }).join('');
    box.scrollTop = 0;
  }

  /* ---------------- 最近巡检（横向自动滚动，完整项目名） ---------------- */
  function renderRecent(d) {
    var box = $('ovRecent');
    if (!box) return;
    var nm = {};
    d.customers.forEach(function (c) { nm[c.id] = c.name; });
    var list = d.visits.slice().sort(function (a, b) {
      return a.date < b.date ? 1 : (a.date > b.date ? -1 : 0);
    }).slice(0, 16);
    if (!list.length) { box.innerHTML = '<div class="scr-empty">暂无巡检记录</div>'; return; }
    var one = list.map(function (v) {
      var name = nm[v.customerId] || '（已删除客户）';
      var txt = v.result === 'issue' ? '异常' : (v.result === 'other' ? '其他' : '正常');
      var cls = v.result === 'issue' ? 'miss' : (v.result === 'other' ? 'local' : 'active');
      return '<div class="ov-rec" data-cid="' + esc(v.customerId || '') + '" title="点击查看 ' + esc(name) + ' 详情">'
        + '<span class="tag ' + cls + '">' + txt + '</span>'
        + '<span class="n">' + esc(name) + '</span>'
        + '<span class="d">' + esc(String(v.date || '').slice(5)) + (v.by ? ' · ' + esc(v.by) : '') + '</span>'
        + '</div>';
    }).join('');
    box.innerHTML = '<div class="scr-rec-view"><div class="scr-rec-track">' + one + one + '</div></div>';
    var view = box.querySelector('.scr-rec-view');
    var track = box.querySelector('.scr-rec-track');
    if (!track) return;
    var oneW = track.scrollWidth / 2;
    var avail = (view && view.clientWidth) || box.clientWidth || 0;
    if (!avail || oneW > avail * 0.82) {
      track.className = 'scr-rec-track on';
      var dur = Math.max(18, Math.round((oneW || 900) / 48));
      track.style.setProperty('--dur', dur + 's');
    } else {
      track.innerHTML = one;
    }
  }

  /* ---------------- 业务提醒（规则派生，可滚动 + 自动滚动，悬停暂停） ---------------- */
  var ALERT_HTML = '';
  var ALERT_HOVER = false;

  function buildAlerts(d) {
    var p = d.p, list = [];
    var issueOf = {};
    d.visits.forEach(function (v) {
      if (!counted(v) || !v.date || !v.customerId) return;
      if (inQ(v, p) && v.result === 'issue' && (!issueOf[v.customerId] || v.date > issueOf[v.customerId])) {
        issueOf[v.customerId] = v.date;
      }
    });
    d.rows.forEach(function (r) {
      var c = r.c, s = r.s, last = d.lastOf[c.id];
      var nm = '<b>' + esc(c.name) + '</b>';
      if (s.status === 'miss') {
        list.push({ p: 0, c: '#f87171', t: last ? mmdd(last) : '待检', x: nm + ' 本季度尚未登记巡检记录' });
      } else if (s.status === 'part') {
        list.push({ p: 1, c: '#fbbf24', t: mmdd(last), x: nm + ' 本季度巡检未完成' + (s.units ? '（分组 ' + s.units.done + '/' + s.units.total + '）' : '（' + (s.winCount || 0) + '/' + (s.target || 1) + ' 次）') });
      }
      if (r.wb && r.wb.cls === 'expired') {
        list.push({ p: 0, c: '#f87171', t: '维保', x: nm + ' 维保已全部到期，请尽快续保' });
      } else if (r.wb && r.wb.cls === 'partial') {
        list.push({ p: 2, c: '#fbbf24', t: '维保', x: nm + ' 维保部分到期，请关注续保进度' });
      }
      if (issueOf[c.id]) {
        list.push({ p: 2, c: '#a78bfa', t: mmdd(issueOf[c.id]), x: nm + ' 巡检发现异常记录，待复核' });
      }
      if (s.status === 'ok' && !issueOf[c.id]) {
        list.push({ p: 3, c: '#34d399', t: mmdd(last), x: nm + ' 已完成本季度巡检' });
      }
    });
    list.sort(function (a, b2) { return a.p - b2.p; });
    return list.slice(0, 18);
  }
  function layoutAlerts() {
    var wrap = $('scrAlertsBox'), track = $('scrAlerts');
    if (!wrap || !track || !ALERT_HTML) return;
    track.className = 'scr-atrack';
    wrap.classList.remove('auto');
    track.innerHTML = ALERT_HTML;
    var avail = wrap.clientHeight || 0;
    if (avail > 0 && track.scrollHeight > avail + 4) {
      track.innerHTML = ALERT_HTML + ALERT_HTML;
      wrap.classList.add('auto');
      wrap.scrollTop = 0;
    }
  }
  function renderAlerts(d) {
    var track = $('scrAlerts');
    if (!track) return;
    var list = buildAlerts(d);
    if (!list.length) {
      ALERT_HTML = '';
      track.className = 'scr-atrack';
      track.innerHTML = '<div class="scr-empty">暂无提醒 · 客户巡检均在正常范围</div>';
      return;
    }
    ALERT_HTML = list.map(function (a) {
      return '<div class="scr-al" style="--c:' + a.c + '"><span class="tm">' + esc(a.t) + '</span><span class="dt"></span><span class="tx">' + a.x + '</span></div>';
    }).join('');
    layoutAlerts();
    raf(layoutAlerts);
  }
  function tickAlerts() {
    var wrap = $('scrAlertsBox'), track = $('scrAlerts');
    if (!wrap || !track || ALERT_HOVER) return;
    if (!wrap.classList.contains('auto')) return;
    var view = $('overviewView');
    if (view && !view.classList.contains('on')) return;
    var half = track.scrollHeight / 2;
    if (!half) return;
    var top = wrap.scrollTop + 0.55;
    if (top >= half) top -= half;
    wrap.scrollTop = top;
  }

  /* ---------------- 大屏骨架（面板标题 / 地图装饰） ----------------
     主页面为控制体积只留挂载点，标题与装饰由这里补齐；
     这样即使 screen.js 未加载，主页面的总览数据仍在，不会报错。 */
  var PANELS = {
    scrOverview: ['综合达标总览', 'OVERALL'],
    scrRings: ['巡检覆盖维度', 'COVERAGE'],
    scrTrend: ['近 12 月巡检趋势', 'TREND', '单位：条'],
    scrMap: ['金融行业部客户巡检态势', 'MAP', '', 'scrMapMeta'],
    ovRegions: ['区域达标完成率', 'COMPLETION RATE'],
    ovTodo: ['重点关注客户', 'FOCUS', '—', 'ovTodoHint'],
    scrAlertsBox: ['业务提醒', 'ALERTS', '规则自动生成']
  };
  function buildChrome() {
    var hl = document.querySelector('#overviewView .scr-head-l');
    if (hl && !hl.querySelector('.scr-logo')) {
      hl.insertAdjacentHTML('beforeend',
        '<img class="scr-logo" src="assets/zlogo-screen.png" alt="ZDNS">'
        + '<span class="scr-sys">客户巡检管理看板<i>INSPECTION COMMAND CENTER</i></span>');
    }
    Object.keys(PANELS).forEach(function (id) {
      var el = $(id);
      if (!el || !el.closest) return;
      var panel = el.closest('.scr-panel');
      if (!panel || panel.querySelector('.scr-phd')) return;
      var cfg = PANELS[id];
      var extra = '';
      if (cfg[2] !== undefined && cfg[2] !== '') {
        extra = '<span class="scr-more"' + (cfg[3] ? ' id="' + cfg[3] + '"' : '') + '>' + cfg[2] + '</span>';
      } else if (cfg[3]) {
        extra = '<span class="scr-more" id="' + cfg[3] + '">—</span>';
      }
      panel.insertAdjacentHTML('afterbegin',
        '<div class="scr-phd"><i></i><h3>' + cfg[0] + '</h3><em>' + cfg[1] + '</em>' + extra + '</div>');
    });
    var mapbd = document.querySelector('#overviewView .scr-mapbd');
    if (mapbd && !mapbd.querySelector('.scr-chips')) {
      mapbd.insertAdjacentHTML('afterbegin', '<div class="scr-chips" id="scrChips"></div>');
      var stage = mapbd.querySelector('.scr-mapstage');
      if (stage) {
        stage.insertAdjacentHTML('afterbegin',
          '<div class="scr-deco d3"></div><div class="scr-deco"></div><div class="scr-deco d2"></div><div class="scr-scan"></div>');
      }
      var rec = $('ovRecent');
      if (rec) {
        rec.insertAdjacentHTML('beforebegin',
          '<div class="scr-legend"><span><i class="top"></i>优 ≥88%</span><span><i class="good"></i>良 80-88%</span>'
          + '<span><i class="mid"></i>预警 70-80%</span><span><i class="low"></i>风险 &lt;70%</span><span><i class="none"></i>暂无数据</span>'
          + '<span><i class="pt pt-ok"></i>已巡检</span><span><i class="pt pt-part"></i>部分完成</span><span><i class="pt pt-miss"></i>未巡检</span></div>'
          + '<div class="scr-mmeta" id="scrMapFoot"></div>');
      }
    }
  }

  /* ---------------- 交互绑定（一次性） ---------------- */
  var TIP = null;
  function init() {
    TIP = $('scrTip');
    buildChrome();

    var ovBox = $('scrOverview');
    if (ovBox) {
      ovBox.addEventListener('click', function (e) {
        var t = e.target && e.target.closest ? e.target.closest('[data-ovk]') : null;
        if (!t) return;
        if (B() && B().openOvDrill) B().openOvDrill(t.getAttribute('data-ovk'));
      });
    }

    /* 4 环：点击/回车弹出指标分析结果 */
    var rings = $('scrRings');
    if (rings) {
      rings.addEventListener('click', function (e) {
        var t = e.target && e.target.closest ? e.target.closest('[data-ring]') : null;
        if (t) openRing(t.getAttribute('data-ring'), t);
      });
      rings.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
        var t = e.target && e.target.closest ? e.target.closest('[data-ring]') : null;
        if (!t) return;
        e.preventDefault();
        openRing(t.getAttribute('data-ring'), t);
      });
    }
    var rm = ensureRingModal();
    if (rm) {
      rm.addEventListener('click', function (e) {
        if (e.target === rm) { closeRing(); return; }
        var t = e.target;
        if (t && t.closest && t.closest('#scrRmClose')) { closeRing(); return; }
        var row = t && t.closest ? t.closest('[data-ringcid]') : null;
        if (row) {
          var cid = row.getAttribute('data-ringcid');
          closeRing();
          openCustomer(cid);
        }
      });
    }
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' && e.key !== 'Esc') return;
      var m = $('scrRingModal');
      if (m && m.classList.contains('on')) { e.preventDefault(); closeRing(); }
    });

    var svg = $('scrMap');
    if (svg) {
      svg.addEventListener('mousemove', function (ev) {
        if (!TIP) return;
        var pt = ev.target && ev.target.closest ? ev.target.closest('.sc-pt') : null;
        if (pt) {
          var info = DOT_INFO[pt.getAttribute('data-cid')];
          if (!info) return;
          TIP.innerHTML = '<b>' + esc(info.name) + '</b>'
            + '<div class="row"><span>巡检状态</span><span><i class="st ' + info.st + '"></i>' + esc(info.stText) + '</span></div>'
            + (info.region ? '<div class="row"><span>所属区域</span><span>' + esc(info.region) + '</span></div>' : '')
            + '<div class="row"><span>最近巡检</span><span>' + esc(info.last || '暂无') + '</span></div>'
            + '<div class="row"><span>操作</span><span>点击查看详情</span></div>';
          TIP.classList.add('on');
          var x = ev.clientX + 16, y = ev.clientY + 14;
          if (x + 200 > window.innerWidth) x = ev.clientX - 200;
          if (y + 130 > window.innerHeight) y = ev.clientY - 130;
          TIP.style.left = x + 'px';
          TIP.style.top = y + 'px';
          return;
        }
        var g = ev.target && ev.target.closest ? ev.target.closest('.sc-pv') : null;
        if (!g) { TIP.classList.remove('on'); return; }
        var name = g.getAttribute('data-name');
        var pinfo = window.__SCR_MAP_INFO && window.__SCR_MAP_INFO[name];
        TIP.innerHTML = '<b>' + esc(name) + '</b>'
          + (pinfo
            ? '<div class="row"><span>客户数</span><span>' + pinfo.total + ' 家</span></div>'
              + '<div class="row"><span>达标率</span><span>' + pinfo.rate + '%</span></div>'
              + '<div class="row"><span>累计巡检</span><span>' + fmt(pinfo.visits) + ' 条</span></div>'
            : '<div class="row"><span>暂无客户数据</span><span>—</span></div>');
        TIP.classList.add('on');
        var px = ev.clientX + 16, py = ev.clientY + 14;
        if (px + 190 > window.innerWidth) px = ev.clientX - 190;
        if (py + 110 > window.innerHeight) py = ev.clientY - 110;
        TIP.style.left = px + 'px';
        TIP.style.top = py + 'px';
      });
      svg.addEventListener('mouseleave', function () { if (TIP) TIP.classList.remove('on'); });
      svg.addEventListener('click', function (e) {
        var pt = e.target && e.target.closest ? e.target.closest('.sc-pt') : null;
        if (pt) {
          if (TIP) TIP.classList.remove('on');
          openCustomer(pt.getAttribute('data-cid'));
          return;
        }
        var g = e.target && e.target.closest ? e.target.closest('.sc-pv.has') : null;
        if (!g) return;
        if (TIP) TIP.classList.remove('on');
        drillProv(g.getAttribute('data-name'));
      });
    }

    /* 最近巡检：点击项目打开客户详情 */
    var recBox = $('ovRecent');
    if (recBox) {
      recBox.addEventListener('click', function (e) {
        var t = e.target && e.target.closest ? e.target.closest('[data-cid]') : null;
        if (!t) return;
        openCustomer(t.getAttribute('data-cid'));
      });
    }

    /* 业务提醒：悬停暂停自动滚动，可手动滚轮 */
    var alBox = $('scrAlertsBox');
    if (alBox) {
      alBox.addEventListener('mouseenter', function () { ALERT_HOVER = true; });
      alBox.addEventListener('mouseleave', function () { ALERT_HOVER = false; });
    }
    setInterval(tickAlerts, 24);

    /* 全屏投屏 */
    var fsBtn = $('btnScrFull');
    function fsExit() {
      if (document.fullscreenElement) { try { document.exitFullscreen(); } catch (e) {} }
    }
    if (fsBtn) {
      fsBtn.addEventListener('click', function () {
        try {
          if (document.fullscreenElement) document.exitFullscreen();
          else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen();
          else if (B().toast) B().toast('当前浏览器不支持全屏');
        } catch (e) { if (B().toast) B().toast('当前浏览器不支持全屏'); }
      });
      document.addEventListener('fullscreenchange', function () {
        fsBtn.textContent = document.fullscreenElement ? '⛶ 退出全屏' : '⛶ 全屏';
      });
    }
    var back = $('btnOverviewBack');
    if (back) back.addEventListener('click', function () { closeRing(); fsExit(); });

    /* 时钟 */
    var clk = $('scrClock');
    function tick() {
      if (!clk) return;
      var view = $('overviewView');
      if (view && !view.classList.contains('on')) return;
      var d = new Date();
      clk.textContent = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    }
    tick();
    setInterval(tick, 1000);
  }

  /* ---------------- 主入口 ---------------- */
  function render() {
    var view = $('overviewView');
    if (!view || !view.classList.contains('on')) return;
    if (!window.__aiBridge) return;
    var d;
    try {
      d = collect();
      window.__SCR_MAP_INFO = d.provMap;
      renderOverviewPanel(d);
      renderRings(d);
      renderTrend(d);
      renderMap(d);
      renderTodoList(d);
      renderRecent(d);
      renderAlerts(d);
    } catch (e) { /* 单次渲染异常不阻断主页面 */ }
  }

  function B() { return window.__aiBridge || {}; }
  window.__screen = { render: render };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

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
      cover: total ? Object.keys(coverIds).length / total * 100 : 0,
      progress: progTarget ? progSum / progTarget * 100 : 0,
      issueRate: qVisits.length ? issueCount / qVisits.length * 100 : 0,
      issueCount: issueCount, qVisitCount: qVisits.length,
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
      { l: '巡检覆盖率', v: d.cover, c: '#22d3ee', t: '本季度已有有效巡检的客户占比' },
      { l: '分组达标率', v: d.grouped ? d.groupedOk / d.grouped * 100 : null, c: '#34d399', t: '启用分组的客户中，分组已全部完成的占比' },
      { l: '按期完成率', v: d.progress, c: '#60a5fa', t: '各客户考核窗口内完成次数 / 目标次数 的平均进度' },
      { l: '异常巡检率', v: d.issueRate, c: '#a78bfa', t: '本季度巡检记录中结果为「异常」的占比' }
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
      return '<div class="scr-ring" style="--c:' + r.c + '" title="' + esc(r.t) + '">'
        + '<div class="scr-rw"><svg viewBox="0 0 72 72" aria-hidden="true">'
        + '<circle class="scr-rt" cx="36" cy="36" r="30"/>'
        + '<circle class="scr-rv" cx="36" cy="36" r="30" stroke-dasharray="' + C.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '"'
        + ' style="--full:' + C.toFixed(1) + ';--off:' + off.toFixed(1) + '"/>'
        + '<g class="scr-rgl"><circle cx="36" cy="4.6" r="1.6" fill="' + r.c + '"/>'
        + '<animateTransform attributeName="transform" type="rotate" from="' + from + '" to="' + to + '" dur="' + dur + 's" repeatCount="indefinite"/></g>'
        + '</svg><div class="scr-rn">' + (has ? Math.round(r.v) + '<small>%</small>' : '—') + '</div></div>'
        + '<div class="scr-rl">' + r.l + '</div></div>';
    }).join('');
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
  var DOT_INFO = {};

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
    ovRegions: ['区域达标排行', 'RANKING'],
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
    if (back) back.addEventListener('click', fsExit);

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

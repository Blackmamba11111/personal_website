/* AI 分析（2026-12-25）
 *
 * 两部分：
 *   1) 用户侧：总览页顶部的「AI 分析报告」卡片 —— 区域 → 项目 → 勾选历次登记记录 →
 *      提示词（默认版本可改，或直接用默认）→ 生成；结果即时展示，并可在「历史报告」回看。
 *   2) 管理员侧：用户菜单里的「AI 分析配置」页 —— 接口配置（OpenAI 兼容）、
 *      提示词版本（新建 / 编辑 / 设默认 / 删除）；使用权限在「用户管理」里按账号分配（支持批量）。
 *
 * 独立成文件：主页面有 614400 B 体积守卫；数据与接口统一走 window.__aiBridge。
 * 类名统一 ai- 前缀，避免与看板既有样式冲突。
 */
(function () {
  'use strict';

  var B = window.__aiBridge;
  if (!B) return;
  var esc = B.esc, api = B.api, toast = B.toast;

  var S = {
    status: null,      /* /ai/status：{enabled, admin, configured, model, defaultPrompt, promptCount} */
    prompts: [],       /* 提示词版本列表 */
    cfg: null,         /* 管理页：接口配置视图 */
    proj: '',          /* 当前选中的项目（客户 id） */
    region: '',        /* 区域筛选 */
    q: '',             /* 项目搜索关键字 */
    sel: {},           /* 登记记录勾选：visitId -> true */
    promptId: '',      /* 当前提示词版本 id */
    report: null,      /* 当前展示的报告 */
    hist: [],          /* 历史报告列表 */
    busy: false,
    editingPrompt: '', /* 管理页：正在编辑的提示词 id（空 = 新建） */
    ready: false
  };

  /* ================= 工具 ================= */

  function el(id) { return document.getElementById(id); }

  function fmtTime(iso) {
    var s = String(iso || '');
    if (!s) return '';
    var d = new Date(s);
    if (isNaN(d.getTime())) return s.slice(0, 16).replace('T', ' ');
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function resultLabel(r) { return r === 'issue' ? '异常' : (r === 'other' ? '其他' : '正常'); }
  function resultTag(r) { return r === 'issue' ? 'miss' : (r === 'other' ? 'ro' : 'active'); }

  /* 轻量 Markdown 渲染：先转义再加格式，只认标题 / 列表 / 粗体 / 行内代码 */
  function mdToHtml(src) {
    var lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
    var out = [], list = null, para = [];
    function inline(s) {
      return esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
    }
    function flushPara() { if (para.length) { out.push('<p>' + para.map(inline).join('<br>') + '</p>'); para = []; } }
    function flushList() {
      if (list) { out.push('<' + list.tag + '>' + list.items.join('') + '</' + list.tag + '>'); list = null; }
    }
    lines.forEach(function (ln) {
      var t = ln.replace(/\s+$/, '');
      if (!t.trim()) { flushPara(); flushList(); return; }
      var h = /^(#{1,4})\s+(.*)$/.exec(t);
      if (h) {
        flushPara(); flushList();
        var tag = h[1].length <= 2 ? 'h3' : 'h4';
        out.push('<' + tag + '>' + inline(h[2]) + '</' + tag + '>');
        return;
      }
      var ul = /^\s*[-*·]\s+(.*)$/.exec(t);
      if (ul) {
        flushPara();
        if (!list || list.tag !== 'ul') { flushList(); list = { tag: 'ul', items: [] }; }
        list.items.push('<li>' + inline(ul[1]) + '</li>');
        return;
      }
      var ol = /^\s*\d+[.、)]\s*(.*)$/.exec(t);
      if (ol) {
        flushPara();
        if (!list || list.tag !== 'ol') { flushList(); list = { tag: 'ol', items: [] }; }
        list.items.push('<li>' + inline(ol[1]) + '</li>');
        return;
      }
      flushList();
      para.push(t);
    });
    flushPara(); flushList();
    return out.join('');
  }

  function promptById(id) {
    for (var i = 0; i < S.prompts.length; i++) if (S.prompts[i].id === id) return S.prompts[i];
    return null;
  }
  function defaultPrompt() {
    for (var i = 0; i < S.prompts.length; i++) if (S.prompts[i].isDefault) return S.prompts[i];
    return S.prompts[0] || null;
  }

  /* ================= 用户菜单入口 ================= */

  function injectMenu() {
    var menu = el('userMenu');
    if (!menu || !S.status) return;
    var crm = el('umCrm');
    if (S.status.enabled && !el('umAi')) {
      var b = document.createElement('button');
      b.type = 'button'; b.id = 'umAi'; b.textContent = 'AI 分析报告';
      b.addEventListener('click', function () {
        menu.classList.remove('on');
        openAiReport();
      });
      menu.insertBefore(b, crm || el('umLogs'));
    }
    if (S.status.admin && !el('umAiCfg')) {
      var c = document.createElement('button');
      c.type = 'button'; c.id = 'umAiCfg'; c.textContent = 'AI 分析配置';
      c.addEventListener('click', function () { menu.classList.remove('on'); openCfg(); });
      menu.insertBefore(c, crm || el('umLogs'));
    }
    if (!S.status.enabled && el('umAi')) el('umAi').parentNode.removeChild(el('umAi'));
    if (!S.status.admin && el('umAiCfg')) el('umAiCfg').parentNode.removeChild(el('umAiCfg'));
  }

  /* ================= 顶栏入口（导出报表右侧） ================= */

  function injectTopbar() {
    var ex = el('btnExport');
    if (!ex || !ex.parentNode) return;
    var b = el('btnAiReport');
    if (S.status && S.status.enabled) {
      if (!b) {
        b = document.createElement('button');
        b.type = 'button'; b.id = 'btnAiReport'; b.className = 'btn';
        b.textContent = 'AI 分析报告';
        b.title = '按项目历次登记记录生成 AI 分析报告';
        b.addEventListener('click', openAiReport);
        ex.parentNode.insertBefore(b, ex.nextSibling);
      }
    } else if (b && b.parentNode) {
      b.parentNode.removeChild(b);
    }
  }

  /* ================= AI 分析报告弹窗（不再嵌在总览页） ================= */

  var CARD_HTML = ''
    + '<div class="ai-wrap">'
    +   '<div class="ai-side">'
    +     '<div class="ai-row"><label class="ai-lab" for="aiRegion">区域</label>'
    +       '<select id="aiRegion" class="ai-sel"></select></div>'
    +     '<input id="aiSearch" class="ai-search" placeholder="搜索项目名称…" autocomplete="off">'
    +     '<div class="ai-projs" id="aiProjs"></div>'
    +   '</div>'
    +   '<div class="ai-main">'
    +     '<div class="ai-empty" id="aiEmpty">从左侧选择一个项目</div>'
    +     '<div id="aiWork" hidden>'
    +       '<div class="ai-proj-hd"><b id="aiProjName"></b><span class="tag" id="aiProjTag"></span>'
    +         '<button type="button" class="ai-link" id="aiProjOpen">查看详情</button></div>'
    +       '<div class="ai-sec-t">历次登记记录 <span class="ai-mini" id="aiVisitHint"></span>'
    +         '<button type="button" class="ai-link" id="aiPickAll">全选</button>'
    +         '<button type="button" class="ai-link" id="aiPickNone">清空</button></div>'
    +       '<div class="ai-visits" id="aiVisits"></div>'
    +       '<div class="ai-sec-t">提示词 <span class="ai-mini">默认版本可直接修改，改过即按自定义发送</span>'
    +         '<button type="button" class="ai-link" id="aiPromptReset">恢复版本原文</button></div>'
    +       '<select id="aiPromptSel" class="ai-sel"></select>'
    +       '<textarea id="aiPromptText" class="ai-ta" rows="5" spellcheck="false"></textarea>'
    +       '<div class="ai-actions">'
    +         '<button type="button" class="btn primary" id="aiRun">生成分析报告</button>'
    +         '<span class="ai-status" id="aiStatus"></span>'
    +       '</div>'
    +       '<div class="ai-report" id="aiReport" hidden>'
    +         '<div class="ai-rep-hd"><span id="aiRepMeta"></span>'
    +           '<button type="button" class="ai-link" id="aiRepCopy">复制</button></div>'
    +         '<div class="ai-rep-body" id="aiRepBody"></div>'
    +       '</div>'
    +       '<div class="ai-sec-t">历史报告 <span class="ai-mini" id="aiHistHint"></span></div>'
    +       '<div class="ai-hist" id="aiHist"></div>'
    +     '</div>'
    +   '</div>'
    + '</div>';

  var MODAL_HTML = ''
    + '<div class="mask high ai-mask" id="maskAiReport">'
    +   '<div class="modal ai-modal">'
    +     '<div class="modal-head">'
    +       '<h3>AI 分析报告</h3>'
    +       '<div class="sub" id="aiCardHint">选择区域与项目，勾选历次登记记录后生成分析</div>'
    +       '<button type="button" class="icon-btn" id="aiModalClose" title="关闭">✕</button>'
    +     '</div>'
    +     '<div class="modal-body ai-modal-body">'
    +       '<section class="ai-card" id="aiCard">' + CARD_HTML + '</section>'
    +     '</div>'
    +   '</div>'
    + '</div>';

  function ensureModal() {
    if (el('maskAiReport')) return;
    var wrap = document.createElement('div');
    wrap.innerHTML = MODAL_HTML;
    var m = wrap.firstChild;
    document.body.appendChild(m);
    bindCard();
    var close = el('aiModalClose');
    if (close) close.addEventListener('click', closeAiReport);
    /* 点遮罩空白处关闭（只认按在遮罩本身，避免拖选文本时误关） */
    m.addEventListener('mousedown', function (e) { if (e.target === m) closeAiReport(); });
    document.addEventListener('keydown', function (e) {
      if ((e.key === 'Escape' || e.keyCode === 27) && m.classList.contains('on')) closeAiReport();
    });
  }

  function openAiReport() {
    if (!S.status || !S.status.enabled) return;
    ensureModal();
    var m = el('maskAiReport');
    if (m) m.classList.add('on');
    renderCard();
    loadPrompts(true).then(function () {
      if (el('aiPromptText')) { fillPromptText(); renderWork(); }
      updateRunState();
    });
  }

  function closeAiReport() {
    var m = el('maskAiReport');
    if (m) m.classList.remove('on');
  }

  function bindCard() {
    var reg = el('aiRegion');
    if (reg) reg.addEventListener('change', function () {
      S.region = reg.value;
      renderProjects();
      renderWork();
    });
    var sr = el('aiSearch');
    if (sr) sr.addEventListener('input', function () { S.q = sr.value || ''; renderProjects(); });
    var box = el('aiProjs');
    if (box) box.addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('.ai-proj') : null;
      if (!b) return;
      var cid = b.getAttribute('data-cid');
      if (cid === S.proj) return;
      S.proj = cid;
      S.report = null;
      S.hist = [];
      S.sel = {};
      renderProjects();
      renderWork();
      loadHistory();
    });
    var po = el('aiProjOpen');
    if (po) po.addEventListener('click', function () {
      if (S.proj && B.openDetail) B.openDetail(S.proj);
    });
    var vbox = el('aiVisits');
    if (vbox) vbox.addEventListener('change', function (e) {
      var cb = e.target;
      if (!cb || cb.type !== 'checkbox') return;
      S.sel[cb.value] = !!cb.checked;
      updateRunState();
    });
    var all = el('aiPickAll');
    if (all) all.addEventListener('click', function () {
      var snap = B.snapshot();
      snap.visits.forEach(function (v) { if (v.customerId === S.proj) S.sel[v.id] = true; });
      renderVisits();
    });
    var none = el('aiPickNone');
    if (none) none.addEventListener('click', function () { S.sel = {}; renderVisits(); });
    var psel = el('aiPromptSel');
    if (psel) psel.addEventListener('change', function () {
      S.promptId = psel.value;
      fillPromptText();
    });
    var preset = el('aiPromptReset');
    if (preset) preset.addEventListener('click', function () { fillPromptText(); });
    var run = el('aiRun');
    if (run) run.addEventListener('click', runAnalyze);
    var copy = el('aiRepCopy');
    if (copy) copy.addEventListener('click', copyReport);
    var hist = el('aiHist');
    if (hist) hist.addEventListener('click', function (e) {
      var del = e.target && e.target.closest ? e.target.closest('[data-del]') : null;
      if (del) { e.stopPropagation(); deleteReport(del.getAttribute('data-del')); return; }
      var it = e.target && e.target.closest ? e.target.closest('[data-rid]') : null;
      if (it) openReport(it.getAttribute('data-rid'));
    });
  }

  function renderCard() {
    if (!S.status || !S.status.enabled) return;
    var hint = el('aiCardHint');
    if (hint) {
      hint.textContent = S.status.configured
        ? ('模型 ' + (S.status.model || '—') + ' · 选区域与项目，勾选历次登记记录后生成分析')
        : 'AI 接口尚未配置，请联系超级管理员';
    }
    var snap = B.snapshot();
    var reg = el('aiRegion');
    if (reg) {
      var seen = {}, opts = ['<option value="">全部区域</option>'];
      snap.customers.forEach(function (c) {
        var rn = B.regionNameOf(c);
        if (rn && !seen[rn]) { seen[rn] = 1; opts.push('<option value="' + esc(rn) + '">' + esc(rn) + '</option>'); }
      });
      reg.innerHTML = opts.join('');
      if (S.region && !seen[S.region]) S.region = '';
      reg.value = S.region;
    }
    renderProjects();
    renderWork();
    if (S.proj) loadHistory();
  }

  function renderProjects() {
    var box = el('aiProjs');
    if (!box) return;
    var snap = B.snapshot();
    var q = String(S.q || '').trim().toLowerCase();
    var list = snap.customers.filter(function (c) {
      if (!c || !c.name) return false;
      if (S.region && B.regionNameOf(c) !== S.region) return false;
      if (q && String(c.name).toLowerCase().indexOf(q) < 0) return false;
      return true;
    }).map(function (c) { return { c: c, st: B.statusOf(c, snap.quarter) }; })
      .sort(function (a, b) { return a.c.name.localeCompare(b.c.name, 'zh-CN'); });
    if (!list.length) {
      box.innerHTML = '<div class="ai-empty">没有匹配的项目</div>';
      return;
    }
    box.innerHTML = list.map(function (x) {
      var st = x.st.status;
      var tag = st === 'ok' ? 'active' : (st === 'part' ? 'ro' : 'miss');
      var txt = st === 'ok' ? '已巡检' : (st === 'part' ? '部分' : '未巡检');
      return '<button type="button" class="ai-proj' + (x.c.id === S.proj ? ' on' : '') + '" data-cid="' + esc(x.c.id) + '">'
        + '<span class="n">' + esc(x.c.name) + '</span>'
        + '<span class="tag ' + tag + '">' + txt + '</span>'
        + '</button>';
    }).join('');
  }

  function currentCustomer() {
    var snap = B.snapshot();
    for (var i = 0; i < snap.customers.length; i++) if (snap.customers[i].id === S.proj) return snap.customers[i];
    return null;
  }

  function visitsOf(cid) {
    return B.snapshot().visits.filter(function (v) { return v.customerId === cid; })
      .sort(function (a, b) { return String(b.date || '').localeCompare(String(a.date || '')); });
  }

  function renderWork() {
    var empty = el('aiEmpty'), work = el('aiWork');
    if (!empty || !work) return;
    var c = currentCustomer();
    if (!c) {
      empty.hidden = false; work.hidden = true;
      if (!S.proj) empty.textContent = '从左侧选择一个项目';
      return;
    }
    empty.hidden = true; work.hidden = false;
    var snap = B.snapshot();
    var st = B.statusOf(c, snap.quarter);
    el('aiProjName').textContent = c.name;
    var tag = el('aiProjTag');
    tag.className = 'tag ' + (st.status === 'ok' ? 'active' : (st.status === 'part' ? 'ro' : 'miss'));
    tag.textContent = st.status === 'ok' ? '本季度已巡检' : (st.status === 'part' ? '本季度部分完成' : '本季度未巡检');
    renderPromptSel();
    renderVisits();
    renderReport();
    renderHist();
  }

  function renderPromptSel() {
    var sel = el('aiPromptSel');
    if (!sel) return;
    if (!S.prompts.length) {
      sel.innerHTML = '<option value="">（暂无提示词版本）</option>';
      sel.disabled = true;
      if (el('aiPromptText')) el('aiPromptText').value = '';
      return;
    }
    sel.disabled = false;
    if (!promptById(S.promptId)) {
      var d = defaultPrompt();
      S.promptId = d ? d.id : S.prompts[0].id;
    }
    sel.innerHTML = S.prompts.map(function (p) {
      return '<option value="' + esc(p.id) + '">' + (p.isDefault ? '默认版本：' : '版本：') + esc(p.name) + '</option>';
    }).join('');
    sel.value = S.promptId;
    if (!el('aiPromptText').value) fillPromptText();
  }

  function fillPromptText() {
    var p = promptById(S.promptId);
    var ta = el('aiPromptText');
    if (ta && p) ta.value = p.content || '';
    var sel = el('aiPromptSel');
    if (sel && p) sel.value = p.id;
  }

  function renderVisits() {
    var box = el('aiVisits');
    if (!box) return;
    var vs = visitsOf(S.proj);
    var hint = el('aiVisitHint');
    if (!vs.length) {
      box.innerHTML = '<div class="ai-empty">该项目暂无巡检登记记录，无法生成分析</div>';
      if (hint) hint.textContent = '共 0 条';
      updateRunState();
      return;
    }
    var checked = 0;
    box.innerHTML = vs.map(function (v) {
      var on = !!S.sel[v.id];
      if (on) checked++;
      var atts = Array.isArray(v.atts) ? v.atts : [];
      return '<label class="ai-visit">'
        + '<input type="checkbox" value="' + esc(v.id) + '"' + (on ? ' checked' : '') + '>'
        + '<span class="v-main">'
        +   '<span class="v-top"><span class="v-date">' + esc(v.date || '日期未填') + '</span>'
        +     '<span class="tag ' + resultTag(v.result) + '">' + resultLabel(v.result) + '</span>'
        +     (v.by ? '<span class="v-by">巡检人 ' + esc(v.by) + '</span>' : '')
        +     (v.mode ? '<span class="v-by">' + esc(v.mode) + '</span>' : '') + '</span>'
        +   (v.note ? '<span class="v-note">' + esc(String(v.note).slice(0, 160)) + '</span>' : '')
        +   (atts.length ? '<span class="v-att">附件 ' + atts.length + ' 个：' + esc(atts.map(function (a) { return (a && a.name) || '未命名'; }).join('、').slice(0, 80)) + '</span>' : '')
        + '</span>'
        + '</label>';
    }).join('');
    if (hint) hint.textContent = '共 ' + vs.length + ' 条，已选 ' + checked + ' 条';
    updateRunState();
  }

  function updateRunState() {
    var run = el('aiRun');
    if (!run) return;
    var n = 0;
    Object.keys(S.sel).forEach(function (k) { if (S.sel[k]) n++; });
    var can = !!(S.status && S.status.enabled && S.status.configured && S.proj && n > 0 && !S.busy);
    run.disabled = !can;
    run.title = !S.status || !S.status.configured ? 'AI 接口尚未配置' : (n === 0 ? '请至少勾选一条登记记录' : '');
    var hint = el('aiVisitHint');
    if (hint && S.proj) {
      var vs = visitsOf(S.proj);
      hint.textContent = '共 ' + vs.length + ' 条，已选 ' + n + ' 条';
    }
  }

  function setStatus(msg, cls) {
    var s = el('aiStatus');
    if (!s) return;
    s.textContent = msg || '';
    s.className = 'ai-status' + (cls ? ' ' + cls : '');
  }

  function runAnalyze() {
    if (S.busy) return;
    var visitIds = Object.keys(S.sel).filter(function (k) { return S.sel[k]; });
    if (!S.proj || !visitIds.length) { toast('请先选择项目并勾选登记记录'); return; }
    var p = promptById(S.promptId);
    var ta = el('aiPromptText');
    var txt = ta ? String(ta.value || '').trim() : '';
    var snap = B.snapshot();
    var body = { customerId: S.proj, visitIds: visitIds, mine: !!snap.mine, scope: snap.scope || '' };
    if (p && txt === String(p.content || '').trim()) body.promptId = p.id;
    else if (txt) body.promptText = txt;
    else if (p) body.promptId = p.id;
    else { toast('请先配置提示词版本'); return; }
    S.busy = true;
    setStatus('正在生成分析，通常需要 10～60 秒…', '');
    updateRunState();
    api('/ai/analyze', { method: 'POST', body: body }).then(function (r) {
      S.busy = false;
      updateRunState();
      if (!r.ok) {
        var msg = r.error || '生成失败';
        setStatus(msg, 'err');
        toast(msg);
        return;
      }
      S.report = r.data && r.data.report;
      setStatus('已生成，可复制或继续调整后重新生成', 'ok');
      renderReport();
      loadHistory();
    });
  }

  function renderReport() {
    var box = el('aiReport');
    if (!box) return;
    var r = S.report;
    if (!r) { box.hidden = true; return; }
    box.hidden = false;
    el('aiRepMeta').textContent = fmtTime(r.createdAt) + ' · ' + (r.model || '—') + ' · ' +
      (r.promptName || '提示词') + ' · ' + (r.visitCount || 0) + ' 条登记';
    el('aiRepBody').innerHTML = mdToHtml(r.content || '');
    el('aiRepBody').scrollTop = 0;
  }

  function copyReport() {
    var r = S.report;
    if (!r || !r.content) return;
    var done = function () { toast('报告已复制'); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(r.content).then(done, function () { fallbackCopy(r.content, done); });
    } else fallbackCopy(r.content, done);
  }
  function fallbackCopy(text, done) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed'; ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      done();
    } catch (e) { toast('复制失败，请手动选择文本'); }
  }

  function loadHistory() {
    if (!S.proj || !S.status || !S.status.enabled) return;
    api('/ai/reports?customerId=' + encodeURIComponent(S.proj) + '&scope=' + encodeURIComponent(B.snapshot().scope || '')).then(function (r) {
      if (!r.ok) return;
      S.hist = (r.data && r.data.items) || [];
      renderHist();
    });
  }

  function renderHist() {
    var box = el('aiHist');
    if (!box) return;
    var hint = el('aiHistHint');
    if (hint) hint.textContent = S.hist.length ? ('共 ' + S.hist.length + ' 份，点开回看') : '';
    if (!S.hist.length) {
      box.innerHTML = '<div class="ai-hintline">该项目还没有生成过分析报告</div>';
      return;
    }
    box.innerHTML = S.hist.map(function (h) {
      return '<div class="ai-hist-item" data-rid="' + esc(h.id) + '">'
        + '<span class="d">' + esc(fmtTime(h.createdAt)) + '</span>'
        + '<span class="m">' + esc(h.promptName || '') + ' · ' + esc(h.model || '') + ' · ' + (h.visitCount || 0) + ' 条</span>'
        + '<button type="button" class="del" data-del="' + esc(h.id) + '" title="删除这份报告">✕</button>'
        + '</div>';
    }).join('');
  }

  function openReport(rid) {
    api('/ai/reports/' + encodeURIComponent(rid)).then(function (r) {
      if (!r.ok) { toast(r.error || '报告读取失败'); return; }
      S.report = r.data && r.data.report;
      renderReport();
      var rep = el('aiReport');
      if (rep && rep.scrollIntoView) rep.scrollIntoView({ block: 'nearest' });
    });
  }

  function deleteReport(rid) {
    api('/ai/reports/' + encodeURIComponent(rid), { method: 'DELETE' }).then(function (r) {
      if (!r.ok) { toast(r.error || '删除失败'); return; }
      if (S.report && S.report.id === rid) { S.report = null; renderReport(); }
      S.hist = S.hist.filter(function (h) { return h.id !== rid; });
      renderHist();
      toast('已删除');
    });
  }

  /* ================= 管理页：AI 分析配置 ================= */

  var CFG_HTML = ''
    + '<div class="page-head">'
    +   '<button type="button" class="btn" id="aiCfgBack">← 返回</button>'
    +   '<h2>AI 分析配置</h2>'
    +   '<span class="sub">接口 · 提示词版本</span>'
    +   '<div class="spacer"></div>'
    +   '<button type="button" class="btn" id="aiCfgReload">刷新</button>'
    + '</div>'
    + '<div class="page-body">'
    +   '<div class="ucard ai-cfg-card">'
    +     '<div class="ai-cfg-h">接口配置 <span class="ai-mini">OpenAI 兼容协议：POST {Base URL}/chat/completions</span></div>'
    +     '<div class="field ai-prov-field"><label for="aiCfgProvider">模型服务商（选好后只需填 API Key）</label>'
    +       '<select id="aiCfgProvider"></select>'
    +       '<div class="ai-hintline" id="aiCfgProvHint"></div></div>'
    +     '<div class="ai-grid2">'
    +       '<div class="field"><label for="aiCfgUrl">接口地址 Base URL</label>'
    +         '<input type="text" id="aiCfgUrl" placeholder="例如 https://api.deepseek.com" autocomplete="off"></div>'
    +       '<div class="field"><label for="aiCfgModel">模型名称</label>'
    +         '<div class="ai-inline">'
    +           '<input type="text" id="aiCfgModel" list="aiCfgModelList" placeholder="选择服务商后从列表选择，或手动输入" autocomplete="off">'
    +           '<button type="button" class="btn sm" id="aiCfgSyncModels" title="按开放平台接口（GET /models）拉取最新可用模型">↻ 更新模型列表</button>'
    +         '</div>'
    +         '<datalist id="aiCfgModelList"></datalist>'
    +         '<div class="ai-hintline" id="aiCfgModelHint"></div></div>'
    +       '<div class="field"><label for="aiCfgKey">API Key</label>'
    +         '<input type="password" id="aiCfgKey" autocomplete="new-password" placeholder="未设置">'
    +         '<label class="ai-chk"><input type="checkbox" id="aiCfgClearKey"> 清除已保存的 Key（改为无鉴权）</label></div>'
    +       '<div class="field"><label>温度 / 最大输出 tokens / 超时（秒）</label>'
    +         '<div class="ai-nums">'
    +           '<input type="number" id="aiCfgTemp" step="0.1" min="0" max="2" title="温度">'
    +           '<input type="number" id="aiCfgMax" step="128" min="256" max="8192" title="最大输出 tokens">'
    +           '<input type="number" id="aiCfgTimeout" step="5" min="10" max="300" title="超时（秒）">'
    +         '</div></div>'
    +     '</div>'
    +     '<div class="ai-actions" style="margin-top:12px;">'
    +       '<button type="button" class="btn primary" id="aiCfgSave">保存接口配置</button>'
    +       '<button type="button" class="btn" id="aiCfgTest">测试连接</button>'
    +       '<span class="ai-status" id="aiCfgStatus"></span>'
    +     '</div>'
    +   '</div>'
    +   '<div class="ucard ai-cfg-card">'
    +     '<div class="ai-cfg-h">提示词版本 <span class="ai-mini">可多版本并存，仅一个默认；用户可临时修改后生成</span>'
    +       '<span class="spacer"></span><button type="button" class="btn sm primary" id="aiPromptNew">+ 新建版本</button></div>'
    +     '<div class="ai-plist" id="aiPromptList"></div>'
    +     '<div class="ai-edit" id="aiPromptEdit" hidden>'
    +       '<div class="ai-row"><input type="text" id="aiPromptName" placeholder="版本名称（如：季度巡检简报 v2）">'
    +         '<label class="ai-chk"><input type="checkbox" id="aiPromptDef"> 设为默认版本</label></div>'
    +       '<textarea id="aiPromptContent" class="ai-ta" rows="12" spellcheck="false"></textarea>'
    +       '<div class="ai-hintline">可用占位符：{{customer_name}} 客户名称、{{region}} 所属区域、{{date}} 生成日期、{{materials}} 资料正文（不写则资料作为单独一条用户消息发送）。</div>'
    +       '<div class="ai-actions"><button type="button" class="btn primary" id="aiPromptSave">保存版本</button>'
    +         '<button type="button" class="btn" id="aiPromptCancel">取消</button>'
    +         '<span class="ai-status" id="aiPromptMsg"></span></div>'
    +     '</div>'
    +   '</div>'
    + '</div>';

  function ensureCfg() {
    if (el('aiCfgView')) return;
    var d = document.createElement('div');
    d.className = 'page';
    d.id = 'aiCfgView';
    d.innerHTML = CFG_HTML;
    document.body.appendChild(d);
    bindCfg();
  }

  function bindCfg() {
    el('aiCfgBack').addEventListener('click', closeCfg);
    el('aiCfgReload').addEventListener('click', loadCfgAll);
    el('aiCfgSave').addEventListener('click', saveCfg);
    el('aiCfgTest').addEventListener('click', testCfg);
    el('aiCfgSyncModels').addEventListener('click', syncModels);
    el('aiCfgProvider').addEventListener('change', function () {
      var pid = el('aiCfgProvider').value;
      var p = provOf(pid);
      if (p) {
        el('aiCfgUrl').value = p.baseUrl || '';
        el('aiCfgModel').value = p.defaultModel || '';
      }
      applyProvider(pid);
    });
    el('aiCfgUrl').addEventListener('change', function () {
      var d = detectProvider(el('aiCfgUrl').value);
      if (d && el('aiCfgProvider').value !== d) { el('aiCfgProvider').value = d; applyProvider(d); }
    });
    el('aiPromptNew').addEventListener('click', function () { openPromptEdit(''); });
    el('aiPromptCancel').addEventListener('click', function () { el('aiPromptEdit').hidden = true; });
    el('aiPromptSave').addEventListener('click', savePrompt);
    el('aiPromptList').addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('[data-pact]') : null;
      if (!b) return;
      var id = b.getAttribute('data-pid');
      var act = b.getAttribute('data-pact');
      if (act === 'edit') openPromptEdit(id);
      else if (act === 'default') setDefaultPrompt(id);
      else if (act === 'del') delPrompt(id);
    });
  }

  function openCfg() {
    if (!S.status || !S.status.admin) { toast('仅超级管理员可配置 AI 分析'); return; }
    ensureCfg();
    el('aiCfgView').classList.add('on');
    loadCfgAll();
  }
  function closeCfg() {
    var v = el('aiCfgView');
    if (v) v.classList.remove('on');
  }

  /* ---------- 预置模型服务商 ---------- */
  function provList() { return (S.cfg && S.cfg.providers) || []; }
  function provOf(id) {
    var a = provList();
    for (var i = 0; i < a.length; i++) if (a[i].id === id) return a[i];
    return null;
  }
  function detectProvider(baseUrl) {
    var u = String(baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
    if (!u) return '';
    var a = provList();
    for (var i = 0; i < a.length; i++) {
      var b = String(a[i].baseUrl || '').replace(/\/+$/, '').toLowerCase();
      if (b && (u === b || u.indexOf(b) === 0)) return a[i].id;
    }
    return '';
  }
  function renderProviders(selId) {
    var sel = el('aiCfgProvider');
    if (!sel) return;
    sel.innerHTML = provList().map(function (p) {
      return '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>';
    }).join('');
    var pid = selId || (S.cfg && S.cfg.provider) || detectProvider(el('aiCfgUrl').value) || 'custom';
    if (!provOf(pid)) pid = 'custom';
    sel.value = pid;
    applyProvider(pid);
  }
  function applyProvider(pid) {
    var p = provOf(pid);
    if (!p) return;
    var dl = el('aiCfgModelList');
    if (dl) dl.innerHTML = (p.models || []).map(function (m) {
      return '<option value="' + esc(m) + '"></option>';
    }).join('');
    var links = [];
    if (p.keyUrl) links.push('<a href="' + esc(p.keyUrl) + '" target="_blank" rel="noopener">获取 API Key ↗</a>');
    if (p.docs) links.push('<a href="' + esc(p.docs) + '" target="_blank" rel="noopener">开放平台文档 ↗</a>');
    var h = el('aiCfgProvHint');
    if (h) h.innerHTML = esc(p.note || '') + (links.length ? ' · ' + links.join(' · ') : '');
    var mh = el('aiCfgModelHint');
    if (mh) {
      if (p.id === 'custom') {
        mh.textContent = '任意 OpenAI 兼容网关：填 Base URL 后可点「更新模型列表」拉取 /models，也可直接手填模型名'
          + (p.fetchedCount ? ('；已拉取 ' + p.fetchedCount + ' 个') : '');
      } else if (p.fetchedCount) {
        var total = (p.models || []).length;
        mh.textContent = '平台返回 ' + p.fetchedCount + ' 个可用模型（' + fmtTime(p.fetchedAt) + '），当前候选共 ' + total + ' 个'
          + (p.fetchedCount <= 3 ? '；该平台公开的对话模型本身较少' : '')
          + '；点「更新模型列表」可再次刷新';
      } else {
        mh.textContent = '内置 ' + (p.builtinCount || 0) + ' 个当前常用模型；点「更新模型列表」按平台开放接口拉取该账号实际可用的全部模型';
      }
    }
  }
  function syncModels() {
    var btn = el('aiCfgSyncModels');
    if (!btn || btn.disabled) return;
    var pid = el('aiCfgProvider').value || 'custom';
    var baseUrl = el('aiCfgUrl').value.trim();
    if (!baseUrl && pid === 'custom') { setCfgStatus('请先填写接口地址 Base URL', 'err'); return; }
    var body = { provider: pid, baseUrl: baseUrl };
    var key = el('aiCfgKey').value.trim();
    if (key) body.apiKey = key;
    btn.disabled = true;
    setCfgStatus('正在从开放平台拉取模型列表…', '');
    api('/ai/models/sync', { method: 'POST', body: body }).then(function (r) {
      btn.disabled = false;
      if (!r.ok) { setCfgStatus(r.error || '拉取模型列表失败', 'err'); return; }
      var d = r.data || {};
      var p = provOf(pid);
      if (p) {
        p.models = d.models || p.models || [];
        p.fetchedCount = d.fetched || 0;
        p.fetchedAt = d.fetchedAt || '';
      }
      applyProvider(pid);
      var list = (p && p.models) || [];
      var cur = el('aiCfgModel').value.trim();
      if (!cur || list.indexOf(cur) < 0) {
        var pick = (p && p.defaultModel && list.indexOf(p.defaultModel) >= 0) ? p.defaultModel : (list[0] || '');
        if (pick) el('aiCfgModel').value = pick;
      }
      var n = d.fetched || 0;
      setCfgStatus('已获取 ' + n + ' 个可用模型'
        + (n <= 3 ? '（该平台当前公开的对话模型只有这些）' : '')
        + '，请从候选列表选择后保存', 'ok');
      toast('模型列表已更新（' + n + ' 个）');
    });
  }

  function loadCfgAll() {
    setCfgStatus('加载中…', '');
    api('/ai/config').then(function (r) {
      if (!r.ok) { setCfgStatus(r.error || '配置读取失败', 'err'); return; }
      S.cfg = r.data || {};
      el('aiCfgUrl').value = S.cfg.baseUrl || '';
      el('aiCfgModel').value = S.cfg.model || '';
      el('aiCfgKey').value = '';
      el('aiCfgKey').placeholder = S.cfg.hasKey ? (S.cfg.keyHint || '已设置；留空表示不修改') : '未设置（本地无鉴权模型可留空）';
      el('aiCfgClearKey').checked = false;
      el('aiCfgTemp').value = S.cfg.temperature;
      el('aiCfgMax').value = S.cfg.maxTokens;
      el('aiCfgTimeout').value = S.cfg.timeoutSec;
      renderProviders(S.cfg.provider || detectProvider(S.cfg.baseUrl));
      var curP = provOf(S.cfg.provider || detectProvider(S.cfg.baseUrl));
      var curList = (curP && curP.models) || [];
      if (S.cfg.configured && S.cfg.model && curList.length && curList.indexOf(S.cfg.model) < 0) {
        setCfgStatus('当前模型「' + S.cfg.model + '」不在该服务商的候选列表中（可能已下线），请重新选择模型后保存', 'err');
      } else {
        setCfgStatus(S.cfg.configured ? '已配置，可直接测试连接' : '尚未配置：选择服务商、填 API Key、更新模型列表并保存', '');
      }
    });
    loadPrompts(true);
  }

  function setCfgStatus(msg, cls) {
    var s = el('aiCfgStatus');
    if (!s) return;
    s.textContent = msg || '';
    s.className = 'ai-status' + (cls ? ' ' + cls : '');
  }

  function cfgPayload() {
    var p = {
      provider: el('aiCfgProvider') ? el('aiCfgProvider').value : '',
      baseUrl: el('aiCfgUrl').value.trim(),
      model: el('aiCfgModel').value.trim(),
      temperature: Number(el('aiCfgTemp').value),
      maxTokens: Number(el('aiCfgMax').value),
      timeoutSec: Number(el('aiCfgTimeout').value)
    };
    var k = el('aiCfgKey').value.trim();
    if (k) p.apiKey = k;
    if (el('aiCfgClearKey').checked) p.clearKey = true;
    return p;
  }

  function saveCfg() {
    var p = cfgPayload();
    if (p.baseUrl && !/^https?:\/\//i.test(p.baseUrl)) { setCfgStatus('接口地址需以 http:// 或 https:// 开头', 'err'); return; }
    setCfgStatus('保存中…', '');
    api('/ai/config', { method: 'PUT', body: p }).then(function (r) {
      if (!r.ok) { setCfgStatus(r.error || '保存失败', 'err'); return; }
      S.cfg = r.data || {};
      el('aiCfgKey').value = '';
      el('aiCfgKey').placeholder = S.cfg.hasKey ? (S.cfg.keyHint || '已设置；留空表示不修改') : '未设置（本地无鉴权模型可留空）';
      el('aiCfgClearKey').checked = false;
      setCfgStatus('接口配置已保存', 'ok');
      toast('AI 接口配置已保存');
      sync();
    });
  }

  function testCfg() {
    var p = cfgPayload();
    if (!p.baseUrl || !p.model) { setCfgStatus('请先填写接口地址与模型名称', 'err'); return; }
    setCfgStatus('正在测试连接…', '');
    api('/ai/test', { method: 'POST', body: p }).then(function (r) {
      if (!r.ok) { setCfgStatus(r.error || '连接失败', 'err'); return; }
      var d = r.data || {};
      setCfgStatus('连接正常（' + (d.latencyMs || 0) + ' ms）：' + (d.reply || ''), 'ok');
    });
  }

  function loadPrompts(silent) {
    return api('/ai/prompts').then(function (r) {
      if (!r.ok) { if (!silent) toast(r.error || '提示词读取失败'); return; }
      S.prompts = (r.data && r.data.items) || [];
      renderPromptList();
      /* 用户侧下拉同步 */
      if (el('aiPromptSel')) { renderPromptSel(); if (!el('aiPromptText').value) fillPromptText(); }
    });
  }

  function renderPromptList() {
    var box = el('aiPromptList');
    if (!box) return;
    if (!S.prompts.length) {
      box.innerHTML = '<div class="ai-hintline">还没有提示词版本，点右上角「新建版本」添加。</div>';
      return;
    }
    box.innerHTML = S.prompts.map(function (p) {
      return '<div class="ai-pitem' + (p.isDefault ? ' def' : '') + '">'
        + '<span class="nm">' + esc(p.name) + '</span>'
        + (p.isDefault ? '<span class="ai-badge">默认</span>' : '')
        + '<span class="meta">' + esc(fmtTime(p.updatedAt)) + ' · ' + (p.content || '').length + ' 字</span>'
        + '<span class="sp"></span>'
        + (p.isDefault ? '' : '<button type="button" class="btn sm" data-pact="default" data-pid="' + esc(p.id) + '">设为默认</button>')
        + '<button type="button" class="btn sm" data-pact="edit" data-pid="' + esc(p.id) + '">编辑</button>'
        + (p.isDefault ? '' : '<button type="button" class="btn sm" data-pact="del" data-pid="' + esc(p.id) + '">删除</button>')
        + '</div>';
    }).join('');
  }

  function openPromptEdit(id) {
    var p = id ? promptById(id) : null;
    S.editingPrompt = p ? p.id : '';
    el('aiPromptName').value = p ? p.name : '';
    el('aiPromptContent').value = p ? p.content : '';
    el('aiPromptDef').checked = p ? !!p.isDefault : !S.prompts.length;
    el('aiPromptMsg').textContent = '';
    el('aiPromptEdit').hidden = false;
    el('aiPromptName').focus();
  }

  function savePrompt() {
    var name = el('aiPromptName').value.trim();
    var content = el('aiPromptContent').value.trim();
    var isDefault = el('aiPromptDef').checked;
    if (!name) { el('aiPromptMsg').textContent = '请填写版本名称'; el('aiPromptMsg').className = 'ai-status err'; return; }
    if (content.length < 10) { el('aiPromptMsg').textContent = '提示词内容过短（至少 10 个字）'; el('aiPromptMsg').className = 'ai-status err'; return; }
    var req = S.editingPrompt
      ? api('/ai/prompts/' + encodeURIComponent(S.editingPrompt), { method: 'PUT', body: { name: name, content: content, isDefault: isDefault } })
      : api('/ai/prompts', { method: 'POST', body: { name: name, content: content, isDefault: isDefault } });
    req.then(function (r) {
      if (!r.ok) { el('aiPromptMsg').textContent = r.error || '保存失败'; el('aiPromptMsg').className = 'ai-status err'; return; }
      el('aiPromptEdit').hidden = true;
      toast('提示词版本已保存');
      loadPrompts(true).then(function () { sync(); });
    });
  }

  function setDefaultPrompt(id) {
    api('/ai/prompts/' + encodeURIComponent(id) + '/default', { method: 'POST' }).then(function (r) {
      if (!r.ok) { toast(r.error || '设置失败'); return; }
      toast('已设为默认版本');
      loadPrompts(true).then(function () { sync(); });
    });
  }

  function delPrompt(id) {
    var p = promptById(id);
    if (!p) return;
    if (p.isDefault) { toast('默认版本不能删除，请先把其他版本设为默认'); return; }
    var doDel = function () {
      api('/ai/prompts/' + encodeURIComponent(id), { method: 'DELETE' }).then(function (r) {
        if (!r.ok) { toast(r.error || '删除失败'); return; }
        toast('已删除');
        loadPrompts(true).then(function () { sync(); });
      });
    };
    if (B.askConfirm) B.askConfirm('删除提示词版本', '确认删除提示词版本「<b>' + esc(p.name) + '</b>」？已生成的报告不受影响。', doDel, '确认删除');
    else doDel();
  }

  /* ================= 登录态同步 ================= */

  /* 页面刷新时带着令牌自动恢复会话：AUTH.user 是异步就绪的，boot 时可能还没到，
     这里短暂重试几次（最长约 6 秒），避免刷新后 AI 入口不出现 */
  var syncTries = 0;
  function sync() {
    if (!B.user()) {
      S.status = null; injectTopbar(); closeAiReport();
      if (syncTries < 20) { syncTries++; setTimeout(sync, 300); }
      return;
    }
    syncTries = 0;
    api('/ai/status').then(function (r) {
      if (!r.ok || !r.data) return;
      S.status = r.data;
      injectMenu();
      injectTopbar();
      if (S.status.enabled) {
        ensureModal();
        loadPrompts(true).then(function () {
          if (el('aiPromptText')) { fillPromptText(); renderWork(); }
          updateRunState();
          var m = el('maskAiReport');
          if (m && m.classList.contains('on')) renderCard();
        });
      } else {
        closeAiReport();
        var m = el('maskAiReport');
        if (m && m.parentNode) m.parentNode.removeChild(m);
      }
    });
  }

  function watchAuth() {
    var av = el('authView');
    if (!av) return;
    var wasAuth = av.classList.contains('on');
    try {
      new MutationObserver(function () {
        var on = av.classList.contains('on');
        if (on === wasAuth) return;
        wasAuth = on;
        if (!on) sync();
        else { syncTries = 0; S.status = null; S.proj = ''; S.report = null; S.hist = []; }
      }).observe(av, { attributes: true, attributeFilter: ['class'] });
    } catch (e) {}
  }

  function boot() {
    watchAuth();
    sync();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  /* 测试与调试钩子 */
  window.__ai = {
    state: S, sync: sync, openCfg: openCfg, closeCfg: closeCfg, mdToHtml: mdToHtml,
    renderCard: renderCard, renderWork: renderWork, runAnalyze: runAnalyze,
    open: openAiReport, close: closeAiReport
  };
})();

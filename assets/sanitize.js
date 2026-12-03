/* ============================================================================
 * 文档预览 HTML 净化器
 *
 * 为什么需要：mammoth（docx）与 DOC97（doc/wps）的输出源自用户上传的文档。
 * 直接 innerHTML 会执行文档里携带的 <img onerror>、javascript: 链接、
 * 甚至 <script>。而本系统的会话令牌存在 localStorage，一次脚本执行就等于
 * 把令牌交给对方。因此在「转换结果」与「innerHTML」之间必须有一道白名单。
 *
 * 做法：用 DOMParser 在独立文档里解析（不附着活动文档，不会加载资源、不会
 * 执行脚本），再按标签/属性白名单重建，未知标签拆壳保留文字。
 * ==========================================================================*/
(function () {
  'use strict';

  var OK = {};
  ('p,div,span,br,b,strong,i,em,u,s,strike,sub,sup,h1,h2,h3,h4,h5,h6,ul,ol,li,' +
    'table,thead,tbody,tfoot,tr,td,th,caption,colgroup,col,img,a,blockquote,pre,code,' +
    'hr,dl,dt,dd,figure,figcaption,section,article,header,footer,mark,small,del,ins,' +
    'center,font').split(',').forEach(function (t) { OK[t] = 1; });

  /* 这些标签连同内容一起删除：内容本身是可执行体或会改写文档结构 */
  var DROP = {};
  ('script,style,iframe,object,embed,link,meta,base,form,input,button,textarea,select,' +
    'option,svg,math,template,noscript,frame,frameset,applet,audio,video,source,track,canvas')
    .split(',').forEach(function (t) { DROP[t] = 1; });

  var ATTR = {};
  ('class,style,title,align,valign,colspan,rowspan,width,height,border,cellpadding,' +
    'cellspacing,dir,lang,start,type').split(',').forEach(function (a) { ATTR[a] = 1; });
  var TAG_ATTR = { img: { src: 1, alt: 1 }, a: { href: 1, name: 1 } };

  /* url() 一并拒绝：docx 的背景图会带外链，既是追踪像素也是历史 XSS 载体 */
  var BAD_STYLE = /expression\s*\(|javascript\s*:|vbscript\s*:|behavior\s*:|-moz-binding|url\s*\(/i;
  var NUM = /^\d{1,4}$/;

  function safeUrl(raw, forImg) {
    var s = String(raw || '').replace(/[\u0000-\u0020]/g, '').toLowerCase();
    if (!s) return '';
    if (s.indexOf('data:') === 0) {
      /* 只放行 base64 位图；data:text/html、data:image/svg+xml 都能带脚本 */
      return (forImg && /^data:image\/(png|jpeg|jpg|gif|webp|bmp);base64,/.test(s)) ? raw : '';
    }
    if (s.indexOf('javascript:') === 0 || s.indexOf('vbscript:') === 0) return '';
    if (s.indexOf('http:') === 0 || s.indexOf('https:') === 0) return raw;
    if (s.indexOf('mailto:') === 0 || s.indexOf('tel:') === 0) return forImg ? '' : raw;
    if (s.charAt(0) === '#' || s.charAt(0) === '/' || s.charAt(0) === '.') return raw;
    if (!/^[a-z][a-z0-9+.-]*:/.test(s)) return raw;  /* 无协议的相对路径 */
    return '';                                       /* 其余协议（file:、blob: 等）一律拒绝 */
  }

  function scrubAttrs(el, tag) {
    var own = TAG_ATTR[tag] || {};
    var list = Array.prototype.slice.call(el.attributes);
    list.forEach(function (a) {
      var name = a.name.toLowerCase();
      if (name.indexOf('on') === 0) { el.removeAttribute(a.name); return; }
      if (!ATTR[name] && !own[name]) { el.removeAttribute(a.name); return; }
      if (name === 'style') {
        if (BAD_STYLE.test(a.value)) el.removeAttribute(a.name);
        return;
      }
      if (name === 'src' || name === 'href') {
        var u = safeUrl(a.value, tag === 'img');
        if (!u) el.removeAttribute(a.name); else el.setAttribute(a.name, u);
        return;
      }
      if (name === 'width' || name === 'height' || name === 'colspan' ||
        name === 'rowspan' || name === 'border') {
        if (!NUM.test(String(a.value).trim())) el.removeAttribute(a.name);
      }
    });
    if (tag === 'a' && el.getAttribute('href')) {
      el.setAttribute('rel', 'noopener noreferrer');
      el.setAttribute('target', '_blank');
    }
  }

  function clean(node) {
    var kids = Array.prototype.slice.call(node.childNodes);
    kids.forEach(function (n) {
      if (n.nodeType === 3) return;                    /* 文本原样保留 */
      if (n.nodeType !== 1) { n.remove(); return; }    /* 注释、处理指令丢弃 */
      var tag = n.nodeName.toLowerCase();
      if (DROP[tag]) { n.remove(); return; }
      if (!OK[tag]) {
        /* 未知标签拆壳：保留里面的文字，丢掉标签本身 */
        var frag = node.ownerDocument.createDocumentFragment();
        while (n.firstChild) frag.appendChild(n.firstChild);
        n.parentNode.replaceChild(frag, n);
        clean(frag);
        return;
      }
      scrubAttrs(n, tag);
      clean(n);
    });
  }

  window.sanitizeDocHtml = function (html) {
    var src = String(html == null ? '' : html);
    if (!src) return '';
    var doc;
    try { doc = new DOMParser().parseFromString(src, 'text/html'); }
    catch (e) { return ''; }
    if (!doc || !doc.body) return '';
    clean(doc.body);
    return doc.body.innerHTML;
  };
})();

/**
 * Browser-side probes. They are plain JavaScript source strings evaluated
 * with `page.evaluate(src)`, not TypeScript functions: tsx compiles functions
 * with helpers (`__name`) that do not exist in the page.
 *
 * Every probe only reads the page, except KEYBOARD_PREP and MARK_SCRIPT_TEXT,
 * which add `data-a11y-*` attributes so later probes can find elements.
 */

/** Shared helpers, prefixed to each probe. */
const HELPERS = String.raw`
  var visible = function (el) {
    var r = el.getBoundingClientRect();
    var cs = getComputedStyle(el);
    if (r.width <= 0 || r.height <= 0) return false;
    if (cs.visibility === 'hidden' || cs.display === 'none') return false;
    if (el.closest('[inert],[aria-hidden="true"]')) return false;
    return true;
  };
  var describe = function (el) {
    var tag = el.tagName.toLowerCase();
    var id = el.id ? '#' + el.id : '';
    var role = el.getAttribute('role') ? '[role=' + el.getAttribute('role') + ']' : '';
    var label = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('name') || '';
    var text = (el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    var href = tag === 'a' ? ' href=' + (el.getAttribute('href') || '').slice(0, 60) : '';
    return tag + id + role + (label ? ' "' + label.slice(0, 40) + '"' : '') + (text ? ' (' + text + ')' : '') + href;
  };
  var snap = function (el) {
    var cs = getComputedStyle(el);
    return {
      outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineColor: cs.outlineColor,
      boxShadow: cs.boxShadow, borderColor: cs.borderTopColor + ' ' + cs.borderBottomColor,
      backgroundColor: cs.backgroundColor, color: cs.color, textDecorationLine: cs.textDecorationLine
    };
  };
  var landmarkOf = function (el) {
    var lm = el.closest('main,nav,header,footer,aside,form,dialog,[role=main],[role=navigation],[role=banner],[role=contentinfo],[role=complementary],[role=dialog],[role=alertdialog],[role=search],[role=form]');
    if (!lm) return 'none';
    return (lm.getAttribute('role') || lm.tagName.toLowerCase()) + ':' + Array.prototype.indexOf.call(document.querySelectorAll(lm.tagName), lm);
  };
  var fixedOf = function (el) {
    for (var x = el; x && x !== document.body; x = x.parentElement) {
      var p = getComputedStyle(x).position;
      if (p === 'fixed' || p === 'sticky') return true;
    }
    return false;
  };
  var inScrollerX = function (el) {
    for (var x = el.parentElement; x && x !== document.body && x !== document.documentElement; x = x.parentElement) {
      var o = getComputedStyle(x).overflowX;
      if ((o === 'auto' || o === 'scroll') && x.scrollWidth > x.clientWidth + 1) return true;
    }
    return false;
  };
  var srOnly = function (el) {
    var r = el.getBoundingClientRect();
    var cs = getComputedStyle(el);
    return r.width <= 1 || r.height <= 1 || cs.clip === 'rect(0px, 0px, 0px, 0px)' || cs.clipPath === 'inset(50%)';
  };
  /* Position in the scrolled content of every ancestor scroller, so stops
     measured at different scroll offsets compare correctly. */
  var layoutPos = function (el) {
    var r = el.getBoundingClientRect();
    var x = r.left + window.scrollX, y = r.top + window.scrollY;
    for (var a = el.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      x += a.scrollLeft; y += a.scrollTop;
    }
    return { x: x, y: y, w: r.width, h: r.height };
  };
  var finish = function (el) {
    if (!el || !el.getAnimations) return;
    el.getAnimations().forEach(function (a) { try { a.finish(); } catch (e) {} });
  };
`;

/** Source of `(function (ARG) { helpers; body })(<arg as JSON>)`. */
export function script(body: string, arg: unknown = null): string {
  return `(function (ARG) { ${HELPERS} ${body} })(${JSON.stringify(arg)})`;
}

const FOCUSABLE =
  'a[href],area[href],button,input:not([type=hidden]),select,textarea,summary,iframe,[tabindex],[contenteditable=""],[contenteditable=true]';

/** Tags tabbable elements and records their unfocused style. */
export const KEYBOARD_PREP = String.raw`
  var out = [];
  var n = 0;
  var radios = {};
  /* Blur first so an autofocused field's unfocused style is recorded. */
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  window.__a11yBase = {};
  document.querySelectorAll('${FOCUSABLE}').forEach(function (el) {
    if (el.disabled) return;
    var ti = el.getAttribute('tabindex');
    if (ti !== null && Number(ti) < 0) return;
    if (!visible(el)) return;
    if (el.tagName === 'INPUT' && el.type === 'radio' && el.name) {
      var g = (el.form ? 'f' : 'd') + ':' + el.name;
      if (radios[g]) { el.setAttribute('data-a11y-k', radios[g]); return; }
      radios[g] = String(n);
    }
    var k = String(n++);
    el.setAttribute('data-a11y-k', k);
    window.__a11yBase[k] = { style: snap(el), parent: el.parentElement ? snap(el.parentElement) : null };
    out.push({ k: k, desc: describe(el) });
  });
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  return out;
`;

/** Reads the element that has focus after a Tab press. */
export const TAB_STEP = String.raw`
  var el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el || el === document.body || el === document.documentElement) return { body: true };
  finish(el); finish(el.parentElement);
  var k = el.getAttribute('data-a11y-k');
  var base = k !== null && window.__a11yBase ? window.__a11yBase[k] : undefined;
  /* Untagged element (tabindex=-1 item of a roving-tabindex widget): the tagged ancestor that delegated focus. */
  var owner = k === null && el.parentElement ? el.parentElement.closest('[data-a11y-k]') : null;
  return {
    k: k === null ? undefined : k,
    owner: owner ? owner.getAttribute('data-a11y-k') : undefined,
    desc: describe(el),
    rect: layoutPos(el),
    landmark: landmarkOf(el),
    fixed: fixedOf(el),
    inDialog: !!el.closest('[role=dialog],[role=alertdialog],dialog[open]'),
    style: snap(el),
    parentStyle: el.parentElement ? snap(el.parentElement) : null,
    base: base ? base.style : null,
    parentBase: base ? base.parent : null,
    href: el.tagName === 'A' ? el.getAttribute('href') : null,
    text: (el.innerText || '').trim().slice(0, 60)
  };
`;

/** Tabbable elements not reached; when the walk stopped early, only those before the last stop. */
export const KEYBOARD_UNREACHED = String.raw`
  var visited = {};
  ARG.visited.forEach(function (k) { visited[k] = true; });
  var last = ARG.last === null ? null : document.querySelector('[data-a11y-k="' + ARG.last + '"]');
  var out = [];
  var seen = {};
  document.querySelectorAll('[data-a11y-k]').forEach(function (el) {
    var k = el.getAttribute('data-a11y-k');
    if (visited[k] || seen[k]) return;
    seen[k] = true;
    if (!el.isConnected || !visible(el) || el.disabled) return;
    /* Focus delegated to a descendant (roving tabindex: Radix tablist, toolbars) counts as reached. */
    var delegated = Array.prototype.some.call(el.querySelectorAll('[data-a11y-k]'), function (d) {
      return visited[d.getAttribute('data-a11y-k')];
    });
    if (delegated) return;
    if (!ARG.completed) {
      if (!last) return;
      if (!(el.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
    }
    out.push(describe(el));
  });
  return out;
`;

/** Skip link target state after activating it. */
export const SKIP_TARGET = String.raw`
  var hash = ARG;
  var id = decodeURIComponent(hash.replace(/^#/, ''));
  var target = id ? document.getElementById(id) || document.querySelector('[name="' + id + '"]') : null;
  if (!target) return { exists: false, focusInside: false };
  var a = document.activeElement;
  return { exists: true, focusInside: !!a && (a === target || target.contains(a)), atTop: Math.abs(target.getBoundingClientRect().top) < 200 };
`;

/** First visible dialog trigger (Radix/ARIA `aria-haspopup="dialog"`). */
export const DIALOG_TRIGGER = String.raw`
  var el = Array.prototype.find.call(document.querySelectorAll('[aria-haspopup="dialog"]'), function (x) {
    return visible(x) && !x.disabled;
  });
  if (!el) return null;
  el.setAttribute('data-a11y-dialog-trigger', '1');
  return describe(el);
`;

export const DIALOG_STATE = String.raw`
  var dialogs = Array.prototype.filter.call(document.querySelectorAll('[role=dialog],[role=alertdialog],dialog[open]'), visible);
  var a = document.activeElement;
  var trigger = document.querySelector('[data-a11y-dialog-trigger]');
  return {
    open: dialogs.length > 0,
    focusInside: dialogs.some(function (d) { return a && (d === a || d.contains(a)); }),
    focusOnTrigger: !!trigger && a === trigger
  };
`;

/** Document overflow and control boxes at the current viewport (200 % zoom pass). */
export const REFLOW = String.raw`
  var de = document.documentElement;
  var vw = de.clientWidth;
  var clipped = [];
  var off = [];
  document.querySelectorAll('button,a[href],label,th,h1,h2,h3,[role=tab],[role=button],input[type=submit],input[type=button]').forEach(function (el) {
    if (!visible(el)) return;
    var cs = getComputedStyle(el);
    var r = el.getBoundingClientRect();
    var hidden = srOnly(el);
    if (!hidden && (el.innerText || '').trim()) {
      clipped.push({ desc: describe(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
        scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, overflowX: cs.overflowX, overflowY: cs.overflowY,
        hasTitle: !!el.getAttribute('title') });
    }
    if (!hidden && !fixedOf(el)) off.push({ desc: describe(el), rect: { x: r.left, y: r.top, w: r.width, h: r.height }, inScroller: inScrollerX(el) });
  });
  return { scrollWidth: Math.max(de.scrollWidth, document.body ? document.body.scrollWidth : 0), clientWidth: vw,
    viewportWidth: window.innerWidth, boxes: clipped, controls: off };
`;

/** Running animations (Web Animations API) and auto-playing media. */
export const MOTION = String.raw`
  var anims = document.getAnimations().map(function (a) {
    var t = a.effect && a.effect.getComputedTiming ? a.effect.getComputedTiming() : {};
    var target = a.effect && a.effect.target;
    return {
      desc: target && target.tagName ? describe(target) : '(pseudo or document)',
      name: a.animationName || a.transitionProperty || a.id || a.constructor.name,
      durationMs: typeof t.duration === 'number' ? t.duration : 0,
      iterations: t.iterations === Infinity ? null : (t.iterations || 1),
      playState: a.playState
    };
  });
  var media = [];
  document.querySelectorAll('video[autoplay],audio[autoplay],marquee,blink').forEach(function (el) {
    if (el.tagName === 'VIDEO' && el.muted && el.hasAttribute('controls')) return;
    media.push(describe(el));
  });
  document.querySelectorAll('[aria-roledescription="carousel"]').forEach(function (el) {
    if (!el.querySelector('button[aria-label*="ause" i],button[aria-label*="top" i]')) media.push(describe(el) + ' (carousel without a pause control)');
  });
  return { anims: anims, media: media };
`;

/** Marks up to 8 visible text-bearing elements whose own text has script characters. */
export const MARK_SCRIPT_TEXT = String.raw`
  var lo = ARG.lo, hi = ARG.hi;
  var has = function (s) { for (var i = 0; i < s.length; i++) { var c = s.charCodeAt(i); if (c >= lo && c <= hi) return true; } return false; };
  var marked = 0;
  var all = document.body ? document.body.querySelectorAll('h1,h2,h3,label,button,a,th,td,p,span,li,div') : [];
  for (var i = 0; i < all.length && marked < 8; i++) {
    var el = all[i];
    var own = '';
    el.childNodes.forEach(function (n) { if (n.nodeType === 3) own += n.textContent; });
    if (!own.trim() || !has(own) || !visible(el)) continue;
    el.setAttribute('data-a11y-script', String(marked++));
  }
  var html = document.documentElement;
  var nav = Array.prototype.find.call(document.querySelectorAll('nav,[role=navigation]'), visible);
  var navRect = nav ? nav.getBoundingClientRect() : null;
  return {
    marked: marked,
    text: (document.body ? document.body.innerText : '').slice(0, 20000),
    lang: html.getAttribute('lang') || '',
    dir: html.getAttribute('dir') || getComputedStyle(html).direction,
    viewportWidth: window.innerWidth,
    nav: navRect ? { x: navRect.left, w: navRect.width } : null
  };
`;

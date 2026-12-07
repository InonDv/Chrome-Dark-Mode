/*
 * Midnight — content script (isolated world), runs at document_start in every frame.
 *
 * Engine: GPU CSS filter on <html>  (invert + hue-rotate keeps hues, flips lightness)
 *   + re-inversion of media (img/video/canvas/…) so photos keep their real colours
 *   + smart image analysis (dark logos on transparent backgrounds stay inverted)
 *   + separate handling of the browser "top layer" (<dialog>, popover), which a
 *     filter on <html> does NOT reach, and of fullscreen (video shown untouched)
 *   + Shadow DOM support via CSS custom properties (see shadow-hook.js)
 *   + iframes: only the top document is filtered; frames only re-invert their media
 *   + detection of sites that are already dark (skips them, re-checks on theme change)
 */
(() => {
  'use strict';
  if (window.__midnightLoaded) return;
  window.__midnightLoaded = true;

  const doc = document;
  const isTop = window === window.top;
  const host = location.hostname || '';
  const STYLE_ID = 'midnight-style';
  const ATTR = 'data-nd';
  const REINVERT = 'invert(1) hue-rotate(180deg)';

  let settings = { ...ND_DEFAULTS };
  let settingsLoaded = false;
  let nativeDark = false;          // verdict of the detector
  let cachedDark = false;          // remembered from previous visits
  let frameRole = isTop ? 'top' : 'pending'; // frames: 'child' | 'independent' | 'off' | 'pending'
  let styleEl = null;
  let lastReported = null;
  let lastCSS = '';
  let detectedOnce = false;        // a full detection ran after DOMContentLoaded

  /* ------------------------------------------------------------------ */
  /*  Styles                                                             */
  /* ------------------------------------------------------------------ */
  function pageFilter() {
    const s = settings;
    let f = REINVERT;
    if (s.brightness !== 100) f += ` brightness(${s.brightness / 100})`;
    if (s.contrast !== 100) f += ` contrast(${s.contrast / 100})`;
    if (s.sepia) f += ` sepia(${s.sepia / 100})`;
    if (s.grayscale) f += ` grayscale(${s.grayscale / 100})`;
    return f;
  }

  function buildCSS() {
    const f = pageFilter();
    const media = 'img, video, canvas, embed, object, svg image, [data-nd-bg]';
    return `@media screen {
html[${ATTR}="on"] {
  filter: ${f} !important;
  --nd-reinvert: ${REINVERT};
  --nd-toplayer: ${f};
}
/* Root background must be opaque, otherwise the canvas isn't filtered and stays white.
   :where() = zero specificity, so any background the site sets still wins. */
:where(html[${ATTR}="on"]) { background-color: #fff; }
html[${ATTR}="child"] { --nd-reinvert: ${REINVERT}; }

/* Media keep their original colours */
html[${ATTR}] :is(${media}):not([data-nd-img="keep"]) { filter: var(--nd-reinvert) !important; }

/* Top layer (<dialog>.showModal(), popover) is NOT affected by the filter on <html> */
html[${ATTR}="on"] :is(:modal, :popover-open) { filter: ${f} !important; }

/* Fullscreen: show the element exactly as the site made it (videos!) */
html[${ATTR}] :fullscreen { filter: none !important; --nd-reinvert: none !important; }

/* Selection/caret stay readable */
html[${ATTR}="on"] ::selection { background-color: #b3d4fc; color: #000; }
}`;
  }

  function ensureStyle() {
    const root = doc.documentElement;
    if (!root) return;
    if (!styleEl) {
      styleEl = doc.createElement('style');
      styleEl.id = STYLE_ID;
      styleEl.setAttribute('data-midnight', '');
    }
    const css = buildCSS();
    if (css !== lastCSS) { styleEl.textContent = css; lastCSS = css; }
    if (!styleEl.isConnected) {
      // Placed before <head> content so the site's own rules come later in the cascade.
      (doc.head || root).prepend(styleEl);
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Mode                                                               */
  /* ------------------------------------------------------------------ */
  function rule() { return ndSiteRule(settings, host); }

  function computeMode() {
    if (!settings.enabled || rule() === 'off') return null;
    let role = frameRole;
    if (role === 'off') return null;
    if (role === 'pending') return null;
    if (role === 'child') return 'child';
    // top or independent frame
    if (rule() === 'on' || !settings.autoDetect) return 'on';
    const dark = nativeDark || (cachedDark && !detectedOnce);
    return dark ? null : 'on';
  }

  function apply() {
    const root = doc.documentElement;
    if (!root) return;
    ensureStyle();
    const mode = computeMode();
    if (mode) {
      if (root.getAttribute(ATTR) !== mode) root.setAttribute(ATTR, mode);
    } else if (root.hasAttribute(ATTR)) {
      root.removeAttribute(ATTR);
    }
    if (isTop || frameRole === 'independent') {
      const active = mode === 'on';
      if (isTop && active !== lastReported) {
        lastReported = active;
        send({ type: 'nd:reportTop', active });
      }
    }
    if (mode) scheduleFullScan();
  }

  function send(msg) {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch (e) {
      // Extension was reloaded/removed: become inert.
      teardown();
      return Promise.resolve(null);
    }
  }

  function teardown() {
    try {
      doc.documentElement && doc.documentElement.removeAttribute(ATTR);
      styleEl && styleEl.remove();
    } catch (e) { /* ignore */ }
  }

  /* ------------------------------------------------------------------ */
  /*  Native dark-theme detection                                        */
  /* ------------------------------------------------------------------ */
  const colorCtx = (() => {
    try { return new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true }); } catch (e) { return null; }
  })();
  const colorCache = new Map();

  /* Parses ANY CSS colour (rgb, oklch, lab, color(), color-mix…) via canvas. */
  function parseColor(str) {
    if (!str || str === 'transparent' || str === 'rgba(0, 0, 0, 0)') return { r: 0, g: 0, b: 0, a: 0 };
    if (colorCache.has(str)) return colorCache.get(str);
    let out = null;
    const m = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(str);
    if (m) out = { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
    else if (colorCtx) {
      colorCtx.clearRect(0, 0, 1, 1);
      colorCtx.fillStyle = '#000';
      colorCtx.fillStyle = str;
      colorCtx.fillRect(0, 0, 1, 1);
      const d = colorCtx.getImageData(0, 0, 1, 1).data;
      out = { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
    } else out = { r: 255, g: 255, b: 255, a: 0 };
    if (colorCache.size > 500) colorCache.clear();
    colorCache.set(str, out);
    return out;
  }
  const lum = c => ndLuminance(c.r, c.g, c.b);
  const DARK = 0.2; // relative luminance threshold (~#7a7a7a)

  function canvasColor() {
    const root = doc.documentElement, body = doc.body;
    const rootCS = getComputedStyle(root);
    let c = parseColor(rootCS.backgroundColor);
    if (c.a >= 0.5) return c;
    if (body) {
      c = parseColor(getComputedStyle(body).backgroundColor);
      if (c.a >= 0.5) return c;
    }
    // Nothing set: browser canvas, which follows the used color-scheme.
    const scheme = rootCS.colorScheme || '';
    const prefersDark = matchMedia('(prefers-color-scheme: dark)').matches;
    const dark = /\bdark\b/.test(scheme) && (!/\blight\b/.test(scheme) || prefersDark);
    return dark ? { r: 18, g: 18, b: 18, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
  }

  function effectiveBg(el, canvas) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement || (n.getRootNode && n.getRootNode().host)) {
      if (n === doc.documentElement || n === doc.body) break;
      const c = parseColor(getComputedStyle(n).backgroundColor);
      if (c.a >= 0.5) return c;
    }
    return canvas;
  }

  function measureDark(full) {
    const sheet = styleEl && styleEl.sheet;
    if (sheet) sheet.disabled = true; // measure the site's own colours, not ours
    try {
      const canvas = canvasColor();
      if (lum(canvas) < DARK) return true;
      if (!full || !doc.body) return false;
      const w = innerWidth, h = innerHeight;
      if (!w || !h) return false;
      // Grid sample. Top row (headers/heroes) weighs less.
      let darkW = 0, totalW = 0;
      const rows = [[0.15, 0.5], [0.5, 1], [0.85, 1]];
      for (const [fy, weight] of rows) {
        for (const fx of [0.2, 0.5, 0.8]) {
          let el = doc.elementFromPoint(w * fx, h * fy);
          if (!el) continue;
          if (/^(IMG|VIDEO|CANVAS|PICTURE|SVG|IFRAME)$/i.test(el.tagName)) el = el.parentElement || el;
          const c = effectiveBg(el, canvas);
          totalW += weight;
          if (lum(c) < DARK) darkW += weight;
        }
      }
      if (!totalW) return false;
      // Light canvas + dark app shell (typical SPA with #root background)
      return darkW / totalW >= 0.75;
    } catch (e) {
      return false;
    } finally {
      if (sheet) sheet.disabled = false;
    }
  }

  function detect(full) {
    if (!(isTop || frameRole === 'independent')) return;
    if (!doc.documentElement) return;
    nativeDark = measureDark(full);
    if (full && doc.readyState !== 'loading') detectedOnce = true;
    // Remember the verdict only once the page has fully loaded (avoids flapping during hydration).
    if (isTop && settingsLoaded && rule() === 'auto' && doc.readyState === 'complete' && nativeDark !== cachedDark) {
      cachedDark = nativeDark;
      send({ type: 'nd:darkVerdict', host, dark: nativeDark });
    }
    apply();
  }

  let detectTimer = 0;
  function scheduleDetect(delay = 120) {
    clearTimeout(detectTimer);
    detectTimer = setTimeout(() => requestAnimationFrame(() => detect(true)), delay);
  }

  /* ------------------------------------------------------------------ */
  /*  Media scanning: images & background images                         */
  /* ------------------------------------------------------------------ */
  const imgVerdicts = new Map();   // src -> 'keep' | 'reinvert' | null
  const pendingSrc = new Map();    // src -> [img]
  let bgInFlight = 0;
  const bgQueue = [];

  function markImg(img, verdict) {
    if (verdict === 'keep') img.setAttribute('data-nd-img', 'keep');
    else if (img.hasAttribute('data-nd-img')) img.removeAttribute('data-nd-img');
  }

  function analyzeLocal(img) {
    const c = doc.createElement('canvas');
    c.width = c.height = 24;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, 24, 24);
    return ndImageVerdict(ctx.getImageData(0, 0, 24, 24).data); // throws if tainted
  }

  function pumpBg() {
    while (bgInFlight < 4 && bgQueue.length) {
      const src = bgQueue.shift();
      bgInFlight++;
      send({ type: 'nd:analyzeImage', url: src }).then(res => {
        bgInFlight--;
        finish(src, res && res.verdict);
        pumpBg();
      });
    }
  }

  function finish(src, verdict) {
    imgVerdicts.set(src, verdict || 'reinvert');
    const list = pendingSrc.get(src) || [];
    pendingSrc.delete(src);
    for (const img of list) if (img.isConnected) markImg(img, verdict);
  }

  function processImg(img) {
    if (!settings.smartImages) { markImg(img, 'reinvert'); return; }
    const src = img.currentSrc || img.src;
    if (!src) return;
    if (imgVerdicts.has(src)) { markImg(img, imgVerdicts.get(src)); return; }
    if (pendingSrc.has(src)) { pendingSrc.get(src).push(img); return; }
    if (!img.complete) return; // the capture 'load' listener calls us again
    if (!img.naturalWidth && !/\.svg(\?|#|$)|^data:image\/svg/i.test(src)) return;
    pendingSrc.set(src, [img]);
    try {
      finish(src, analyzeLocal(img));
    } catch (e) {
      if (/^https?:/i.test(src)) { bgQueue.push(src); pumpBg(); }
      else finish(src, 'reinvert');
    }
  }

  function checkBgImage(el) {
    if (el.firstElementChild || el.hasAttribute('data-nd-bg')) return;
    if (/^(IMG|VIDEO|CANVAS|SVG|IFRAME|SCRIPT|STYLE|LINK|META|BR|INPUT|TEXTAREA|SELECT|OPTION)$/i.test(el.tagName)) return;
    const bi = getComputedStyle(el).backgroundImage;
    if (!bi || bi === 'none' || bi.indexOf('url(') === -1) return;
    if (el.textContent.trim()) return; // has text -> would invert the text too
    const r = el.getBoundingClientRect();
    if (r.width > 48 && r.height > 48) el.setAttribute('data-nd-bg', ''); // small sprites = icons, invert with text
  }

  const scanQueue = [];
  let scanScheduled = false;
  let fullScanDone = false;

  function scheduleFullScan() {
    if (fullScanDone || !doc.body) return;
    fullScanDone = true;
    enqueueScan(doc.body);
  }

  function enqueueScan(node) {
    scanQueue.push(node);
    kick();
  }

  function runScan(deadline) {
    scanScheduled = false;
    if (!doc.documentElement.hasAttribute(ATTR)) { scanQueue.length = 0; bgCheckSet.clear(); fullScanDone = false; return; }
    const start = performance.now();
    const budget = () => (deadline && deadline.timeRemaining ? deadline.timeRemaining() > 1 : performance.now() - start < 8);
    for (const el of bgCheckSet) {
      bgCheckSet.delete(el);
      if (el.isConnected) checkBgImage(el);
      if (!budget()) break;
    }
    while (scanQueue.length && budget()) {
      const item = scanQueue.shift();
      if (!item) continue;
      if (item.walker) { stepWalker(item.walker, budget) && scanQueue.unshift(item); continue; }
      if (!item.isConnected) continue;
      if (item.nodeType === 1) {
        if (item.tagName === 'IMG') processImg(item);
        checkBgImage(item);
        if (item.shadowRoot) visitShadow(item);
      }
      const w = { walker: doc.createTreeWalker(item, NodeFilter.SHOW_ELEMENT) };
      if (stepWalker(w.walker, budget)) scanQueue.unshift(w);
    }
    if (scanQueue.length || bgCheckSet.size) kick();
  }

  /* Returns true if the walker still has work left. */
  function stepWalker(walker, budget) {
    let el, n = 0;
    while ((el = walker.nextNode())) {
      if (el.tagName === 'IMG') processImg(el);
      else checkBgImage(el);
      if (el.shadowRoot) visitShadow(el);
      if ((++n & 63) === 0 && !budget()) return true;
    }
    return false;
  }

  function kick() {
    if (scanScheduled) return;
    scanScheduled = true;
    (window.requestIdleCallback || (cb => setTimeout(() => cb(null), 16)))(runScan, { timeout: 500 });
  }

  const bgCheckSet = new Set();

  function visitShadow(el) {
    const sr = el.shadowRoot;
    if (!sr) return;
    // Declarative / pre-existing shadow roots: ask the MAIN-world hook to adopt our sheet.
    el.dispatchEvent(new CustomEvent('midnight:adopt', { bubbles: false, composed: true }));
    if (!sr.__ndObserved) {
      sr.__ndObserved = true;
      mutationObserver.observe(sr, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset', 'style'] });
      scanQueue.push(sr);
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Observers                                                          */
  /* ------------------------------------------------------------------ */
  const THEME_ATTRS = /^(class|style|data-(theme|mode|color|color-mode|color-scheme|bs-theme|dark)|theme|dark)/i;

  const mutationObserver = new MutationObserver(records => {
    const root = doc.documentElement;
    let themeChanged = false;
    for (const r of records) {
      if (r.type === 'attributes') {
        if (r.attributeName === ATTR) {
          // Something (e.g. a framework re-rendering <html>) removed our attribute.
          const mode = computeMode();
          if ((root.getAttribute(ATTR) || null) !== mode) apply();
          continue;
        }
        if ((r.target === root || r.target === doc.body) && THEME_ATTRS.test(r.attributeName)) themeChanged = true;
        else if (r.attributeName === 'style' && r.target.nodeType === 1 && root.hasAttribute(ATTR)) { bgCheckSet.add(r.target); kick(); }
        else if ((r.attributeName === 'src' || r.attributeName === 'srcset') && r.target.tagName === 'IMG') processImg(r.target);
      } else if (r.type === 'childList') {
        if (styleEl && !styleEl.isConnected) ensureStyle();
        if (r.target === root) { themeChanged = true; }
        if (r.target === doc.head) themeChanged = true; // stylesheets swapped (theme switchers)
        if (root.hasAttribute(ATTR)) {
          for (const n of r.addedNodes) if (n.nodeType === 1) enqueueScan(n);
        }
      }
    }
    if (themeChanged) scheduleDetect();
  });

  function observeRoot() {
    const root = doc.documentElement;
    mutationObserver.observe(root, {
      attributes: true, childList: true, subtree: true,
      attributeFilter: ['class', 'style', 'src', 'srcset', ATTR, 'data-theme', 'data-mode', 'data-color-mode',
        'data-color-scheme', 'data-bs-theme', 'data-dark', 'theme', 'dark']
    });
  }

  // Image loads (capture phase; 'load' doesn't bubble)
  doc.addEventListener('load', e => {
    const t = e.target;
    if (t && t.tagName === 'IMG' && doc.documentElement.hasAttribute(ATTR)) processImg(t);
  }, true);

  // Theme preference changes at OS level
  try {
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => scheduleDetect(50));
  } catch (e) { /* ignore */ }

  // SPA navigations
  if (window.navigation && navigation.addEventListener) {
    navigation.addEventListener('navigatesuccess', () => { scheduleDetect(300); fullScanDone = false; scheduleFullScan(); });
  }
  window.addEventListener('popstate', () => scheduleDetect(300));
  window.addEventListener('pageshow', e => { if (e.persisted) scheduleDetect(50); }); // bfcache

  /* ------------------------------------------------------------------ */
  /*  Messages & settings                                                */
  /* ------------------------------------------------------------------ */
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return false;
    if (msg.type === 'nd:topState' && !isTop) {
      setFrameRoleFromTop({ active: msg.active });
      return false;
    }
    if (msg.type === 'nd:getStatus' && isTop) {
      sendResponse({
        host,
        active: doc.documentElement.getAttribute(ATTR) === 'on',
        nativeDark,
        rule: rule(),
        enabled: settings.enabled
      });
      return false;
    }
    if (msg.type === 'nd:recheck' && (isTop || frameRole === 'independent')) {
      detect(true);
      sendResponse(true);
    }
    return false;
  });

  function setFrameRoleFromTop(st) {
    let role;
    if (st.active === true) role = 'child';
    else if (st.topOff) role = 'off';
    else if (st.active === false) role = 'independent'; // top is natively dark: judge this frame on its own
    else role = 'pending';
    if (role === frameRole) return;
    frameRole = role;
    if (role === 'independent') { detectedOnce = false; detect(!!doc.body); }
    apply();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    let touched = false;
    for (const k of Object.keys(ND_DEFAULTS)) {
      if (changes[k]) { settings[k] = changes[k].newValue === undefined ? ND_DEFAULTS[k] : changes[k].newValue; touched = true; }
    }
    if (!touched) return;
    if (changes.smartImages) {
      imgVerdicts.clear();
      doc.querySelectorAll('img[data-nd-img]').forEach(i => i.removeAttribute('data-nd-img'));
      fullScanDone = false;
    }
    apply();
  });

  /* ------------------------------------------------------------------ */
  /*  Boot                                                               */
  /* ------------------------------------------------------------------ */
  function boot() {
    if (doc.documentElement.namespaceURI !== 'http://www.w3.org/1999/xhtml') return; // SVG/XML documents
    ensureStyle();
    // Optimistic first frame: the script is only registered for enabled, non-excluded
    // sites, so "on" is right for most pages and avoids a white flash.
    if (isTop) doc.documentElement.setAttribute(ATTR, 'on');
    observeRoot();

    chrome.storage.local.get({ ...ND_DEFAULTS, [ND_DARK_CACHE_KEY]: {} }).then(s => {
      cachedDark = !!(s[ND_DARK_CACHE_KEY] || {})[host];
      delete s[ND_DARK_CACHE_KEY];
      settings = s;
      settingsLoaded = true;
      if (isTop || frameRole === 'independent') detect(false);
      apply();
    }).catch(teardown);

    if (!isTop) {
      send({ type: 'nd:getTopState' }).then(st => {
        if (!st) return;
        setFrameRoleFromTop(st);
      });
    }

    // Detection checkpoints: first frame with a body, DOMContentLoaded, load, late hydration.
    const firstFrame = () => {
      if (doc.body) requestAnimationFrame(() => detect(true));
      else requestAnimationFrame(firstFrame);
    };
    firstFrame();
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', () => { detect(true); scheduleFullScan(); }, { once: true });
    else { scheduleDetect(0); }
    const onLoad = () => { scheduleDetect(0); setTimeout(() => detect(true), 1200); setTimeout(() => detect(true), 3500); };
    if (doc.readyState === 'complete') onLoad(); else window.addEventListener('load', onLoad, { once: true });
  }

  if (doc.documentElement) boot();
  else {
    const wait = new MutationObserver(() => {
      if (doc.documentElement) { wait.disconnect(); boot(); }
    });
    wait.observe(doc, { childList: true });
  }

  // document.open()/write() can replace <html>: re-attach.
  new MutationObserver(() => {
    if (doc.documentElement && styleEl && !styleEl.isConnected) {
      ensureStyle();
      observeRoot();
      apply();
    }
  }).observe(doc, { childList: true });
})();

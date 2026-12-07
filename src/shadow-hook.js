/*
 * Midnight — runs in the page's MAIN world at document_start.
 * Our document-level stylesheet can't reach inside Shadow DOM, so every shadow
 * root (open or closed) gets a tiny constructed stylesheet. It is driven only
 * by CSS custom properties set on <html>, which inherit across shadow
 * boundaries — when the extension is off the variables are unset and the
 * sheet does nothing.
 */
(() => {
  if (window.__midnightShadowHook) return;
  try { Object.defineProperty(window, '__midnightShadowHook', { value: true }); } catch (e) { return; }

  let sheet;
  try {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(
      ':is(img, video, canvas, embed, object, svg image, [data-nd-bg]):not([data-nd-img="keep"])' +
      '{ filter: var(--nd-reinvert, none) !important; }' +
      ':is(:modal, :popover-open) { filter: var(--nd-toplayer, none) !important; }' +
      ':fullscreen { --nd-reinvert: none !important; filter: none !important; }'
    );
  } catch (e) { return; }

  const adopt = root => {
    try {
      if (!root.adoptedStyleSheets.includes(sheet)) {
        root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
      }
    } catch (e) { /* ignore */ }
  };

  const original = Element.prototype.attachShadow;
  if (typeof original !== 'function') return;
  const patched = {
    attachShadow(init) {
      const root = original.call(this, init);
      // Frameworks (Lit, Stencil…) assign adoptedStyleSheets synchronously right
      // after attachShadow; appending in a microtask keeps ours in the list.
      queueMicrotask(() => adopt(root));
      return root;
    }
  }.attachShadow;
  Object.defineProperty(patched, 'toString', { value: () => original.toString() });
  Element.prototype.attachShadow = patched;

  // Declarative shadow DOM / roots that existed before us are handled by the
  // isolated content script (which sees open roots) via this event.
  document.addEventListener('midnight:adopt', e => {
    const host = e.composedPath()[0];
    if (host && host.shadowRoot) adopt(host.shadowRoot);
  }, true);
})();

/* Midnight — popup */
(async () => {
  const $ = id => document.getElementById(id);
  const SLIDERS = ['brightness', 'contrast', 'sepia', 'grayscale'];
  const CHECKS = ['autoDetect', 'smartImages'];

  let settings = await chrome.storage.local.get(ND_DEFAULTS);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const host = tab && tab.url ? ndHostOf(tab.url) : '';
  const restricted = !tab || !tab.url || !/^(https?|file):/.test(tab.url) ||
    /^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/.test(tab.url);

  /* ---------- render ---------- */
  function renderControls() {
    $('enabled').checked = settings.enabled;
    document.body.classList.toggle('disabled', !settings.enabled);
    for (const k of SLIDERS) {
      $(k).value = settings[k];
      document.querySelector(`output[data-for="${k}"]`).textContent = settings[k] + '%';
    }
    for (const k of CHECKS) $(k).checked = settings[k];
    const mode = ndSiteRule(settings, host);
    for (const b of document.querySelectorAll('#siteMode button')) {
      b.setAttribute('aria-checked', String(b.dataset.mode === mode));
    }
    $('siteMode').setAttribute('aria-disabled', String(restricted || !host));
    $('modeHint').textContent = {
      auto: 'מחשיך את האתר, אלא אם הוא כבר כהה בעצמו.',
      on: 'מחשיך תמיד, גם אם האתר נראה כהה.',
      off: 'לא נוגע באתר הזה בכלל.'
    }[mode];
  }

  function setStatus(state, text) {
    $('status').dataset.state = state;
    $('statusText').textContent = text;
  }

  async function refreshStatus() {
    $('host').textContent = host || (tab && tab.url ? new URL(tab.url).protocol.replace(':', '') : '—');
    if (restricted) {
      setStatus('blocked', 'Chrome לא מאפשר לתוספים לפעול בדף הזה');
      return;
    }
    if (!settings.enabled) { setStatus('off', 'כבוי בכל האתרים'); return; }
    if (ndSiteRule(settings, host) === 'off') { setStatus('off', 'כבוי לאתר זה'); return; }
    let st = null;
    for (let i = 0; i < 6 && !st; i++) {
      try { st = await chrome.tabs.sendMessage(tab.id, { type: 'nd:getStatus' }, { frameId: 0 }); } catch (e) { st = null; }
      if (!st) await new Promise(r => setTimeout(r, 120));
    }
    if (!st) { setStatus('blocked', 'הדף עדיין לא נטען — נסה לרענן'); return; }
    if (st.active) setStatus('active', 'פעיל — הדף הוחשך');
    else if (st.nativeDark) setStatus('native', 'האתר כבר כהה — לא נדרשת התערבות');
    else setStatus('off', 'לא פעיל בדף זה');
  }

  /* ---------- write ---------- */
  let pending = {}, timer = 0;
  function save(patch, immediate) {
    Object.assign(settings, patch);
    Object.assign(pending, patch);
    clearTimeout(timer);
    const flush = async () => {
      const p = pending; pending = {};
      await chrome.storage.local.set(p);
      setTimeout(refreshStatus, 250);
    };
    if (immediate) flush(); else timer = setTimeout(flush, 40);
  }

  $('enabled').addEventListener('change', e => { save({ enabled: e.target.checked }, true); renderControls(); });
  for (const k of SLIDERS) {
    $(k).addEventListener('input', e => {
      const v = Number(e.target.value);
      document.querySelector(`output[data-for="${k}"]`).textContent = v + '%';
      save({ [k]: v });
    });
  }
  for (const k of CHECKS) $(k).addEventListener('change', e => save({ [k]: e.target.checked }, true));

  $('siteMode').addEventListener('click', async e => {
    const b = e.target.closest('button[data-mode]');
    if (!b || !host) return;
    const sites = { ...(settings.sites || {}) };
    if (b.dataset.mode === 'auto') delete sites[host]; else sites[host] = b.dataset.mode;
    const patch = { sites };
    if (b.dataset.mode !== 'off' && !settings.enabled) patch.enabled = true;
    save(patch, true);
    renderControls();
    if (b.dataset.mode !== 'off') {
      await chrome.runtime.sendMessage({ type: 'nd:inject', tabId: tab.id }).catch(() => {});
    }
  });

  $('reset').addEventListener('click', () => {
    save({ brightness: ND_DEFAULTS.brightness, contrast: ND_DEFAULTS.contrast, sepia: ND_DEFAULTS.sepia, grayscale: ND_DEFAULTS.grayscale }, true);
    renderControls();
  });

  renderControls();
  refreshStatus();
})();

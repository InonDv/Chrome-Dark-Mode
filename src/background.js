/* Midnight — service worker */
importScripts('shared.js');

const SCRIPT_ID_ISOLATED = 'midnight-content';
const SCRIPT_ID_MAIN = 'midnight-shadow-hook';

async function getSettings() {
  return chrome.storage.local.get(ND_DEFAULTS);
}

/* ---------- Dynamic content-script registration ----------
 * Sites set to "off" are excluded at registration level, so they never get
 * a flash of inverted content and nothing is injected into them at all.      */
let syncChain = Promise.resolve();
function syncRegistration() {
  syncChain = syncChain.then(doSync, doSync);
  return syncChain;
}
async function doSync() {
  const s = await getSettings();
  const existing = await chrome.scripting.getRegisteredContentScripts();
  const ids = existing.map(e => e.id).filter(id => id === SCRIPT_ID_ISOLATED || id === SCRIPT_ID_MAIN);
  if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
  if (!s.enabled) return;

  const excludeMatches = Object.entries(s.sites || {})
    .filter(([host, mode]) => mode === 'off' && ndPatternSafeHost(host))
    .map(([host]) => `*://${host}/*`);

  const common = {
    matches: ['<all_urls>'],
    allFrames: true,
    matchOriginAsFallback: true,  // about:blank / srcdoc / blob: frames
    runAt: 'document_start',
    persistAcrossSessions: true
  };
  if (excludeMatches.length) common.excludeMatches = excludeMatches;

  await chrome.scripting.registerContentScripts([
    { id: SCRIPT_ID_MAIN, js: ['src/shadow-hook.js'], world: 'MAIN', ...common },
    { id: SCRIPT_ID_ISOLATED, js: ['src/shared.js', 'src/content.js'], ...common }
  ]);
}

/* Inject into an already-open tab (e.g. user re-enabled a site without reloading). */
async function injectIntoTab(tabId) {
  const target = { tabId, allFrames: true };
  try {
    await chrome.scripting.executeScript({ target, files: ['src/shadow-hook.js'], world: 'MAIN', injectImmediately: true });
  } catch (e) { /* restricted page */ }
  try {
    await chrome.scripting.executeScript({ target, files: ['src/shared.js', 'src/content.js'], injectImmediately: true });
  } catch (e) { /* restricted page */ }
}

async function injectIntoAllTabs(filterHost) {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map(t => {
    if (!t.id || !t.url || !/^(https?|file):/.test(t.url)) return null;
    if (filterHost && ndHostOf(t.url) !== filterHost) return null;
    return injectIntoTab(t.id);
  }));
}

chrome.runtime.onInstalled.addListener(async () => {
  await syncRegistration();
  await injectIntoAllTabs();
});
chrome.runtime.onStartup.addListener(() => { syncRegistration(); });

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  if (!changes.enabled && !changes.sites) return;
  await syncRegistration();
  const s = await getSettings();
  if (!s.enabled) return;
  if (changes.enabled && changes.enabled.newValue === true) { injectIntoAllTabs(); return; }
  if (changes.sites) {
    const oldS = changes.sites.oldValue || {}, newS = changes.sites.newValue || {};
    for (const host of new Set([...Object.keys(oldS), ...Object.keys(newS)])) {
      if (oldS[host] === 'off' && newS[host] !== 'off') injectIntoAllTabs(host);
    }
  }
});

/* ---------- Per-tab state of the top frame (for iframes) ---------- */
const tabKey = id => `tab:${id}`;

async function setTopState(tabId, active) {
  await chrome.storage.session.set({ [tabKey(tabId)]: active });
  chrome.tabs.sendMessage(tabId, { type: 'nd:topState', active }).catch(() => {});
}

async function getTopState(tab) {
  const key = tabKey(tab.id);
  const got = await chrome.storage.session.get(key);
  if (key in got) return { active: got[key] };
  // Top frame has no script: either global off, the top site is "off", or a restricted page.
  const s = await getSettings();
  const topHost = ndHostOf(tab.url || '');
  if (!s.enabled || ndSiteRule(s, topHost) === 'off') return { active: false, topOff: true };
  return { active: null };
}

chrome.tabs.onRemoved.addListener(id => chrome.storage.session.remove(tabKey(id)));

/* ---------- Image analysis (bypasses CORS thanks to host permissions) ---------- */
const imgCache = new Map();
async function analyzeImage(url) {
  if (imgCache.has(url)) return imgCache.get(url);
  let verdict = null;
  try {
    const res = await fetch(url, { credentials: 'include', cache: 'force-cache' });
    if (res.ok) {
      const blob = await res.blob();
      if (!/svg/.test(blob.type)) {       // createImageBitmap can't decode SVG in a worker
        const bmp = await createImageBitmap(blob, { resizeWidth: 24, resizeHeight: 24, resizeQuality: 'low' });
        const c = new OffscreenCanvas(24, 24);
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bmp, 0, 0);
        verdict = ndImageVerdict(ctx.getImageData(0, 0, 24, 24).data);
        bmp.close();
      }
    }
  } catch (e) { verdict = null; }
  if (imgCache.size > 2000) imgCache.clear();
  imgCache.set(url, verdict);
  return verdict;
}

/* ---------- "Natively dark" verdict cache ---------- */
async function rememberDark(host, dark) {
  if (!host) return;
  const got = await chrome.storage.local.get(ND_DARK_CACHE_KEY);
  const map = got[ND_DARK_CACHE_KEY] || {};
  if (dark) map[host] = Date.now(); else delete map[host];
  const entries = Object.entries(map);
  if (entries.length > 500) {
    entries.sort((a, b) => b[1] - a[1]);
    await chrome.storage.local.set({ [ND_DARK_CACHE_KEY]: Object.fromEntries(entries.slice(0, 400)) });
  } else {
    await chrome.storage.local.set({ [ND_DARK_CACHE_KEY]: map });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tab = sender.tab;
  switch (msg && msg.type) {
    case 'nd:reportTop':
      if (tab && sender.frameId === 0) setTopState(tab.id, msg.active);
      return false;
    case 'nd:getTopState':
      if (!tab) { sendResponse({ active: null }); return false; }
      getTopState(tab).then(sendResponse);
      return true;
    case 'nd:analyzeImage':
      analyzeImage(msg.url).then(v => sendResponse({ verdict: v }));
      return true;
    case 'nd:darkVerdict':
      rememberDark(msg.host, msg.dark);
      return false;
    case 'nd:inject':
      injectIntoTab(msg.tabId).then(() => sendResponse(true));
      return true;
  }
  return false;
});

/* ---------- Keyboard shortcut ---------- */
chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'toggle-site' || !tab || !tab.url) return;
  const host = ndHostOf(tab.url);
  if (!host) return;
  const s = await getSettings();
  let active = false;
  try {
    const st = await chrome.tabs.sendMessage(tab.id, { type: 'nd:getStatus' }, { frameId: 0 });
    active = !!(st && st.active);
  } catch (e) { active = false; }
  const sites = { ...(s.sites || {}) };
  sites[host] = active ? 'off' : 'on';
  const patch = { sites };
  if (!s.enabled && !active) patch.enabled = true;
  await chrome.storage.local.set(patch);
});

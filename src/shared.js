/* Shared between background (importScripts), content script and popup. */
/* eslint-disable no-unused-vars */
var ND_DEFAULTS = {
  enabled: true,        // global switch
  autoDetect: true,     // skip sites that are already dark
  smartImages: true,    // analyse images (dark logos on transparent bg are not re-inverted)
  brightness: 100,      // %  (applied after inversion)
  contrast: 90,         // %  (90 = soft dark-grey instead of pure black)
  sepia: 0,             // %
  grayscale: 0,         // %
  sites: {}             // hostname -> 'on' | 'off'   (missing = auto)
};

var ND_DARK_CACHE_KEY = 'darkHosts'; // hostname -> timestamp of "natively dark" verdict

function ndHostOf(url) {
  try { return new URL(url).hostname || ''; } catch (e) { return ''; }
}

function ndSiteRule(settings, host) {
  var sites = (settings && settings.sites) || {};
  return (host && sites[host]) || 'auto';
}

/* Host that can be used in a match pattern (no IPv6 brackets, no odd chars). */
function ndPatternSafeHost(host) {
  return /^[a-z0-9.-]+$/i.test(host) && host.length < 254;
}

/* Relative luminance (WCAG) of 0-255 sRGB. */
function ndLuminance(r, g, b) {
  function ch(v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}

/*
 * Decide how an image should be treated under an inverted page.
 * data: RGBA Uint8ClampedArray of a small thumbnail.
 * 'keep'     -> do NOT re-invert (dark glyph/logo on transparent bg -> becomes light, readable)
 * 'reinvert' -> restore original colours (photos, opaque images)
 */
function ndImageVerdict(data) {
  var total = data.length / 4, transparent = 0, opaque = 0, lumSum = 0;
  for (var i = 0; i < data.length; i += 4) {
    var a = data[i + 3];
    if (a < 128) { transparent++; continue; }
    opaque++;
    lumSum += ndLuminance(data[i], data[i + 1], data[i + 2]);
  }
  if (!total || !opaque) return 'reinvert';
  var tRatio = transparent / total, avgLum = lumSum / opaque;
  if (tRatio > 0.15 && avgLum < 0.25) return 'keep';
  return 'reinvert';
}

// Bandwidth Guardian — shared defaults
// Loaded as a classic script by the service worker (importScripts), the isolated
// content script, and the extension pages. Keep this file free of imports and
// exports so all of those contexts can share one frozen definition.

var DEFAULTS = Object.freeze({
  enabled:         true,
  saveData:        true,
  proxyBase:       "",
  quality:         60,    // default compression quality (1–100)
  grayscale:       true,  // grayscale ON by default (bw=1)
  maxWidth:        768,   // 0 = no limit; MV3-specific addition
  excludeDomains:  "",
});

// Cache the frozen settings shape once: this comparison runs on every settings
// publication, and DEFAULTS cannot gain or lose keys at runtime.
var DEFAULT_KEYS = Object.freeze(Object.keys(DEFAULTS));

// True when two settings objects agree on every key in DEFAULTS. Used by the
// worker and the isolated content script to skip redundant re-applies.
function sameOpts(a, b) {
  return !!a && !!b && DEFAULT_KEYS.every(k => a[k] === b[k]);
}

// ── Shared URL and host patterns ──────────────────────────────────────────────
// Loaded by the service worker (importScripts), the isolated content script and
// the extension pages. prehook.js runs in the page's MAIN world, where these
// names would be visible to the page, so it keeps its own copies; the simulation
// suite checks those copies against this file.

// Favicons, .ico and .svg are never proxied. A favicon is a URL whose LAST path
// segment starts with "favicon", so a photo inside a "favicons-…/" folder is still
// compressed. A DNR regexFilter in the worker and a case-insensitive RegExp in the
// DOM layers.
var SKIP_PATTERN = "\\/favicon[^\\/?#]*(?:[?#]|$)|\\.(?:ico|svg)(?:[?#]|$)";

// URLs that contain one of these parameters cannot be carried by the raw-URL
// redirect (bandwidth-hero-proxy2 reads the original URL up to the first match),
// so the DOM layer proxies them with an encoded URL instead.
var CONFLICT_PATTERN = "&(?:quality|l|bw|jpeg|max_width)=";

// Hosts a public proxy cannot (and must not) reach: bandwidth-hero-proxy2 rejects
// them with 403, so redirecting them would only add a failed round trip and leak
// intranet URLs. localhost, *.localhost, *.local, single-label names (http://nas/),
// IPv4 loopback/RFC 1918/link-local, IPv6 loopback/ULA/link-local literals.
var PRIVATE_HOST_PATTERNS = [
  // Split in three: one combined regex exceeds the 2KB RE2 memory limit.
  "^https?://(?:localhost|[^/?#:]*\\.localhost|[^/?#:]*\\.local|[^/?#:.\\[]+)(?::[0-9]+)?(?:[/?#]|$)",
  "^https?://(?:127|10|192\\.168|172\\.(?:1[6-9]|2[0-9]|3[01])|169\\.254)\\.[0-9.]+(?::[0-9]+)?(?:[/?#]|$)",
  "^https?://\\[(?:::1|f[cd][0-9a-f]*:[0-9a-f:]*|fe[89ab][0-9a-f]:[0-9a-f:%.a-z]*|::ffff:(?:7f[0-9a-f]{2}|a[0-9a-f]{2}|c0a8|ac1[0-9a-f]|a9fe):[0-9a-f]{1,4})\\](?::[0-9]+)?(?:[/?#]|$)"
];

// A plain hostname (labels of letters, digits and inner hyphens). Every layer that
// reads excludeDomains uses this rule, so the network rules, the DOM layers and the
// popup agree on which entries are honored.
var EXCLUDE_HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

// Normalizes one exclusion token: lower case, no scheme, no path, no trailing dot.
// Validity is decided by EXCLUDE_HOST_RE, not here.
function normalizeDomainToken(token) {
  return String(token).toLowerCase().replace(/^https?:\/\//, "").split("/")[0].replace(/\.$/, "");
}

// The unique, valid plain hostnames in an excludeDomains value. The network rules
// (service-worker.js) and the isolated content script both use this, so they agree
// on which entries are honored. DNR rejects a whole rule update on one invalid
// domain, so only valid hosts are returned. prehook.js keeps a copy of the tokenizer.
function excludedHostsFrom(text) {
  const hosts = String(text || "").split(/[,\s]+/).map(normalizeDomainToken).filter(h => EXCLUDE_HOST_RE.test(h));
  return Array.from(new Set(hosts));
}

// Returns the validated proxy base (no fragment, no trailing "?"), or "" when the value
// cannot be used: not http(s), or it already carries a `url` parameter, which the
// extension appends itself. Used by the worker and the isolated content script.
// prehook.js keeps a copy, because it runs in the MAIN world and cannot load this file.
function usableProxyBase(proxyBase) {
  try {
    const u = new URL(String(proxyBase || "").trim());
    if (!/^https?:$/.test(u.protocol) || u.searchParams.has("url")) return "";
    u.hash = "";
    // A trailing empty "?" survives in href and would make the separator logic emit "?&…".
    const href = u.href;
    return href.endsWith("?") ? href.slice(0, -1) : href;
  } catch { return ""; }
}

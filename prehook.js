// Bandwidth Guardian — prehook (document_start, page MAIN world).
//
// The service worker's declarativeNetRequest redirect proxies every image
// request inside the network stack. This script is the DOM layer for the
// URLs that redirect deliberately exempts (CONFLICT_RE: URLs containing
// `&quality=`, `&l=`, `&bw=`, `&jpeg=` or `&max_width=`, which the proxy's
// raw-URL contract would truncate) and for the rare case where the redirect
// rule is not installed (settings.redirect === false). For every other URL it
// is a pass-through, so a request is never proxied by both layers.
//
// It also owns the one-shot fallback retry (kind:"retry" messages relayed by
// content.js) because only the MAIN world can reach closed shadow roots.
// Chrome-based browsers only.
(() => {
  "use strict";

  // KEEP IN SYNC WITH content.js: FAILED_ATTR / RESTORED_ATTR, event contract.
  const DEFAULT_SETTINGS_EVENT = "bh-settings-update";

  let opts = null;
  let ready = false;
  let active = false; // ready && enabled && proxyBase set && !pageExcluded (O1)
  let excludedDomains = new Set();
  let proxyConfig = null;
  let proxyOrigin = "";
  let redirectLive = true; // network redirect owns non-conflict URLs
  let suspended = false;   // circuit breaker open: proxy nothing
  let failedUrls = new Set(); // originals whose proxy request failed in this tab
  const proxyUrlCache = new Map();
  const PROXY_CACHE_LIMIT = 512;
  // Host used for the page-level exclusion check. A frame whose URL is about:blank
  // or srcdoc has an empty location.hostname, but Chrome applies
  // excludedInitiatorDomains with the inherited origin, so fall back to it.
  // KEEP IN SYNC between prehook.js and content.js.
  function pageHostname() {
    const direct = String(location.hostname || "").toLowerCase();
    if (direct) return direct;
    try { return new URL(window.origin).hostname.toLowerCase(); } catch { return ""; }
  }
  const pageHost = pageHostname();
  let pageExcluded = false;

  // Elements waiting for settings. The queue is temporary: settings normally
  // arrive quickly, and the watchdog releases it after five seconds.
  const pending = new Set();
  function queuePending(el) {
    if (el) pending.add(el);
  }

  const fallbackHandlers = new WeakSet();
  const fallbackMeta = new WeakMap();
  // Pending one-shot restores claimed at error time but deliberately deferred
  // until the service worker confirms the per-tab bypass rule (kind:"retry"),
  // or until the safety timeout fires. Only the world holding the timer entry
  // performs the restore, so a cross-world double restore is impossible.
  const fallbackTimers = new WeakMap(); // el -> timeout id

  // Restore the original URL once the per-tab bypass rule is known to exist.
  // Restoring at error time races the service worker: DNR would re-redirect
  // the retried original to the proxy, the second failure is deduped by
  // fallbackSeen, and the image stays broken forever.
  // KEEP IN SYNC WITH content.js: shared claim marker so exactly one world
  // claims a given failure; a different value means the page re-armed a new
  // URL (lazy promotion) and a re-claim is required.
  const PENDING_ORIGINAL_ATTR = "data-bh-pending-original";
  const FALLBACK_REARM_EVENT = "bh-image-rearmed";

  function restoreOriginal(el, meta) {
    // Validate ownership before clearing anything: a stale callback must not
    // discard metadata that now belongs to a newer source on the same element.
    const token = meta.originalSrc ? resolveHttp(meta.originalSrc) : meta.originalSrcset;
    if (fallbackMeta.get(el) !== meta || el.getAttribute(PENDING_ORIGINAL_ATTR) !== token) return;
    fallbackMeta.delete(el);
    const t = fallbackTimers.get(el);
    if (t !== undefined) { clearTimeout(t); fallbackTimers.delete(el); }
    // The page may have moved on while the restore was deferred (a lazy loader
    // promoting data-src after the placeholder errored). Restoring now would
    // clobber the new URL, so disarm unless the element still shows the exact
    // proxy URL that failed.
    let cur = "";
    try { cur = el.currentSrc || el.src || ""; } catch {}
    if (!meta.failedProxyUrl || cur !== meta.failedProxyUrl) {
      try { el.setAttribute(RESTORED_ATTR, ""); } catch {}
      return;
    }
    try { el.setAttribute(RESTORED_ATTR, ""); } catch {}
    // Keep this element on the direct path for the failed URL. A later setter
    // call clears the marker only when it supplies a different, non-failed URL.
    markFailed(el);
    // Restore the original srcset only while it still carries proxy candidates.
    // A srcset the page rewrote with direct URLs in the meantime must not be
    // replaced by stale originals. KEEP IN SYNC with restoreOriginal() in content.js.
    try {
      const proxyHost = currentProxyHost();
      if (meta.originalSrcset && proxyHost && (el.getAttribute("srcset") || "").includes(proxyHost)) {
        nativeSetSrcset(el, meta.originalSrcset);
      }
    } catch {}
    try { if (meta.originalSrc) nativeSetSrc(el, meta.originalSrc); } catch {}
  }

  // Lower-cased host (with port) of the configured proxy, or "" when none.
  // KEEP IN SYNC with proxyHost in content.js.
  function currentProxyHost() {
    try { return proxyOrigin ? new URL(proxyOrigin).host.toLowerCase() : ""; } catch { return ""; }
  }

  const FAILED_ATTR = "data-bh-failed";
  const RESTORED_ATTR = "data-bh-restored"; // cross-world one-shot restore dedupe (B5)
  const isFailed = el => !!el && el.nodeType === 1 && el.hasAttribute(FAILED_ATTR);
  const markFailed = el => { try { el.setAttribute(FAILED_ATTR, ""); } catch {} };

  const safeURL = (u, base = document.baseURI) => { try { return new URL(u, base); } catch { return null; } };
  const resolveHttp = u => {
    const r = safeURL(u);
    return r && /^https?:$/.test(r.protocol) ? r.href : null;
  };
  function isLocalFragmentReference(value) { return String(value || "").trim().startsWith("#"); }
  // Recording a failed original must also invalidate cached srcset rewrites:
  // a cached output would otherwise send the failed candidate back through the
  // proxy when the page re-assigns the same srcset string (the worker's dedupe
  // then leaves the image broken). KEEP IN SYNC with markUrlFailed in content.js.
  function markUrlFailed(url) {
    failedUrls.add(url);
    srcsetCache = new WeakMap();
  }
  const isHttp = u => /^https?:\/\//i.test(u);
  // Same tokenizer as service-worker.js / content.js / popup.js: split on commas
  // and ANY whitespace (a narrower class here let a pasted non-breaking space
  // glue two domains together, so this layer disagreed with the network rules).
  // Only plain hostnames take part in exclusion (see EXCLUDE_HOST_RE in
  // service-worker.js). Invalid entries are dropped here too, so this layer and
  // the network rules never disagree about a site.
  // KEEP IN SYNC with EXCLUDE_HOST_RE and normalizeDomainToken in defaults.js
  // (not loadable in the MAIN world).
  const EXCLUDE_HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
  const toDomainSet = text => new Set(
    String(text || "").split(/[,\s]+/)
      .map(s => s.toLowerCase().replace(/^https?:\/\//, "").split("/")[0].replace(/\.$/, ""))
      .filter(s => EXCLUDE_HOST_RE.test(s))
  );

  const SKIP_URL_RE = /\/favicon[^\/?#]*(?:[?#]|$)|\.(?:ico|svg)(?:[?#]|$)/i;
  // Keep these URL patterns in sync with PRIVATE_HOST_PATTERNS in defaults.js.
  // The DOM fallback must never send private/intranet URLs to a public proxy.
  const PRIVATE_HOST_PATTERNS = [
    "^https?://(?:localhost|[^/?#:]*\\.localhost|[^/?#:]*\\.local|[^/?#:.\\[]+)(?::[0-9]+)?(?:[/?#]|$)",
    "^https?://(?:127|10|192\\.168|172\\.(?:1[6-9]|2[0-9]|3[01])|169\\.254)\\.[0-9.]+(?::[0-9]+)?(?:[/?#]|$)",
    "^https?://\\[(?:::1|f[cd][0-9a-f]*:[0-9a-f:]*|fe[89ab][0-9a-f]:[0-9a-f:%.a-z]*|::ffff:(?:7f[0-9a-f]{2}|a[0-9a-f]{2}|c0a8|ac1[0-9a-f]|a9fe):[0-9a-f]{1,4})\\](?::[0-9]+)?(?:[/?#]|$)"
  ];
  const PRIVATE_HOST_RE = PRIVATE_HOST_PATTERNS.map(pattern => new RegExp(pattern, "i"));
  const isPrivateHttpUrl = absolute => PRIVATE_HOST_RE.some(pattern => pattern.test(absolute));
  // URLs the raw-URL redirect cannot carry (KEEP IN SYNC with CONFLICT_PATTERN
  // in defaults.js and PROXY_PARAMETER in bandwidth-hero-proxy2).
  const CONFLICT_RE = /&(?:quality|l|bw|jpeg|max_width)=/i;
  const CSS_URL_RE = /url\(\s*(?:(['"])(.*?)\1|([^)]*?))\s*\)/gi;
  const INLINE_STYLE_SELECTOR = "[style*='url(' i]";
  // Inert stand-in for a conflict url() while settings are unknown. The original
  // URL is encoded inside it, so restoring needs no per-element state.
  const HELD_URL_PREFIX = "data:,bh-held:";
  const HELD_URL_RE = /url\("data:,bh-held:([^"]*)"\)/g;
  // true when THIS layer (not the network redirect) must proxy the URL.
  const domHandles = absolute => !redirectLive || CONFLICT_RE.test(absolute);
  // Before settings arrive, only URLs that the DOM layer would have to proxy
  // are held; everything else is already covered by the network redirect.
  const mustHold = absolute => !!absolute && CONFLICT_RE.test(absolute);
  const srcsetNeedsHold = ss => parseSrcset(String(ss || "")).some(c => mustHold(resolveHttp(c.url)));

  // C2: proxy identity is ORIGIN-based, matching the service worker.
  const isConfiguredProxyUrl = u => {
    try { return !!proxyOrigin && new URL(u).origin === proxyOrigin; } catch { return false; }
  };

  // FAILED_ATTR is a one-shot guard for the URL that failed, not a permanent
  // ban on the DOM element. Sites routinely recycle <img> nodes in galleries,
  // virtual lists and lazy loaders. Re-arm a node when it receives a genuinely
  // new URL, while keeping URLs already known to fail on the direct path.
  function clearFailedForReplacement(el, values) {
    // The pending restore phase is also reusable: FAILED_ATTR is only added
    // after the bypass is confirmed, while RESTORED/PENDING are set earlier.
    if (!isFailed(el) && !el.hasAttribute(RESTORED_ATTR) && !el.hasAttribute(PENDING_ORIGINAL_ATTR)) return;
    const candidates = Array.isArray(values) ? values : [values];
    let hasReplacement = false;
    for (const value of candidates) {
      const u = safeURL(String(value || ""));
      if (!u || !/^https?:$/.test(u.protocol)) continue;
      u.hash = "";
      if (isConfiguredProxyUrl(u.href) || failedUrls.has(u.href)) continue;
      hasReplacement = true;
      break;
    }
    if (!hasReplacement) return;
    // Notify the isolated world too: its WeakMaps are not shared with MAIN.
    // The event only disarms stale fallback state; it never changes page data.
    try { el.dispatchEvent(new Event(FALLBACK_REARM_EVENT, { bubbles: true, composed: true })); } catch {}
    try {
      el.removeAttribute(FAILED_ATTR);
      el.removeAttribute(RESTORED_ATTR);
      el.removeAttribute(PENDING_ORIGINAL_ATTR);
    } catch {}
    fallbackMeta.delete(el);
    const timer = fallbackTimers.get(el);
    if (timer !== undefined) { clearTimeout(timer); fallbackTimers.delete(el); }
  }

  // A failed <picture><img> may keep its fallback markers when the page later
  // changes only a <source srcset>. Treat a fresh source candidate as a new
  // image URL too, otherwise retryFailed() would keep skipping the parent img.
  function clearPictureImageFailure(source, values) {
    if (!source || typeof source.closest !== "function") return;
    let image = null;
    try {
      const picture = source.closest("picture");
      image = picture && picture.querySelector("img");
    } catch {}
    if (image) clearFailedForReplacement(image, values);
  }

  let srcsetCache = new WeakMap();
  let destroyed = false;
  let preloadObserver = null;
  let linkAttrObserver = null;

  function armProxyFallback(el, originalSrc, originalSrcset) {
    // originalSrcset must be ORIGINAL srcset text, or "" to keep the one already
    // recorded. A src assignment passes "": the live srcset attribute may
    // already hold proxy URLs, and restoring those never reaches the direct path.
    if (!el || !(el instanceof HTMLImageElement) || isFailed(el)) return;
    // Merge: src and srcset are armed by separate calls; one must not erase the other.
    const prev = fallbackMeta.get(el) || {};
    fallbackMeta.set(el, {
      originalSrc: originalSrc || prev.originalSrc || "",
      originalSrcset: originalSrcset || prev.originalSrcset || ""
    });
    if (fallbackHandlers.has(el)) return;
    fallbackHandlers.add(el);
    el.addEventListener("error", () => {
      // B5: restore ONLY when the URL that failed is actually a proxy URL.
      const cur = el.currentSrc || el.src || "";
      if (!isConfiguredProxyUrl(cur)) return;
      const meta = fallbackMeta.get(el);
      if (!meta) return; // this world never armed the element
      // Record the exact responsive candidate that failed (not every srcset
      // candidate), including when the worker's retry notification is delayed.
      try {
        const original = new URL(cur).searchParams.get("url");
        if (original) { const u = new URL(original); u.hash = ""; markUrlFailed(u.href); }
      } catch {}
      // Claim token: the original this world's meta currently represents.
      // A lazy loader may promote a new URL after the first failure; the
      // setter patches then re-arm meta, and the token mismatch lets the new
      // failure be claimed. Both worlds must agree, so token = absolute src.
      const token = meta.originalSrc ? resolveHttp(meta.originalSrc) : meta.originalSrcset;
      if (el.hasAttribute(RESTORED_ATTR) && meta.failedProxyUrl &&
          el.getAttribute(PENDING_ORIGINAL_ATTR) !== token) {
        // This failure belongs to a URL my meta doesn't own: the setter
        // patches re-armed the other world. Disarm my stale state.
        fallbackMeta.delete(el);
        const staleT = fallbackTimers.get(el);
        if (staleT !== undefined) { clearTimeout(staleT); fallbackTimers.delete(el); }
        return;
      }
      if (el.hasAttribute(RESTORED_ATTR) && el.getAttribute(PENDING_ORIGINAL_ATTR) === token) return;
      // Claim synchronously (RESTORED_ATTR is shared across worlds) but defer
      // the restore itself until the bypass rule exists: the kind:"retry"
      // message normally triggers it; the timeout covers a lost message.
      // NOTE: no markFailed here — the element may legitimately be re-armed
      // with a new URL by a lazy loader before the restore runs.
      try { el.setAttribute(RESTORED_ATTR, ""); } catch {}
      try { el.setAttribute(PENDING_ORIGINAL_ATTR, token); } catch {}
      meta.failedProxyUrl = cur;
      const oldT = fallbackTimers.get(el);
      if (oldT !== undefined) clearTimeout(oldT);
      const timer = setTimeout(() => {
        // A cancelled callback can already be queued. It may act only while
        // this exact timer still owns the element's pending restore.
        if (destroyed || fallbackTimers.get(el) !== timer) return;
        fallbackTimers.delete(el);
        const m = fallbackMeta.get(el);
        if (m) restoreOriginal(el, m);
      }, 1500); // > the worker's 250 ms fallback flush + slow DNR commits
      fallbackTimers.set(el, timer);
    }, true);
    // B5: a successful load disarms the fallback (a later, unrelated failing
    // src must not trigger a restore).
    // Keep one load listener per element. Sites reuse image nodes after
    // successful loads; making this listener one-shot leaves the permanent
    // fallbackHandlers marker set and prevents cleanup for later sources.
    el.addEventListener("load", () => {
      fallbackMeta.delete(el);
      const t = fallbackTimers.get(el);
      if (t !== undefined) { clearTimeout(t); fallbackTimers.delete(el); }
    }, { capture: true });
  }

  function updateProxyConfig(next) {
    opts = next;
    let base = String(opts.proxyBase || "").trim();
    try {
      const parsed = new URL(base);
      // KEEP IN SYNC with usableProxyBase() in defaults.js: a trailing
      // empty "?" survives in href and would make the separator emit "?&…".
      if (!/^https?:$/.test(parsed.protocol) || parsed.searchParams.has("url")) base = "";
      else { parsed.hash = ""; base = parsed.href.endsWith("?") ? parsed.href.slice(0, -1) : parsed.href; }
    } catch { base = ""; }
    const quality = Math.max(1, Math.min(100, Number(opts.quality ?? 60) || 60));
    const maxWidth = Number(opts.maxWidth) || 0;
    proxyConfig = { base, sep: base.includes("?") ? "&" : "?", quality,
      maxWidth: maxWidth > 0 ? maxWidth : 0, grayscale: !!opts.grayscale };
    try { proxyOrigin = base ? new URL(base).origin : ""; } catch { proxyOrigin = ""; }
  }

  function applyOpts(next) {
    updateProxyConfig(next);
    srcsetCache = new WeakMap();
    excludedDomains = toDomainSet(opts.excludeDomains);
    proxyUrlCache.clear();
    pageExcluded = excludedHost(pageHost);
    redirectLive = next.redirect !== false;
    // Merge, never replace. This world records failures itself (armProxyFallback,
    // retryFailed), and the isolated world's snapshot can lack some of them. A
    // replacement would forget those failures, so a later setter could proxy the
    // same URL again. The set only grows for the lifetime of the document.
    if (Array.isArray(next.failed)) for (const url of next.failed) markUrlFailed(url);
    suspended = !!next.suspended;
    ready = true;
    active = !!opts.enabled && !!proxyConfig.base && !pageExcluded && !suspended;
  }

  function buildProxyUrl(orig) {
    if (!proxyConfig || !proxyConfig.base || !isHttp(orig)) return orig;
    const cached = proxyUrlCache.get(orig);
    if (cached !== undefined) {
      proxyUrlCache.delete(orig); // true LRU: refresh insertion order on hit
      proxyUrlCache.set(orig, cached);
      return cached;
    }
    const { base, sep, quality, maxWidth, grayscale } = proxyConfig;
    const parts = [
      "url=" + encodeURIComponent(orig),
      "jpeg=0", // every supported browser handles WebP
      "bw=" + (grayscale ? "1" : "0"),
      "quality=" + quality
    ];
    if (maxWidth) parts.push("max_width=" + encodeURIComponent(String(maxWidth)));
    const result = base + sep + parts.join("&");
    if (proxyUrlCache.size >= PROXY_CACHE_LIMIT) proxyUrlCache.delete(proxyUrlCache.keys().next().value);
    proxyUrlCache.set(orig, result);
    return result;
  }

  function excludedHost(host) {
    let h = String(host || "").toLowerCase().replace(/\.$/, "");
    while (h) {
      if (excludedDomains.has(h)) return true;
      const dot = h.indexOf(".");
      if (dot < 0) break;
      h = h.slice(dot + 1);
    }
    return false;
  }

  function stop() {
    if (destroyed) return;
    destroyed = true;
    try { preloadObserver && preloadObserver.disconnect(); } catch {}
    try { linkAttrObserver && linkAttrObserver.disconnect(); } catch {}
    try { settingsRetryMo && settingsRetryMo.disconnect(); } catch {}
    try { document.removeEventListener(settingsEvent, onSettings); } catch {}
    try { pending.clear(); } catch {}
    try { proxyUrlCache.clear(); } catch {}
    clearTimeout(settingsWatchdogTimer);
    srcsetCache = new WeakMap();
  }

  function flushPending() {
    if (destroyed) return;
    // Snapshot then clear so this function is safe if restoring an element
    // triggers another setter. Every queued element is processed, including
    // pages containing far more than 1,000 images.
    const toFlush = Array.from(pending);
    pending.clear();
    for (const el of toFlush) {
      processInlineStyle(el); // restores a held style, then proxies or leaves it direct
      try {
        if (el instanceof HTMLLinkElement) { processPreloadLink(el); continue; }
        if (el instanceof HTMLImageElement && loadingDesc && loadingDesc.set) {
          const pendingLoading = el.dataset.bhPendingLoading;
          if (pendingLoading !== undefined) {
            el.removeAttribute("data-bh-pending-loading");
            loadingDesc.set.call(el, !active
              ? pendingLoading
              : (pendingLoading === "eager" ? "eager" : "lazy"));
          }
        }
        const pendingSrc = el.dataset.bhPendingSrc;
        if (pendingSrc && el instanceof HTMLImageElement) {
          el.removeAttribute("data-bh-pending-src");
          const decided = decideSrc(pendingSrc);
          // B7: queued values get the same treatment as live-set ones,
          // including an armed fallback.
          if (decided !== null && decided !== pendingSrc) {
            armProxyFallback(el, resolveHttp(pendingSrc) || pendingSrc, "");
          }
          nativeSetSrc(el, decided ?? pendingSrc);
        }
        const pendingSrcset = el.dataset.bhPendingSrcset;
        if (pendingSrcset) {
          el.removeAttribute("data-bh-pending-srcset");
          if (!active) { // B7: honor `enabled`
            if (el instanceof HTMLImageElement) nativeSetSrcset(el, pendingSrcset);
            else if (sourceProto && el instanceof HTMLSourceElement) nativeSourceSetSrcset(el, pendingSrcset);
          } else {
            const rewritten = rewriteSrcset(pendingSrcset, el);
            if (el instanceof HTMLImageElement) {
              if (rewritten !== pendingSrcset) armProxyFallback(el, "", pendingSrcset);
              nativeSetSrcset(el, rewritten);
            } else if (sourceProto && el instanceof HTMLSourceElement) {
              nativeSourceSetSrcset(el, rewritten);
            }
          }
        }
      } catch {}
    }
    scanKnownShadowInlineStyles();
  }

  // ── Settings channel ────────────────────────────────────────────────────────
  // A per-load random event name keeps settings updates off
  // the well-known default name (which this script's own DEFAULT_SETTINGS_EVENT
  // fallback would accept anyway). The name is exposed through a DOM attribute
  // set at document_start and read by content.js at publish time — so it is an
  // obfuscation measure only: a page that reads the attribute can forge
  // updates. Falls back to the default name when documentElement is missing.
  function onSettings(event) {
    if (destroyed) return;
    try {
      const raw = event?.detail;
      const next = typeof raw === "string" ? JSON.parse(raw) : null;
      if (!next || typeof next !== "object") return;
      if (next.kind === "retry") { retryFailed(Array.isArray(next.items) ? next.items : []); return; }
      applyOpts({
        enabled: next.enabled !== false,
        proxyBase: typeof next.proxyBase === "string" ? next.proxyBase : "",
        quality: next.quality,
        grayscale: next.grayscale,
        maxWidth: next.maxWidth,
        excludeDomains: typeof next.excludeDomains === "string" ? next.excludeDomains : "",
        redirect: next.redirect !== false,
        suspended: !!next.suspended,
        failed: Array.isArray(next.failed) ? next.failed.filter(u => typeof u === "string") : []
      });
      flushPending();
    } catch {}
  }

  const RANDOM_SETTINGS_EVENT = "bh-settings-" + Math.random().toString(36).slice(2, 10);
  let settingsEvent = DEFAULT_SETTINGS_EVENT;
  let settingsRetryMo = null;
  try {
    if (document.documentElement) {
      document.documentElement.dataset.bhSettingsEvent = RANDOM_SETTINGS_EVENT;
      settingsEvent = RANDOM_SETTINGS_EVENT;
    }
  } catch {}
  document.addEventListener(settingsEvent, onSettings);
  if (settingsEvent === DEFAULT_SETTINGS_EVENT) {
    // documentElement not parsed yet at injection: switch to the random name
    // as soon as <html> appears (always before content.js's first publish,
    // which is behind an async storage read).
    settingsRetryMo = new MutationObserver(() => {
      try {
        if (document.documentElement) {
          document.documentElement.dataset.bhSettingsEvent = RANDOM_SETTINGS_EVENT;
          document.removeEventListener(DEFAULT_SETTINGS_EVENT, onSettings);
          document.addEventListener(RANDOM_SETTINGS_EVENT, onSettings);
          settingsEvent = RANDOM_SETTINGS_EVENT;
          settingsRetryMo.disconnect();
        }
      } catch {}
    });
    settingsRetryMo.observe(document, { childList: true });
  }

  // #7: watchdog — if settings never arrive, release queued elements with
  // proxying OFF (previously this applied the install defaults, which have
  // enabled:true). R4: no full `defaults` object is kept for this.
  const SETTINGS_WATCHDOG_MS = 5000;
  const settingsWatchdogTimer = setTimeout(() => {
    if (!destroyed && !ready) {
      // Only `enabled` and `proxyBase` matter while proxying is off; the rest of the
      // settings are never read, so no copy of the shared defaults is kept here.
      applyOpts({ enabled: false, proxyBase: "" });
      flushPending();
    }
  }, SETTINGS_WATCHDOG_MS);

  // ── Capture native property descriptors BEFORE patching ────────────────────
  const imgProto = HTMLImageElement.prototype;
  const srcDesc = Object.getOwnPropertyDescriptor(imgProto, "src");
  const srcsetDesc = Object.getOwnPropertyDescriptor(imgProto, "srcset");
  const setAttr = Element.prototype.setAttribute;
  const sourceProto = HTMLSourceElement?.prototype;
  const sourceSrcsetDesc = sourceProto ? Object.getOwnPropertyDescriptor(sourceProto, "srcset") : null;
  const loadingDesc = Object.getOwnPropertyDescriptor(imgProto, "loading");
  const linkProto = HTMLLinkElement.prototype;
  const linkHrefDesc = Object.getOwnPropertyDescriptor(linkProto, "href");

  function nativeSetSrc(el, v) { srcDesc.set.call(el, v); }
  function nativeSetSrcset(el, v) { srcsetDesc?.set?.call(el, v); }
  function nativeSourceSetSrcset(el, v) { sourceSrcsetDesc?.set?.call(el, v); }

  // Spec-style srcset parser (KEEP IN SYNC with content.js): commas inside a
  // URL (Cloudinary "w_400,h_300") belong to the URL, not the candidate list.
  function parseSrcset(ss) {
    const out = [];
    const n = ss.length;
    let i = 0;
    while (i < n) {
      while (i < n && /[\s,]/.test(ss[i])) i++;
      if (i >= n) break;
      const s = i;
      while (i < n && !/\s/.test(ss[i])) i++;
      let url = ss.slice(s, i);
      let desc = "";
      if (url.endsWith(",")) { url = url.replace(/,+$/, ""); }
      else { const d = i; while (i < n && ss[i] !== ",") i++; desc = ss.slice(d, i).trim(); }
      if (url) out.push({ url, desc });
    }
    return out;
  }

  function skipAbsolute(absolute) {
    if (isConfiguredProxyUrl(absolute) || SKIP_URL_RE.test(absolute)) return true;
    const u = safeURL(absolute);
    if (!u || isPrivateHttpUrl(absolute)) return true;
    // Failed URLs are recorded without a fragment; `u` is a local copy, so drop it here.
    if (failedUrls.size) { u.hash = ""; if (failedUrls.has(u.href)) return true; }
    return excludedHost(u.hostname);
  }

  function rewriteSrcset(ss, el) {
    if (!ss) return ss;
    if (el) {
      const cached = srcsetCache.get(el);
      if (cached && (cached.input === ss || cached.output === ss)) return cached.output;
    }
    const cands = parseSrcset(ss);
    let touched = false;
    const parts = cands.map(({ url, desc }) => {
      if (isLocalFragmentReference(url)) return url + (desc ? " " + desc : "");
      const absolute = resolveHttp(url);
      // Non-conflict candidates stay untouched: the network redirect proxies
      // them, and rewriting them here as well would proxy them twice.
      if (!absolute || !domHandles(absolute) || skipAbsolute(absolute)) return url + (desc ? " " + desc : "");
      touched = true;
      return buildProxyUrl(absolute) + (desc ? " " + desc : "");
    });
    const output = touched ? parts.join(", ") : ss;
    if (el) srcsetCache.set(el, { input: ss, output });
    return output;
  }

  function decideSrc(original) {
    if (!original || !String(original).trim()) return original; // clearing src
    if (isLocalFragmentReference(original)) return original;
    const absolute = resolveHttp(original);
    if (!absolute) return original;
    if (isConfiguredProxyUrl(absolute)) return original; // don't double-wrap
    if (!ready || !opts) return mustHold(absolute) ? null : original; // queue only DOM-layer URLs
    if (!active) return original;
    if (!domHandles(absolute)) return original; // the network redirect owns it
    if (skipAbsolute(absolute)) return original;
    return buildProxyUrl(absolute);
  }

  // ── <link rel="preload" as="image"> ─────────────────────────────────────────
  const isImagePreloadLink = el =>
    el instanceof HTMLLinkElement &&
    /(?:^|\s)preload(?:\s|$)/i.test(el.rel || "") &&
    (String(el.getAttribute("as") || "").toLowerCase() === "image" ||
     /^image\//i.test(el.getAttribute("type") || ""));

  function processPreloadLink(el) {
    try {
      if (destroyed) return;
      if (!isImagePreloadLink(el)) return;

      const stashedHref = el.dataset.bhPreloadHref;
      const stashedSrcset = el.dataset.bhPreloadSrcset;
      const currentHref = el.getAttribute("href");
      const currentSrcset = el.getAttribute("imagesrcset");
      const originalHref = stashedHref || currentHref;
      const originalSrcset = stashedSrcset || currentSrcset;
      if (!originalHref && !originalSrcset) return;

      if (!ready || !opts) {
        // Settings not loaded yet: stash conflict URLs and drop the attributes
        // so the browser cannot start an unproxied request.
        if (originalHref && mustHold(resolveHttp(originalHref))) {
          if (!stashedHref) el.dataset.bhPreloadHref = originalHref;
          queuePending(el);
          // B6: remove the attribute instead of writing about:blank — no fake
          // error event, and reads see "absent" rather than a bogus URL.
          if (currentHref !== null) el.removeAttribute("href");
        }
        if (originalSrcset && srcsetNeedsHold(originalSrcset)) {
          if (!stashedSrcset) el.dataset.bhPreloadSrcset = originalSrcset;
          queuePending(el);
          if (currentSrcset !== null) el.removeAttribute("imagesrcset");
        }
        return;
      }

      if (stashedHref) el.removeAttribute("data-bh-preload-href");
      if (originalHref) {
        const decided = decideSrc(originalHref);
        if (decided === null) {
          if (!stashedHref) el.dataset.bhPreloadHref = originalHref;
          queuePending(el);
          if (currentHref !== null) el.removeAttribute("href");
        } else if (currentHref !== decided) {
          setAttr.call(el, "href", decided);
        }
      }

      if (stashedSrcset) el.removeAttribute("data-bh-preload-srcset");
      // Responsive preloads: candidates in imagesrcset get the same per-URL
      // treatment as <img srcset> (only DOM-layer candidates are rewritten).
      if (originalSrcset) {
        if (!active) {
          if (currentSrcset !== originalSrcset) setAttr.call(el, "imagesrcset", originalSrcset);
        } else {
          const out = rewriteSrcset(originalSrcset, el);
          if (currentSrcset !== out) setAttr.call(el, "imagesrcset", out);
        }
      }
    } catch {}
  }

  // HTML parsing bypasses JavaScript property setters. Watch inserted media
  // nodes in MAIN world as early as possible; while settings are pending, stash
  // and remove their URLs so the normal queue can apply the final settings.
  // MutationObserver delivery is asynchronous, so this only narrows the race:
  // it cannot guarantee that the parser has not already started a DNS lookup.
  function processParserImage(el) {
    try {
      if (destroyed || isFailed(el)) return;
      const isImg = el instanceof HTMLImageElement;
      const isSource = !!sourceProto && el instanceof HTMLSourceElement;
      if (!isImg && !isSource) return;
      if (isSource) {
        clearPictureImageFailure(el, parseSrcset(el.getAttribute("srcset") || "").map(c => c.url));
      }

      if (!ready || !opts) {
        if (isImg) {
          const src = el.getAttribute("src");
          if (src && el.dataset.bhPendingSrc === undefined && mustHold(resolveHttp(src))) {
            queuePending(el);
            el.dataset.bhPendingSrc = src;
            el.removeAttribute("src");
          }
        }
        const srcset = el.getAttribute("srcset");
        if (srcset && el.dataset.bhPendingSrcset === undefined && srcsetNeedsHold(srcset)) {
          queuePending(el);
          el.dataset.bhPendingSrcset = srcset;
          el.removeAttribute("srcset");
        }
        return;
      }

      if (!active) return;
      if (isImg) {
        const src = el.getAttribute("src");
        if (src && el.dataset.bhPendingSrc === undefined) {
          const decided = decideSrc(src);
          if (decided !== null && decided !== src) {
            armProxyFallback(el, resolveHttp(src) || src, "");
            nativeSetSrc(el, decided);
          }
        }
      }
      const srcset = el.getAttribute("srcset");
      if (srcset && el.dataset.bhPendingSrcset === undefined) {
        const rewritten = rewriteSrcset(srcset, el);
        if (rewritten !== srcset) {
          if (isImg) {
            armProxyFallback(el, "", srcset);
            nativeSetSrcset(el, rewritten);
          } else {
            nativeSourceSetSrcset(el, rewritten);
          }
        }
      }
    } catch {}
  }

  // Conflict-query URLs are exempted from DNR because the proxy's raw URL
  // contract cannot safely carry them. Unlike the isolated-world observer,
  // this MAIN-world path can also watch attached shadow roots (including closed
  // roots), so inline style attributes there receive the same DOM treatment.
  //
  // Before settings arrive, a conflict url() must not be fetched: DNR does not
  // cover it and the proxy decision is still unknown. Such a url() is swapped
  // for HELD_URL_PREFIX and the element waits in `pending`. Other declarations
  // are untouched, so a page that writes its style meanwhile keeps them.
  function holdConflictStyle(el, style) {
    const held = style.replace(CSS_URL_RE, (full, quote, quoted, bare) => {
      const raw = String(quote ? quoted : bare || "").trim();
      if (!raw || isLocalFragmentReference(raw)) return full;
      const resolved = safeURL(raw, el.baseURI || document.baseURI);
      if (!resolved || !/^https?:$/.test(resolved.protocol) || !CONFLICT_RE.test(resolved.href)) return full;
      return `url("${HELD_URL_PREFIX}${encodeURIComponent(raw)}")`;
    });
    if (held === style) return;
    setAttr.call(el, "style", held);
    queuePending(el);
  }

  // Rebuild the original url() values from their placeholders (exact inverse).
  function restoreHeldStyle(style) {
    return style.replace(HELD_URL_RE, (full, encoded) => {
      let raw;
      try { raw = decodeURIComponent(encoded); } catch { return full; }
      return `url("${raw.replace(/["\\]/g, "\\$&")}")`;
    });
  }

  function processInlineStyle(el) {
    try {
      if (destroyed || !el || el.nodeType !== 1) return;
      const style = el.getAttribute("style");
      if (!style || !/\burl\(/i.test(style)) return;
      if (!ready) { holdConflictStyle(el, style); return; }
      const current = style.includes(HELD_URL_PREFIX) ? restoreHeldStyle(style) : style;
      const output = !active ? current : current.replace(CSS_URL_RE, (full, quote, quoted, bare) => {
        const raw = String(quote ? quoted : bare || "").trim();
        if (!raw || isLocalFragmentReference(raw)) return full;
        const resolved = safeURL(raw, el.baseURI || document.baseURI);
        if (!resolved || !/^https?:$/.test(resolved.protocol)) return full;
        const absolute = resolved.href;
        if (!domHandles(absolute) || skipAbsolute(absolute)) return full;
        return `url("${buildProxyUrl(absolute)}")`;
      });
      if (output !== style) setAttr.call(el, "style", output);
    } catch {}
  }

  // ── Patch <img>.src ─────────────────────────────────────────────────────────
  Object.defineProperty(imgProto, "src", {
    configurable: true,
    enumerable: srcDesc.enumerable,
    get: srcDesc.get,
    set(value) {
      try {
        clearFailedForReplacement(this, [String(value)]);
        const decided = isFailed(this) ? String(value) : decideSrc(String(value));
        if (decided === null) {
          this.dataset.bhPendingSrc = String(value);
          queuePending(this);
          // B6: write nothing while pending — no about:blank fake error.
        } else {
          if (decided !== String(value)) armProxyFallback(this, resolveHttp(String(value)), "");
          nativeSetSrc(this, decided);
        }
      } catch { nativeSetSrc(this, value); }
    }
  });

  // ── Patch <img>.srcset ──────────────────────────────────────────────────────
  if (srcsetDesc && srcsetDesc.set) {
    Object.defineProperty(imgProto, "srcset", {
      configurable: true,
      enumerable: srcsetDesc.enumerable,
      get: srcsetDesc.get,
      set(value) {
        try {
          const v = String(value || "");
          clearFailedForReplacement(this, parseSrcset(v).map(candidate => candidate.url));
          if (!ready || !opts) {
            if (!srcsetNeedsHold(v)) { nativeSetSrcset(this, v); return; }
            this.dataset.bhPendingSrcset = v;
            queuePending(this);
            // B6: no native write while pending.
          } else if (!active || isFailed(this)) {
            nativeSetSrcset(this, v);
          } else {
            const rewritten = rewriteSrcset(v, this);
            if (rewritten !== v) armProxyFallback(this, "", v);
            nativeSetSrcset(this, rewritten);
          }
        } catch { nativeSetSrcset(this, value); }
      }
    });
  }

  // ── Patch <source>.srcset inside <picture> ──────────────────────────────────
  if (sourceProto && sourceSrcsetDesc && sourceSrcsetDesc.set) {
    Object.defineProperty(sourceProto, "srcset", {
      configurable: true,
      enumerable: sourceSrcsetDesc.enumerable,
      get: sourceSrcsetDesc.get,
      set(value) {
        try {
          const v = String(value || "");
          clearPictureImageFailure(this, parseSrcset(v).map(candidate => candidate.url));
          if (!ready || !opts) {
            if (!srcsetNeedsHold(v)) { nativeSourceSetSrcset(this, v); return; }
            this.dataset.bhPendingSrcset = v;
            queuePending(this);
          } else if (!active) {
            nativeSourceSetSrcset(this, v);
          } else {
            nativeSourceSetSrcset(this, rewriteSrcset(v, this));
          }
        } catch { nativeSourceSetSrcset(this, value); }
      }
    });
  }

  // ── Patch <img>.loading (force lazy while active) ───────────────────────────
  if (loadingDesc && loadingDesc.set) {
    Object.defineProperty(imgProto, "loading", {
      configurable: true,
      enumerable: loadingDesc.enumerable,
      get: loadingDesc.get,
      set(value) {
        try {
          const v = String(value || "").toLowerCase();
          if (!ready || !opts) {
            this.dataset.bhPendingLoading = v;
            queuePending(this);
            loadingDesc.set.call(this, "lazy");
          } else if (!active) {
            loadingDesc.set.call(this, v);
          } else {
            loadingDesc.set.call(this, v === "eager" ? "eager" : "lazy");
          }
        } catch { loadingDesc.set.call(this, value); }
      }
    });
  }

  // ── Patch <link>.href property for image preloads ────────────────────────────
  if (linkHrefDesc && linkHrefDesc.set) {
    Object.defineProperty(linkProto, "href", {
      configurable: true,
      enumerable: linkHrefDesc.enumerable,
      get: linkHrefDesc.get,
      set(value) {
        try {
          if (isImagePreloadLink(this)) {
            const decided = decideSrc(String(value));
            if (decided === null) {
              this.dataset.bhPreloadHref = String(value);
              queuePending(this);
              return; // B6: leave href unset instead of about:blank
            }
            linkHrefDesc.set.call(this, decided);
            return;
          }
        } catch {}
        linkHrefDesc.set.call(this, value);
      }
    });
  }

  // ── Patch Element.prototype.setAttribute ────────────────────────────────────
  Element.prototype.setAttribute = function(name, value) {
    try {
      if (destroyed) return setAttr.call(this, name, value);
      const n = String(name).toLowerCase();

      // #21: fast path first — class/data-*/aria-*/id/etc. return immediately.
      if (n !== "src" && n !== "srcset" && n !== "loading" && n !== "imagesrcset" &&
          n !== "href" && n !== "rel" && n !== "as" && n !== "type" && n !== "style") {
        return setAttr.call(this, name, value);
      }

      if (n === "style") {
        setAttr.call(this, name, value);
        processInlineStyle(this);
        return;
      }

      if (this instanceof HTMLLinkElement) {
        setAttr.call(this, name, value);
        processPreloadLink(this);
        return;
      }

      if (this instanceof HTMLImageElement && n === "loading") {
        const v = String(value || "").toLowerCase();
        if (!ready || !opts) {
          this.dataset.bhPendingLoading = v;
          queuePending(this);
          return setAttr.call(this, "loading", "lazy");
        }
        if (!active) return setAttr.call(this, "loading", v);
        return setAttr.call(this, "loading", v === "eager" ? "eager" : "lazy");
      }

      if (this instanceof HTMLImageElement && (n === "src" || n === "srcset")) {
        if (n === "src") {
          clearFailedForReplacement(this, [String(value)]);
          const decided = isFailed(this) ? String(value) : decideSrc(String(value));
          if (decided === null) {
            this.dataset.bhPendingSrc = String(value);
            queuePending(this);
            return; // B6: write nothing while pending
          }
          if (decided !== String(value)) armProxyFallback(this, resolveHttp(String(value)), "");
          return setAttr.call(this, "src", decided);
        }
        const v = String(value || "");
        clearFailedForReplacement(this, parseSrcset(v).map(candidate => candidate.url));
        if (!ready || !opts) {
          if (!srcsetNeedsHold(v)) return setAttr.call(this, "srcset", v);
          this.dataset.bhPendingSrcset = v;
          queuePending(this);
          return; // B6
        }
        if (!active || isFailed(this)) return setAttr.call(this, "srcset", v);
        const rewritten = rewriteSrcset(v, this);
        if (rewritten !== v) armProxyFallback(this, "", v);
        return setAttr.call(this, "srcset", rewritten);
      }

      if (this instanceof HTMLSourceElement && n === "srcset") {
        const v = String(value || "");
        clearPictureImageFailure(this, parseSrcset(v).map(candidate => candidate.url));
        if (!ready || !opts) {
          if (!srcsetNeedsHold(v)) return setAttr.call(this, "srcset", v);
          this.dataset.bhPendingSrcset = v;
          queuePending(this);
          return; // B6
        }
        if (!active) return setAttr.call(this, "srcset", v);
        return setAttr.call(this, "srcset", rewriteSrcset(v, this));
      }
    } catch {}
    return setAttr.call(this, name, value);
  };

  // ── MutationObservers for parser-created media, preloads and inline CSS ──
  // Parser-created elements bypass setters; style attributes can also change
  // through setAttribute/CSSStyleDeclaration after insertion. Observe them in
  // both the document and every attached shadow root.
  const linkObserverGuard = () => destroyed || (ready && !active);
  const DOM_OBSERVER_OPTIONS = {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["style"]
  };
  const shadowRefs = [];
  const observedShadowRoots = new WeakSet();

  function processInlineStyles(root) {
    if (!root || typeof root.querySelectorAll !== "function") return;
    try { root.querySelectorAll(INLINE_STYLE_SELECTOR).forEach(processInlineStyle); } catch {}
  }

  // Drop WeakRefs to roots the page has discarded. Without this the list grows for
  // the life of the document on pages that keep creating shadow roots, because
  // scanKnownShadowInlineStyles() prunes only while proxying is active.
  let shadowRefsPruneAt = 256;
  function pruneShadowRefs() {
    let live = 0;
    for (const ref of shadowRefs) if (ref.deref()) shadowRefs[live++] = ref;
    shadowRefs.length = live;
    // Amortized: the next prune waits until the live list has doubled.
    shadowRefsPruneAt = Math.max(256, live * 2);
  }

  function observeShadowRoot(root) {
    if (!root || observedShadowRoots.has(root)) return;
    try {
      observedShadowRoots.add(root);
      if (shadowRefs.length >= shadowRefsPruneAt) pruneShadowRefs();
      shadowRefs.push(new WeakRef(root));
      preloadObserver.observe(root, DOM_OBSERVER_OPTIONS);
      processInlineStyles(root);
    } catch {}
  }

  // Declarative open shadow roots do not invoke attachShadow(). Discover them
  // when their host enters an observed tree; imperative roots are registered
  // synchronously by the attachShadow wrapper below.
  function observeNestedShadowRoots(node) {
    if (!node || node.nodeType !== 1) return;
    try { if (node.shadowRoot) observeShadowRoot(node.shadowRoot); } catch {}
    // Most observed additions are leaf images; skip a descendant scan unless
    // the inserted element can actually contain nested shadow hosts.
    if (!node.children || node.children.length === 0) return;
    try {
      node.querySelectorAll("*").forEach(host => {
        try { if (host.shadowRoot) observeShadowRoot(host.shadowRoot); } catch {}
      });
    } catch {}
  }

  function scanKnownShadowInlineStyles() {
    if (destroyed || !active) return;
    for (let i = shadowRefs.length - 1; i >= 0; i--) {
      const root = shadowRefs[i].deref();
      if (!root) shadowRefs.splice(i, 1);
      else processInlineStyles(root);
    }
  }

  preloadObserver = new MutationObserver(mutations => {
    if (destroyed) return;
    const added = new Set();
    for (const m of mutations) {
      if (m.type === "attributes") {
        if (!(ready && !active) && m.attributeName === "style") processInlineStyle(m.target);
      } else if (m.type === "childList") {
        m.addedNodes.forEach(n => { if (n.nodeType === 1) added.add(n); });
      }
    }
    // A batch often adds a subtree and also some of its descendants. Each
    // top-most added node already covers its descendants with the queries below,
    // so a nested node is skipped instead of being scanned once per ancestor.
    for (const n of added) {
      let nested = false;
      for (let p = n.parentElement; p && !nested; p = p.parentElement) nested = added.has(p);
      if (nested) continue;
      // Keep discovering roots even while proxying is disabled: they may
      // become active later without another host insertion.
      observeNestedShadowRoots(n);
      if (ready && !active) continue;
      processParserImage(n);
      processInlineStyle(n);
      if (n instanceof HTMLLinkElement) processPreloadLink(n);
      if (n.querySelectorAll) {
        n.querySelectorAll("img,source").forEach(processParserImage);
        n.querySelectorAll('link[rel~="preload"]').forEach(processPreloadLink);
        n.querySelectorAll(INLINE_STYLE_SELECTOR).forEach(processInlineStyle);
      }
    }
  });
  preloadObserver.observe(document, DOM_OBSERVER_OPTIONS);

  linkAttrObserver = new MutationObserver(mutations => {
    if (linkObserverGuard()) return;
    for (const m of mutations) {
      if (m.target instanceof HTMLLinkElement) processPreloadLink(m.target);
    }
  });
  linkAttrObserver.observe(document, {
    subtree: true,
    attributes: true,
    attributeFilter: ["rel", "as", "type", "imagesrcset"]
  });

  // attachShadow() is wrapped (mode is never changed) so both open and closed
  // roots get child/attribute observers. Declarative open roots are discovered
  // from inserted hosts by observeNestedShadowRoots().
  const nativeAttachShadow = Element.prototype.attachShadow;
  if (typeof nativeAttachShadow === "function") {
    Element.prototype.attachShadow = function(init) {
      const root = nativeAttachShadow.call(this, init);
      try { if (!destroyed && root) observeShadowRoot(root); } catch {}
      return root;
    };
  }

  // ── One-shot fallback retry ───────────────────────────────────────────────
  // The service worker saw the PROXY fail for these original URLs and has
  // already installed a per-tab bypass rule for each, so re-requesting them now
  // goes straight to the origin and can never reach the proxy again. A failed
  // URL is retried at most once; its element may later receive a different URL.
  const RELOADED_ATTR = "data-bh-reloaded";
  const stripHash = u => { const r = safeURL(u); if (!r) return null; r.hash = ""; return r.href; };

  function collectRoots() {
    const roots = new Set([document]);
    for (let i = shadowRefs.length - 1; i >= 0; i--) {
      const r = shadowRefs[i].deref();
      if (r) roots.add(r); else shadowRefs.splice(i, 1);
    }
    const CANDIDATE = "img,video,image,object,embed,input,[style]";
    const queue = Array.from(roots);
    while (queue.length) {
      const root = queue.pop();
      try {
        root.querySelectorAll(CANDIDATE).forEach(el => {
          const sr = el.shadowRoot; // open roots, including declarative ones
          if (sr && !roots.has(sr)) { roots.add(sr); queue.push(sr); }
        });
      } catch {}
    }
    return roots;
  }

  function cssUrls(text, base) {
    const out = [];
    String(text || "").replace(CSS_URL_RE, (_f, q, quoted, bare) => {
      const raw = String(q ? quoted : bare || "").trim();
      if (isLocalFragmentReference(raw)) return _f;
      const r = raw ? safeURL(raw, base || document.baseURI) : null;
      const abs = r && /^https?:$/.test(r.protocol) ? stripHash(r.href) : null;
      if (abs) out.push(abs);
      return _f;
    });
    return out;
  }

  // A retry must re-request the ORIGINAL URL. An attribute that still holds a
  // proxy URL (a DOM-layer rewrite that failed) would otherwise go back through
  // the proxy, which is exactly what the bypass exists to avoid.
  function directUrlFor(value, base, proxyToOriginal) {
    const resolved = safeURL(value, base);
    if (!resolved) return value;
    resolved.hash = "";
    return proxyToOriginal.get(resolved.href) || value;
  }
  function directSrcset(ss, base, proxyToOriginal) {
    return parseSrcset(ss).map(({ url, desc }) =>
      directUrlFor(url, base, proxyToOriginal) + (desc ? " " + desc : "")).join(", ");
  }

  // Picture <source> candidates do not have an independent error target, so
  // their parent <img> is retried when a candidate fails. Handle both raw DNR
  // URLs and conflict URLs that the DOM layer already changed into proxy URLs.
  function retryPictureSources(pic, base, has, proxyToOriginal, setAttribute) {
    let hit = false;
    let sources;
    try { sources = pic.querySelectorAll("source"); } catch { return false; }
    for (const source of sources) {
      const srcset = source.getAttribute("srcset");
      if (srcset === null) continue;
      let sourceHit = false;
      const rewritten = parseSrcset(srcset).map(({ url, desc }) => {
        const resolved = safeURL(url, source.baseURI || base);
        if (!resolved || !/^https?:$/.test(resolved.protocol)) return url + (desc ? " " + desc : "");
        resolved.hash = "";
        const original = proxyToOriginal.get(resolved.href);
        if (!has(original || resolved.href)) return url + (desc ? " " + desc : "");
        sourceHit = true;
        return (original || url) + (desc ? " " + desc : "");
      }).join(", ");
      if (sourceHit) {
        // Rewriting a proxy candidate back to its original URL also ensures
        // that the already-installed per-tab bypass is what serves the retry.
        try { setAttribute.call(source, "srcset", rewritten); } catch {}
        hit = true;
      }
    }
    return hit;
  }

  // Re-parse CSS rules (including @media/@supports/@layer/@container groups,
  // pseudo-element rules and @import-ed sheets) whose url() references a
  // failed URL. Re-insertion creates fresh image values, so Chrome re-requests
  // them — now bypassing the proxy.
  function retryRules(container, base, has, seen) {
    let rules;
    try { rules = container.cssRules; } catch { return false; } // cross-origin
    let hit = false;
    for (let i = rules.length - 1; i >= 0; i--) {
      const r = rules[i];
      try {
        if (r.styleSheet) { // @import
          if (!seen.has(r.styleSheet)) { seen.add(r.styleSheet); hit = retryRules(r.styleSheet, r.styleSheet.href || base, has, seen) || hit; }
          continue;
        }
        const text = r.cssText;
        if (!text || !/\burl\(/i.test(text)) continue;
        if (r.constructor && r.constructor.name !== "CSSStyleRule" && r.cssRules) {
          hit = retryRules(r, base, has, seen) || hit;
          continue;
        }
        if (cssUrls(text, base).some(has)) {
          container.deleteRule(i);
          container.insertRule(text, i);
          hit = true;
        }
      } catch {}
    }
    return hit;
  }

  function retryFailed(items) {
    if (destroyed || !items.length) return;
    const originals = new Set();
    const proxyToOriginal = new Map();
    for (const it of items) {
      const o = it && typeof it.original === "string" ? stripHash(it.original) : null;
      if (!o) continue;
      originals.add(o);
      if (typeof it.proxyUrl === "string") {
        proxyToOriginal.set(it.proxyUrl, o);
        const proxy = safeURL(it.proxyUrl);
        if (proxy) { proxy.hash = ""; proxyToOriginal.set(proxy.href, o); }
      }
      markUrlFailed(o); // never hand it to the proxy again on this page
    }
    if (!originals.size) return;
    const matched = new Set(); // originals located in an accessible place
    const has = abs => { if (!abs || !originals.has(abs)) return false; matched.add(abs); return true; };
    const hasRel = (v, base) => {
      const r = v ? safeURL(v, base || document.baseURI) : null;
      if (!r) return false;
      r.hash = "";
      return has(proxyToOriginal.get(r.href) || r.href);
    };
    const reset = (el, name) => { const v = el.getAttribute(name); if (v !== null) setAttr.call(el, name, v); };
    const crossOrigin = [];

    for (const root of collectRoots()) {
      let nodes;
      try { nodes = root.querySelectorAll("img,video[poster],image,object[data],embed[src],input[type=image][src],[style*='url(' i]"); }
      catch { continue; }
      for (const el of nodes) {
        try {
          const tag = el.localName;
          if (tag === "img") {
            // Finish a restore this world claimed at error time but deferred
            // until the bypass confirmation; kind:"retry" IS that confirmation.
            if (fallbackTimers.has(el)) {
              const pend = fallbackMeta.get(el);
              const hitPending = pend && Array.from(originals).some(o => {
                if (pend.originalSrc && stripHash(pend.originalSrc) === o) return true;
                if (pend.originalSrcset) {
                  for (const cand of parseSrcset(pend.originalSrcset)) {
                    const r = safeURL(cand.url, el.baseURI);
                    if (r) { r.hash = ""; if (r.href === o) return true; }
                  }
                }
                return false;
              });
              if (hitPending) { restoreOriginal(el, pend); continue; }
            }
            // An element already restored by its own DOM-layer fallback is done.
            if (el.hasAttribute(RESTORED_ATTR) || el.hasAttribute(FAILED_ATTR)) continue;
            const src = el.getAttribute("src");
            const ss = el.getAttribute("srcset");
            let hit = (src && hasRel(src, el.baseURI)) || (el.currentSrc && hasRel(el.currentSrc)) ||
              (ss && parseSrcset(ss).some(c => hasRel(c.url, el.baseURI)));
            const pic = el.parentElement && el.parentElement.localName === "picture" ? el.parentElement : null;
            if (pic) hit = retryPictureSources(pic, el.baseURI, has, proxyToOriginal, setAttr) || hit;
            if (!hit) continue;
            markFailed(el);
            if (ss !== null) setAttr.call(el, "srcset", directSrcset(ss, el.baseURI, proxyToOriginal));
            if (src !== null) setAttr.call(el, "src", directUrlFor(src, el.baseURI, proxyToOriginal));
          } else if (tag === "video") {
            if (hasRel(el.getAttribute("poster"), el.baseURI) && !el.hasAttribute(FAILED_ATTR)) { markFailed(el); reset(el, "poster"); }
          } else if (tag === "image" && el.namespaceURI === "http://www.w3.org/2000/svg") {
            if (el.hasAttribute(FAILED_ATTR)) continue;
            const XLINK = "http://www.w3.org/1999/xlink";
            const href = el.getAttribute("href");
            const xhref = el.getAttributeNS(XLINK, "href");
            if (href && hasRel(href, el.baseURI)) { markFailed(el); setAttr.call(el, "href", href); }
            else if (xhref && hasRel(xhref, el.baseURI)) { markFailed(el); el.setAttributeNS(XLINK, "xlink:href", xhref); }
          } else if (tag === "object" || tag === "embed" || tag === "input") {
            const name = tag === "object" ? "data" : "src";
            if (hasRel(el.getAttribute(name), el.baseURI) && !el.hasAttribute(FAILED_ATTR)) { markFailed(el); reset(el, name); }
          }
          // Inline styles (any element, including the ones above).
          const style = el.getAttribute("style");
          if (style && /\burl\(/i.test(style)) {
            let next = style;
            for (const [p, o] of proxyToOriginal) if (next.includes(p)) next = next.split(p).join(o); // DOM-layer rewrite
            if (next !== style || cssUrls(style, el.baseURI).some(has)) {
              // Do not set FAILED_ATTR on the whole element: this background
              // can be replaced later, and the per-URL failed set is sufficient.
              // Chrome skips re-parsing an identical style string, so toggle
              // insignificant trailing whitespace to force fresh image values.
              if (next === style) next = /\s$/.test(style) ? style.replace(/\s+$/, "") : style + " ";
              setAttr.call(el, "style", next); // re-parse → fresh request
            }
          }
        } catch {}
      }

      // Stylesheets reachable from this root.
      const sheets = [];
      try { for (const sh of root.styleSheets || []) sheets.push(sh); } catch {}
      try { for (const sh of root.adoptedStyleSheets || []) sheets.push(sh); } catch {}
      const seen = new Set(sheets);
      for (const sh of sheets) {
        let readable = true;
        try { void sh.cssRules; } catch { readable = false; }
        if (!readable) { crossOrigin.push(sh); continue; }
        retryRules(sh, sh.href || document.baseURI, has, seen);
      }
    }

    // Cross-origin sheets cannot be inspected. When some failed URL was not
    // found anywhere accessible, re-load each such <link> once (normally from
    // HTTP cache) so its url() values are re-requested; the old link is
    // removed only after the clone has loaded, so nothing flashes unstyled.
    if (crossOrigin.length && Array.from(originals).some(o => !matched.has(o))) {
      for (const sh of crossOrigin) {
        const link = sh.ownerNode;
        if (!link || link.localName !== "link" || link.hasAttribute(RELOADED_ATTR)) continue;
        try {
          const clone = link.cloneNode(true);
          setAttr.call(clone, RELOADED_ATTR, "");
          setAttr.call(link, RELOADED_ATTR, "");
          clone.addEventListener("load", () => { try { link.remove(); } catch {} }, { once: true });
          clone.addEventListener("error", () => { try { clone.remove(); } catch {} }, { once: true });
          link.after(clone);
        } catch {}
      }
    }
  }

  window.addEventListener("pagehide", e => {
    if (e.persisted) return;
    stop();
  });
})();

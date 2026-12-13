// Bandwidth Guardian — content script (document_start, isolated world)
//
// ══ ARCHITECTURE ══════════════════════════════════════════════════════════════
//
// Layer 0 — service-worker.js declarativeNetRequest redirect
//   Proxies EVERY image request (any element, any stylesheet, any shadow
//   root) inside the network stack before the original host is contacted.
//   The DOM layers below therefore only rewrite URLs that redirect exempts
//   (CONFLICT_RE) — or everything, if the redirect rule is not installed —
//   so one image is never proxied by two layers.
//
// Layer 1 — prehook.js (document_start, page MAIN world)
//   Patches image URL setters before the HTML parser runs, so JS-assigned
//   DOM-layer URLs are proxied before a request fires; owns the fallback retry.
//   Lazy data-* values are not rewritten in advance: they can contain templates
//   (for example, lazysizes {width}) and are only meaningful when the page's
//   loader promotes them to a real src/srcset URL.
//
// Layer 2 — THIS FILE (document_start, isolated world, async after storage)
//   Catches what prehook cannot:
//   A) HTML-parser-created <img>/<source> nodes — the C++ parser bypasses JS
//      setters; rewriting cancels the in-flight original request.
//   B) URL references in any inline CSS style declaration.
//   Parser-created <link rel=preload as=image> hrefs are handled by prehook's
//   MutationObserver (registered first), so no preload handling is needed here.
//
// The network redirect appends the original URL RAW (DNR cannot
// encodeURIComponent a capture group), so URLs the raw contract would truncate
// (CONFLICT_RE) are exempted there and proxied HERE with an encoded URL.
// ══════════════════════════════════════════════════════════════════════════════

(function () {
  "use strict";
  // KEEP IN SYNC with prehook.js.
  const DEFAULT_SETTINGS_EVENT = "bh-settings-update";
  // Written by the service worker: is the network redirect live, and is the
  // circuit breaker open? Missing (fresh install) = assume the redirect is live.
  let runtime = { redirect: true, suspended: false };
  // Originals whose proxy request already failed in this tab (from the worker).
  let failedUrls = new Set();
  const stripHash = u => { try { const r = new URL(u); r.hash = ""; return r.href; } catch { return u; } };
  const settingsEventName = () => (document.documentElement && document.documentElement.dataset &&
    document.documentElement.dataset.bhSettingsEvent) || DEFAULT_SETTINGS_EVENT;
  function sendToPrehook(payload) {
    try { document.dispatchEvent(new CustomEvent(settingsEventName(), { detail: JSON.stringify(payload) })); } catch {}
  }

  // prehook.js runs in the page MAIN world and cannot use extension APIs.
  // Publish ONLY the fields prehook needs, on a per-load random event name
  // (obfuscation only: the name is published in a DOM attribute, so a page
  // that reads it can forge updates — falling back to the default name when
  // prehook could not expose one).
  function publishPrehookSettings(next) {
    sendToPrehook({
      enabled: next?.enabled !== false,
      proxyBase: typeof next?.proxyBase === "string" ? next.proxyBase : "",
      quality: next?.quality,
      grayscale: !!next?.grayscale,
      maxWidth: next?.maxWidth,
      excludeDomains: typeof next?.excludeDomains === "string" ? next.excludeDomains : "",
      redirect: runtime.redirect !== false,
      suspended: !!runtime.suspended,
      failed: Array.from(failedUrls)
    });
  }


  // Favicons, .ico and .svg are never proxied.
  const SKIP_URL_RE = /favicon|\.(?:ico|svg)(?:[?#]|$)/i;
  // Keep these URL patterns in sync with PRIVATE_HOST_PATTERNS in service-worker.js.
  // The DOM fallback must never send private/intranet URLs to a public proxy.
  const PRIVATE_HOST_PATTERNS = [
    "^https?://(?:localhost|[^/?#:]*\\.localhost|[^/?#:]*\\.local|[^/?#:.\\[]+)(?::[0-9]+)?(?:[/?#]|$)",
    "^https?://(?:127|10|192\\.168|172\\.(?:1[6-9]|2[0-9]|3[01])|169\\.254)\\.[0-9.]+(?::[0-9]+)?(?:[/?#]|$)",
    "^https?://\\[(?:::1|f[cd][0-9a-f]*:[0-9a-f:]*|fe[89ab][0-9a-f]:[0-9a-f:%.a-z]*|::ffff:(?:7f[0-9a-f]{2}|a[0-9a-f]{2}|c0a8|ac1[0-9a-f]|a9fe):[0-9a-f]{1,4})\\](?::[0-9]+)?(?:[/?#]|$)"
  ];
  const PRIVATE_HOST_RE = PRIVATE_HOST_PATTERNS.map(pattern => new RegExp(pattern, "i"));
  const isPrivateHttpUrl = absolute => PRIVATE_HOST_RE.some(pattern => pattern.test(absolute));
  // URLs the raw-URL network redirect cannot carry. KEEP IN SYNC with prehook.js
  // and CONFLICT_PATTERN in service-worker.js.
  const CONFLICT_RE = /&(?:quality|l|bw|jpeg|max_width)=/i;

  // Known lazy-loader attributes. These are signals only: their values are
  // never changed or proxied directly. The loader's eventual src/srcset write
  // is intercepted by prehook, after any template tokens have been resolved.
  const DEFERRED_URL_ATTRS = {
    src: ["data-src", "data-lazy-src", "data-original", "data-original-src", "data-image-src"],
    srcset: ["data-srcset", "data-lazy-srcset", "data-original-set", "data-image-srcset"]
  };
  // Every URL-bearing lazy attribute, plus the CSS background-only signals.
  const DEFERRED_SOURCE_ATTRS = [...DEFERRED_URL_ATTRS.src, ...DEFERRED_URL_ATTRS.srcset, "data-bg", "data-bgset"];
  const TEMPLATE_SOURCE_RE = /(?:\$\{[^}]*\}|\{\{?[^}]*\}\}?|%7b[^%]*%7d|__[^_\s]+__)/i;
  // CSS url(...) references in inline style text (global: used only with replace()).
  const CSS_URL_RE = /url\(\s*(?:(['"])(.*?)\1|([^)]*?))\s*\)/gi;

  let opts = null;
  // Revisions prevent an asynchronous startup snapshot from overwriting a
  // newer storage.onChanged event that arrived while the read was in flight.
  let settingsRevision = 0;
  let runtimeRevision = 0;
  let pendingSettingsReadRevision = -1;
  let active = false; // enabled && proxyBase set && !pageExcluded (O1)
  let proxyConfig = null;
  let proxyOrigin = "";  // C2: origin-based identity, matching the worker
  let proxyHost = "";    // normalized host (including port), for srcset checks
  let destroyed = false;
  const proxyUrlCache = new Map();
  const PROXY_CACHE_LIMIT = 512;
  const doneImg = new WeakSet();
  const doneStyle = new WeakSet();
  const fallbackHandlers = new WeakSet();
  const fallbackMeta = new WeakMap();
  // Pending one-shot restores claimed at error time but deliberately deferred
  // until the service worker confirms the per-tab bypass rule (bh-retry), or
  // until the safety timeout below fires. Only the world that holds the timer
  // entry performs the restore, so a cross-world double restore is impossible.
  const fallbackTimers = new WeakMap(); // el -> timeout id
  // prehook lives in the MAIN world; failed elements are flagged with a DOM
  // attribute both worlds can read. This duck-typed set mirrors WeakSet.
  const FAILED_ATTR = "data-bh-failed";
  const RESTORED_ATTR = "data-bh-restored"; // KEEP IN SYNC with prehook.js (B5)
  const failedEls = {
    has: el => !!el && el.nodeType === 1 && el.hasAttribute(FAILED_ATTR),
    add(el) { try { el.setAttribute(FAILED_ATTR, ""); } catch {} }
  };

  let excludedDomains = new Set();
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
  let srcsetCache = new WeakMap();

  // ── Helpers ────────────────────────────────────────────────────────────────
  const safeURL = (u, base = document.baseURI) => { try { return new URL(u, base); } catch { return null; } };
  const resolveHttp = u => {
    const r = safeURL(u);
    return r && /^https?:$/.test(r.protocol) ? r.href : null;
  };
  // CSS/SVG fragment references (url(#mask), url(#gradient)) name an element
  // in the current document, not a network image. Preserve them in fallback mode.
  function isLocalFragmentReference(value) { return String(value || "").trim().startsWith("#"); }
  // Recording a failed original must also invalidate cached srcset rewrites, or a
  // re-assigned identical srcset would re-proxy the failed candidate. KEEP IN SYNC
  // with markUrlFailed in prehook.js.
  function markUrlFailed(url) {
    failedUrls.add(url);
    srcsetCache = new WeakMap();
  }

  // Only plain hostnames take part in exclusion. KEEP IN SYNC with EXCLUDE_HOST_RE
  // in service-worker.js / prehook.js / popup.js, so the DOM layer and the
  // network rules agree on every entry.
  const EXCLUDE_HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
  function domainSet(text) {
    return new Set(
      String(text || "").split(/[,\s]+/)
        .map(s => s.toLowerCase().replace(/^https?:\/\//, "").split("/")[0].replace(/\.$/, ""))
        .filter(s => EXCLUDE_HOST_RE.test(s))
    );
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

  // sameOpts() comes from defaults.js, shared with the service worker.

  // Skip decision for a RESOLVED absolute http(s) URL (O4: parsed once here).
  function shouldSkip(absolute) {
    if (!active) return true;
    const u = safeURL(absolute);
    if (!u || isPrivateHttpUrl(absolute)) return true;
    if (SKIP_URL_RE.test(absolute)) return true;
    if (u.origin === proxyOrigin) return true; // already proxied
    if (failedUrls.size && failedUrls.has(stripHash(absolute))) return true; // proxy failed before
    // The network redirect owns every non-conflict URL; rewriting it here too
    // would proxy the same image twice.
    if (runtime.redirect !== false && !CONFLICT_RE.test(absolute)) return true;
    if (excludedHost(u.hostname)) return true;
    return false;
  }

  function updateProxyConfig(next) {
    opts = next;
    let base = String(opts.proxyBase || "").trim();
    let parsed = null;
    try {
      parsed = new URL(base);
      // KEEP IN SYNC with usableProxyBase() in service-worker.js: a trailing
      // empty "?" survives in href and would make the separator emit "?&…".
      if (!/^https?:$/.test(parsed.protocol) || parsed.searchParams.has("url")) { base = ""; parsed = null; }
      else { parsed.hash = ""; base = parsed.href.endsWith("?") ? parsed.href.slice(0, -1) : parsed.href; }
    } catch { base = ""; parsed = null; }
    const quality = Math.max(1, Math.min(100, Number(opts.quality ?? 60) || 60));
    const maxWidth = Number(opts.maxWidth) || 0;
    proxyConfig = { base, sep: base.includes("?") ? "&" : "?", quality,
      maxWidth: maxWidth > 0 ? maxWidth : 0, grayscale: !!opts.grayscale };
    // The validated URL above already yields origin/host — no second parse.
    proxyOrigin = parsed ? parsed.origin : "";
    proxyHost = parsed ? parsed.host.toLowerCase() : "";
  }

  function applyOpts(next) {
    publishPrehookSettings(next);
    updateProxyConfig(next);
    srcsetCache = new WeakMap();
    proxyUrlCache.clear();
    excludedDomains = domainSet(opts.excludeDomains);
    pageExcluded = excludedHost(pageHost);
    active = !!opts.enabled && !!proxyConfig.base && !pageExcluded && !runtime.suspended;
    if (destroyed) return;
    if (active) {
      ensureObserver();
      scheduleInitialRewrite();
    } else if (mo) {
      mo.disconnect(); // O1: do no work at all while idle
    }
  }


  // Callers pass resolveHttp() output, so no re-validation is needed (R7).
  function buildProxyUrl(orig) {
    if (!proxyConfig || !proxyConfig.base) return orig;
    const cached = proxyUrlCache.get(orig);
    if (cached !== undefined) {
      proxyUrlCache.delete(orig); // refresh insertion order (LRU-ish)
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

  // Spec-style srcset parser (KEEP IN SYNC with prehook.js).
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

  function hasCustomLazySource(el) {
    return DEFERRED_SOURCE_ATTRS.some(name => {
      const value = el.getAttribute(name);
      return typeof value === "string" && value.trim() !== "";
    });
  }

  // Return true when an unresolved/custom lazy source should take precedence
  // over the active src/srcset. This lets us leave a placeholder alone but
  // still lets prehook proxy the real URL as soon as the site promotes it.
  // Template values are signals only and are never rewritten.
  function hasDeferredLazySource(el, kind) {
    // Common case: no lazy-loader attribute at all. Return before parsing the
    // current URL(s), which the loop below would otherwise do for every image.
    const names = DEFERRED_URL_ATTRS[kind] || [];
    if (!names.some(name => (el.getAttribute(name) || "").trim() !== "")) return false;
    const current = el.getAttribute(kind) || "";
    const currentUrls = kind === "src"
      ? new Set([resolveHttp(current)].filter(Boolean))
      : new Set(parseSrcset(current).map(({ url }) => resolveHttp(url)).filter(Boolean));
    for (const name of DEFERRED_URL_ATTRS[kind] || []) {
      const value = String(el.getAttribute(name) || "").trim();
      if (!value) continue;
      // The presence of an unresolved template is enough to identify a
      // placeholder-backed image. Leave the active placeholder untouched;
      // the site loader will resolve the template before assigning src/srcset.
      if (TEMPLATE_SOURCE_RE.test(value)) return true;
      const candidateUrls = kind === "src"
        ? [resolveHttp(value)]
        : parseSrcset(value).map(({ url }) => resolveHttp(url));
      for (const candidate of candidateUrls) {
        if (candidate && !currentUrls.has(candidate)) return true;
      }
    }
    return false;
  }

  function rewriteSrcsetValue(ss, el) {
    const cached = srcsetCache.get(el);
    if (cached && (cached.input === ss || cached.output === ss)) return cached.output;
    let touched = false;
    const parts = parseSrcset(ss).map(({ url, desc }) => {
      if (isLocalFragmentReference(url)) return url + (desc ? " " + desc : "");
      const absolute = resolveHttp(url);
      if (!absolute || shouldSkip(absolute)) return url + (desc ? " " + desc : "");
      touched = true;
      return buildProxyUrl(absolute) + (desc ? " " + desc : "");
    });
    const output = touched ? parts.join(", ") : ss;
    srcsetCache.set(el, { input: ss, output });
    return output;
  }

  // In the isolated world these descriptors ARE the untouched native setters —
  // exactly what the fallback restore needs to bypass re-proxying.
  const nativeImgSrcSetter =
    Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src")?.set;
  const nativeImgSrcsetSetter =
    Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "srcset")?.set;

  // Restore the original URL once when the PROXY load fails (B5).
  const metaMatchesOriginal = (meta, original) => {
    if (!meta || !original) return false;
    if (meta.originalSrc) {
      try { if (stripHash(meta.originalSrc) === original) return true; } catch {}
    }
    if (meta.originalSrcset) {
      for (const cand of parseSrcset(meta.originalSrcset)) {
        const abs = resolveHttp(cand.url);
        if (abs && stripHash(abs) === original) return true;
      }
    }
    return false;
  };

  // Restore the original URL once the per-tab bypass rule is known to exist.
  // Restoring earlier races the service worker: DNR would re-redirect the
  // retried original to the proxy, the second failure is deduped by
  // fallbackSeen in the worker, and the image stays broken forever.
  // KEEP IN SYNC WITH prehook.js: shared claim marker so exactly one world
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
    failedEls.add(el);
    try {
      if (meta.originalSrcset && proxyHost && (el.getAttribute("srcset") || "").includes(proxyHost)) {
        nativeImgSrcsetSetter?.call(el, meta.originalSrcset);
      }
    } catch {}
    try { if (meta.originalSrc) nativeImgSrcSetter?.call(el, meta.originalSrc); } catch {}
  }

  function armProxyFallback(el, originalSrc, originalSrcset) {
    if (!el || el.tagName !== "IMG" || failedEls.has(el)) return;
    const prev = fallbackMeta.get(el) || {};
    fallbackMeta.set(el, {
      originalSrc: originalSrc || prev.originalSrc || "",
      originalSrcset: originalSrcset || prev.originalSrcset || ""
    });
    if (fallbackHandlers.has(el)) return;
    fallbackHandlers.add(el);
    el.addEventListener("error", () => {
      const cur = el.currentSrc || el.src || "";
      let curURL = null;
      try { curURL = new URL(cur); } catch { return; }
      if (!proxyOrigin || curURL.origin !== proxyOrigin) return; // B5
      const meta = fallbackMeta.get(el);
      if (!meta) return; // this world never armed the element
      // Record the exact responsive candidate locally as soon as the proxy
      // fails, so a delayed worker notification cannot re-arm that same URL.
      try {
        const original = curURL.searchParams.get("url");
        if (original) markUrlFailed(stripHash(original));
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
      // the restore itself until the bypass rule exists: the worker's bh-retry
      // message normally triggers it; the timeout covers a lost message.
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
    // Keep one load listener per element. Sites reuse image nodes after
    // successful loads; making this listener one-shot leaves the permanent
    // fallbackHandlers marker set and prevents cleanup for later sources.
    el.addEventListener("load", () => {
      fallbackMeta.delete(el);
      const t = fallbackTimers.get(el);
      if (t !== undefined) { clearTimeout(t); fallbackTimers.delete(el); }
    }, { capture: true });
  }

  // MAIN-world prehook dispatches this synchronously when it detects that a
  // failed/pending image element has been recycled for a different URL. Clear
  // the isolated world's separate WeakMaps before a stale timer can claim it.
  function onFallbackRearm(event) {
    // composedPath preserves the original image target across open shadow roots
    // where event.target is retargeted to the host.
    const path = event && typeof event.composedPath === "function" ? event.composedPath() : null;
    const el = path && path.length ? path[0] : event && event.target;
    if (!el || el.tagName !== "IMG") return;
    fallbackMeta.delete(el);
    const timer = fallbackTimers.get(el);
    if (timer !== undefined) { clearTimeout(timer); fallbackTimers.delete(el); }
  }
  document.addEventListener(FALLBACK_REARM_EVENT, onFallbackRearm, true);

  // ── A) Parser-created <img src> / <source srcset> ──────────────────────────
  function rewriteImg(el) {
    if (!el || doneImg.has(el) || failedEls.has(el)) return;
    if (!active) return; // R6: single active gate (shouldSkip checks it too)

    // Respect site-owned lazy loaders. For these elements, do not inject native
    // loading=lazy or proxy the placeholder src/srcset while a separate concrete
    // data-* candidate is waiting to be promoted. The MAIN-world hook still
    // intercepts the resolved src/srcset assignment when the loader runs.
    const customLazy = hasCustomLazySource(el);
    if (el.tagName === "IMG" && !el.hasAttribute("loading") && !customLazy) {
      el.setAttribute("loading", "lazy");
    }

    let rewrote = false;

    if (el.tagName === "IMG" && !hasDeferredLazySource(el, "src")) {
      const src = el.getAttribute("src");
      const absoluteSrc = src && !isLocalFragmentReference(src) ? resolveHttp(src) : null;
      if (absoluteSrc && !shouldSkip(absoluteSrc) && nativeImgSrcSetter) {
        armProxyFallback(el, absoluteSrc, "");
        nativeImgSrcSetter.call(el, buildProxyUrl(absoluteSrc));
        rewrote = true;
      }
    }

    if ((el.tagName === "IMG" || el.tagName === "SOURCE") && !hasDeferredLazySource(el, "srcset")) {
      const ss = el.getAttribute("srcset");
      if (ss) {
        const output = rewriteSrcsetValue(ss, el);
        if (output !== ss) {
          if (el.tagName === "IMG") armProxyFallback(el, "", ss);
          el.setAttribute("srcset", output);
          rewrote = true;
        }
      }
    }

    if (rewrote) doneImg.add(el);
  }

  // ── B) Inline CSS URL references (all declarations, not just backgrounds) ──
  function rewriteInlineStyles(el) {
    if (!el || doneStyle.has(el) || failedEls.has(el)) return;
    if (!active) return;
    const style = el.getAttribute("style");
    if (!style || !/\burl\(/i.test(style)) return;

    let touched = false;
    const output = style.replace(CSS_URL_RE, (full, quote, quoted, bare) => {
      const raw = String(quote ? quoted : bare || "").trim();
      if (isLocalFragmentReference(raw)) return full;
      const absolute = raw ? resolveHttp(raw) : null;
      if (!absolute || shouldSkip(absolute)) return full;
      touched = true;
      return `url("${buildProxyUrl(absolute)}")`;
    });
    if (!touched || output === style) return;
    el.setAttribute("style", output);
    doneStyle.add(el);
  }

  function processCandidate(el) {
    rewriteImg(el);
    rewriteInlineStyles(el);
  }

  const CANDIDATE_SELECTOR = "img,source";
  // #17: the [style*='url(' i] scan is kept out of the per-flush hot path; the
  // full-page scan and added-subtree checks below scope it to real candidates.
  const STYLE_SELECTOR = "[style*='url(' i]";

  function rewriteAll() {
    if (destroyed || !active) return;
    document.querySelectorAll(CANDIDATE_SELECTOR).forEach(rewriteImg);
    document.querySelectorAll(STYLE_SELECTOR).forEach(rewriteInlineStyles);
  }

  function scheduleInitialRewrite() {
    if (destroyed || !active) return;
    setTimeout(() => { if (!destroyed && active) rewriteAll(); }, 0);
  }

  // ── MutationObserver ───────────────────────────────────────────────────────
  let pendingMutations = [];
  let mutationFlushQueued = false;
  let mutationOverflow = false;

  const addedRoots = [];
  const imageTargets = new Set();
  const styleTargets = new Set();

  function processMutations(mutations) {
    if (destroyed || !active) return;
    // R8: reusable collections, cleared once at the start of each flush.
    addedRoots.length = 0;
    imageTargets.clear();
    styleTargets.clear();

    for (const m of mutations) {
      if (m.type === "childList") {
        m.addedNodes.forEach(n => { if (n.nodeType === 1) addedRoots.push(n); });
      } else if (m.type === "attributes") {
        const t = m.target;
        if (!t) continue;
        if ((m.attributeName === "src" || m.attributeName === "srcset") &&
            (t.tagName === "IMG" || t.tagName === "SOURCE")) {
          if (failedEls.has(t)) continue;
          if (m.attributeName === "src") {
            // Ignore mutations produced by our own proxy writes.
            const cur = t.getAttribute("src");
            const abs = cur ? resolveHttp(cur) : null;
            if (abs && !shouldSkip(abs)) { doneImg.delete(t); imageTargets.add(t); }
          } else {
            doneImg.delete(t);
            imageTargets.add(t);
          }
        } else if (m.attributeName === "style") {
          const style = t.getAttribute("style");
          if (style && /\burl\(/i.test(style)) { doneStyle.delete(t); styleTargets.add(t); }
        }
      }
    }

    // A batch often adds a subtree and also some of its descendants (a framework
    // inserting a container, then its children). Scanning the ancestor already
    // covers every descendant, so only top-most added roots are scanned. The Set
    // also drops a node that was recorded twice in the same batch.
    const addedSet = new Set(addedRoots);
    for (const root of addedSet) {
      let nested = false;
      for (let p = root.parentElement; p && !nested; p = p.parentElement) nested = addedSet.has(p);
      if (nested) continue;
      // processCandidate(root) covers the root's own style attribute too.
      // Descendant inline styles are matched by STYLE_SELECTOR (which is
      // case-insensitive like CSS), so img/source only need rewriteImg here.
      processCandidate(root);
      root.querySelectorAll(CANDIDATE_SELECTOR).forEach(rewriteImg);
      root.querySelectorAll(STYLE_SELECTOR).forEach(rewriteInlineStyles);
    }
    imageTargets.forEach(rewriteImg);
    styleTargets.forEach(rewriteInlineStyles);
  }

  const MUTATION_RECORD_LIMIT = 2000;

  function queueMutationFlush(mutations) {
    if (destroyed || !active) return;
    // B15: check the limit BEFORE pushing — previously the array grew one past
    // the limit and silently dropped everything after it.
    for (const m of mutations) {
      if (pendingMutations.length >= MUTATION_RECORD_LIMIT) { mutationOverflow = true; break; }
      pendingMutations.push(m);
    }
    if (mutationFlushQueued) return;
    mutationFlushQueued = true;
    const flush = () => {
      mutationFlushQueued = false;
      if (destroyed) return;
      const batch = pendingMutations;
      pendingMutations = [];
      processMutations(batch);
      // O6/B15: on overflow, one full rescan recovers the dropped records
      // instead of leaving those images unproxied.
      if (mutationOverflow && !destroyed && active) {
        mutationOverflow = false;
        rewriteAll();
      }
    };
    setTimeout(flush, 0); // macrotask: never starve navigation commit
  }

  function stop() {
    if (destroyed) return;
    destroyed = true;
    try { mo && mo.disconnect(); } catch {}
    try { chrome.storage.onChanged.removeListener(onStorageChanged); } catch {}
    try { chrome.runtime.onMessage.removeListener(onRuntimeMessage); } catch {}
    try { document.removeEventListener(FALLBACK_REARM_EVENT, onFallbackRearm, true); } catch {}
    pendingMutations = [];
    proxyUrlCache.clear();
  }

  let mo = null;
  function ensureObserver() {
    if (!mo) mo = new MutationObserver(queueMutationFlush);
    try {
      mo.observe(document, {
        childList:       true,
        subtree:         true,
        attributes:      true,
        // href/rel/as are observed by the MAIN-world prehook for page-driven
        // preload changes; parser-created links arrive via childList. Lazy
        // attributes are not rewritten: actual src/srcset promotion is caught
        // by the prehook when the loader activates the image.
        attributeFilter: ["src", "srcset", "style"]
      });
    } catch {}
  }

  // Storage callbacks expose failures through runtime.lastError. Read it
  // inside the callback and turn both callback errors and synchronous API
  // throws into a null result so startup can select a safe fallback.
  function readStorage(area, query, callback) {
    let callbackStarted = false;
    try {
      chrome.storage[area].get(query, value => {
        callbackStarted = true;
        const error = chrome.runtime.lastError || null;
        callback(error ? null : value, error);
      });
    } catch (error) {
      if (callbackStarted) throw error;
      callback(null, error);
    }
  }

  function readCurrentSyncSettings(revision) {
    if (destroyed || revision !== settingsRevision) return;
    if (pendingSettingsReadRevision === revision) return;
    pendingSettingsReadRevision = revision;
    readStorage("sync", DEFAULTS, (synced, error) => {
      if (pendingSettingsReadRevision !== revision) return;
      pendingSettingsReadRevision = -1;
      if (destroyed || revision !== settingsRevision) return;
      if (error) {
        // A failed cold-start read must leave this document in a safe state;
        // already-applied settings are never replaced by a failed refresh.
        if (!opts) applyOpts({ ...DEFAULTS, enabled: false, proxyBase: "" });
        return;
      }
      const valid = !!synced && typeof synced === "object" && !Array.isArray(synced);
      const settings = valid
        ? { ...DEFAULTS, ...synced }
        : { ...DEFAULTS, enabled: false, proxyBase: "" };
      if (!sameOpts(settings, opts)) applyOpts(settings);
      // The service worker exclusively owns the shared bhOpts mirror. This
      // fallback updates only this document, avoiding one mirror write per
      // frame when several documents start before the worker's mirror exists.
    });
  }

  function applyInitialStorage(data, settingsAtRead, runtimeAtRead) {
    if (destroyed) return;
    if (runtimeAtRead === runtimeRevision && data?.bhRuntime &&
        typeof data.bhRuntime === "object" && !Array.isArray(data.bhRuntime)) {
      runtime = { redirect: true, suspended: false, ...data.bhRuntime };
    }
    if (settingsAtRead !== settingsRevision) {
      // A local snapshot taken before a newer sync/local settings event is
      // stale. Its event handler already applies or reads the newer settings.
      return;
    }
    if (data?.bhOpts && typeof data.bhOpts === "object" && !Array.isArray(data.bhOpts)) {
      applyOpts({ ...DEFAULTS, ...data.bhOpts });
    } else {
      readCurrentSyncSettings(settingsRevision);
    }
  }

  // ── Settings load ──────────────────────────────────────────────────────────
  // Fast path: bhOpts mirror in storage.local (~5 ms). Cold path: storage.sync.
  // The service worker is the only writer of the shared mirror (B4), avoiding
  // duplicate local writes from every frame on a fresh install.
  // The known-failed list is fetched in parallel with settings (bounded wait),
  // so the first publish already carries it. If both settings stores fail, this
  // document uses disabled/no-proxy defaults rather than crashing or guessing
  // that DOM interception is safe while the DNR state is unknown.
  const initialSettingsRevision = settingsRevision;
  const initialRuntimeRevision = runtimeRevision;
  const failedListReady = new Promise(resolve => {
    const timer = setTimeout(resolve, 400);
    try {
      chrome.runtime.sendMessage({ type: "bh-failed-list" }, res => {
        void chrome.runtime.lastError;
        if (res && Array.isArray(res.urls)) {
          for (const url of res.urls) if (typeof url === "string") markUrlFailed(stripHash(url));
          // The 400 ms settings wait may already have expired. Keep MAIN-world
          // interception in sync when the worker's response arrives late.
          if (opts) publishPrehookSettings(opts);
        }
        clearTimeout(timer); resolve();
      });
    } catch { clearTimeout(timer); resolve(); }
  });
  readStorage("local", { bhOpts: null, bhRuntime: null }, d => failedListReady.then(() =>
    applyInitialStorage(d, initialSettingsRevision, initialRuntimeRevision)));

  function onStorageChanged(changes, area) {
    if (destroyed) return;
    if (area === "local" && (changes.bhOpts || changes.bhRuntime)) {
      if (changes.bhRuntime) {
        runtimeRevision++;
        const nextRuntime = changes.bhRuntime.newValue;
        runtime = nextRuntime && typeof nextRuntime === "object" && !Array.isArray(nextRuntime)
          ? { redirect: true, suspended: false, ...nextRuntime }
          : { redirect: true, suspended: false };
      }
      if (changes.bhOpts) {
        settingsRevision++;
        const mirror = changes.bhOpts.newValue;
        const next = mirror == null
          ? { ...DEFAULTS }
          : mirror && typeof mirror === "object" && !Array.isArray(mirror)
            ? { ...DEFAULTS, ...mirror }
            : { ...DEFAULTS, enabled: false, proxyBase: "" };
        if (!sameOpts(next, opts) || changes.bhRuntime) applyOpts(next);
      } else if (changes.bhRuntime && opts) {
        applyOpts(opts);
      }
    } else if (area === "sync") {
      // B4: apply in memory only — no mirror write (the worker owns it).
      if (!Object.keys(changes).some(key => key in DEFAULTS)) return;
      settingsRevision++;
      if (!opts) {
        // A sync change can arrive before startup finishes. A revision-bound
        // read ignores stale callbacks if another settings change arrives.
        readCurrentSyncSettings(settingsRevision);
        return;
      }
      const next = { ...opts };
      for (const [k, c] of Object.entries(changes)) if (k in DEFAULTS) next[k] = c.newValue ?? DEFAULTS[k];
      if (!sameOpts(next, opts)) applyOpts(next);
    }
  }
  chrome.storage.onChanged.addListener(onStorageChanged);

  // Fallback relay: the service worker reports proxy failures (after it has
  // installed a per-tab bypass rule) and prehook — which can reach closed
  // shadow roots — re-requests the affected elements once.
  function onRuntimeMessage(msg) {
    if (destroyed || !msg || msg.type !== "bh-retry" || !Array.isArray(msg.items)) return;
    const items = msg.items
      .filter(it => it && typeof it.original === "string")
      .map(it => ({ original: it.original, proxyUrl: typeof it.proxyUrl === "string" ? it.proxyUrl : "" }));
    for (const it of items) markUrlFailed(stripHash(it.original));
    if (items.length) {
      // The bypass rules are confirmed at this point: restore pending elements
      // now instead of waiting for the safety timeout. Only this world's own
      // claims (pending timers) are restored — never the other world's.
      const originals = new Set(items.map(it => stripHash(it.original)));
      try {
        document.querySelectorAll("img").forEach(el => {
          if (!fallbackTimers.has(el)) return; // not claimed by this world
          const meta = fallbackMeta.get(el);
          if (!meta) return;
          for (const o of originals) {
            if (metaMatchesOriginal(meta, o)) { restoreOriginal(el, meta); break; }
          }
        });
      } catch {}
      sendToPrehook({ kind: "retry", items });
    }
  }
  try { chrome.runtime.onMessage.addListener(onRuntimeMessage); } catch {}

  window.addEventListener("pagehide", e => {
    if (e.persisted) return;
    stop();
  });
})();

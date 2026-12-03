# Bandwidth Guardian

An MV3 browser extension that routes eligible images through your own
[bandwidth-hero-compatible-proxy](https://github.com/anT0ny54/bhp2), recompressing
them (quality cap, optional grayscale, max-width downscale) before they reach
the browser — and optionally sends `Save-Data: on` with requests.

**Privacy:** the extension contains no analytics, no tracking pixels and no
telemetry of any kind. The only outbound traffic it generates is image data sent
to the compression proxy you configure yourself (plus one manual health-check
fetch when you press "Test" next to the proxy URL on the settings page). No browsing data is
collected, logged or shared by the extension itself.

## Platform support

**Chrome / Chromium-based browsers only** (Chrome, Edge, Brave, Opera, Arc,
Cromite, …). Minimum Chrome version: **128** (uses DNR response-header
matching). Firefox is **not** supported: MV3 `background.service_worker` and the
DNR features used here are Chromium-only, so the manifest no longer ships a
`browser_specific_settings.gecko` block.

## What gets proxied

Only **strictly detected image types** are ever treated as images for usage
statistics:

| Type | MIME |
|---|---|
| JPEG | `image/jpeg` |
| PNG | `image/png` |
| WebP | `image/webp` |
| GIF | `image/gif` |
| TIFF | `image/tiff` |
| JPEG XL | `image/jxl` |

Usage statistics are counted only for proxy responses whose actual
`Content-Type` is one of the above. Favicons, `.ico`, `.svg`,
excluded domains and private-network hosts are never proxied.

## How it works

Interception happens in two layers, so an image request is rewritten exactly
once and before Chrome starts it. Shared settings defaults and the
settings-equality helper live in one frozen, classic `defaults.js`; the service
worker imports it, the isolated content script receives it before `content.js`,
and the extension pages load it before their module scripts.

1. **Network layer (primary), `service-worker.js`.** A declarativeNetRequest
   `redirect` rule (`regexFilter ^https?://.+`, resource type `image`, plus
   `object` requests whose URL ends in an image extension) rewrites every image
   request to
   `<proxy>?jpeg=0&bw=N&quality=N[&max_width=N]&url=<original, unencoded>`
   inside the browser's network stack, **before any connection or DNS lookup to
   the original host**. It covers every way a page can ask for an image:
   `<img>`, `srcset`/`<picture>`, preload links, lazy loaders, all CSS
   (inline, same-origin, cross-origin, `@import`, pseudo-elements,
   `image-set()`), shadow roots, SVG `<image>`, video posters, `new Image()`
   attached to the document.
   The raw `url=` form relies on the bandwidth-hero-proxy2 contract: an
   unencoded `url` starting with `http` is taken verbatim up to the first
   `&quality=`, `&l=`, `&bw=`, `&jpeg=` or `&max_width=`.
   - **No duplicate proxying:** an allow rule with higher priority matches the
     proxy origin itself, so a proxied URL is never redirected again.
   - **Exemptions** (higher priority than the redirect): excluded domains
     (both as request host and page/initiator), favicons, `.ico`/`.svg`,
     `data:`/`blob:` (never matched), localhost,
     `*.local`, single-label intranet hosts, private/link-local IPv4 and IPv6
     literals (including IPv4-mapped IPv6 and the full `fe80::/10` link-local
     range; a public proxy cannot reach them).
   - **Conflict URLs:** URLs containing `&quality=`, `&l=`, `&bw=`, `&jpeg=` or
     `&max_width=` (matched case-insensitively by explicitly configured DNR
     regex rules) would
     be truncated by the raw contract, so the network rule skips them and the
     DOM layer proxies them URL-encoded on supported DOM surfaces (`src`,
     `srcset`, image preloads and inline `style` attributes, including observed
     attached shadow roots and open declarative shadow roots). Conflict URLs
     originating only in stylesheet/CSSOM rules cannot be rewritten by these
     DOM hooks and remain direct; ordinary stylesheet and CSSOM URLs still use
     the network redirect.
2. **DOM layer, `prehook.js` (MAIN world, `document_start`) and `content.js`.**
   Intercepts supported image `src`/`srcset` setters, preload-link `href`/`imagesrcset`
   attributes, and `url()` references in inline `style` attributes (including
   background, border-image, list-style, mask and cursor declarations). The
   MAIN-world observer also tracks style-attribute changes in attached open and
   closed shadow roots and discovers open declarative roots inserted into the
   document. The network layer covers posters, SVG `<image>`, objects/embeds,
   CSSOM rules and stylesheet requests. It handles ordinary requests; the DOM
   layer handles conflict URLs
   on supported surfaces and hands everything else
   to the network layer untouched (so nothing is wrapped twice). If Chrome
   rejects the network rule, the DOM layer provides best-effort fallback for
   observed `<img>`/`<source>` setters and parser insertions, image preloads, and
   `url()` references in inline `style` attributes. That fallback cannot
   replace network-layer coverage for every mechanism (in particular cross-origin stylesheets, CSSOM-generated
   CSS images, SVG `<image>`, video posters, and `<object>`/`<embed>`). Full
   coverage requires the DNR rules to install successfully. Private/intranet and
   excluded-host exemptions still apply in DOM fallback mode.

   Until settings reach the MAIN-world script, a conflict URL inside an inline
   `style` attribute is not left to load. Its `url()` is replaced by an inert
   `data:` placeholder that encodes the original URL, and the element waits.
   Once settings arrive the original is rebuilt and proxied once; if compression is
   disabled, the page's own URL is restored and loads directly. Other declarations
   are never changed while the element waits.

   `prehook.js` and `content.js` intentionally keep small URL-classification and
   parsing helpers in sync: Chrome runs them in separate MAIN and isolated
   JavaScript worlds, so they cannot import one shared runtime implementation.
   The simulation suite checks their shared skip/conflict patterns and exercises
   the srcset parser in both worlds.

### Fallback, loops and the circuit breaker

- A proxied request that fails (HTTP error, wrong type, network error) is
  reported by `webRequest`; the original URL gets an **exact-match per-tab
  session bypass rule** and the page is asked to re-request that one URL
  **directly, once** (`<img>`, `<picture>`, poster, SVG `<image>`,
  `<object>/<embed>`, inline style-attribute `url()` values (`URL(...)` matching
  is case-insensitive), same-origin CSS rules; cross-origin
  `<link>` sheets are reloaded once when the URL was not found anywhere
  accessible). URLs containing DNR filter metacharacters use an escaped regex
  match rather than a wildcard-prone URL filter, subject to browser rule size
  and quota limits. The bypass list is also given to new documents in that tab,
  so a reload does not try the proxy again. Bypass matching is case-sensitive,
  so a bypass for one URL can never match a different-cased path of the same
  host.
  Retry bookkeeping is committed only after the DNR update confirms the exact
  bypass; failed updates leave the URL eligible for a later retry. The failed
  URL is then broadcast to every frame in the tab, matching the tab-wide bypass
  scope, and the complete bounded bypass list is supplied to newly loaded
  documents. Requests without a valid tab ID are not given a global bypass.
  The worker first enumerates existing session rules after startup; if that read
  fails, it skips the bypass operation and retries enumeration on the next queued
  operation rather than assuming an empty ruleset or reusing a possibly occupied
  rule ID. Plain and escaped-regex filters are preflighted against the same
  conservative size limit before submission. Bypass rules are removed when the
  tab closes.
  The extension keeps at most 3,000 live bypass rules globally across all tabs.
  Each rule remains scoped to its own tab; when the global table is full, the
  oldest rule across all tabs is evicted.
  The retry always names the original URL: an attribute that still holds a
  proxy URL is mapped back to its original before it is re-set, so a retry can
  never go through the proxy again.
  A failed element is guarded per URL rather than permanently: when a page
  reuses an image node for a different source, including while a retry is still
  pending, its stale fallback markers, metadata and timers are cleared in both
  execution worlds. Timer ownership checks prevent a cancelled callback already
  queued by the browser from restoring over the newer source. When a page sets
  `src` after `srcset` (a common lazy-loader order), the original `srcset`
  recorded for the element is kept, so a failed restore never reinstates proxy
  URLs into `srcset`.
- If the proxy itself becomes unreachable (2 connection-level failures within
  a rolling 10-second window), image redirects are suspended for 40 seconds so
  pages load images directly; an alarm then resumes proxying automatically. If
  the suspension state cannot be read from session storage, that rule refresh
  also keeps redirects off and schedules a separate, backoff-limited refresh
  until the state can be read safely. If writing the suspension fails, the
  worker establishes a fail-safe deadline in memory before attempting the
  storage write, so concurrent rule refreshes cannot treat an empty storage
  value as an expired breaker. If the write fails, the resume alarm rebuilds
  rules when the cooldown expires, including after a service-worker restart.
  Overlapping breaker openings serialize session writes and expiry removals: a new
  cooldown waits for an in-flight removal, and the latest extended deadline is
  persisted after the active storage operation settles. The resume alarm is always
  scheduled against that same latest deadline. Alarm setup handles both
  synchronous API errors and rejected Promise results.
  Every rule refresh checks the persisted and in-memory deadlines; after a worker
  restart, it also checks the pending resume alarm when the session key is absent,
  so a settings event cannot re-enable proxying during the remaining cooldown.
  Only recognized Chromium transport, DNS and proxy-path errors count
  (for example `ERR_CONNECTION_REFUSED`, `ERR_CONNECTION_TIMED_OUT`,
  `ERR_PROXY_CONNECTION_FAILED`, `ERR_SOCKS_CONNECTION_FAILED` and
  `ERR_NAME_NOT_RESOLVED`). TLS/certificate,
  CSP/policy, upstream-tunnel, generic and other unrecognized errors can still
  trigger direct fallback for the affected image, but never open the global
  breaker. HTTP error responses (including 429, 503 and 520–530) and
  ORB/response-blocking errors also use per-image direct fallback only. Any
  completed HTTP response, including an error status, confirms the proxy was
  reachable and resets the failure window.
- Usage statistics are counted only from successful proxy responses of the
  strict image types above; failed and fallback requests are never counted.
  A successful response with no `Content-Type` is left unclassified: it is not
  counted and is not automatically retried just because its MIME type is
  unknown. An explicit non-image `Content-Type` triggers direct fallback.

While compression is active, both interception layers also set `loading="lazy"` on images. An image with no `loading` attribute gets one, and a script-set `loading` value other than `eager` is stored as `lazy`, so offscreen images are requested only as they approach the viewport. An explicit `loading="eager"` is kept, and sites that use their own lazy-loader attributes (`data-src`, `data-srcset` and similar) keep them untouched until their loader promotes a URL. Disabling compression, or leaving the page excluded, restores the page's own `loading` behaviour for new images.

`service-worker.js` also injects `Save-Data: on` and strips CSP only while the
proxy is valid, enabled, and not temporarily suspended by the circuit breaker
(only on documents whose CSP references `img-src`/`default-src`). Excluded
domains are excluded both as resource hosts and as request initiators, so an
excluded page also preserves CSP on embedded subframes hosted elsewhere. CSP
remains intact while the breaker is open. **Security impact:** when a response
matches, Chromium's DNR `remove`
operation removes **all `Content-Security-Policy` response-header entries** for
that response—not just the matching `img-src`/`default-src` policy or directive.
Other CSP headers and unrelated protections such as `script-src` and
`frame-ancestors` are removed too. This is a broad policy trade-off; exclude
sites whose CSP protections must remain intact. If
Chrome rejects response-header matching during rule setup, the extension
preserves CSP rather than removing it from every document; a restrictive policy
can then block the proxy on that browser configuration.

## Settings

| Setting | Default | Notes |
|---|---|---|
| `enabled` | `true` | Master switch for image compression |
| `saveData` | `true` | Send `Save-Data: on` on requests (applies even when compression is off) |
| `proxyBase` | `""` | HTTP(S) proxy URL; must not already contain the reserved `url` query parameter. Empty = no proxy configured (nothing is compressed). |
| `quality` | `60` | 1–100 |
| `grayscale` | `true` | Server-side grayscale (`bw=1`) |
| `maxWidth` | `768` | `0` = no limit |
| `excludeDomains` | `""` | Comma/space/newline separated (any whitespace); subdomains match; only plain hostnames count (letters, digits and inner hyphens per label). Entries with ports, wildcards, underscores or other characters are ignored by every layer, and the popup shows such a site as not available rather than excluded |

Settings changed on one surface (popup vs. options page) stay in sync on the
other. Popup and options-page startup reads are revision-guarded: a delayed
initial read fills only settings that have not changed since it began, so a
newer cross-page update or unsaved edit is not rolled back. The popup also
ignores stale active-tab lookups, shows an unavailable state instead of stale
site data when a lookup fails, and aborts an exclusion toggle if the active site
changes while its storage read is pending. The options page ignores an old
startup stats snapshot after a newer live counter update. Save waits for a
successful initial settings read before it can write, preventing a quick click
from replacing stored values with the page's HTML defaults. When saving, the
options page samples its controls after the asynchronous baseline read so
cross-page updates received during that read are included. A newer cross-page
setting received while `storage.sync.set()` is pending wins over the older
submitted value; the page reload decision is based on that final committed
snapshot. Edits made locally while the storage write itself is pending remain
visible and marked unsaved when the older save completes; its completion cannot
clear or normalize newer user edits. Only one options-page save can write at a
time, and storage read/write failures leave unsaved values intact and show an
error instead of silently clearing them. The Proxy Test action is also locked
while Reset defaults is running, and a test that finishes during reset cannot
re-enable its button prematurely. Auto-saved switch changes are serialized; a
failed toggle restores the latest stored value when it can be read. Reset
defaults invalidates older toggle-recovery callbacks, waits for queued switch
writes, cannot overlap a Save, and temporarily disables setting controls until
defaults have been reloaded. Reset also invalidates the original startup settings
snapshot before its first asynchronous wait, so a delayed pre-reset read cannot
repaint old values after defaults are committed. If the reset write fails, the
page reloads persisted switch values while preserving dirty text and preset edits.
A failed reset reports the error without clearing unsaved edits.
Popup settings and site-exclusion reads/writes also report storage errors.
These write actions share a short lock that disables writable popup controls,
preventing rapid changes from issuing overlapping storage writes. When the lock
is released, the site-exclusion action is re-enabled only for a valid web
hostname; an invalid hostname stays unavailable even after an unrelated setting
write completes. Failed
optimistic settings changes are rolled back only when no newer cross-page setting
has arrived, and unrelated sync keys are ignored. If a boolean setting key is
removed from sync storage, the settings page restores its shared default rather
than interpreting the missing value as `false`. An unavailable settings read
is reported while stats loading is settled independently. The options page
reloads the tab that
opened it after a save that changed a value. The service
worker only reacts to `storage.sync` changes for the settings keys it manages,
so unrelated sync
writes never trigger rule refreshes, and the `webRequest` observer is
re-registered only when the proxy origin changes.
The service worker serializes updates to its local `bhRuntime` mirror and only
records a state as published after storage confirms it. If a local-storage read
or write fails, the newest desired state stays pending and a dedicated Chrome
alarm retries it with exponential backoff (30 seconds up to 10 minutes). A
confirmed publication clears the retry alarm and resets the delay. A newer
transition (including a return to the last confirmed state) supersedes stale
work without allowing callbacks to reorder the final stored state.

A quality or max-width value that is not one of the preset buttons is shown
with a per-group "Custom" badge on the popup and the settings page, instead of
highlighting a nearby preset. Custom max-width values must be non-negative whole
pixels; values beyond JavaScript's safe-integer range are rejected rather than
silently rounded. If a content script cannot read its local settings mirror, it
falls back to synced settings in memory; if both reads fail, that document
disables DOM-side rewriting rather than crashing or guessing that interception
is safe. A sync-settings change that arrives before startup finishes uses the
same error-checked read path and merges the shared defaults before applying it,
so a transient read failure cannot pass an empty settings value into the
interceptor. Only the service worker writes the shared local mirror, avoiding
per-frame write storms during a cold start. Revision checks also discard older
local/sync snapshots when a newer change arrives during startup. Concurrent
reads for the same revision are coalesced, so stale callbacks cannot roll
settings or runtime state backwards or write the local mirror more than once.
Partial local settings and runtime mirror events are normalized with their
respective defaults before they reach the interceptor.
If the service worker cannot read synced settings, it keeps the last known local
mirror and installed network rules, does not treat the failure as missing user
preferences, and schedules a Chrome alarm to retry settings initialization,
mirroring and rule refresh after the minimum 30-second alarm interval. Its
`webRequest` observer is registered synchronously when the worker starts (as
required for MV3 event delivery), initially for image/object requests across
URLs; once settings load, the filter is narrowed to the configured proxy origin.
If the sync read fails, the worker restores that origin from the last confirmed
local mirror instead. Each settings-mirror read carries a revision: stale sync
callbacks are discarded, local mirror writes are serialized, and only the newest
queued snapshot is committed. Repeated local-mirror observer restore requests
are coalesced, and a pending restore is invalidated when a newer sync snapshot
succeeds, preventing an old proxy origin from being registered after a settings
change. A failed newer read does not cancel a previously confirmed snapshot's
pending mirror write; once a trusted sync or local recovery snapshot has
configured the observer, later read failures retain that last-known origin
instead of reapplying an older mirror. Icon updates use the same
latest-request guard, so out-of-order storage callbacks cannot leave the toolbar
icon in an older state.

## Interception coverage and tests

| Image mechanism | How it is covered | Browser test |
|---|---|---|
| `<img src>`, JS-assigned, `setAttribute`, `innerHTML`, URL changes, mutation bursts | Network redirect; DOM layer for conflict URLs | 2,500-image burst, URL changes |
| `srcset`, `sizes`, `<picture>`, `<source>` | Network redirect applies to whichever candidate Chrome selects; DOM layer rewrites every candidate and keeps descriptors | viewport growth, media switching |
| `<link rel="preload" as="image">`, `imagesrcset` | Network redirect; preload and `<img>` share one proxied request | attribute changes, de-duplication |
| Lazy loading (`loading=lazy`, `data-src`, `data-srcset`, framework loaders) | The URL is redirected when the loader actually activates it | nothing requested early |
| Inline, same-origin, cross-origin and `@import` stylesheet backgrounds, multiple backgrounds, `image-set()`, `@media` | Network redirect (no CSSOM access needed, so cross-origin sheets are covered); DOM fallback rewrites remote inline-style URLs but preserves same-document fragment references such as `url(#mask)` | each case |
| CSS pseudo-elements `::before`/`::after` | Network redirect | computed-style + request check |
| Open, closed and declarative shadow roots | Network redirect; the MAIN-world DOM layer observes attached roots, discovers open declarative roots, and rewrites inline style-attribute URLs in those roots | all three, including conflict-query style attributes |
| SVG `<image href>` / `xlink:href` | Redirected; `<use>` sprite references and `.svg` files are left alone, fragments intact | fragments preserved |
| `<video poster>` | Redirected | poster renders |
| `<object>`/`<embed>` image URLs | Redirected only when the URL has an image extension; documents in `<object>` untouched | object/embed media test |
| `<canvas>` | Images drawn from proxied `<img>` are proxied; the proxy sends `Access-Control-Allow-Origin: *`, so `crossorigin="anonymous"` images stay untainted | |

Every browser test checks the actual URL Chrome requested (logged by a local
mock origin and mock proxy). Statistics assertions do not rely on the mock
server's own view of a response: they use Chrome's network events, captured over
the DevTools protocol. The extension itself counts a proxy response from its
`webRequest` completion event when the status is 2xx and the `Content-Type` is a
strict image type. That event can fire for a request that Chrome later reports
as cancelled, such as the `<picture>` fallback image that loses its source
selection after its bytes arrive. The browser test therefore allows for that
request: every recorded proxy response, including failed or unfinished ones, is
considered when deciding whether the counted total is acceptable. The count must
lie between the confirmed responses and the confirmed plus any ambiguous ones.

When `BHP2_DIR` points to a bandwidth-hero-proxy2 checkout, the mock
proxy uses that project's `getImageUrl()` implementation; otherwise it uses the
equivalent parser bundled in `tests/browser/server.cjs`. Assertions cover image
loading, fallback behaviour and duplicate proxy requests.
Further tests cover a 600-image responsive, lazy, infinite-scroll page with
viewport changes, dynamically loaded content, exclusions and private hosts,
page CSP, enable/disable and settings changes, statistics and the circuit
breaker.

### Running the tests

```sh
# Unit/simulation tests (no browser needed)
node --test tests/interception-simulation.test.cjs

# Real-Chrome tests
npm i --no-save playwright-core
npx playwright-core install chromium          # or use an existing Chrome/Chromium
git clone https://github.com/anT0ny54/bhp2 ../bhp2   # optional: real URL parser
CHROME_PATH="$(node -e "console.log(require('playwright-core').chromium.executablePath())")" \
BHP2_DIR=../bhp2 node --test --test-concurrency=1 \
  tests/interception-simulation.test.cjs tests/browser/interception.browser.test.cjs
```

Pass the test files explicitly: Node 21+ no longer accepts a bare `tests/`
directory for `node --test`. The browser harness removes Playwright's default
`--disable-extensions` argument before supplying the unpacked-extension flags;
without that override, Chromium starts without the extension and no service
worker is available to test. A simulation check verifies that `build.sh` is
executable when this project is the root of a POSIX Git checkout. It skips only
that mode assertion for source ZIPs (including archives extracted inside an
unrelated Git worktree), which may not carry a Git index or Unix mode metadata;
both CI jobs restore mode `755` after checkout, and `bash ./build.sh` remains
portable for archive extracts.
The simulation suite also covers the shared-default loading contract (including
restoring `enabled`, `grayscale` and `saveData` checkboxes to their shared defaults
when a sync key is removed), stale startup settings and stats snapshots across
the content script, service worker, popup and options page, stale proxy-observer
restores, popup tab lookup failures,
invalid tab URLs, exclusion clicks racing with tab changes, popup storage errors,
write-lock behavior (including invalid-host exclusion state) and failed optimistic writes, options saves waiting for
successful startup reads, cross-page updates and edits during pending writes,
reload decisions based on the final committed settings, Proxy Test/Reset
exclusion, reset/autosave queue ordering, reset invalidation of stale startup
snapshots and recovery callbacks, transient session-bypass initialization
failures, oversized bypass filters, DNR-failure retry bookkeeping, live-rule
state recovery, runtime-publication alarm retries, global bypass capacity across
tabs, reserved proxy query validation, safe custom-width validation,
case-insensitive CSS fallback, MAIN-world inline-style rewriting in observed shadow roots, pre-settings holding and restoration of conflict-URL inline styles, synchronous-throw recovery of the session-bypass initialization, same-document CSS/SVG fragment preservation in DOM fallback and retry scanning, unique IDs across all extension and browser HTML
pages, static popup/settings selectors that resolve against their markup, and one exclusion hostname rule shared by the network rules, both DOM layers and the popup (a regression test runs the same input through each layer).
The browser suite skips unless both `playwright-core` and a valid `CHROME_PATH`
are available. A skipped suite means no real-browser checks ran; it is not a passing
browser result. CI installs both prerequisites before running the browser suite.
Each run uses an isolated temporary Chromium profile and removes it during teardown,
including when the test assertions or browser/server shutdown fail. Popup quality
presets and the Reload button share one active-tab reload path; it treats tab IDs as
nullable values rather than truthy flags.
The simulation suite also locks down the proxy-response boundary
for missing `Content-Type` headers: unknown MIME types are not counted or
retried solely because the header is absent.

### Known limits

- Requests Chrome does not classify as `image` are not proxied: `fetch()`/XHR
  image downloads, images fetched by a page's own service worker (untested),
  media Chrome loads as `media`, and `blob:`/`data:` URLs.
- `crossorigin="use-credentials"` images fail through the proxy (credentialed
  CORS cannot use `Access-Control-Allow-Origin: *`) and Chrome reports no
  network error for it, so no automatic fallback occurs. Exclude such sites.
- Same-origin images become cross-origin through the proxy; a canvas drawing
  them without `crossorigin` becomes tainted for `getImageData()`/`toDataURL()`.
- Conflict URLs (containing `&quality=` and similar) are proxied by the DOM
  layer only when referenced through supported DOM attributes or inline `style`
  attributes. Inline style attributes in observed open/closed attached shadow
  roots and open declarative roots are included; URLs in stylesheet CSSOM rules
  still load directly when they match a conflict parameter.
- If declarativeNetRequest rules cannot be installed, fallback coverage is
  intentionally best-effort and does not include every network-only mechanism
  (see **How it works**); full interception requires a compatible Chromium build
  with the extension's network rules installed.
- Fallback can't re-request images inside closed declarative shadow roots or
  `new Image()` objects not attached to the document; a reload loads them
  directly because the bypass rule is already installed.
- Browser-internal pages, the Web Store and other extensions' pages are never
  touched by Chrome.

## Stats

Processed images, bytes processed and bytes saved are read from the proxy's
response headers. Numeric byte headers must be complete, non-negative safe
integers; malformed or out-of-range values are ignored. Received bytes use the
proxy's compressed-size header first, then `Content-Length` when available, and
only infer a value from the original-size/saved-bytes pair when neither measured
size is available. When the original-size header is available, reported savings
are capped at original bytes minus received bytes. Pending counters are briefly
coalesced, then written to a small recovery journal (`statsPending`); the normal
batch flush commits the totals
and clears that journal in one storage write. A failed batch read or
commit restores the in-memory delta to the pending queue rather than dropping it.
Failed journal writes are retried with capped exponential backoff. While a
journal write or retry is pending, the normal flush waits without repeatedly
polling; a successful journal write then resumes the flush. A failed startup
read is retried before new journal writes are enabled, so an older recovery
snapshot cannot be overwritten. If the MV3 worker restarts before a
batch is flushed, startup recovery merges the journal into the saved totals. The **Reset stats** button clears both
the totals and the journal.

## Build

```sh
bash ./build.sh
```

The build stages the shipped files, syntax-checks the JavaScript, validates the
manifest (MV3, Chrome-only), normalizes packaged file modes, and writes a
reproducible `bandwidth-guardian-<version>.zip`. Entries are sorted and use a fixed
timestamp with UTC ZIP time encoding, so the same source tree produces identical
archive bytes regardless of the build machine's local time zone. `build.sh` is
executable in POSIX checkouts, and the CI test/build jobs normalize its mode to `755` after
checkout. Use `bash ./build.sh` when extracting a source archive that does not
preserve Unix executable metadata.

Releasing is handled by `.github/workflows/build.yml`. Pull requests targeting
`main` run the same test and build jobs, but never publish a release. Pushes to
`main` and manual workflow dispatches on `main` build the extension and publish
the manifest version. A manual dispatch from another branch still runs the test
and build jobs but cannot create or replace a release. If a release for the
manifest version does not exist, the workflow creates it; if it already exists,
it replaces the release asset.

The package, Actions artifact and release asset names all use one validated
version read from `manifest.json` by `build.sh`. In CI, the build script writes
that same version to the step output only after the ZIP passes its integrity
checks; the artifact upload and release jobs consume that output instead of
parsing the manifest independently. This keeps the ZIP name, embedded manifest,
Actions artifact and release tag in sync.

To publish a new version, edit only the `version` field in `manifest.json` to a
valid three-part version using ASCII decimal digits (for example, `0.2.9`),
then push the change to `main`. Each component must be between `0` and `65535`,
and the version cannot be `0.0.0`; these limits keep the package valid for
Chrome and the Chrome Web Store. No workflow or ZIP filename needs a matching
manual edit. Invalid versions fail the build before a release version is
exported. Keep the current manifest version for maintenance-only changes, and
bump it only when publishing
a distinct release.

The build workflow token is read-only by default for the test and build jobs;
only the release job receives `contents: write` to publish the ZIP. This keeps
write access out of jobs that install and execute test-time dependencies. The
separate Keep-Fork-Alive workflow grants `contents: write` only to its commit
job, not at workflow scope.

See [Fallback, loops and the circuit breaker](#fallback-loops-and-the-circuit-breaker)
for the failure classification, two-in-10-seconds threshold and 40-second
automatic resume behavior.

## 🔗 Related projects (not part of this repository)

The services below are maintained separately and are **not** part of this
repository, its build pipeline, or its release cycle. They are listed here for
convenience only; listing them does not configure the browser to use them.

### 🌐 Free DNS Services

High-performance DNS utilizing HaGeZi Blocklists (Multi Pro + TIF).

| Blocklist | DNS-over-HTTPS (DoH) |
| :--- | :--- |
| Multi Pro + TIF | `https://freedns.koyeb.app/dns-query` (Recommended) |
| Multi Pro + TIF | `https://dns.mydoh.workers.dev/dns-query` (Recommended) |
| Multi Pro + TIF | `https://dns-pi.vercel.app/api/doh/dns-query` (Recommended) |
| Multi Pro + TIF | `https://dnssix.netlify.app/api/doh/dns-query` |
| Multi Pro + TIF | `https://dns-93aca.containers.snapdeploy.app/dns-query` |
| Multi Pro + TIF | `https://doh-93aca.containers.snapdeploy.app/dns-query` |

### ⚡ Bandwidth Hero Server

A lightweight image optimization proxy designed to slash bandwidth usage and
accelerate web browsing.

Bandwidth Hero Server fetches remote images, compresses them on the fly, and
delivers optimized versions to the client. This significantly reduces data
consumption while improving page load performance.

🖥️ **Live Demo:** [Bandwidth Hero](https://bhserv.netlify.app/).

## Supporting the Project

If you find this project useful, donations are appreciated:

- **Bitcoin**: `1HntwKxyqGCfnSGvGLMUTRAqLnTvLarAQP`

## License

See [`LICENSE`](LICENSE).

## Changelog

See [`CHANGELOG.md`](CHANGELOG.md).

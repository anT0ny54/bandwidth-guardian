# Bandwidth Guardian

An MV3 browser extension that routes eligible images through your own
[bandwidth-hero-compatible proxy](https://github.com/anT0ny54/bhp2), which
recompresses them (quality cap, optional grayscale, max-width downscale) before
they reach the browser. It can also send `Save-Data: on` with requests.

**Privacy:** the extension has no analytics, tracking pixels or telemetry. Its
only outbound traffic is image data sent to the proxy you configure, plus one
health-check request when you press **Test** next to the proxy URL. It does not
collect, log or share browsing data.

## Platform support

**Chrome and Chromium-based browsers only** (Chrome, Edge, Brave, Opera, Arc,
Cromite and similar). Minimum version: **Chrome 128**, which is needed for DNR
response-header matching. Firefox is not supported: the manifest uses an MV3
`background.service_worker` and DNR features that are Chromium-only.

## What gets proxied

Only strictly detected raster types count as images for statistics:

| Type | MIME |
|---|---|
| JPEG | `image/jpeg` |
| PNG | `image/png` |
| WebP | `image/webp` |
| GIF | `image/gif` |
| TIFF | `image/tiff` |
| JPEG XL | `image/jxl` |

A favicon is a URL whose last path segment starts with `favicon` (for example
`/favicon.ico` or `/img/favicon-32.png`). Favicon files, `.ico` and `.svg` files,
excluded domains and private-network hosts are never proxied. A photo inside a
folder whose name starts with `favicon` is still proxied.

## How it works

Interception has two layers. The network layer rewrites eligible requests inside
Chrome's network stack. The MAIN-world layer intercepts JavaScript-set URLs
synchronously; parser-created conflict URLs are discovered after insertion and
may start one direct request before the DOM observer rewrites them (see
[Known limits](#known-limits)).

**1. Network layer (primary): `service-worker.js`.** A declarativeNetRequest
redirect rule sends image requests (resource type `image`, plus `object` requests
whose URL ends in an image extension) to
`<proxy>?jpeg=0&bw=N&quality=N[&max_width=N]&url=<original, unencoded>`. The
redirect happens inside the network stack, before any DNS lookup or connection
to the original host. It covers `<img>`, `srcset` and `<picture>`, preload links,
lazy loaders, CSS (inline, same-origin, cross-origin, `@import`, pseudo-elements,
`image-set()`), shadow roots, SVG `<image>`, video posters and `new Image()`.

The raw `url=` form relies on the bandwidth-hero-proxy2 contract: an unencoded
`url` beginning with `http` is read verbatim up to the first `&quality=`, `&l=`,
`&bw=`, `&jpeg=` or `&max_width=`. Rules that protect this:

- **No duplicate proxying.** A higher-priority allow rule matches the proxy origin,
  so a proxied URL is never redirected again.
- **Exemptions.** Excluded domains are conditions on the redirect rule itself. They
  are matched on both the request host and the page or frame initiator, and in
  `about:blank` and `srcdoc` frames the inherited origin is used, the same as the
  DOM layers. Favicons, `.ico`/`.svg`, localhost, `*.localhost`, `*.local`,
  single-label hosts and private or link-local IPv4 and IPv6 literals (including
  IPv4-mapped IPv6 and the full `fe80::/10` range) are exempted by higher-priority
  allow rules, because a public proxy cannot reach them. `data:` and `blob:` URLs
  are never matched at all, since the redirect pattern only matches `http(s)` URLs.
- **Conflict URLs.** URLs containing `&quality=`, `&l=`, `&bw=`, `&jpeg=` or
  `&max_width=` (matched case-insensitively) would be truncated by the raw
  contract. The network rule skips them, and the DOM layer proxies them with an
  encoded URL instead.

**2. DOM layer: `prehook.js` (MAIN world, `document_start`) and `content.js`
(isolated world).** This layer handles conflict URLs on supported surfaces and
the rare case where the redirect rule is not installed. It intercepts `src` and
`srcset` setters, `<source srcset>`, preload `href` and `imagesrcset`, and
`url()` references in inline `style` attributes, including attached open and
closed shadow roots and open declarative shadow roots. For any other URL it does
nothing, so nothing is proxied twice.

Until settings reach the MAIN-world script, a conflict URL in a `style` attribute
is replaced by an inert `data:` placeholder that encodes the original URL, and the
element waits. Once settings arrive the original is rebuilt and proxied once. If
compression is disabled, the page's own URL is restored. Other declarations are
never changed while an element waits.

If Chrome rejects the network rule, the DOM layer provides best-effort coverage
for `<img>`/`<source>` setters and parser insertions, image preloads and inline
`style` URLs. It cannot replace the network layer for cross-origin stylesheets,
CSSOM-generated images, SVG `<image>`, video posters or `<object>`/`<embed>`.
Full coverage needs the DNR rules to install.

The URL-classification patterns (favicons, conflict parameters, private hosts and
the exclusion rule) are declared once, in `defaults.js`. The service worker, the
isolated content script and the popup all load that file. `prehook.js` runs in the
page's MAIN world, where those names would be visible to the page, so it keeps
copies of the patterns and of the srcset parser instead. The simulation suite
checks each copy against `defaults.js` and checks that both DOM layers parse srcsets
the same way.

**Lazy loading.** While compression is active, the isolated-world script sets
`loading="lazy"` on `<img>` elements that have no `loading` attribute, and the
MAIN-world script stores a script-set value other than `eager` as `lazy`. An
explicit `eager` is kept. Before settings arrive, script-set `loading` values are
held and applied once they do. Sites with their own
lazy-loader attributes (`data-src`, `data-srcset` and similar) are left alone
until their loader promotes a URL. Disabling compression, or excluding the page,
restores the page's own `loading` behaviour for new images.

**Save-Data and CSP.** The service worker sends `Save-Data: on` whenever
`saveData` is enabled, even when compression is off. It removes CSP only while a
proxy is configured, enabled and not suspended by the circuit breaker, and only on
documents whose CSP mentions `img-src` or `default-src`.

> **Security impact.** When a response matches, Chromium's DNR `remove` operation
> removes **every** `Content-Security-Policy` response header, not just the
> `img-src`/`default-src` directive. `script-src` and `frame-ancestors` are removed
> too. This is a broad trade-off. Exclude sites whose CSP must stay intact. If Chrome
> rejects response-header matching during rule setup, CSP is preserved instead of
> being removed from every document. A restrictive policy can then block the proxy
> on that configuration.

## Fallback, loops and the circuit breaker

**Per-image fallback.** When a proxied request fails (HTTP error, wrong type or
network error), the worker installs a session bypass rule for exactly that
original URL in that tab. The page is then asked to re-request that one URL
directly, once. The bypass applies to `<img>`, `<picture>`, posters, SVG `<image>`,
`<object>`/`<embed>`, inline `style` URLs and same-origin CSS rules. A cross-origin
`<link>` stylesheet is reloaded once when the URL cannot be found in any
accessible rule.

- Bypass rules are scoped to their tab and removed when it closes. The
  extension holds at most 3,000 bypass rules across all tabs, evicting the oldest
  when full. Only confirmed rules trigger a retry, so a failed DNR update leaves
  the URL eligible for a later attempt.
- Requests without a valid tab ID never get a global bypass.
- A reloaded document receives the tab's bypass list, so it does not try the
  proxy again.
- A retry always names the original URL. An attribute still holding a proxy URL
  is mapped back first, so a retry cannot go through the proxy again.
- An element is guarded per URL, not permanently. If a page reuses an image node
  for a different source, the stale fallback state is cleared in both worlds.
- The failed-URL set in each world only grows for the lifetime of a document. A settings
  snapshot from the other world is merged into it, never used to replace it, so a failure
  recorded in one world is not forgotten.
- If `src` is set after `srcset` (a common lazy-loader order), the original
  `srcset` is kept, so a failed restore never puts proxy URLs back into it.

**Circuit breaker.** Two connection-level failures inside a rolling 10-second
window suspend image redirects for 40 seconds. An alarm then resumes proxying.
Only recognised transport, DNS and proxy-path errors count (for example
`ERR_CONNECTION_REFUSED`, `ERR_CONNECTION_TIMED_OUT`,
`ERR_PROXY_CONNECTION_FAILED`, `ERR_NAME_NOT_RESOLVED`). TLS, certificate, CSP,
policy, tunnel, ORB and other errors fall back per image without opening the
breaker. HTTP error responses (including 429, 503 and 520–530) also use per-image
fallback only. Any completed HTTP response proves the proxy is reachable and
resets the failure window.

The suspension is stored in `storage.session`, so a browser restart clears it. If
the suspension state cannot be read, rules stay off and a backoff-limited retry
runs. If the write fails, an in-memory deadline still holds, and the resume
alarm survives worker restarts.

## Settings

| Setting | Default | Notes |
|---|---|---|
| `enabled` | `true` | Master switch for compression |
| `saveData` | `true` | Sends `Save-Data: on`; applies even when compression is off |
| `proxyBase` | `""` | HTTP(S) proxy URL. It must not already contain a `url` query parameter. Empty means no proxy, so nothing is compressed. |
| `quality` | `60` | 1–100 |
| `grayscale` | `true` | Server-side grayscale (`bw=1`) |
| `maxWidth` | `768` | `0` means no limit |
| `excludeDomains` | `""` | Separated by commas, spaces or newlines. Subdomains match. Only plain hostnames count (letters, digits and inner hyphens per label). Entries with ports, wildcards or underscores are ignored by every layer, and the popup reports such a site as not available rather than excluded. Entries may overlap (for example `example.com` and `sub.example.com`); the popup's **Remove exclusion** removes every entry that covers the current site. |

**Sync across surfaces.** Popup and options page stay in sync with each other.
Startup reads are revision-guarded, so a delayed read never rolls back a newer
change or unsaved edit. Save waits for a successful initial read, so a quick
click cannot overwrite stored values with HTML defaults. Only one save writes at
a time. Storage failures leave unsaved values in place and show an error. Save
reloads the tab that opened Settings only when a saved value differs from the
stored one.

**Mirror.** The service worker is the only writer of the local settings mirror
(`bhOpts`) and the runtime-state mirror (`bhRuntime`). Writes are serialised, the
newest snapshot wins, and a failed read keeps the last known rules. A failed
publication is retried with a backoff alarm (30 seconds, up to 10 minutes).
Content scripts fall back to synced settings if the mirror cannot be read. If both
reads fail, DOM rewriting is disabled for that document.

**Custom values.** A quality or width that matches no preset shows a "Custom"
badge instead of highlighting a nearby preset. Custom widths must be non-negative
whole pixels within JavaScript's safe-integer range.

## Interception coverage

| Mechanism | How it is covered |
|---|---|
| `<img src>`, JS-assigned, `setAttribute`, `innerHTML`, URL changes, mutation bursts | Network redirect; DOM layer for conflict URLs |
| `srcset`, `sizes`, `<picture>`, `<source>` | Network redirect applies to the candidate Chrome selects; DOM layer rewrites every candidate and keeps descriptors |
| `<link rel="preload" as="image">`, `imagesrcset` | Network redirect; preload and `<img>` share one proxied request |
| Lazy loading (`loading=lazy`, `data-src`, `data-srcset`, framework loaders) | Redirected when the loader activates the URL |
| Inline, same-origin, cross-origin and `@import` CSS backgrounds, `image-set()`, `@media` | Network redirect. The DOM fallback keeps same-document fragments such as `url(#mask)` local. |
| `::before` / `::after` | Network redirect |
| Open, closed and declarative shadow roots | Network redirect; the MAIN-world layer rewrites inline `style` URLs in attached roots |
| SVG `<image href>` / `xlink:href` | Redirected. `<use>` sprite references and `.svg` files are left alone. |
| `<video poster>` | Redirected |
| `<object>` / `<embed>` image URLs | Redirected only when the URL has an image extension. Documents are never proxied. |
| `<canvas>` | Images drawn from proxied `<img>` elements. The proxy sends `Access-Control-Allow-Origin: *`, so `crossorigin="anonymous"` images stay untainted. |

## Stats

Processed images, bytes processed and bytes saved come from the proxy's response
headers. Only complete, non-negative safe integers are accepted. Received bytes
come from the compressed-size header, then `Content-Length`. They are inferred
from the original and saved sizes only when neither is present. Savings are
capped at original bytes minus received bytes.

Counters are batched, and a small crash-recovery journal (`statsPending`) is
committed with each batch in one atomic write. A failed read or commit restores
the in-memory delta, and a failed journal write is retried with capped backoff.
If the worker restarts mid-batch, startup recovery merges the journal into the
totals. **Reset stats** clears both the totals and the journal.

Only successful strict-image proxy responses are counted. Failed and fallback
requests are never counted. A response with no `Content-Type` is not counted and
is not retried because of it.

## Tests

CI runs on Node.js 24. Use Node.js 24 for release-equivalent local test runs.
The simulation suite (131 tests) passed on Node.js 22.16.0 in the maintenance review:
131 passed, zero failed and zero skipped. It includes the favicon exemption regression,
settings/storage race coverage, and the browser mock-server check that rejected upstream
requests become HTTP 500 responses. The 2027-01-02 full-tree audit re-read all 42 project
files in the merged original, v2 and v4 tree. It removed an unused `windowListeners` map
from the simulation harness; no shipped functions, assets or fixtures were safely removable,
and no runtime changes were justified. MAIN-world and isolated-world copies remain necessary.
The real-browser suite was not run: Chromium 144 is
installed in the review environment, but `playwright-core` is unavailable. Node correctly
skips that suite when the Playwright dependency is missing. A skipped suite is not a
passing result; CI installs Playwright and Chrome for Testing and must run it before release.
Pass test files explicitly, because Node 21+ no longer accepts a bare `tests/`
directory.

```sh
# Simulation and unit tests (no browser needed)
node --test tests/interception-simulation.test.cjs

# Real-browser tests
npm i --no-save playwright-core
npx playwright-core install chromium          # Chrome for Testing
# On Linux, add --with-deps to install the browser's OS dependencies too:
# npx playwright-core install --with-deps chromium

# Playwright's downloaded Chrome for Testing:
CHROME_PATH="$(node -e "console.log(require('playwright-core').chromium.executablePath())")" \
  node --test --test-concurrency=1 tests/browser/interception.browser.test.cjs

# Or an existing Chrome for Testing / Chromium executable (not branded Chrome):
CHROME_PATH=/path/to/chrome-for-testing-or-chromium \
  node --test --test-concurrency=1 tests/browser/interception.browser.test.cjs

# Full CI-equivalent run: both suites, serially (requires the browser setup above)
CHROME_PATH=/path/to/chrome-for-testing-or-chromium \
  node --test --test-concurrency=1 \
    tests/interception-simulation.test.cjs \
    tests/browser/interception.browser.test.cjs

# Optional: exercise bhp2's real getImageUrl() instead of the built-in parser
# git clone https://github.com/anT0ny54/bhp2 ../bhp2
# ...and add BHP2_DIR=../bhp2 to either browser command.
```

- The simulation suite runs against the shipped sources. It covers the shared
  defaults, storage recovery, popup and options races, the breaker, the stats
  journal, the DNR rule shapes and the build and release contracts.
- The browser suite drives real Chrome against a local mock origin and mock
  proxy. It checks the URLs the browser actually requested, using DevTools
  network events. It requires both `playwright-core` and a valid Chrome for
  Testing/Chromium executable selected by `CHROME_PATH`; a system browser alone
  is not enough. If either dependency is missing, Node reports the browser suite
  as skipped. **A skipped suite is not a passing result.** CI installs both
  before running it.
- The browser harness removes Playwright's default `--disable-extensions` switch.
  Without that, Chromium starts without the extension. Use Chrome for Testing or
  Chromium. Branded Chrome ignores the extension-loading flag.
- Each browser run uses a temporary profile and removes it on teardown, even if
  an assertion or shutdown fails.

## Known limits

- Requests Chrome does not classify as `image` are not proxied: `fetch()` and XHR
  downloads, media loaded as `media`, and `blob:` and `data:` URLs. Images fetched
  by a page's own service worker are untested.
- `crossorigin="use-credentials"` images fail through the proxy, because credentialed
  CORS cannot use `Access-Control-Allow-Origin: *`. Chrome reports no network error,
  so no automatic fallback occurs. Exclude such sites.
- Same-origin images become cross-origin through the proxy. A canvas that draws
  them without `crossorigin` is tainted for `getImageData()` and `toDataURL()`.
- Conflict URLs are proxied by the DOM layer only through supported DOM attributes
  and inline `style` attributes. A parser-created conflict URL can begin one direct
  original-host request before the mutation observer rewrites it; JavaScript-set URLs
  are intercepted synchronously. URLs in stylesheet CSSOM rules that match a conflict
  parameter still load directly.
- If DNR rules cannot be installed, coverage is best-effort. It does not include
  every network-only mechanism.
- Images inside closed declarative shadow roots, and `new Image()` objects not
  attached to the document, cannot be re-requested by the fallback. A reload loads
  them directly because the bypass rule already exists.
- Browser-internal pages, the Web Store and other extensions' pages are never
  touched by Chrome.
- A URL longer than about 1,900 characters cannot get a per-tab bypass rule. If its
  proxy response fails, the image is not retried directly and may stay broken.

## Build

```sh
bash ./build.sh
```

The build stages the shipped files, syntax-checks the JavaScript (classic
scripts as classic, `popup.js` and `options.js` as ES modules), validates the
manifest (MV3, Chrome-only), normalises file modes and writes a reproducible
`bandwidth-guardian-<version>.zip`. Entries are sorted and use a fixed timestamp
with UTC encoding, so the same source produces identical bytes on any machine.
Use `bash ./build.sh` when extracting a source archive that does not keep Unix
executable bits.

**Releases.** `.github/workflows/build.yml` runs the tests and builds the package
for pull requests and pushes to `main`. A push to `main` (or a manual dispatch
from `main`) also publishes a GitHub release for the manifest version. A release
that already exists gets its asset replaced. Pull requests and other branches
never create or replace a release.

**Versioning.** The version is read from `manifest.json` by `build.sh`, and it
names the ZIP, the Actions artifact and the release tag. To publish a new version,
change only `version` in `manifest.json`. Each component must be an ASCII integer
from `0` to `65535`, and `0.0.0` is rejected. Keep the current version for
maintenance-only changes.

**Permissions.** Test and build jobs get read-only repository access. Only the
release job receives `contents: write`. The keep-alive workflow grants write
access to its commit job only.

## Related projects

These services are maintained separately. They are not part of this repository,
its build or its release cycle. Listing them does not configure the browser to use
them.

**Free DNS services.** High-performance DNS using the HaGeZi blocklists
(Multi Pro + TIF).

| Blocklist | DNS-over-HTTPS (DoH) |
| :--- | :--- |
| Multi Pro + TIF | `https://freedns.koyeb.app/dns-query` (recommended) |
| Multi Pro + TIF | `https://dns.mydoh.workers.dev/dns-query` (recommended) |
| Multi Pro + TIF | `https://dns-pi.vercel.app/api/doh/dns-query` (recommended) |
| Multi Pro + TIF | `https://dnssix.netlify.app/api/doh/dns-query` |
| Multi Pro + TIF | `https://dns-93aca.containers.snapdeploy.app/dns-query` |
| Multi Pro + TIF | `https://doh-93aca.containers.snapdeploy.app/dns-query` |

**Bandwidth Hero Server.** A lightweight image optimisation proxy. It fetches
remote images, compresses them on the fly and serves the smaller versions. Live
demo: [Bandwidth Hero](https://bhserv.netlify.app/).

## Supporting the project

If you find this project useful, donations are appreciated:

- **Bitcoin:** `1HntwKxyqGCfnSGvGLMUTRAqLnTvLarAQP`

## License

See [`LICENSE`](LICENSE).

## Changelog

See [`CHANGELOG.md`](CHANGELOG.md).

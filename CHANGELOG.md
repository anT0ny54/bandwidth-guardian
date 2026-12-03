# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This file keeps only the latest release and modification log.

## [0.2.9]

### Fixed
- The settings page said that saving always reloads the page that opened it. The
  page is now reloaded only when a saved value differs from the stored one, and the
  hint says so.
- Inline `style` URLs that contain a conflict parameter (`&quality=`, `&bw=`, …) could
  be fetched directly when the page wrote them before compression settings reached the
  MAIN-world script. They are now held until settings arrive, then proxied once. A
  pending style keeps its other declarations, and disabling compression restores the
  page's own URL. This made the real-browser shadow-root test fail in CI.
- A failed session-bypass initialization was cached permanently when the
  `declarativeNetRequest.getSessionRules()` call threw synchronously, so per-tab
  bypass rules were never installed until the worker restarted. The failure is now
  retried on the next operation.

### Changed
- The build script now reads and validates `manifest.json` version once, verifies
  the staged manifest still matches it, and exports that exact version to GitHub
  Actions only after the ZIP passes integrity checks. Artifact naming and release
  publication consume this build output instead of independently parsing the
  manifest, so a manual version bump cannot make the package and workflow drift.
- The bhp2 checkout fetches only its working tree.
- The proxy-origin recovery steps that were duplicated between the synced-settings
  path and the local-mirror recovery path are now a single helper in the service
  worker. Behaviour is unchanged: both paths mark the observer ready, replay queued
  stats events, clear them when no proxy is configured, and re-target the webRequest
  filter.
- The README documents that, while compression is active, images without a
  `loading` attribute are given `loading="lazy"`. An explicit `eager` is kept, and
  sites with their own lazy-loader attributes are left alone.

### Removed
- An unused `controls` class on the popup's controls card.
- A duplicate `button, input` rule in the popup stylesheet, merged into one.
- An unused `legacy` flag from the browser test's mock URL parser. The mock returns
  only the original URL, which is the only field any caller reads.

### Maintenance
- Pull requests targeting `main` now run the test and build jobs before merge.
  The release job is explicitly skipped for pull-request events, so PR validation
  cannot publish or replace a release asset.
- Kept the manifest version at 0.2.8 for this maintenance update. The release
  workflow replaces the existing asset when the manifest version already has a
  release; no project version was changed.
- Proxy byte counters now accept only complete non-negative safe integers.
  Malformed/out-of-range headers are ignored. When the original-size header is
  available, reported savings are capped at original bytes minus received bytes.
- Stats now prefer an available `Content-Length` over a size inferred from
  original/saved headers when the proxy compressed-size header is absent. This
  prevents conflicting headers from understating received bytes and overstating
  savings.
- The README distinguishes a skipped real-browser suite from a passing browser
  validation and states that both Playwright Core and a Chrome/Chromium executable
  are required. CI installs these prerequisites before the browser tests.
- DNR regex conditions now explicitly set `isUrlFilterCaseSensitive: false`,
  matching the documented case-insensitive behavior for skip, conflict, private-host
  and redirect filters. A regression test checks every generated regex rule.
- The README clarifies that conflict-query matching is explicitly configured as
  case-insensitive in the network rules.
- Release publication is now restricted to `main`. Manual dispatches from
  other branches still run tests and build an artifact but cannot create or
  replace a GitHub release.
- Added an end-to-end regression test that rejects malformed manifest versions
  and simulates a manual version bump in a temporary project copy, verifying that
  the ZIP filename, embedded manifest and GitHub Actions output all carry the same
  version without changing the checked-in project version.
- The package validator also enforces Chrome's `0`–`65535` per-component
  version limit and rejects the all-zero version, so a syntactically numeric bump
  cannot produce a ZIP that the Chrome Web Store will reject.
- Tightened manifest-version validation to ASCII digits only. Python's `\d`
  also matches Unicode decimal characters, which could otherwise let a version
  through the build even though Chrome expects ASCII version components.
- Suspension reads now discard stale asynchronous results when a newer circuit-
  breaker cooldown opens during the read, preventing a settings refresh from
  briefly reinstalling proxy redirects from an obsolete alarm snapshot.
- Overlapping circuit-breaker openings now serialize `storage.session` writes
  and expiry removals. A new cooldown waits for an in-flight removal, then persists
  the latest extended deadline; an earlier write callback cannot overwrite or clear
  a newer suspension. Regression tests cover both delayed writes and removals.
- After a failed session-storage breaker write, rule refreshes now consult the
  pending resume alarm when the worker has restarted and lost its in-memory deadline.
  This closes a window where a settings event could otherwise resume proxying early.
- A regression test checks that the proxy origin is applied through the shared
  helper and that no caller sets it directly.
- The simulation test helper `functionFrom()` accepts several function names, so a
  test can load a helper together with the function that calls it.
- The MAIN-world DOM layer now rewrites conflict-query URLs in inline `style`
  attributes inside observed open and closed attached shadow roots. It also watches
  later style-attribute changes, discovers inserted open declarative roots, and
  scans known roots when settings become active. Stylesheet CSSOM rules remain
  outside this attribute-level fallback.
- The real-browser test harness now removes its temporary Chromium profile during
  teardown, even when browser or server cleanup fails, preventing abandoned test
  profiles from accumulating across local and CI runs.
- Popup preset and Reload actions now share one active-tab reload helper. It checks
  tab IDs for null rather than truthiness, so valid numeric ID `0` is not skipped;
  a simulation regression covers the shared path.
- ZIP creation now sets the archiver time zone to UTC as well as normalizing entry
  timestamps and file order. Previously, the same source tree built in different
  host time zones produced different ZIP hashes. A regression builds under UTC and
  America/Los_Angeles and compares the complete archives byte-for-byte.

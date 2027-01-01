# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This file keeps only the latest release and modification log.

## [0.3.1] - 2026-12-24

### Fixed
- **The favicon exemption no longer skips ordinary photos.** It matched the word
  `favicon` anywhere in a URL, so an image inside a folder such as `favicons-gallery/`
  was never compressed. A favicon is now a URL whose last path segment starts with
  `favicon`. The network rule, the DOM layer and the MAIN-world copy in `prehook.js`
  all use the same pattern.

### Changed
- **One definition for the exclusion tokenizer and the proxy-base validator.**
  `excludedHostsFrom()`, `normalizeDomainToken()` and `usableProxyBase()` now live in
  `defaults.js`, which the worker, the isolated content script and the popup already
  load. The duplicate `parseExcluded()` and `domainSet()` helpers and the worker's own
  `usableProxyBase()` are removed. `prehook.js` keeps its copies, because the MAIN world
  cannot load `defaults.js`, and a test checks that they match.
- `updateProxyConfig()` in `content.js` parses the proxy URL once instead of twice.
- `sameOpts()` now reuses a frozen list of default setting keys instead of allocating
  a new key array on every settings comparison.
- The options page now uses `usableProxyBase()` from `defaults.js` for both Save and
  Test proxy, removing its duplicate URL validator and keeping validation consistent
  with the worker and content script.
- Original 0.3.1 release: manifest version moved from 0.3.0 to 0.3.1.
- The full-tree audit found no unused shipped functions, assets or fixtures; copies
  needed across Chrome's MAIN and isolated worlds remain covered by parity tests.

### Tests
- New regression test: the favicon exemption covers favicon files only. It fails on
  0.3.0 and passes on 0.3.1.
- Six existing tests now exercise the shared helpers instead of the removed copies.
  Their behavioural assertions are unchanged; the content-script exclusion check became
  a source-level check that it calls the shared helper.
- New regression test verifies the cached settings-key list is immutable and every
  default setting still participates in `sameOpts()` equality.
- Proxy validation regression now checks the shared helper and confirms the options
  page does not reintroduce a local validator.
- Simulation suite: 131 of 131 pass on Node.js 22.16.0, with zero skipped.
- Build succeeds and keeps manifest version `0.3.1` unchanged.
- **2027-01-02 full-tree audit (original + v2 + v4):** all 42 project files were
  re-read. Removed an unused `windowListeners` map from the simulation-test harness.
  No shipped functions, assets or fixtures were safely removable, and no further
  runtime fixes or optimizations were justified. Similar interception code remains
  necessary across Chrome's separate execution worlds and distinct fallback paths.
- Manifest and app version remain `0.3.1`; no version bump was made.

### Known limits (documented, not changed)
- Parser-created conflict URLs may start one direct original-host request before the
  DOM mutation observer rewrites them. JavaScript-set URLs are intercepted synchronously.
- A URL longer than about 1,900 characters cannot get a per-tab bypass rule. If its
  proxy response fails, the image is not retried directly and may stay broken.

### Not verified
- The real-browser suite (`tests/browser/interception.browser.test.cjs`) was not run:
  Chromium 144 is installed in the review environment, but `playwright-core` is unavailable,
  so Node skipped the suite. A skipped suite is not a passing result; CI must run it before
  release.

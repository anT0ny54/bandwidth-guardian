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
- Version bumped from 0.3.0 to 0.3.1 in `manifest.json`.

### Tests
- New regression test: the favicon exemption covers favicon files only. It fails on
  0.3.0 and passes on 0.3.1.
- Six existing tests now exercise the shared helpers instead of the removed copies.
  Their behavioural assertions are unchanged; the content-script exclusion check became
  a source-level check that it calls the shared helper.
- Simulation suite: 130 of 130 pass on Node.js 22.24.0, with zero skipped.

### Known limits (documented, not changed)
- A URL longer than about 1,900 characters cannot get a per-tab bypass rule. If its
  proxy response fails, the image is not retried directly and may stay broken.

### Not verified
- The real-browser suite (`tests/browser/interception.browser.test.cjs`) was not run:
  no Chrome for Testing binary is installed and network access was unavailable. CI must
  run it before release.

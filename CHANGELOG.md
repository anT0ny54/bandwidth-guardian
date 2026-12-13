# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This file keeps only the latest release and modification log.

## [0.2.9]

Modification pass (manifest version unchanged; no release bump).

### Fixed
- **Popup "Remove exclusion" left the site excluded when entries overlapped.** With
  both `example.com` and `sub.example.com` listed, removing the exclusion for
  `sub.example.com` deleted only the first matching entry, so the site stayed
  excluded and the button kept offering removal. The popup now removes every entry
  that covers the current site.
- **Page-level exclusion disagreed between the network rules and the DOM layers in
  `about:blank` and `srcdoc` frames.** Their `location.hostname` is empty, so the
  DOM layers did not apply an excluded parent's domain while Chrome's
  `excludedInitiatorDomains` did. `prehook.js` and `content.js` now use the
  inherited origin in that case (`pageHostname()`), so conflict URLs in those
  frames are no longer proxied against the exclusion.

### Changed
- `README.md` documents overlapping exclusion entries and the inherited-origin rule
  for `about:blank` and `srcdoc` frames.
- The simulation suite gained two regression tests (117 tests in total, up from
  115). Both fail on the previous code.

### Audited (no runtime change required)
- Every shipped source file, the test suites and fixtures, both workflows, the
  build script, the locale file and the documentation were read in full.
- A static scan found no unreferenced top-level functions, constants or CSS rules,
  and every DOM id referenced by the scripts exists. The duplicated constants
  (`EXCLUDE_HOST_RE`, `SKIP_URL_RE`, `CONFLICT_RE`, `PRIVATE_HOST_PATTERNS`, srcset
  and URL helpers) are intentional: `prehook.js` runs in the page's MAIN world and
  cannot share the isolated-world files. The test suite fails if any copy drifts.
- The simulation suite passes (117/117), and `build.sh` produces a valid package
  for version 0.2.9.

### Not verified in this pass
- The real-browser suite was not run, because Chrome for Testing and
  `playwright-core` were not available in this environment. It must be run in CI
  or locally before a release.

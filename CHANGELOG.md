# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This file keeps only the latest release and modification log.

## [Unreleased]

### Fixed
- **Browser CSS fixture again requests its second layer.** `tests/browser/server.cjs` had dropped the `bg2` parameter as dead code, but `tests/browser/pages/css.html` still sends it. The two expected requests (`samelink-rel.png`, `xcss/rel.png`) could never be made. The mock stylesheet now lists `bg` and `bg2` as layers of one rule.
- **The popup no longer reports compression as active for an unusable proxy URL.** It uses the same `usableProxyBase()` rule as the service worker and content scripts.
- **Excluding a site no longer writes an empty entry.** Separators are trimmed at both ends before the new host is appended.
- **The build runs on macOS and BSD.** Timestamps use `os.utime` and the checksum uses `hashlib`, instead of GNU `touch -d` and `sha256sum`.

### Changed
- The custom width field uses `step="1"`, matching the whole-number validation on Save.
- The site-exclusion toggle reads only `excludeDomains`, and Save reads only the four fields it reloads on, from sync storage.
- The browser suite header gives the explicit test file path, as Node 21+ requires.
- README's Tests section no longer repeats per-release verification numbers. Those are recorded here only.

### Added
- Regression tests: one for the exclusion write, one that rejects GNU-only timestamp and hashing commands in `build.sh`.

### Verification
- The simulation suite passed 133/133 on Node.js 22.24.0.
- The real-browser suite was not run: no Chrome for Testing or Chromium executable and no `playwright-core` package were available. The Node.js 24 CI run is the check of record.

No version change: `manifest.json` still reads 0.3.2.

## [0.3.2] - 2027-01-02

### Fixed
- **Re-running the build job no longer fails.** `.github/workflows/build.yml` uploads the
  Actions artifact with `overwrite: true`. Before, a re-run reused the artifact name from the
  first attempt and `upload-artifact` stopped with "artifact already exists".

### Changed
- **Smaller icon files.** The eight PNG icons were re-encoded losslessly at the maximum
  DEFLATE level, reducing the icon payload from 5,670 to 5,213 bytes. The decoded RGBA pixels
  of every icon are byte-identical to 0.3.1, so the appearance is unchanged.
- Manifest version moved from 0.3.1 to 0.3.2.

### Verification
- Static review of all 42 project files found no dead code, unused declarations or behavioural
  defects in the extension logic, so the JavaScript, HTML and test sources are unchanged.
- The simulation suite passed 131/131 on Node.js 22.24.0.
- Two independent builds were byte-identical (SHA-256
  `825042503daf354d7cf23333bfb969515900d5080d44bae713042a77020b47d9`).
- The real-browser suite was not run here because no Chrome for Testing or Chromium executable
  and no `playwright-core` package were available. The Node.js 24 CI run is the check of record.

### Known limits (unchanged)
- Parser-created conflict URLs may start one direct original-host request before the DOM
  mutation observer rewrites them. JavaScript-set URLs are intercepted synchronously.
- A URL longer than about 1,900 characters cannot get a per-tab bypass rule. If its proxy
  response fails, the image is not retried directly and may stay broken.

# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This file keeps only the latest release and modification log.

## [0.3.0]

### Fixed
- **A known-failed srcset candidate could be proxied again.** Both DOM layers cached
  srcset rewrites per element. After a candidate's proxy response failed, a page that
  re-assigned the same srcset string got the cached proxy URL back. The proxy request
  repeated, and the worker's per-tab dedupe blocked the retry, so the image stayed
  broken. Recording a failure now goes through one helper, `markUrlFailed`, in
  `prehook.js` and `content.js`, and it clears the cache. Covered by a behavioural
  test and by a test that every failure record uses the helper.
- **Save and Reset could reload a tab the user did not change settings for.** When
  the tab that opened Settings was unknown or closed, `options.js` fell back to the
  most recently used HTTP tab in the window. README says only the opener is reloaded.
  Now only the opener is reloaded, and nothing is reloaded otherwise. Covered by a
  test. Earlier tests stubbed this function, so the fallback was never exercised.

### Optimized
- **`content.js` parsed every image's URLs for nothing.** `hasDeferredLazySource`
  parsed the current `src`/`srcset` on each rewrite, even when the element had no
  lazy-loader attribute, which is the usual case. It now returns first in that case.
  The result is unchanged.

### Verified
- Read every shipped script, both HTML pages, the locale file, the build script, both
  workflows, the README, the CHANGELOG, the browser mock server, all fixture pages and
  the browser suite in full. The 5,047-line simulation suite was mapped and run, but
  not read line by line in this pass.
- Dead-code scan of every shipped script and both pages: no unused top-level
  identifiers, unreferenced CSS classes or orphaned HTML ids.
- `node --test --test-concurrency=1 tests/interception-simulation.test.cjs`: 123 of
  123 pass (Node.js 22.23.5; CI uses Node.js 24). Three new tests fail on the 0.2.9
  code, and one pinned assertion was updated for the helper call.
- `bash ./build.sh` produces a valid `bandwidth-guardian-0.3.0.zip`.

### Not verified
- The real-browser suite (`tests/browser/interception.browser.test.cjs`). No Chrome
  for Testing build or `playwright-core` was available offline, so Node reports it as
  skipped. A skipped suite is not a passing result. The fallback and mutation changes
  above touch paths that this suite exercises, so it must pass in CI before release.

### Reviewed and deliberately left unchanged
- The pattern constants (`EXCLUDE_HOST_RE`, `PRIVATE_HOST_PATTERNS`, `CONFLICT_RE`,
  `SKIP_URL_RE`, `parseSrcset`) and the tab-page helpers appear in more than one
  script. Sharing them through `defaults.js` would expose them as page-visible
  globals in the MAIN world, so the copies stay, with their "KEEP IN SYNC" comments and
  the tests that check them.
- Five copies of the `chrome.alarms` create/clear wrapper in `service-worker.js`. The
  simulation tests extract each scheduling function into its own sandbox, so a shared
  helper would need to be added to every sandbox. A previous attempt was reverted for
  that reason.
- The stylesheet in `popup.html` and `options.html` repeats the palette, the switch,
  the card and the button rules. Merging them into one file would change how both
  pages look, and that cannot be checked without a browser. This is left for a change
  that includes a visual check.
- The retired redirect rule id 1 stays in `ALL_RULE_IDS`, so installs from before its
  retirement lose it on the next rule refresh.
- `actions/checkout` is pinned to `@v5` in `Keep-Alive.yml` and to `@v4` in
  `build.yml`. Both work. Aligning them is a deliberate upgrade that cannot be
  exercised locally.


# Open issue fixes implementation plan

> Implement inline using superpowers:executing-plans, with test-first regressions and an independent whole-branch review.

**Goal:** Fix #392 and #393; recheck and accurately document #334's upstream blockers.
**Architecture:** Escape terminal controls at the pretty reporter boundary, retaining structured diagnostics and trusted coloring. Append companion memberships to registry-owned arrays without copying prefixes; keep discovery in public Spindle tooling.
**Tech stack:** TypeScript, Vitest, public Spindle tooling.
**Spec:** GitHub issues #334, #392, #393 and repository AGENTS.md.

## Global constraints

- Do not recreate parsing or work around public tooling gaps.
- Preserve existing diagnostic and macro-resolution controls.
- Do not increase source duplication.

## Review focus

- C0, DEL and C1 controls, including line breaks, in messages and paths.
- Reporter colors and structured diagnostics retain their behavior.
- Repeated companion memberships scale linearly.
- Shared parents, case-insensitive lookup, independent implementations and superseded-parent removal retain their behavior.
- Recheck blocked issues against published public tooling and existing assertions.

### Task 1: Escape pretty diagnostic fields (#392)

Files: src/cli/reporters/pretty.ts; test/unit/pretty-reporter.test.ts; test/integration/issue-392.test.ts.
Interface: formatPretty(results) continues returning a colored string.

- [x] Add unit and actual bundled CLI regressions for malicious messages and decoded paths, fallback URIs, normal Unicode, retained colors and unchanged structured data.
- [x] Observe regressions fail from raw terminal controls.
- [x] Escape control characters as visible hexadecimal text before inserting trusted colors.
- [x] Complete full verification and commit.

### Task 2: Linear companion aggregation (#393)

Files: src/core/workspace/macro-registry.ts; test/unit/macro-registry.test.ts.
Interface: setDiscoveredMacros retains its signature and membership order. No shared interface with task 1.

- [x] Add deterministic work-count regressions using public discoverMacros data and shared-parent/casing/replacement controls.
- [x] Observe 8,257 / 32,897 / 131,329 visits for 128 / 256 / 512 memberships before the fix.
- [x] Append to owned parent arrays, preserving last companion spelling and reset behavior; verify linear bounds.
- [x] Complete full verification and commit.

### Task 3: Recheck #334

- [x] Verify #346's maintainer decision and previous upstream blockers.
- [x] Install published Spindle 0.64.52 after #858/#863 are resolved. Attempt a public whole-story effects consumer; retain all existing missing-property controls.
- [x] Investigate full-suite failures: two unchanged CLI assertions consistently lose SP206 because a harmless array loop/widget argument produces global escape uncertainty.
- [x] File the public-API reproduction as https://github.com/rohal12/spindle/issues/869 and restore blocked on #334 with that link.
- [x] Remove attempted dependency/source/test changes from the PR; preserve them under /tmp/spindle-334-0.64.52-attempt. Keep the original pinned runtime and all original assertions.

## Independent review

The reviewer found no introduced defects in #392/#393. Two P2 findings in the attempted #334 adapter concerned compiler-omitted sources and widget order. Both received failing regressions and source fixes, but the whole #334 attempt was subsequently removed because of upstream #869. No review findings remain in the final diff.

## Completion

- [x] Run full suite, typecheck, build, packaging smoke check and all three duplication comparisons against origin/main.
- Commit and push; check existing PRs and open one PR closing #392 and #393.
- Report #334 as blocked by upstream #869.

## Final verification

- Full suite: 3,672/3,672 tests in 159 files with `npm test -- --maxWorkers=2`.
- Focused CLI/reporter/registry tests: 56/56.
- Typecheck, build and packaging smoke check pass.
- jscpd, PMD CPD and fallow pass against origin/main with no added duplicated lines or clones.
- #334 remains blocked by upstream #869; no dependency, SP206 implementation or existing assertion changes are included.

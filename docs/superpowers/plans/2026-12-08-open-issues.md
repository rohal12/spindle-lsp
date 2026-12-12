# Open Issues Implementation Plan

**Goal:** Fix every feasible open issue, recheck blockers, and deliver one reviewed pull request.

**Architecture:** Consume published Spindle tooling contracts for pairing and widget invocation metadata. Use one complete-context batch workspace for CLI/MCP checks and bound aggregate configured-schema validation work. Keep runtime parsing and effect rules upstream.

**Constraints:** Follow AGENTS.md; preserve existing assertions except the exact maintainer-authorized changes in #361/#379; do not increase duplication. Packaging changes require the fresh-install/play smoke check.

## Implementation and evidence

- [x] List open issues with `gh issue list --state open`; recheck every blocked discussion and upstream dependency; check existing pull requests.
- [x] #375: reproduce lost do-widget closers and custom branch ownership, then pass effective metadata through all passage and nested-region pairing calls. Verify rename, references, folds, completions and public compiler/play behavior.
- [x] #378: consume `widgetInvocation` for positional parameters while retaining source declarations. Verify implicit-children-only, before/between ordinary parameters, annotated passage roles, signatures, hints and runtime binding controls.
- [x] #383: reproduce chained-variadic heap exhaustion in a bounded child process. Add an aggregate work/allocation budget, including warning copies and all variants; preserve existing long calls, backtracking and branch warnings. Verify independent diagnostics after exhaustion.
- [x] #358/#361: count effective widget invocations in configured child constraints, preserving contextual branches/options. Apply the two authorized expectation changes and verify minimums, maximums, casing, nested exclusions and public runtime output.
- [x] #376/#379: load complete project Twee/JS/TS context through shared discovery and batch loading, reporting only selected documents. Verify CLI/MCP file/directory/glob selectors, sibling declarations, real undeclared variables, ordering, exclusions and explicit config. Isolate the two authorized standalone CLI fixtures without changing their diagnostic assertions.
- [x] Preserve registry-owned companion provenance during the dependency update to Spindle 0.64.42. Verify synthetic descriptions do not claim standalone runtime implementations, while actual definitions retain their metadata.

## Blocked work

The policy decision in #346 is resolved. The attempted #334 array advisory passed its original runtime reproductions but exposed remaining public-tooling gaps: native HTML executable sources (#854 upstream) and widget-scope shape uncertainty (#855 upstream). Existing unrelated missing-property controls would be lost by the documented conservative batch contract. Restore the existing advisory and assertions; preserve the attempt outside the repository; comment on #334 and label it `blocked` with both upstream links. No local parser or heuristic workaround is included.

A separate pre-existing shared runtime/static builtin-companion validation defect is recorded upstream as rohal12/spindle#853; it also reproduces with the original pinned 0.64.32 release.

## Verification

- Full suite: 3,570 tests across 153 files, using a clean temporary root.
- Typecheck and build pass.
- Fresh packed-install/MCP/play smoke test passes.
- jscpd, PMD CPD and fallow pass budgets and comparison with current main, adding no clones or duplicated lines.
- Independent final diff review precedes commit, branch push and pull-request creation.

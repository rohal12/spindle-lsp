# Implicit link widget calls

**Goal:** Fix #405 without changing markup parsing or rewriting bracket links.

**Spec:** https://github.com/rohal12/spindle-lsp/issues/405

**Design:** Read public Spindle link tokens from passage markup, retaining
their mapped document ranges. Spindle's text-mode labels and attributes keep
brackets literal, even when the same text evaluates brace markup.
Include these implicit calls in widget references, code lenses and invocation
tracking. Refuse a widget rename atomically when changing dispatch to or from
`link` would change bracket-link behavior. Case-only renames remain safe.

## Implementation plan

- [x] Add regressions for all bracket spellings, selectors, explicit calls,
  cross-document ranges, case-only renames, macro-only controls, literal text
  and runtime output. Watch the regressions fail.
- [x] Add a shared bracket-call view under `src/core/markup`; consume it from
  references, code lenses, widget invocation tracking, diagnostics and rename.
- [x] Run focused tests, `npm test`, `npm run typecheck`, and all three
  duplication checks against `origin/main`. Review the diff.

Delivery: commit, push and open one PR closing #405 after checking for an
existing PR.

## Review focus

Retain literal comments, raw code and bracket-only labels; include evaluated
labels and attributes only as Spindle exposes them. Respect effective macro
precedence and cache invalidation. A successful rename must preserve behavior
both when renaming away from `link` and when renaming another widget to `link`.

## Progress

Runtime probes confirmed labels keep brackets literal; public tooling tokens
agree. No upstream parser workaround or blocking issue is needed.

The new regressions failed before implementation. All 19 focused tests and
all 3,742 tests in 163 files pass after the fix. Typechecking passes. jscpd,
PMD CPD and fallow show no added duplicated lines or clones against
`origin/main`. Independent diff review found no important regressions.

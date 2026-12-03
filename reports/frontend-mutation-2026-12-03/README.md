# Frontend mutation remediation and deferred cases

The original campaign contains **90,087 mutations**. This follow-up reviewed all
**9,622 survivors and 904 other outcomes**, or **10,526 records**, and delivered
product repairs, regression tests and native/browser delivery checks.
**64 cases remain unresolved and are deferred for a later pass.** They are not
established equivalent survivors or 64 confirmed product bugs.

The frozen campaign source commit is
`22af3f84b342a806500b32728f7a5b4f5d3f6859`. The original results were not
rescored. On the final working source, targeted checks detected 4,678 exact
mutations: 4,553 original survivors and 125 original other outcomes. There are
also 1,422 additional scoped equivalence proofs. These are separate evidence
categories, not a new project-wide mutation score. Historical detections,
retired source spans, metadata/build differences and unresolved cases retain
their own classifications in the complete review.

## Deferred work

Use [remaining-cases.csv](remaining-cases.csv) for the task list and
[remaining-cases.json](remaining-cases.json) for exact original edits, coordinates,
source hashes, producer records, evidence limits and the next validation for
each case. The CSV has exactly 64 unique source/ID pairs.

| Cases | Area | What remains to establish |
| ---: | --- | --- |
| 50 | Xcode project, scheme and workspace settings | Test consumers beyond the successful selected builds: 17 phase/deployment policies, 26 IDE/scheme actions, six format/discovery contexts and one implicit-dependency graph case. These are mostly unfinished verification. |
| 8 | HealthKit before iOS 18 | Execute unavailable-feature branches on a genuine older OS with a compatible test host. The available runtime cannot reach these branches. |
| 3 | Windows native-release CLI | Verify real Windows Node/npm command resolution for `npx.cmd`; a platform mock on macOS is insufficient. |
| 2 | RSA blinding guards | Establish the exceptional random-input boundary through supported signing/decryption operations, or prove it unreachable. Ordinary successful operations do not distinguish these edits. |
| 1 | Scene window geometry | Exercise a real scene with bounds differing from the window before UIKit reconciles them, and observe the resulting geometry. |

Revisit the Xcode action cases first because many can be investigated with the
existing toolchain. Keep cases open until a distinguishing observation or a
proof covering the declared scope is recorded. Passing builds and unreached
branches do not establish equivalence. The resolved cold-launch capture-cover
case is excluded from this list.

## Changes and validation

Product fixes cover entry/session cleanup and encryption binding, consent
withdrawal after a failed settings refresh, download URL cleanup, stored calendar
dates and drafts, duplicate portal actions, native delivery validation and
responsive controls. Maintained regression tools live with their applications
and under the root `tools/` directory. They do not import mutation workspaces.

Recorded local checks passed with the existing coverage requirements:

| Check | Result |
| --- | --- |
| Mobile JavaScript | 6,841 passed, one existing skip |
| Web JavaScript | 3,179 passed, five existing skips |
| Portal JavaScript on the final stylesheet | 1,684 passed |
| TypeScript | Mobile, web and portal passed |
| Production build and real Chrome startup | Web and portal passed |
| Hosted iOS Debug tests | 27 passed, one older-OS branch skipped |
| Hosted iOS Release tests | 26 passed, the same older-OS branch skipped |
| Android instrumentation | Nine passed on API 37 and nine on API 24 |
| Browser and native contracts | Interaction, presentation, responsive, WKWebView, export limits/terminal cleanup and delivery checks passed in their recorded environments |

See [validation-summary.json](evidence/validation-summary.json) for receipts,
source hashes and scope. The full cold-capture CLI passed on the restored app;
its maintained assertion distinguished archived original/edited/restored real
launches. No fresh full CLI run on the edited executable was available.
GitHub-hosted CI had not run when these local receipts were recorded.

For regular development, install Node 22 and each application's locked
dependencies, then run `npm test` and `npm run typecheck` in the owning package.
Web and portal also expose `test:startup`, `test:interaction`, `test:presentation`
and `test:responsive`. Native requirements are recorded in the maintained tools
and CI workflow. Optional pixel comparisons require the browser/OS recorded in
their golden manifests.

## Retained evidence and cleanup

The [archive manifest](archive-manifest.json) maps retained files to original
paths and SHA-256 hashes. Compressed records preserve their original bytes:

- [Primary results](primary-results.jsonl.gz) and
  [canonical identities](primary-canonical.jsonl.gz) retain all 90,087 records.
- [Review CSV](survivor-review.csv.gz), [review JSONL](survivor-review.jsonl.gz)
  and [initial audit decisions](input-decisions.jsonl.gz) retain all 10,526 residuals.
- [Summary](summary.json), selected producer ledgers and independent verification
  receipts preserve classifications and their declared scope.
- [Initial working-tree patch](evidence/initial-working-tree.patch.gz) preserves
  the five changes already present when this remediation pass began.

Paths inside preserved receipts are historical identifiers. Use the manifest to
locate retained records. A hash of an omitted child log does not preserve that
log. Large per-trial workspaces, executables, downloaded test toolchains and raw
child logs are excluded from this archive.

After these changes and reports are committed and successfully pushed to
`main`, remove the three task-created directories
`.tools/frontend-mutation-2026-12-01`,
`.tools/frontend-full-mutation-2026-12-01` and
`.tools/frontend-survivor-remediation-2026-12-03`. Keep this report, maintained
tests, reviewed synthetic goldens and ordinary application dependencies.
Re-running campaigns requires recreating their execution environments;
retaining these records does not retain every raw execution artifact.

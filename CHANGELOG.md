# Changelog

## 0.6.0 (2026-12-19)

The first npm release after 0.1.0. It also contains everything listed under 0.5.0, 0.4.0 and 0.2.0.

- Claude Code and Codex check working-tree changes when a turn ends, including shell edits, untracked files, and rule changes. Stop reports only new findings and leaves hit counts alone.
- `init` adds the Stop hook to existing agent settings. `doctor` detects a missing Stop hook.
- Speed up checks of many changed files by batching Git diffs and splitting unmatched batches.
- `init` lists changed files and reports when setup is already complete.
- `remove` deletes saved rules, their language variants, their tests and local hit counts. `discard` points to it for saved rules.
- Clarify doctor, learn and import help, show import progress and group verification messages by sentence, and simplify AI rejection messages.
- `prune` shows the age limit when no rules qualify and lists the files it deletes.
- `doctor` counts rules and variants, reports proposals waiting for review, and explains the sample violation and commit protection.
- Clarify `accept`, `learn`, `check --since`, and `prune` help.
- Document starter language detection, npm's `allowScripts` warning, rule exceptions, and removal in both READMEs.
- `import` focuses on code conventions, shows reasons for uncheckable conventions, counts other instruction lines where the AI found no code convention, warns at the triage cap, and names failed checks.

## 0.5.0 (not published to npm)

- Report removed rules, lowered severity, narrowed scope, changed matchers, utility rules and scan settings, including unstaged rule changes during staged checks. Use `--protect-rules` to make these warnings errors.
- Check newly added lines against the previous rules and report matches missed by the current rules during staged and since checks.
- Indent message continuation lines and redact secrets in human-readable findings.

## 0.4.0 (not published to npm)

- Import automatically saves verified rules with at most 10 existing matches after successful assessment. A final confirmed missing-violation objection becomes a `May miss:` note for generated rules that pass the independent check. False positives, unstated names, contradictory messages and failed assessments queue verified candidates.
- Retain confirmed false-positive objections across import retries and queue unevaluable fit objections. Use native fit paths, distinguish import I/O failures from refused inputs, and redact match fragments using their source lines.
- Redact instruction filenames and serialized match text, prefix untrusted review lines, skip unresolved default symlinks with a message, and refuse explicit symlinks, `sgconfig.yml` and files under `.scarlint/` as instructions.
- Import includes instruction context in rule generation and checks, and queues candidates that fail final fit review. Verification scans validated files in place for unscoped rules without a diff.
- Import independently checks generated rules, filters starters by language, preserves queued starter variants, and reports pending (3) or failed (5) outcomes.
- Avoid full-text discovery scans during verification; redact URL passwords.
- Add `scarlint import` to triage instruction files and create verified rules, with a plan and review for existing matches.

## 0.2.0 (not published to npm)

- Add check --since <rev> and use it in generated CI workflows to check newly added lines.

- Add starter rules for TypeScript, JavaScript and Python without an AI CLI. Use `add` to list them, select rules by ID or install applicable rules with `add --all`.
- Verify up to four starter rules at a time. Bulk installation skips rules with more than 10 existing matches.
- Reject non-UTF-8 Git paths explicitly and respect zero inter-hunk context in changed-line checks.
- Speed up staged checks by processing files in parallel and skipping unsupported files.
- Improve `learn` so it rejects rules that only guard the line just fixed and suggests unit tests for those mistakes.

- Report suppression comments on added lines in commit and CI checks and in agent edit hooks.
- Add `doctor` to diagnose project protection and verify a sample violation.

## 0.1.0 (2026-12-18)

- Initial npm release. Learn verified ast-grep rules from fixes using Claude Code, Codex, Grok or a custom AI command.
- Check TypeScript, JavaScript and Python with Git pre-commit hooks, Claude Code and Codex edit hooks, and optional GitHub Actions integration.
- Review, accept, test, list and prune rules.

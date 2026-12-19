# Implementation notes

Status on 2026-12-18: v0.1 is public at https://github.com/hoaga30/scarlint. Version 0.1.0 is on npm (2026-12-18). The design is in `design.md`.

## Verified
- 64 automated tests pass on Windows with Node 26. CI passed on Linux, macOS and Windows with Node 20 and 24. macOS jobs sometimes fail because GitHub has no free machine; rerun them.
- Security review in three parts by two different AIs. The confirmed gaps are fixed with tests: `files` globs were ignored by `check --staged`, `-diff` attributes, renames and unreadable files passed silently, rule folders could point outside the repo, and an agent could be picked up from the project's `node_modules/.bin`.
- Trial by an AI that only had the README. It hit the `files` glob bug on its own. Replaying that scenario on the fixed build blocks the commit.
- The edit hook works in a live Claude Code session. It also works in a live Codex session (0.179.0): the finding reached the agent right after its edit.
- Final build, real agents, four fixes in a sample repo: three rules (Codex 25 s, Grok 92 s and 104 s, all on the first attempt) and one correct refusal (12 s). Two of the rules each found one more real occurrence.

## Trial on real projects (2026-12-18, local branch `dev`)
- Full `check` with five rules: 0.3 to 1.3 s on hono, excalidraw, httpx, django and vite (up to 3,000 source files).
- `check --staged` started one Git process per file: 44 s for 681 staged files in django. Running eight at once and skipping unsupported files brings it to 8 s.
- `learn` on real fix commits: API and convention changes become usable rules; most logic fixes are refused, correctly. Some rules only guarded the one function or file that was just fixed. The prompt now refuses those, and without a description a rule whose `files` has no glob is rejected. In the 19-commit rerun none of the earlier pinned rules came back.
- Starter rules were measured on five real projects (hono, excalidraw, httpx, django and vite). On hono, `add --all` took 20 s verifying rules one by one and 8 s verifying four at a time.
- `check --since HEAD~200` on vite: 25 of 161 findings, 6 s including Git. Sampled lines were confirmed as new with `git blame`; a multi-line match counts when any of its lines changed.
- This repository uses scarlint itself. Build first, because the hooks run `dist/`.

## Known limits, not fixed

- The normal `--staged` and `--since` scans use the working tree rules. Since 0.5.0, `--staged` also compares `HEAD` with the index and the working tree for changes to `sgconfig.yml`, rule files, and utility rule files, excluding untracked files. `--since` compares the merge base with `HEAD`. When those inputs change, the full base configuration and rule set scan added lines.
- Edit hooks only run for matched tools. Since 0.6.0, a Stop hook also checks the working tree against `HEAD` or the empty tree at the end of a turn. It includes non-ignored untracked files, so it covers shell edits and reports rule changes even when no source lines were added. It skips changes inside submodules and in files marked `assume-unchanged`. An unfixed finding is intentionally repeated once at the end of the turn even if the edit hook already reported it.
- Git-based working-tree checks can miss changes to files marked `assume-unchanged` in the local Git index, different Unicode spellings of a folder name, and source changes inside a submodule working copy. CI runs `--since` on a clean checkout.
- `--protect-rules` makes rule-change warnings fail the check. Anyone who can commit can skip the Git hook or edit the CI workflow. Use branch protection and `CODEOWNERS` to require human review of changes to `.scarlint/`, `sgconfig.yml`, any other configured rule or utility directories, and the CI workflow file (such as `.github/workflows/scarlint.yml`).
- POSIX directory names containing backslashes are unsupported. New rules are not checked when no source files changed. Source file moves with no added lines produce no added-line findings. `--json` output is not redacted.
- A full `check` skips hidden folders such as `.vitepress`; `--staged` and `--since` check changed files there too.
- Removing comment markers around old code can expose a violation on a line that did not change. Added-line checks can miss it.
- A crash in the middle of `accept` can leave a duplicate rule or a stray test file.
- `init` does not protect against someone editing the same settings file at that very moment, and reformats JSON settings.
- `prune` judges each language variant separately.

## Next
1. Keep CI green on Linux, macOS and Windows.
2. Submit to the awesome lists that accept a project this young.
3. Set up trusted publishing from GitHub Actions for later releases.
4. `fix` rewrites.

## Working with other AI CLIs
- Codex's Windows sandbox blocks child processes started from Node (`spawn EPERM`). Run the suite outside the sandbox.
- Headless Grok ends at the first action without an allow rule. `--allow "Edit(<project>/**)"` and `--allow "Write(<project>/**)"` with absolute paths work.

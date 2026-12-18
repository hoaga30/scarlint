# scarlint v0.1: design and work plan

Turn a mistake an AI coding agent made into an ast-grep rule that is proven to work before it is installed.
Scope: TypeScript/JavaScript and Python, single-file rules. No web UI, no telemetry, no API keys, no `fix` rewrites yet.

## Global constraints
- Node >= 20, ESM, TypeScript strict. Runtime dependencies: only `@ast-grep/cli` and `yaml`. Tests: `node:test` + `node:assert/strict`.
- Must work on Windows (paths with spaces, CRLF, backslashes), macOS and Linux. All stored and printed paths use `/`.
- Never build a shell command string from data. Use `spawn` with an argv array and `shell: false`.
- The user's repository is untrusted input: file names, diffs, rule files, config. Repo config must never be able to name a program to run.
- The AI never approves its own rule. Only deterministic checks plus the person decide.
- Errors meant for people are `ScarlintError` (one clear line + a hint). No stack traces unless `SCARLINT_DEBUG=1`.
- No secrets, personal paths or e-mails in the repo. MIT.

## Files in the user's repo
- `sgconfig.yml` (root): `ruleDirs` contains `.scarlint/rules`, `testConfigs` contains `{testDir: .scarlint/tests}`. If it already exists, merge with the `yaml` Document API so comments survive. Plain `ast-grep scan` must work without scarlint.
- `.scarlint/rules/<id>.yml`: pure ast-grep YAML, one or more `---` documents (one per dialect). Provenance is in `metadata.scarlint: {created: "YYYY-MM-DD", source: "commit <sha>" | "worktree" | "staged" | "description", verified: "diff" | "examples"}`.
- `.scarlint/tests/<docId>-test.yml`: ast-grep test files (`id`, `valid`, `invalid`), one per rule document.
- `.scarlint/pending/<id>.json`: an `AcceptedCandidate` awaiting `scarlint accept`. Git-ignored.
- `.scarlint/state.json`: `{version:1, hits:{<docId>:{count,last}}}`. Git-ignored, best effort: a corrupt or locked file never breaks a check.
- `.scarlint/.gitignore`: `pending/` and `state.json`.

- `.scarlint/rules/.gitkeep` and `.scarlint/tests/.gitkeep` keep the folders in Git while there are no rules.

## Facts measured with ast-grep 0.51.4 (do not re-guess)
- `scan --json=stream` prints one JSON object per line: `{text, range:{start:{line,column},end:{line,column}}, file, lines, language, ruleId, severity, message}`. Lines and columns are 0-based. `file` uses `\` on Windows.
- Exit 0 = nothing at error level, 1 = error-level findings, 8 = rule cannot be parsed. Any code other than 0/1 is a failure.
- A missing path prints `ERROR:` on stderr but exits 0. So check that paths exist first, and treat `ERROR:` lines as failure.
- Explicit regular files must be valid UTF-8 and within ast-grep's combined skip threshold of more than 3,000,000 bytes and more than 200,000 lines.
- A `TypeScript` rule does not match `.tsx` or `.js` files. Languages: `TypeScript` (.ts .mts .cts), `Tsx` (.tsx), `JavaScript` (.js .jsx .mjs .cjs), `Python` (.py .pyi).
- `test --skip-snapshot-tests` exits 0 on pass, 4 on fail; run it in the directory of `sgconfig.yml`, or pass `-c`.
- Rules in a hidden directory listed in `ruleDirs` load fine. `--rule <file>` scans with one rule file.

## learn pipeline
1. Collect the change (`ChangeSet`). Default source: the worktree diff vs HEAD if dirty, else the HEAD commit; print which one was chosen. Keep only supported extensions. No supported files, merge commits, >20 files or >60 KB of diff are clear errors. New files (no "before") are skipped. Renames keep both paths.
2. Redact likely secrets before anything is sent to an AI.
3. Ask the agent once for triage plus a candidate (`AgentReply`). `not_expressible` prints the reason and the suggested fallback (unit test / type check / a line for AGENTS.md) and exits 4. Nothing is written.
4. Verify (below). On failure send the exact failures back. At most 3 attempts in total, then exit 5 and show the last failures. An unparseable reply counts as an attempt. Agent missing, logged out or timed out fails at once and is not retried.
5. Show the review screen: message, rule YAML, files scanned, time, existing matches. `y` save, `n` discard, `e` open $VISUAL/$EDITOR on the YAML, then verify again. Declining another edit after failed verification exits 5. Not a TTY and no `--yes`: save as pending, print `scarlint accept <id>`, exit 3. `--yes` saves only if there are no existing matches, or `--allow-existing` is given.

## verify (all must hold; collect every failure, not only the first)
1. Shape: allowed top-level keys only: id, language, severity, message, note, rule, constraints, utils, files, ignores, metadata. `id` matches `^[a-z][a-z0-9-]{2,59}$`. severity is error or warning. message is 10-300 characters. One document. No `fix`, `rewriters`, `transform`, `url`. No YAML anchors/aliases or custom tags. Language is one of the four.
2. At least 2 valid and 2 invalid examples, each <= 2000 characters, unique. At least one invalid example must differ from every removed line group of the diff after whitespace is collapsed (guards against memorising).
3. No known secret pattern in rule or examples.
4. Dialect variants: for a JS-family rule, add one document per other JS-family language present among tracked files. Ids `<id>`, `<id>-tsx`, `<id>-js`, `<id>-ts`. Drop a variant that does not parse or does not pass the examples and report one short note per variant, formatted as `No <language> version: <short reason>`. The primary may not be dropped.
5. `ast-grep test` passes on all examples.
6. With a diff: at least one finding in some "before" file touches a changed old range, and no finding in any "after" file touches a changed new range. For a pure insertion the old range is the two lines around the insertion point, and the finding must also vanish from the after file (compare finding text).
7. Scan a snapshot of the current worktree with an explicit isolated config. Skip files that cannot be read or scanned and add a note for each. Findings in lines outside the change are `existing`. More than 10 fails the attempt (too broad; feed back up to 10 samples). 1-10 are shown to the person. `existing` is never hidden.
"Before/after" files are written into a fresh temp dir under their own relative path, so `files`/`ignores` work. Reject any path that is absolute or has a `..` segment. Always delete the temp dir.

## check
- `check [paths...]`: scan paths (default `.`); exit 1 on error-severity findings, 0 otherwise. Warnings are printed.
- `check --staged`: export regular-file blobs directly from the index via `git cat-file --batch`. Scan the exported tree with a generated config at its root and rules copied to a fresh directory. Report findings touching lines added in the index vs HEAD (works with no HEAD yet). Records hits.
- `hook claude|codex`: read the hook JSON on stdin. Claude Code: `tool_input.file_path`. Codex: `tool_name: "apply_patch"`, `tool_input.command` holds the patch text; take paths from `*** Add File:`, `*** Update File:`, `*** Move to:`. Resolve against `cwd`, ignore files outside the repo, deleted and unsupported ones. Scan those worktree files; report findings touching lines changed vs HEAD (whole file when untracked). Findings: write them to stderr and exit 2 (both agents feed this back to the model). Otherwise exit 0. Malformed input or an internal failure: one line on stderr, exit 1 (non-blocking), never 2.
- Both gates check the whole file for a rename from an unsupported extension to a supported one. Git diffs force text hunks and cancel the configured order file with the platform's null device.
- For `check`, hooks and `test`, `ruleDirs` and `utilDirs` must resolve inside the repository. If `.scarlint/rules` exists, `ruleDirs` must list it.
- `check` text output: `path:line:col  severity  ruleId` then message. `--json` prints a JSON array of `Finding` with U+007F through U+009F escaped.

## Other commands
- `init [--agent claude,codex] [--no-pre-commit] [--github-action]`: creates the layout; idempotent. Pre-commit: resolve with `git rev-parse --git-path hooks`; if no hook exists write an sh script that runs `npx --no-install scarlint check --staged`; if one exists, never edit it, print the line to add. Claude: merge into `.claude/settings.json` (`PostToolUse`, matcher `Edit|Write|MultiEdit`, command `npx --no-install scarlint hook claude`). Codex: merge into `.codex/hooks.json` (`PostToolUse`, matcher `apply_patch`, command `npx --no-install scarlint hook codex`) and tell the person to trust it through `/hooks`. Invalid existing JSON: stop, change nothing. `--github-action` writes `.github/workflows/scarlint.yml` (checkout, setup-node, `npm ci`, `npx --no-install scarlint test`, `npx --no-install scarlint check`), never overwriting.
- `test`: runs `ast-grep test --skip-snapshot-tests`.
- `list`: id, language, severity, created, source, hits.
- `accept <id>`: re-verify examples and the repo scan, then install. `accept` with no id lists pending.
- `prune [--days 90] [--apply]`: lists rules that are broken (tests fail), or whose `files` globs match no tracked file, or that are older than N days with 0 local hits. Dry run by default and says hits are local to this machine. `--apply` asks per rule on a TTY, or needs `--yes`. Only touches rules that carry `metadata.scarlint`.

Exit codes: 0 ok, 1 findings or runtime error, 2 usage error (and hook findings), 3 pending, 4 not expressible, 5 verification failed.

## Agents
- Auto-detect order: claude, codex, grok. `--agent <name>` overrides. `SCARLINT_AGENT_CMD` (JSON argv array, environment only, never from a repo file) runs any other CLI: prompt on stdin, answer on stdout.
- Run in a fresh empty temp dir, so the agent does not load the repo. The diff is untrusted text, so tools are off or read-only:
  - claude: `-p --safe-mode --tools "" --output-format text --no-session-persistence`, prompt on stdin
  - codex: `exec --sandbox read-only --skip-git-repo-check --ephemeral --ignore-user-config -o <file> -`, prompt on stdin, answer from `<file>`
  - grok: `--prompt-file <file> --tools "" --no-memory --no-subagents --disable-web-search --effort low --output-format plain` (default effort took over 3 minutes per prompt)
- Timeout 180 s (`--timeout`); kill the process tree. Cap output at 1 MB.
- Windows: find the program on PATH ourselves, skipping relative entries and the current directory. Node cannot spawn `.cmd` without a shell, so for an npm `.cmd` shim run `cmd.exe /d /s /c` with `windowsVerbatimArguments`, each argument quoted, rejecting any argument containing `" % ! ^ & | < >` or a newline.
- Reply: one JSON object, optionally in a code fence or with prose around it.

## Work split
- A core: `src/astgrep.ts src/git.ts src/redact.ts src/schema.ts src/verify.ts`
- B agent: `src/agents.ts src/prompt.ts src/learn.ts`
- C product: `src/store.ts src/check.ts src/hook.ts src/init.ts src/prune.ts src/review.ts src/cli.ts`
Signatures are fixed in `src/types.ts`. Each owner writes `test/<module>.test.ts` and edits no other owner's file.

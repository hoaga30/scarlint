# scarlint reference

[Getting started](../README.md) · [Tiếng Việt](../README.vi.md)

## Commands

| Command | What it does |
| --- | --- |
| `init [--agent claude,codex] [--no-pre-commit] [--github-action]` | Set up ast-grep and a Git pre-commit hook. Select agents for checks after edits and at the end of each turn. For an existing hook or a shared hooks directory, print the line to add. Optionally create a GitHub Actions workflow that runs tests and checks. |
| `import [file...]` | Triage instruction files and create verified rules. Supports `--agent`, `--timeout`, `--yes`, `--verbose`, and `--again`. |
| `learn [description]` | Propose and verify a rule. Choose one source with `--commit <rev>`, `--staged`, `--worktree`, or `--no-diff` (requires a description). Use `--agent <name>` with `auto`, `claude`, `codex`, `grok`, or `custom`. Set the timeout with `--timeout <seconds>` (default 180). Use `--yes` to save without prompting, with `--allow-existing` required if there are existing matches. A non-interactive run without `--yes` saves the candidate for later review. |
| `add [id...] [--all]` | List starter rules, or verify and save the given ones. `--all` adds the starter rules for languages present in tracked and non-ignored untracked files. An unknown id is a usage error. A failed rule is reported and the command continues with the rest. |
| `check [paths...] [--json]` or `check --staged [--json] [--protect-rules]` or `check --since <rev> [--json] [--protect-rules]` | Scan the given paths (default `.`). With `--staged` or `--since`, check added lines and report rule changes. `--since` compares committed changes from the merge base with `<rev>` through HEAD. `--protect-rules` makes rule-change warnings errors. `--json` prints a JSON array. |
| `test` | Run ast-grep rule tests with snapshot tests skipped. |
| `list` | Show rule ID, language, severity, creation date, source, and local hit counts. Each finding from a staged check or edit hook counts once. |
| `pending` | List candidates waiting for review, sorted by ID. |
| `review [id...]` | Review the queue or selected candidates in a terminal. |
| `accept [id...]` | Recheck and save one or more candidates, or list IDs when given none. Existing matches can stay without blocking commits until someone changes those lines. |
| `discard <id...>` | Remove one or more proposals from the queue and record decisions for imported instructions. For a saved rule, use `remove`. |
| `remove <id...>` | Remove one or more rules from `.scarlint/rules/`, along with their generated language variants, saved tests and local hit counts. Print each changed or deleted file and a reminder to commit. Rules in other configured folders must be edited by hand. |
| `prune [--days <days>] [--apply] [--yes]` | List scarlint rules with failing tests, file patterns that match no tracked files, or zero local hits past the age limit (default 90 days). If nothing qualifies, print the age limit and the flag to change it. `--apply` removes eligible rules after confirmation and lists deleted or changed files. `--yes` skips confirmation and is required for non-interactive removal. |
| `hook claude` or `hook codex` | Read an edit or Stop event from standard input and send findings to the agent on standard error. See [agent hooks](#agent-hooks) for scan scope and reporting limits. |
| `doctor` | Check Git, ast-grep, rules, rule tests, hooks, and whether a sample violation is caught. Show the rule count with the total including language variants, the number of proposals waiting for review, and whether commits are checked. |
| `--help`, `<command> --help`, `--version` | Show usage, command help, or version. `-h` also shows help. |

Some shells replace exit codes: `powershell -Command` turns every failure into `1`.

| Exit code | Meaning |
| --- | --- |
| `0` | Completed. For `check`, there were no error-level findings. Warnings alone still exit `0`. |
| `1` | Error-level findings from `check` (including rule-change findings with `--protect-rules`), failed rule tests, or a runtime error. An internal or input error in a hook is non-blocking. |
| `2` | Invalid usage (including `--protect-rules` without `--staged` or `--since`), findings reported by an edit hook, or a Stop report asking the agent to continue. |
| `3` | Candidate saved for later review. |
| `4` | The mistake cannot be expressed as a rule. |
| `5` | `learn` could not verify a rule after three attempts, `accept` could not reverify a candidate, or `add` could not verify a starter rule. |

| Command | Exit codes |
| --- | --- |
| `pending` | `0` if listing succeeds, even for an empty queue. `1` if a candidate cannot be read. |
| `review` | `0` if no review failed, including skips and quitting. `1` if a candidate cannot be read or a review fails. `2` for an invalid ID or no interactive terminal. |
| `accept` | `0` if saving or listing IDs succeeds. `1` if a candidate is missing or unreadable, or saving fails. `2` for an invalid ID. `5` if rechecking fails. |
| `discard` | `0` if removal succeeds. `1` if a candidate is missing or unreadable, or recording or removal fails. `2` if an ID is invalid or none is given. |
| `remove` | `0` if removal succeeds. `1` if an ID is unknown, the rule is in another configured folder, or removal fails. `2` if no ID is given. All requested IDs must be found under `.scarlint/rules/` before any file is changed. |
| `import` | `0` if no new candidate is queued and there are no failures, including plan-only runs. `1` for runtime errors before rule creation. `2` for invalid instruction inputs, including when no instruction files are found. `3` if any candidate is queued and there are no failures. `5` if any rule fails during creation or both triage replies are invalid. |

## How a rule is verified

- Check the YAML structure, rule fields, and language. Reject rewrites and known secret patterns in the rule or examples.
- Require at least two distinct examples that should match and two that should pass without a match. With a diff, at least one matching example must differ from every removed block after whitespace is normalized. ast-grep must pass the example tests.
- Try variants for other JavaScript-family dialects present in tracked files. Keep only variants that parse and pass the examples. The primary rule must pass.
- With a diff, require a match touching the old change and no match touching the new change. For an insertion, check the lines around the insertion point in the old file and require that the match disappears.
- Scan the current working tree. More than 10 matches outside the change rejects the candidate. Show any remaining existing matches for review.

The AI can revise a failed candidate using the check failures, up to three total attempts. A rule is saved after verification and approval. Approval can come from interactive review or an explicit command.

## Changes to rules

Since 0.5.0, `check --staged` compares `sgconfig.yml` and the files in `ruleDirs` and `utilDirs` against `HEAD` in both the Git index and the working tree. It ignores untracked files for this comparison and marks changes found only in the working tree with `(not staged)`. `check --since <rev>` compares the same inputs in `HEAD` with those at the merge base with `<rev>`.

A configured rule or utility directory is skipped in the comparison if it is a symbolic link or lies under one in any compared state. `--protect-rules` reports this as an error even if nothing changed.

The `scarlint-rule-change` warnings name removed rules, lowered severity, narrowed file scope, and changes to how a rule matches. They also report changes to how utility rules work (`utility rules changed`) and changes to `languageGlobs`, `ruleDirs`, or `utilDirs` (`scan settings changed`). Adding a rule or utility directory by itself does not produce a scan settings warning.

When any of these inputs changes, the full rule set and configuration from the base revision scan the lines added in the change. Findings that only the base scan reports are warnings marked `(rule as it was before this change)`. A rule that was only renamed does not produce an extra finding if the renamed rule reports the same match range.

In CI, use `--protect-rules` to turn these warnings into errors. Keep `fetch-depth: 0` in the generated GitHub Actions workflow and replace its `check` step with the following.

```yaml
- run: npx --no-install scarlint check --since "$BASE_SHA" --protect-rules
  env:
    BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.before }}
```

Anyone who can commit can skip the Git hook or edit the CI workflow. Use branch protection with required code owner review and `CODEOWNERS` to require human review of changes to `.scarlint/`, `sgconfig.yml`, any other configured rule or utility directories, and the CI workflow file (such as `.github/workflows/scarlint.yml`).

## Suppressing a rule

Use `// ast-grep-ignore: rule-id -- reason` to suppress a specific rule. A comment without a rule ID is an error on added lines. A comment with an ID produces a warning in commits and CI and a report to the agent through edit and Stop hooks. A full check does not report suppression comments. `git commit --no-verify` bypasses the pre-commit hook.

## Agent hooks

scarlint 0.6.0 added the Stop hook. Rerun `npx scarlint init --agent claude,codex` to add Stop to existing settings. Pass just `claude` or `codex` if you use one agent. In Codex, re-trust the updated hooks with `/hooks`.

Edit hooks report matches on changed lines in edited files, or anywhere in a new untracked file. Stop checks added lines against `HEAD` (or the empty tree before the first commit) and all lines in non-ignored untracked files. This includes shell edits. Stop skips changes inside submodules and in files marked `assume-unchanged`.

Stop checks suppression comments and rule changes. When the rules change, Stop also scans added lines with the previous rules. See [Changes to rules](#changes-to-rules) for how scarlint reports findings from the previous rules.

Stop deliberately reports an unfixed finding once at the end of the turn even if an edit hook already reported it. Stop asks the agent to continue at most once per turn and remembers which findings it has already reported to each agent. A later check that sees the finding fixed makes it eligible to be reported again if it returns. Stop leaves hit counts alone.

## Starter rules

scarlint ships starter rules for TypeScript, JavaScript, and Python. `npx scarlint add` prints each rule's ID, group, and message. `npx scarlint add <id>` verifies and saves the rule regardless of how many matches already exist. `npx scarlint add --all` selects rules for languages in tracked and non-ignored untracked files and skips rules with more than 10 existing matches. The skip message gives the command to add the rule anyway. Starter rules include all language variants whose examples verify. The command uses no AI CLI and skips rules already installed. It verifies up to four rules at a time, then saves them in catalog order. It prints one line per installed rule, includes the existing match count when it is positive, and ends by naming `.scarlint/rules`. Existing matches on unchanged tracked lines are ignored by staged checks and hooks. Full checks can fail on existing matches. The generated CI workflow uses `check --since` to check added lines since the merge base with the base revision, with a full check of HEAD on new branches, when the full base object ID is unavailable, or when there is no merge base. Other unknown revisions are errors.

## Setup and files

scarlint saves rules in `.scarlint/rules/`, tests in `.scarlint/tests/`, and discarded import decisions in `.scarlint/discarded.json` when there are any. Its `.scarlint/.gitignore` keeps the local queue (`pending/`) and `state.json`, which stores hit counts and hashes of reported Stop findings, out of Git.

Commit `package.json`, the lockfile, `sgconfig.yml`, `.scarlint/`, and any generated agent settings or workflow to share them. The generated Git hook uses the locally installed package. npm may warn that the install script of `@ast-grep/cli` did not run. No approval is needed because scarlint locates the platform binary from the installed optional package.

## Building from source

To try an unreleased build, run these commands in a clone of scarlint.

Để thử bản chưa phát hành, chạy các lệnh sau trong bản sao kho Git của scarlint.

```sh
npm ci
npm run build
npm pack
```

In your project, install the archive using the filename printed by `npm pack`. Then run `npx scarlint init`.

Quay lại dự án của bạn để cài gói. Thay đường dẫn mẫu bằng đường dẫn đến tệp mà `npm pack` vừa tạo. Sau đó chạy `npx scarlint init`.

```sh
npm install -D "../scarlint/scarlint-<version>.tgz"
```

## How learn chooses a change

By default, `learn` uses the working tree diff against `HEAD` if the working tree is dirty, or the `HEAD` commit otherwise. It prints the source it chose. It skips new files with no earlier version. Use `--no-diff` with a description to learn from examples alone.

A rule cannot reason about types, prove program behavior, or detect races that depend on timing. When `learn` classifies a mistake as unsuitable, it can suggest a unit test, a type check, or a note for `AGENTS.md`.

## Import existing conventions

Run `npx scarlint import` to find repository instruction files, or specify files explicitly:

```sh
npx scarlint import AGENTS.md --yes
```

Import focuses triage on code conventions and shows reasons for conventions that cannot be checked. It counts other lines where the AI found no code convention locally, grouping wrapped paragraphs and list items, and lists them when there are at most five or with `--verbose`. If the reply reaches 40 items, import suggests a smaller file or another run after saving. When a check fails, import names the failed check.

With `--yes`, import automatically saves verified rules with at most 10 existing matches when assessment succeeds. For generated rules that pass the independent check, a remaining `misses_violation` objection on the final attempt is displayed as a `May miss:` note and allows saving. Earlier objections are fed back for another attempt. False positives (`flags_allowed`), unstated names, contradictory messages, failed independent checks and failed or invalid fit replies put verified candidates in the review queue. Starter rules with sustained fit objections also queue. Broken or cyclic default symlinks are skipped with a message. Explicit symlinks, `sgconfig.yml` and files under `.scarlint/` are refused as instruction files.

Import lists checkable conventions, existing coverage and conventions that cannot be checked by syntax. Without `--yes`, a non-interactive run prints the plan. Default instruction file symlinks are followed within the repository and each real file is read once. Explicit paths must be regular files without symlinks. Use `--verbose` to see the triage reasons. Starter rules are offered for project language families and receive one fit review. Generated rules use up to seven AI calls across three attempts, reusing three independent violating and three obeying snippets and reviewing the fit of each verified rule YAML and up to five existing matches. Assessment failures feed the next attempt. Code objections are checked by scanning the snippet. Both checks receive the quoted sentence, nearest heading and up to three surrounding lines on either side. Rule generation also receives this context, and interactive review displays it. Verification scans validated worktree files in place using an isolated configuration when there is no diff or rule path glob. Rules with path globs and diff verification retain the snapshot. The summary counts declined rules. Read the rules before removing instruction sentences. Conventions found to be unexpressible during creation are reported as not checkable. Instruction files are never edited.

## Work through the queue

- `npx scarlint pending` lists candidates by ID, with the source instruction when available, the rule message, why it is waiting, and the existing match count.
- `npx scarlint review [id...]` walks the whole queue or the selected candidates in a terminal. It asks whether to accept, discard, skip, or quit. If you choose accept, review rechecks the candidate and asks a second question only if the rule documents change. Declining the new version or failing the recheck leaves the candidate in the queue and review continues.
- `npx scarlint accept <id...>` rechecks and saves candidates without prompting. `npx scarlint discard <id...>` removes candidates and records decisions for imported instructions. Both check all IDs before making changes.

For example, using IDs from `pending`:

```sh
npx scarlint pending
npx scarlint review no-console-log
npx scarlint accept no-eval no-debugger
npx scarlint discard no-alert
```

Commit `.scarlint/discarded.json` to share discard decisions with your team. A pending or discarded import candidate marks the complete instruction sentence containing the quote as handled. Import matches the source file, the nearest preceding Markdown heading, and the normalized sentence. Moving the sentence to another line under the same heading still counts as handled. Use `npx scarlint import --again` to ignore the queue and past discard decisions for that run.

## Privacy and safety

`learn` filters likely secrets from the diff, your description, and the commit message when available, then sends them to the selected AI CLI. It also sends verification failures on retries. Redaction is best effort. Automatic selection tries Claude Code, Codex, then Grok. You can also select your own CLI with `--agent custom` and set `SCARLINT_AGENT_CMD` to a JSON array containing the command and its arguments.

The built-in AI CLIs run in a temporary directory, with tools disabled or read-only. scarlint has no telemetry and requires no API keys of its own. Rules are YAML data, with no executable scripts or automatic fixes.

## Keep the rules without scarlint

Keep `sgconfig.yml`, `.scarlint/rules/`, and `.scarlint/tests/`. They are plain ast-grep files. Run `ast-grep scan` and `ast-grep test --skip-snapshot-tests` from the repository root.

To remove scarlint, remove its dependency and its entries in the Git pre-commit hook and any agent settings you enabled (`.claude/settings.json` or `.codex/hooks.json`). Remove `.github/workflows/scarlint.yml` if scarlint created it. You can also remove `.scarlint/discarded.json`, `.scarlint/pending/`, `.scarlint/state.json`, and `.scarlint/.gitignore` entries for the queue and local state.

## License

[MIT](../LICENSE).

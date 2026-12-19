# scarlint

[![CI](https://github.com/hoaga30/scarlint/actions/workflows/ci.yml/badge.svg)](https://github.com/hoaga30/scarlint/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

scarlint catches repeat mistakes from Claude Code, Codex, and other coding agents before you commit. It turns your fixes into rules.

[Tiếng Việt](README.vi.md)

## What it looks like

You wrote this in `CLAUDE.md`.

```markdown
Use the project logger instead of `console.log`.
```

The agent still added `console.log(result)` on line 12 of `src/report.ts`. You replace it with `logger.info(result)` and run `npx scarlint learn`. scarlint can turn that fix into a rule like this one.

```yaml
id: no-console-log
language: TypeScript
severity: error
message: Use the project logger.
rule:
  pattern: console.log($$$ARGS)
```

Once you save the rule, `npx scarlint check` reports the next `console.log` it finds in TypeScript code.

```text
src/report.ts:12:3  error  no-console-log
Use the project logger.
```

## Try it in five minutes

You need Node.js 20 or later and a scratch Git repository. Use Git's default hook location and set a Git name and email for commits. The commands work in PowerShell, cmd, bash, and zsh. If you need a repo, run `git init scarlint-demo`, then `cd scarlint-demo`.

In the scratch repo, run `npm init -y` if there is no `package.json`. In your editor, create and save `.gitignore` with this line so Git skips installed dependencies.

```text
node_modules/
```

Starter rules cost nothing and make no AI calls. Later, `learn` and `import` use the AI CLI you already have.

1. **Install.**

   ```sh
   npm install -D scarlint
   ```

   npm may warn that the install script for `@ast-grep/cli` did not run. No approval is needed. scarlint works without that script.

2. **Set up the check.** Run `npx scarlint init`. In a fresh repo with the default hooks folder, look for:

   ```text
   sgconfig.yml
   .scarlint/.gitignore
   Commit these files so that everyone who clones the repo gets the rules.
   Installed on this machine only: .git/hooks/pre-commit
   ```

   Git now runs scarlint before each commit on this machine.

3. **Add starter rules.** In your editor, create and save `scarlint-demo.ts` in the scratch repo.

   ```ts
   const ready = true;
   ```

   Run this command to add starter rules for the TypeScript file.

   ```sh
   npx scarlint add --all
   ```

   Look for `added no-ts-suppress` among the rule names and `Rules saved in .scarlint/rules.` at the end. The rule for step 4 is ready.

4. **Add one bad line.** Edit `scarlint-demo.ts` so it looks like this, then save it.

   ```ts
   // @ts-ignore
   const ready = true;
   ```

5. **Try to commit.** `git add .` stages the setup as well as the sample, so the rules will be committed with the code.

   ```sh
   git add .
   git commit -m "Try scarlint"
   ```

   The hook prints this report and Git stops the commit.

   ```text
   scarlint-demo.ts:1:1  error  no-ts-suppress
   Remove @ts-ignore and @ts-nocheck. Use @ts-expect-error with a short reason.
   scarlint blocked this commit: 1 error on staged lines.
   Fix the lines, git add the files again, then commit.
   ```

   Read the first line as file, line, column, severity, and rule ID. The next line tells you what the rule expects.

6. **Fix it and commit again.** Remove the comment in your editor and save the file. Stage the fixed file and try the commit again.

   ```sh
   git add scarlint-demo.ts
   git commit -m "Try scarlint"
   ```

   scarlint prints no findings. Git commits the fixed sample and the scarlint setup.

## The everyday loop

An agent makes a mistake. Fix it in an existing file, leave the fix in your working tree or make it the latest commit, then run `npx scarlint learn`. Read the proposed rule and any existing matches. In a terminal, press `y` to save, `n` to discard, or `e` to edit and check again. Commit the rule and its tests. The next time an error-level rule finds the same pattern on a staged line, the Git hook blocks the commit.

## Working with Claude Code and Codex

Run `npx scarlint init --agent claude,codex` for both, or pass just `claude` or `codex`. Claude Code gets reports after `Edit`, `Write`, and `MultiEdit`. Codex gets them after `apply_patch`. A Stop hook checks added lines at the end of the turn, including changes made through the shell, and can ask the agent to continue once to fix findings.

If you already set up agent hooks, rerun the same `init` command to add Stop. In Codex, open the repo and use `/hooks` to trust the hooks after setup or trust them again after an update. Commit the generated settings so your team gets them. See [agent hook behavior and limits](https://github.com/hoaga30/scarlint/blob/main/docs/reference.md#agent-hooks).

## Import existing instructions

Run `npx scarlint import` to find instructions such as `CLAUDE.md` and `AGENTS.md`. To use one file, run `npx scarlint import AGENTS.md`. The command shows which instructions can become rules, which already have coverage, and which cannot be checked. Review the proposals. Your instruction files stay as they are.

## Keep the rule set small

- Run `npx scarlint list` to see hit counts from staged checks and edit hooks on this machine. A count goes up each time the rule reports a finding.
- Run `npx scarlint prune` to preview rules eligible for removal. Run `npx scarlint prune --apply` to review and remove them.
- Run `npx scarlint pending` to see proposals waiting for review, `npx scarlint review` to go through them, or `npx scarlint discard <id>` to drop one.
- `learn` rejects a proposal with more than 10 existing matches outside the change. `add --all` skips a starter rule above that limit. Narrow a rule before you keep it if it catches code you want to allow.

## What it cannot do

- Rules check syntax within one file. They cannot follow logic across files or tell whether your business logic is correct. If `learn` decides a mistake cannot be expressed as a rule, it gives a reason and exits with code `4`.
- scarlint supports only TypeScript (including TSX), JavaScript (including JSX), and Python.
- Someone who can commit can also change the rules or skip the Git hook. In CI, [`--protect-rules` turns rule-change warnings into errors](https://github.com/hoaga30/scarlint/blob/main/docs/reference.md#changes-to-rules). Use branch protection to require review.

## Common problems

| Problem | Fix |
| --- | --- |
| PowerShell says running scripts is disabled when you run `npx` | Use `npx.cmd` in place of `npx`, or run the command in Command Prompt (`cmd`). |
| `npx` cannot find scarlint | Run `npm install -D scarlint` in the project, or `npm ci` if the dependency and lockfile are already there. Run the command from the repository root. |
| The hook is missing after cloning | Run `npm ci`, then `npx scarlint init` in your clone. Run `npx scarlint doctor` to check the setup. |
| Git uses a shared hooks folder or already has a hook | `init` prints the path or tells you an existing hook needs a line. Add `npx --no-install scarlint check --staged` to the active pre-commit hook so a failing check stops the commit. For a shared hook, run the line only in repos that use scarlint. |
| Codex has not trusted the hook | Open Codex in the repository, run `/hooks`, and trust the scarlint hook. |
| A rule reports too much | Discard a noisy proposal or edit it at review. For an installed rule, narrow its pattern or file scope in `.scarlint/rules/`, then run `npx scarlint test` and `npx scarlint check`. |

## Reference

[Commands, exit codes, verification, and rule changes](https://github.com/hoaga30/scarlint/blob/main/docs/reference.md) · [MIT license](LICENSE)

# Implementation notes

Paused on 2026-12-18. The design is in `design.md`; this file records where the work stands.

## Done
- All commands in the design: learn, init, check, test, list, accept, prune, hook.
- README in English and Vietnamese.
- Trial on a small sample shop (TypeScript + Python) with four real fix commits:

| Fix | Agent | Result |
| --- | --- | --- |
| Request without a timeout | Codex | Rule accepted on attempt 1, 24 s. It also found a second, real missing timeout elsewhere in the repo. |
| `sort` mutating a prop | Grok | Broad rule accepted on attempt 1, 84 s, one existing match. |
| `sort` mutating a prop | Codex | Narrow rule accepted on attempt 1, 72 s, only for .tsx. |
| Mutable default argument | Codex | Rule accepted on attempt 2, 40 s. |
| Discount threshold (`>` vs `>=`) | Codex, Grok | Correctly refused, unit test suggested. |

- First improvement round: rules default to `error` (warnings do not block a commit), sibling APIs are covered together, Grok runs with low effort (the default took over 3 minutes), progress lines while waiting.

## Not done
1. Security review. A read-only Grok review ran into its 10-minute limit without findings. Split it per module, and give it more time or lower effort.
2. Trial by an AI acting as a new user, from the README only. The installed hooks, `accept` and the pre-commit block have automated tests for check and hook, but have not been tried inside a live Claude Code or Codex session.
3. Second improvement round from that trial, then a final review.
4. macOS and Linux are untested.

## Known rough edges
- Notes about dropped dialect variants print raw ast-grep errors, including a temp path. Shorten to one line.
- Learning the same fix twice leaves two pending candidates. There is no command to discard one.
- `prune` evaluates each dialect variant separately, so a variant with no hits can be listed while its siblings are used.
- `fix` rewrites are left out of v0.1 on purpose.

## Working with other AI CLIs
- Codex's Windows sandbox blocks child processes started from Node (`spawn EPERM`), so its test runs fail there. Run the suite outside the sandbox.
- Headless Grok cannot ask for permission: any tool without an allow rule ends the run. `acceptEdits` did not cover file edits in our runs. Give explicit allow rules limited to the project (not tried yet).

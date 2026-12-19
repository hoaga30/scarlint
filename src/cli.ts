#!/usr/bin/env node
import { discard, pendingIds } from "./queue.js";
import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { doctor } from "./doctor.js";
import { addRules } from "./add.js";
import { runRuleTests } from "./astgrep.js";
import { check, formatFinding, inside, isRuleChangeFinding } from "./check.js";
import { repoRoot } from "./git.js";
import { hook } from "./hook.js";
import { init } from "./init.js";
import { defaultPruneDays, prune, removeRules } from "./prune.js";
import { redact } from "./redact.js";
import { acceptMany, listPending, reviewQueue, review, sanitizeTerminal } from "./review.js";
import { listRules, scanConfig } from "./store.js";
import { ScarlintError, type AgentName, type ChangeSource } from "./types.js";

const bool = { type: "boolean" } as const;
const str = { type: "string" } as const;
const commands = {
  learn: {
    syntax: 'learn [description] [--commit <rev> | --staged | --worktree | --no-diff] [--agent <name>] [--timeout <seconds>] [--yes] [--allow-existing]',
    example: "learn",
    detail: "With no options, learn uses your uncommitted fix, or the last commit if there are no uncommitted changes.",
    options: { commit: str, staged: bool, worktree: bool, "no-diff": bool, agent: str, timeout: str, yes: bool, "allow-existing": bool },
  },
  import: { syntax: "import [file...] [--agent <name>] [--timeout <s>] [--yes] [--verbose] [--again]", example: "import AGENTS.md --yes", options: { agent: str, timeout: str, yes: bool, verbose: bool, again: bool } },
  add: {
    syntax: "add [id...] [--all]",
    example: "add no-eval",
    options: { all: bool },
  },
  init: {
    syntax: "init [--agent claude,codex] [--no-pre-commit] [--github-action]", example: "init",
    options: { agent: str, "no-pre-commit": bool, "github-action": bool },
  },
  check: { syntax: "check [paths... | --staged | --since <rev>] [--json] [--protect-rules]", example: "check --staged",
    detail: "--since compares commits after the merge base with <rev> up to HEAD. Uncommitted changes are not included.",
    options: { staged: bool, since: str, json: bool, "protect-rules": bool } },
  doctor: { syntax: "doctor", example: "doctor", detail: "Checks Git, ast-grep, rules, tests and hooks; the last line reports problems or commit protection.", options: {} },
  test: { syntax: "test", example: "test", options: {} },
  list: { syntax: "list", example: "list", options: {} },
  accept: { syntax: "accept [id...]", example: "accept no-unsafe-calls", detail: "Accept a proposal from the waiting list (scarlint pending).", options: {} },
  pending: { syntax: "pending", example: "pending", options: {} },
  review: { syntax: "review [id...]", example: "review", options: {} },
  discard: { syntax: "discard <id...>", example: "discard no-eval", options: {} },
  remove: { syntax: "remove <id...>", example: "remove no-eval", options: {} },
  prune: { syntax: "prune [--days <days>] [--apply] [--yes]", example: `prune --days ${defaultPruneDays}`,
    detail: `The default age limit is ${defaultPruneDays} days.`, options: { days: str, apply: bool, yes: bool } },
  hook: { syntax: "hook claude|codex", example: "hook codex", options: {} },
};

function usage(message: string): never {
  throw new ScarlintError(message, "Run scarlint --help.", 2);
}

function integer(value: string | undefined, fallback: number, name: string, minimum: number): number {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < minimum) usage(`Invalid --${name}.`);
  return number;
}

async function run(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === "--version" && !rest.length) {
    const packageText = await readFile(new URL("../../package.json", import.meta.url), "utf8");
    console.log(JSON.parse(packageText).version);
    return 0;
  }
  if (!command || ((command === "--help" || command === "-h") && !rest.length)) {
    console.log(`Usage: scarlint <command> [options]\nCommands: ${Object.keys(commands).join(", ")}\nRun scarlint <command> --help for an example.
Exit codes: 0 ok, 1 errors found or failure, 2 usage, 3 saved for review, 4 not expressible as a rule, 5 no rule passed the checks.`);
    return 0;
  }
  if (!Object.hasOwn(commands, command)) usage(`Unknown command ${command}.`);
  const definition = commands[command as keyof typeof commands];
  let parsed;
  try {
    parsed = parseArgs({
      args: rest, allowPositionals: true,
      options: { ...definition.options, help: { ...bool, short: "h" } },
    });
  } catch (error) {
    usage(error instanceof Error ? error.message : String(error));
  }
  const { positionals } = parsed;
  const values: Record<string, unknown> = parsed.values;
  if (values.help) {
    console.log(`Usage: scarlint ${definition.syntax}\nExample: scarlint ${definition.example}`);
    if ("detail" in definition) console.log(definition.detail);
    if (command === "learn") console.log(`--commit <rev>  Use the specified commit.
--staged  Use staged changes.
--worktree  Use working tree changes.
--no-diff  Learn from a description alone.
--allow-existing  Allow existing matches when saving with --yes.
--agent, --timeout and --yes do not change which diff learn uses.`);
    if (command === "learn" || command === "import") console.log(`--agent <name>  Choose the AI agent (default auto).
--timeout <seconds>  Set the timeout per AI call (default 180).
--yes  Save eligible rules without prompting.
--help  Show this help.`);
    if (command === "import") console.log(`--verbose  Show more planning details.
--again  Reconsider previously handled sentences.`);
    if (command === "init") console.log("Plain scarlint init sets up only the Git hook; --agent adds Claude Code or Codex hooks.");
    return 0;
  }
  const gets = (key: string) => typeof values[key] === "string" ? values[key] : undefined;
  const flag = (key: string) => values[key] === true;
  // Windows can name one folder two ways (8.3 short names), so compare real paths only.
  const cwd = await realpath(process.cwd());
  const root = async () => realpath(await repoRoot(cwd));
  const unlimited = ["check", "add", "import", "accept", "discard", "remove", "review"].includes(command);
  if (!unlimited && positionals.length > (["learn", "accept", "hook"].includes(command) ? 1 : 0)) {
    usage(`Unexpected positional arguments for ${command}.`);
  }
  switch (command) {
    case "learn": {
      const commit = gets("commit");
      const choices = [commit !== undefined, flag("staged"), flag("worktree"), flag("no-diff")];
      if (choices.filter(Boolean).length > 1) usage("Choose only one diff source.");
      if (commit === "") usage("--commit requires a revision.");
      const description = positionals[0] ?? "";
      if (flag("no-diff") && !description.trim()) usage("--no-diff requires a description.");
      const source: ChangeSource | null = commit !== undefined ? { kind: "commit", rev: commit }
        : flag("staged") ? { kind: "staged" } : flag("worktree") ? { kind: "worktree" }
        : flag("no-diff") ? null : { kind: "auto" };
      const agent = gets("agent") ?? "auto";
      if (!["auto", "claude", "codex", "grok", "custom"].includes(agent)) usage("Unknown agent.");
      const timeoutMs = integer(gets("timeout"), 180, "timeout", 1) * 1000;
      if (timeoutMs > 2_147_483_647) usage("--timeout is too large.");
      const repo = await root();
      const { learn } = await import("./learn.js");
      const result = await learn({
        root: repo, source, description, agent: agent as AgentName | "auto", timeoutMs,
        created: new Date().toISOString().slice(0, 10),
        log: (line: string) => console.log(sanitizeTerminal(line)),
      });
      if (result.kind === "not_expressible") {
        console.log(sanitizeTerminal(`${result.reason}\n${result.fallback.kind}: ${result.fallback.suggestion}`));
        if (!positionals.length) console.log('To ban the pattern anyway, describe it: scarlint learn "what to write instead of what".');
        return 4;
      }
      if (result.kind === "failed") {
        console.error(sanitizeTerminal(result.failures.join("\n")));
        return 5;
      }
      return review(repo, result.accepted, {
        yes: flag("yes"), allowExisting: flag("allow-existing"), ...(result.change ? { change: result.change } : {}),
      });
    }
    case "import": {
      const agent = gets("agent") ?? "auto";
      if (!["auto", "claude", "codex", "grok", "custom"].includes(agent)) usage("Unknown agent.");
      const timeoutMs = integer(gets("timeout"), 180, "timeout", 1) * 1000;
      if (timeoutMs > 2_147_483_647) usage("--timeout is too large.");
      const { importRules } = await import("./import.js");
      return importRules({ root: await root(), cwd, paths: positionals, verbose: flag("verbose"), again: flag("again"), agent: agent as AgentName | "auto", timeoutMs, yes: flag("yes"), created: new Date().toISOString().slice(0, 10) });
    }
    case "add": {
      if (flag("all") && positionals.length) usage("Do not combine rule ids with --all.");
      return addRules(await root(), positionals, flag("all"), new Date().toISOString().slice(0, 10));
    }
    case "init": {
      const agents = gets("agent")?.split(",").map((name) => {
        if (name !== "claude" && name !== "codex") usage("Init agents must be claude or codex.");
        return name;
      }) ?? [];
      for (const message of await init(await root(), {
        agents, preCommit: !flag("no-pre-commit"), githubAction: flag("github-action"),
      })) console.log(sanitizeTerminal(message));
      return 0;
    }
    case "check": {
      const staged = flag("staged");
      const since = gets("since");
      if (flag("protect-rules") && !staged && since === undefined) usage("--protect-rules requires --staged or --since.");
      if (since !== undefined && (!since || staged || positionals.length)) usage("--since requires a revision and cannot be combined with --staged or paths.");
      if (staged && positionals.length) usage("--staged cannot be combined with paths.");
      const repo = await root();
      const paths = staged || since !== undefined ? [] : await Promise.all((positionals.length ? positionals : ["."]).map(async (path) => {
        const file = resolve(cwd, path);
        const relative = inside(repo, await realpath(file).catch(() => file));
        if (relative === undefined) usage("Check paths must be inside the repository.");
        return relative;
      }));
      const findings = await check(repo, paths, staged, since, flag("protect-rules"));
      if (flag("json")) console.log(JSON.stringify(findings).replace(/[\u007f-\u009f]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`));
      else for (const finding of findings) console.log(formatFinding(finding));
      const errors = findings.filter((finding) => finding.severity === "error");
      const ruleErrors = errors.filter(isRuleChangeFinding).length;
      const lineErrors = errors.length - ruleErrors;
      if (staged && errors.length) {
        const counts = [];
        if (lineErrors) counts.push(`${lineErrors} error${lineErrors === 1 ? "" : "s"} on staged lines`);
        if (ruleErrors) counts.push(`${ruleErrors} error${ruleErrors === 1 ? "" : "s"} from rule changes`);
        console.error(`scarlint blocked this commit: ${counts.join(" and ")}.`);
        if (lineErrors) console.error("Fix the lines, git add the files again, then commit.");
      }
      if (ruleErrors || (staged && errors.length && findings.some(isRuleChangeFinding))) {
        console.error("Rules were removed or changed. Restore them, or ask a person to approve the change.");
      }
      return errors.length ? 1 : 0;
    }
    case "doctor": return doctor(cwd);
    case "test": {
      const repo = await root();
      const result = await runRuleTests(await scanConfig(repo));
      // ast-grep fails when there is nothing to run, which would break CI right after init.
      if (!result.ok && result.output.includes("No test cases were run") && !(await listRules(repo)).length) {
        console.log("No rules to test yet.");
        return 0;
      }
      if (result.output) console.log(sanitizeTerminal(result.output.trimEnd()));
      return result.ok ? 0 : 1;
    }
    case "list": {
      const rules = await listRules(await root());
      console.log(rules.length ? "RULE  LANGUAGE  SEVERITY  CREATED  SOURCE  TIMES TRIGGERED (this machine)" : "No rules yet. Run scarlint learn after fixing a mistake.");
      for (const rule of rules) {
        console.log(sanitizeTerminal([rule.id, rule.language, rule.severity, rule.created ?? "", rule.source ?? "", rule.hits].join("  ")));
      }
      return 0;
    }
    case "accept":
      return acceptMany(await root(), positionals);
    case "pending": return listPending(await root());
    case "review":
      if (!process.stdin.isTTY || !process.stdout.isTTY) throw new ScarlintError("Review requires a terminal. Use pending, accept or discard.", undefined, 2);
      return reviewQueue(await root(), positionals);
    case "discard": {
      if (!positionals.length) usage("Discard requires an id.");
      const repo = await root();
      const waiting = await pendingIds(repo);
      const missing = positionals.filter(id => !waiting.includes(id));
      if (missing.length) {
        const saved = (await listRules(repo)).find(rule => missing.includes(rule.id));
        if (saved) throw new ScarlintError(`Rule ${saved.id} is already saved. Use scarlint remove ${saved.id}.`);
      }
      return discard(repo, positionals);
    }
    case "remove":
      if (!positionals.length) usage("Usage: scarlint remove <id...>");
      await removeRules(await root(), positionals);
      return 0;
    case "prune": {
      const days = integer(gets("days"), defaultPruneDays, "days", 0);
      await prune(await root(), { days, apply: flag("apply"), yes: flag("yes") });
      return 0;
    }
    case "hook": {
      const agent = positionals[0];
      if (agent !== "claude" && agent !== "codex") usage("Choose scarlint hook claude or scarlint hook codex.");
      process.stdin.setEncoding("utf8");
      let input = "";
      for await (const chunk of process.stdin) input += chunk;
      return hook(undefined, cwd, agent, input);
    }
    default:
      return usage(`Unknown command ${command}.`);
  }
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const hookCommand = process.argv[2] === "hook";
  console.error(sanitizeTerminal((hookCommand ? redact(message).text : message).replace(/\s+/g, " ")).trim() || "Scarlint failed.");
  if (!hookCommand && error instanceof ScarlintError && error.hint) console.error(sanitizeTerminal(error.hint));
  if (!hookCommand && process.env.SCARLINT_DEBUG === "1" && error instanceof Error && error.stack) {
    console.error(sanitizeTerminal(error.stack));
  }
  process.exitCode = error instanceof ScarlintError ? error.exitCode : 1;
}


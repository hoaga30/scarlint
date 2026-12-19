import { pendingIds } from "./queue.js";
import { constants } from "node:fs";
import { access, cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { parse } from "yaml";
import { astGrepVersion, runRuleTests } from "./astgrep.js";
import { check, inside } from "./check.js";
import { git, repoRoot } from "./git.js";
import { hook } from "./hook.js";
import { readInstructions } from "./import.js";
import { preCommitPath } from "./init.js";
import { sanitizeTerminal } from "./review.js";
import { isLanguageVariant, listRules, object, readOptional, safePath, scanConfig } from "./store.js";

interface Result {
  status: "ok" | "problem" | "skipped";
  detail?: string;
  fix?: string;
}

function problem(detail: string, fix: string): Result {
  return { status: "problem", detail, fix };
}

function skipped(result: Result): Result {
  return { status: "skipped", detail: result.detail ?? "prerequisite failed" };
}

async function checkGit(cwd: string): Promise<Result> {
  return { status: "ok", detail: await realpath(await repoRoot(cwd)) };
}

async function checkAstGrep(root: string): Promise<Result> {
  return await astGrepVersion(root)
    ? { status: "ok" }
    : problem("ast-grep --version failed", "npm ci");
}

async function checkConfig(root: string): Promise<Result> {
  await scanConfig(root);
  return { status: "ok" };
}

async function checkRules(root: string): Promise<Result> {
  const rules = await listRules(root);
  if (!rules.length) return problem("no rules installed", "npx scarlint add --all" +
    (await readInstructions(root, root, []).then(() => true, () => false) ? " or npx scarlint import" : ""));
  const count = rules.filter(rule => !rules.some(base => isLanguageVariant(rule, base))).length;
  const variants = count < rules.length ? ` (${rules.length} with language variants)` : "";
  return { status: "ok", detail: `${count} rule${count === 1 ? "" : "s"}${variants}` };
}

async function checkRuleTests(root: string): Promise<Result> {
  const result = await runRuleTests(await scanConfig(root));
  return result.ok ? { status: "ok" }
    : problem(result.output.trim().replace(/\s+/g, " ") || "rule tests failed", "npx scarlint test");
}

async function checkPreCommit(root: string): Promise<Result> {
  const { file } = await preCommitPath(root);
  const source = await readOptional(file);
  if (source === undefined) return problem("no pre-commit hook", "npx scarlint init");
  const command = "npx --no-install scarlint check --staged";
  if (!source.split(/\r?\n/).some(line => !line.trimStart().startsWith("#") && line.includes(command))) {
    return problem("missing scarlint command", "Add npx --no-install scarlint check --staged to " + file);
  }
  if (process.platform !== "win32") {
    try {
      await access(file, constants.X_OK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
      return problem("pre-commit hook is not executable", `chmod +x ${file}`);
    }
  }
  return { status: "ok", detail: source === `#!/bin/sh\n${command}\n` ? file : `${file} (custom hook, not run by doctor)` };
}

async function checkAgent(root: string, agent: "claude" | "codex"): Promise<Result> {
  const path = agent === "claude" ? ".claude/settings.json" : ".codex/hooks.json";
  const source = await readOptional(await safePath(root, path));
  if (source === undefined) return { status: "skipped", detail: "not configured" };
  const hooks = object(object(JSON.parse(source))?.hooks);
  const matcher = agent === "claude" ? "Edit|Write|MultiEdit" : "apply_patch";
  for (const event of ["PostToolUse", "Stop"]) {
    const entries = hooks?.[event];
    const configured = Array.isArray(entries) && entries.some(entry => entry &&
      (event === "Stop" || entry.matcher === matcher) &&
      Array.isArray(entry.hooks) && entry.hooks.some((h: unknown) => object(h)?.type === "command" &&
        object(h)?.command === `npx --no-install scarlint hook ${agent}`));
    if (!configured) return problem(`missing scarlint ${event} hook in ${path}`, `npx scarlint init --agent ${agent}`);
  }
  return agent === "codex" ? { status: "ok", detail: "trust (/hooks) cannot be checked externally" } : { status: "ok" };
}

async function checkCanary(root: string, agents: boolean): Promise<Result> {
  const fix = "npx scarlint test";
  const extensions: Record<string, string> = { TypeScript: "ts", Tsx: "tsx", JavaScript: "js", Python: "py" };
  for (const rule of await listRules(root)) {
    const extension = extensions[rule.language];
    if (rule.files.length || !extension) continue;
    const source = await readOptional(await safePath(root, `.scarlint/tests/${rule.id}-test.yml`));
    const invalid = source && object(parse(source))?.invalid;
    if (!Array.isArray(invalid) || typeof invalid[0] !== "string") continue;
    const temp = await mkdtemp(resolve(tmpdir(), "scarlint-doctor-"));
    try {
      if (inside(root, await realpath(temp)) !== undefined) {
        return problem("temporary directory is inside repository", fix);
      }
      const config = object(parse(await readFile(await scanConfig(root), "utf8"))) ?? {};
      for (const key of ["ruleDirs", "utilDirs"]) {
        const dirs = config[key] ?? [];
        if (!Array.isArray(dirs) || dirs.some(dir => typeof dir !== "string")) {
          return problem(`invalid ${key} in sgconfig.yml`, "npx scarlint init");
        }
        for (const dir of dirs) {
          const relative = inside(root, resolve(root, dir));
          if (!relative || relative === ".") return problem(`cannot copy ${key} path ${dir}`, fix);
          await cp(resolve(root, dir), resolve(temp, relative), { recursive: true });
        }
      }
      await cp(await safePath(root, "sgconfig.yml"), resolve(temp, "sgconfig.yml"));
      const file = `canary.${extension}`;
      await git(temp, ["init"]);
      await writeFile(resolve(temp, file), invalid[0]);
      await git(temp, ["add", "--force", "--", file]);
      const findings = await check(temp, [], true);
      const reports: string[] = [];
      const code = await hook(await realpath(temp), temp, "claude",
        JSON.stringify({ tool_input: { file_path: file } }), message => { reports.push(message); });
      const missed = [];
      if (!findings.some(f => f.ruleId === rule.id)) missed.push("commit check");
      if (code !== 2 || !reports.some(message => message.split("\n")[0]?.endsWith(`  ${rule.id}`))) missed.push("edit hook");
      return missed.length ? problem(`${rule.id} missed by ${missed.join(" and ")}`, fix)
        : { status: "ok", detail: `a sample violation of ${rule.id} was caught by the commit check${agents ? " and edit hook" : ""}` };
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  return { status: "skipped", detail: "no suitable invalid example" };
}

export async function doctor(cwd: string): Promise<number> {
  let problems = 0;
  async function item(name: string, fix: string, run: () => Promise<Result>, dependency?: Result): Promise<Result> {
    let result: Result;
    try {
      result = dependency && dependency.status !== "ok" ? skipped(dependency) : await run();
    } catch (error) {
      result = problem(error instanceof Error ? error.message : String(error), fix);
    }
    if (result.status === "problem") problems++;
    const detail = result.detail ? `: ${result.detail.replace(/\s+/g, " ")}` : "";
    console.log(sanitizeTerminal(`${result.status.padEnd(9)}${name}${detail}${result.fix ? ` - ${result.fix}` : ""}`));
    return result;
  }

  const gitResult = await item("Git", "git init (install Git if missing)", () => checkGit(cwd));
  const root = gitResult.detail ?? cwd;
  const astGrep = await item("ast-grep", "npm ci", () => checkAstGrep(root), gitResult);
  const config = await item("sgconfig.yml", "npx scarlint init", () => checkConfig(root), gitResult);
  const rules = await item("Rules", "npx scarlint add --all", () => checkRules(root), config);
  const ruleDependency = rules.status !== "ok" ? rules : astGrep;
  const tests = await item("Rule tests", "npx scarlint test", () => checkRuleTests(root), ruleDependency);
  const preCommit = await item("Pre-commit", "Check access to the pre-commit hook", () => checkPreCommit(root), gitResult);
  const claude = await item("Claude Code", "npx scarlint init --agent claude", () => checkAgent(root, "claude"), gitResult);
  const codex = await item("Codex", "npx scarlint init --agent codex", () => checkAgent(root, "codex"), gitResult);
  console.log(`Proposals waiting for review: ${await pendingIds(root).then(ids => ids.length).catch(() => "unavailable")}`);
  await item("Sample violation", "npx scarlint test", () => checkCanary(root, claude.status !== "skipped" || codex.status !== "skipped"), tests);
  console.log(problems ? `${problems} problem${problems === 1 ? "" : "s"}`
    : preCommit.detail?.includes("custom hook, not run by doctor")
      ? "Scarlint checks passed. The custom pre-commit hook contains the commit check."
      : "This project is protected: commits are checked.");
  return problems ? 1 : 0;
}

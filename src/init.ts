import { lstat, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { inside } from "./check.js";
import { git } from "./git.js";
import { atomicWrite, ensureLayout, missing, object, readOptional, safePath } from "./store.js";
import { ScarlintError } from "./types.js";

interface InitOptions {
  agents: readonly ("claude" | "codex" | "gemini")[];
  preCommit: boolean;
  githubAction: boolean;
}

const workflow = `name: scarlint
on: [push, pull_request]
jobs:
  scarlint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: npm ci
      - run: npx --no-install scarlint test
      - run: npx --no-install scarlint check --since "$BASE_SHA"
        env:
          BASE_SHA: \${{ github.event.pull_request.base.sha || github.event.before }}
`;

async function createOnce(file: string, data: string, mode?: number): Promise<boolean> {
  try {
    await lstat(file);
    return false;
  } catch (error) {
    if (!missing(error)) throw error;
  }
  await mkdir(dirname(file), { recursive: true });
  try {
    await atomicWrite(file, data, true, mode);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/** Like realpath, but also works when the last folders do not exist yet. */
export async function real(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!missing(error) || dirname(path) === path) throw error;
    return resolve(await real(dirname(path)), basename(path));
  }
}

/** `ours` is false when core.hooksPath points at a folder shared with other repos. */
export async function preCommitPath(root: string): Promise<{ file: string; ours: boolean }> {
  const gitPath = async (...args: string[]) =>
    resolve(root, (await git(root, ["rev-parse", ...args])).replace(/\r?\n$/, ""));
  const hooks = await real(await gitPath("--git-path", "hooks"));
  const common = await real(await gitPath("--git-common-dir"));
  const ours = inside(common, hooks) !== undefined || inside(await real(root), hooks) !== undefined;
  return { file: resolve(hooks, "pre-commit"), ours };
}

export async function init(root: string, options: InitOptions): Promise<string[]> {
  const settings = [];
  for (const agent of new Set(options.agents)) {
    const path = agent === "claude" ? ".claude/settings.json" : agent === "gemini" ? ".gemini/settings.json" : ".codex/hooks.json";
    const file = await safePath(root, path);
    const source = await readOptional(file);
    const matcher = agent === "claude" ? "Edit|Write|MultiEdit" : agent === "gemini" ? "write_file|replace" : "apply_patch";
    const command = `npx --no-install scarlint hook ${agent}`;
    try {
      const data = object(JSON.parse(source ?? "{}"));
      if (!data) throw new Error();
      const hooks = object(data.hooks ?? {});
      if (!hooks) throw new Error();
      const entries = hooks[agent === "gemini" ? "AfterTool" : "PostToolUse"] ?? [];
      if (!Array.isArray(entries)) throw new Error();
      const matching = entries.map(object).find((entry) => entry?.matcher === matcher);
      if (matching && !Array.isArray(matching.hooks)) throw new Error();
      const commands: unknown[] = matching ? matching.hooks as unknown[] : [];
      const entry = { type: "command", command, ...(agent === "gemini" ? { name: "scarlint", timeout: 30000 } : {}) };
      const own = commands.findIndex(item => object(item)?.command === command && (agent === "gemini" || object(item)?.type === "command"));
      if (own < 0 || Object.entries(entry).some(([key, value]) => object(commands[own])?.[key] !== value)) {
        if (own < 0) commands.push(entry);
        else commands[own] = { ...object(commands[own]), ...entry };
        if (!matching) entries.push({ matcher, hooks: commands });
        hooks[agent === "gemini" ? "AfterTool" : "PostToolUse"] = entries;
        data.hooks = hooks;
        settings.push([file, JSON.stringify(data, null, 2) + "\n"] as const);
      }
    } catch {
      throw new ScarlintError(`Invalid ${path}.`, "Repair the hook settings and rerun init.");
    }
  }
  const hookPath = options.preCommit ? await preCommitPath(root) : undefined;
  const workflowPath = options.githubAction ? await safePath(root, ".github/workflows/scarlint.yml") : undefined;
  const messages = await ensureLayout(root);
  for (const [file, source] of settings) {
    await mkdir(dirname(file), { recursive: true });
    await atomicWrite(file, source);
    messages.push(inside(root, file) ?? file);
  }
  let installedHook: string | undefined;
  if (hookPath) {
    const command = "npx --no-install scarlint check --staged";
    if (!hookPath.ours) {
      messages.push(`This repo uses a shared hooks folder (${hookPath.file}), left untouched. Add this line to its pre-commit hook: ${command}`);
    } else if (!await createOnce(hookPath.file, `#!/bin/sh\n${command}\n`, 0o755)) {
      if (!(await readOptional(hookPath.file))?.includes(command)) {
        messages.push(`Existing pre-commit hook. Add this line: ${command}`);
      }
    } else {
      installedHook = inside(await real(root), hookPath.file) ?? hookPath.file;
    }
  }
  if (workflowPath) {
    messages.push(await createOnce(workflowPath, workflow)
      ? ".github/workflows/scarlint.yml" : "Existing .github/workflows/scarlint.yml left unchanged.");
  }
  if (options.agents.includes("codex")) messages.push("Trust the Codex hook: open Codex here and run /hooks.");
  messages.push("Commit these files so that everyone who clones the repo gets the rules.");
  if (installedHook) messages.push(`Installed on this machine only: ${installedHook}`);
  return messages;
}

import { real } from "./init.js";
import { parse } from "yaml";
import { lstat, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { languageOf } from "./astgrep.js";
import { checkWorktree, formatFinding, inside, isRuleChangeFinding, scanChanges } from "./check.js";
import { changedHunks, repoRoot, trackedFiles } from "./git.js";
import { redact } from "./redact.js";
import { sanitizeTerminal } from "./review.js";
import { missing, object, readOptional, recordHits, reportStopFindings, safePath, scanConfig } from "./store.js";
import { ScarlintError } from "./types.js";
import { touches } from "./verify.js";

function hookPaths(agent: "claude" | "codex", payload: Record<string, unknown>): string[] {
  const tool = object(payload.tool_input);
  if (agent === "codex") {
    if (typeof payload.tool_name !== "string") throw new ScarlintError("Missing hook tool_name.");
    if (payload.tool_name !== "apply_patch") return [];
    if (typeof tool?.command !== "string") throw new ScarlintError("Missing hook patch.");
    return [...tool.command.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)\r?$/gm)]
      .map((match) => match[1] ?? "");
  }

  if (typeof tool?.file_path !== "string" || !tool.file_path) throw new ScarlintError("Invalid hook file_path.");
  return [tool.file_path];
}

type Report = (message: string) => void | Promise<void>;

function writeReport(message: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stderr.write(message + "\n", error => error ? reject(error) : resolve());
  });
}

async function stop(root: string, agent: "claude" | "codex", report: Report): Promise<number> {
  const current = await checkWorktree(root);
  let code = 0;
  await reportStopFindings(root, agent, [...current.keys()], async (pending, written) => {
    if (!pending.length) return;
    code = 2;
    const displayed = pending.slice(0, 20);
    const findings = displayed.map(hash => current.get(hash)!);
    for (const [index, finding] of findings.entries()) {
      await report(formatFinding(finding));
      written.push(displayed[index]!);
    }
    if (pending.length > 20) await report(`... and ${pending.length - 20} more. Run npx scarlint check --staged after git add.`);
    if (findings.some(finding => !isRuleChangeFinding(finding))) {
      await report("Fix these lines before you finish, or tell the user why they should stay.");
    }
    if (findings.some(isRuleChangeFinding)) {
      await report("scarlint rules were removed or changed. If the user did not ask for this, restore them; otherwise tell the user what changed.");
    }
  });
  return code;
}

export async function hook(repo: string | undefined, cwd: string, agent: "claude" | "codex", input: string, report: Report = writeReport): Promise<number> {
  try {
    const payload = object(JSON.parse(input));
    if (!payload) throw new ScarlintError("Expected a hook JSON object.");
    const event = payload.hook_event_name;
    if (event === "Stop" && payload.stop_hook_active === true) return 0;
    if (event !== undefined && event !== "PostToolUse" && event !== "Stop") return 0;
    const directory = event === "Stop" && typeof payload.cwd === "string" ? resolve(cwd, payload.cwd) : cwd;
    const root = repo ?? await realpath(await repoRoot(directory));
    if (event === "Stop") return await stop(root, agent, report);
    const paths = new Set<string>();
    const rawPaths = hookPaths(agent, payload).map(raw => resolve(cwd, raw));
    const protectedPaths = [".scarlint/rules", ".scarlint/tests", "sgconfig.yml"];
    const config = object(parse((await readOptional(await safePath(root, "sgconfig.yml"))) ?? ""));
    if (Array.isArray(config?.ruleDirs)) protectedPaths.push(...config.ruleDirs.filter((dir): dir is string => typeof dir === "string"));
    const protectedReal = await Promise.all(protectedPaths.map(dir => real(resolve(root, dir))));
    let changedRules = false;
    for (const raw of rawPaths) {
      const canonical = await real(raw);
      if (protectedReal.some(dir => inside(dir, canonical) !== undefined)) changedRules = true;
      try {
        const file = await realpath(resolve(cwd, raw));
        const path = inside(root, file);
        if (path && languageOf(path) && (await lstat(file)).isFile()) paths.add(path);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    if (changedRules) await report("You changed scarlint rules. Ask the user unless they requested this change.");
    if (!paths.size) return changedRules ? 2 : 0;
    const tracked = new Set(await trackedFiles(root));
    const hunks = await changedHunks(root, { staged: false, paths: [...paths] });
    const findings = await scanChanges(root, await scanConfig(root), [...paths],
      finding => !tracked.has(finding.file) || touches(finding, hunks.get(finding.file) ?? [], "new"), true);
    await recordHits(root, findings);
    for (const finding of findings) await report(formatFinding(finding));
    return changedRules || findings.length ? 2 : 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await report(sanitizeTerminal(redact(message).text.replace(/\s+/g, " ")).trim() || "Hook failed.");
    return 1;
  }
}

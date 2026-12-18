import { real } from "./init.js";
import { parse } from "yaml";
import { suppressions } from "./suppression.js";
import { lstat, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { languageOf, scan } from "./astgrep.js";
import { formatFinding, inside } from "./check.js";
import { changedHunks, trackedFiles } from "./git.js";
import { sanitizeTerminal } from "./review.js";
import { missing, object, readOptional, recordHits, safePath, scanConfig } from "./store.js";
import { ScarlintError } from "./types.js";
import { touches } from "./verify.js";

function hookPaths(agent: "claude" | "codex" | "gemini", input: string): string[] {
  const payload = object(JSON.parse(input));
  if (!payload) throw new ScarlintError("Expected a hook JSON object.");
  const tool = object(payload.tool_input);
  if (agent === "codex") {
    if (typeof payload.tool_name !== "string") throw new ScarlintError("Missing hook tool_name.");
    if (payload.tool_name !== "apply_patch") return [];
    if (typeof tool?.command !== "string") throw new ScarlintError("Missing hook patch.");
    return [...tool.command.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)\r?$/gm)]
      .map((match) => match[1] ?? "");
  }

  if (agent === "gemini") {
    if (typeof payload.tool_name !== "string") throw new ScarlintError("Missing hook tool_name.");
    if (!["write_file", "replace"].includes(payload.tool_name)) return [];
  }
  if (typeof tool?.file_path !== "string" || !tool.file_path) throw new ScarlintError("Invalid hook file_path.");
  return [tool.file_path];
}

export async function hook(root: string, cwd: string, agent: "claude" | "codex" | "gemini", input: string, report = console.error): Promise<number> {
  try {
    const paths = new Set<string>();
    const rawPaths = hookPaths(agent, input).map(raw => resolve(cwd, raw));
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
    if (changedRules) report("You changed scarlint rules. Ask the user unless they requested this change.");
    if (!paths.size) return changedRules ? 2 : 0;
    const tracked = new Set(await trackedFiles(root));
    const hunks = await changedHunks(root, { staged: false, paths: [...paths] });
    const findings = [...await scan(root, { config: await scanConfig(root) }, [...paths]), ...await suppressions(root, [...paths], true)]
      .filter((finding) => !tracked.has(finding.file) || touches(finding, hunks.get(finding.file) ?? [], "new"));
    await recordHits(root, findings);
    for (const finding of findings) report(formatFinding(finding));
    return changedRules || findings.length ? 2 : 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    report(sanitizeTerminal(message.replace(/\s+/g, " ")).trim() || "Hook failed.");
    return 1;
  }
}

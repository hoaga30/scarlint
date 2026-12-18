import { lstat, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { languageOf, scan } from "./astgrep.js";
import { formatFinding, inside } from "./check.js";
import { changedHunks, trackedFiles } from "./git.js";
import { sanitizeTerminal } from "./review.js";
import { missing, object, recordHits, scanConfig } from "./store.js";
import { ScarlintError } from "./types.js";
import { touches } from "./verify.js";

function hookPaths(agent: "claude" | "codex", input: string): string[] {
  const payload = object(JSON.parse(input));
  if (!payload) throw new ScarlintError("Expected a hook JSON object.");
  const tool = object(payload.tool_input);
  if (agent === "codex") {
    if (typeof payload.tool_name !== "string") throw new ScarlintError("Missing hook tool_name.");
    if (payload.tool_name !== "apply_patch") return [];
    if (typeof tool?.command !== "string") throw new ScarlintError("Missing hook patch.");
    return [...tool.command.matchAll(/^\*\*\* (?:Add File|Update File|Move to): (.+)\r?$/gm)]
      .map((match) => match[1] ?? "");
  }

  if (typeof tool?.file_path !== "string" || !tool.file_path) throw new ScarlintError("Invalid hook file_path.");
  return [tool.file_path];
}

export async function hook(root: string, cwd: string, agent: "claude" | "codex", input: string): Promise<number> {
  try {
    const paths = new Set<string>();
    for (const raw of hookPaths(agent, input)) {
      try {
        const file = await realpath(resolve(cwd, raw));
        const path = inside(root, file);
        if (path && languageOf(path) && (await lstat(file)).isFile()) paths.add(path);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    if (!paths.size) return 0;
    const tracked = new Set(await trackedFiles(root));
    const hunks = await changedHunks(root, { staged: false, paths: [...paths] });
    const findings = (await scan(root, { config: await scanConfig(root) }, [...paths]))
      .filter((finding) => !tracked.has(finding.file) || touches(finding, hunks.get(finding.file) ?? [], "new"));
    await recordHits(root, findings);
    for (const finding of findings) console.error(formatFinding(finding));
    return findings.length ? 2 : 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(sanitizeTerminal(message.replace(/\s+/g, " ")).trim() || "Hook failed.");
    return 1;
  }
}

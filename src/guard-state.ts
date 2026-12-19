import { resolve } from "node:path";
import { lstat, readFile, readlink } from "node:fs/promises";
import { git, gitBlob } from "./git.js";
import { safePath } from "./store.js";
import { redact } from "./redact.js";
import { sanitizeTerminal } from "./review.js";
import type { Finding } from "./types.js";
import { ignoreCase, exportConfig, normalizeDir, safeDir, parseConfig, throughLink, listedLink, ruleDocuments, listingEntries } from "./guard-inputs.js";

export interface InstalledRule {
  file: string;
  id: string;
  document: Record<string, unknown>;
}

export interface State {
  rules: InstalledRule[];
  utils: Map<string, unknown>;
  config: Record<string, unknown>;
  links: Map<string, string>;
  invalid: Set<string>;
  present: boolean;
  blocked: Set<string>;
}

export function guardFinding(file: string, message: string): Finding {
  const clean = (value: string) => sanitizeTerminal(redact(value).text);
  return { file: clean(file), ruleId: "scarlint-rule-change", severity: "warning",
    message: clean(message), line: 1, column: 1, endLine: 1, text: "" };
}

export function normalizeLinkTarget(target: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return target;
  const normalized = target.replace(/\\/g, "/")
    .replace(/^\/\/\?\/UNC\//i, "//")
    .replace(/^\/\/\?\//, "");
  if (/^(?:[a-z]:)?\/+$/i.test(normalized)) return normalized.replace(/\/+$/, "/");
  return normalized.replace(/\/+$/, "");
}

export function addWorktreeRulePaths(entries: Map<string, string>, paths: Iterable<string>, fold: (value: string) => string): void {
  const seen = new Set([...entries.keys()].map(fold));
  for (const file of paths) {
    const key = fold(file);
    if (seen.has(key) || (file !== "sgconfig.yml" && !/\.ya?ml$/i.test(file))) continue;
    entries.set(file, "100644 ");
    seen.add(key);
  }
}

export async function state(root: string, revision: string | undefined, warnings: Finding[], folder: string,
  worktree: boolean | { base: string; untracked: string[] } = false): Promise<State> {
  const result: State = { rules: [], utils: new Map(), config: {}, links: new Map(), invalid: new Set(), present: false, blocked: new Set() };
  const insensitive = await ignoreCase(root);
  const fold = (value: string) => insensitive ? value.toLowerCase() : value;
  const listing = await git(root, revision ? ["ls-tree", "-r", "-z", revision] : ["ls-files", "-s", "-z"]);
  const entries = listingEntries(listing);
  if (typeof worktree === "object") {
    const base = listingEntries(await git(root, ["ls-tree", "-r", "-z", worktree.base]));
    addWorktreeRulePaths(entries, [...worktree.untracked, ...base.keys()], fold);
  }
  const warn = (file: string) => {
    result.invalid.add(file);
    if (!warnings.some(f => f.file === guardFinding(file, "").file)) warnings.push(guardFinding(file, "Cannot read or validate rule configuration (including invalid UTF-8)."));
  };
  result.present = entries.has("sgconfig.yml");
  if (!result.present) return result;
  if (!worktree) await exportConfig(root, revision, folder, entries, fold, listing);
  async function read(file: string): Promise<string | undefined> {
    const entry = entries.get(file);
    if (!entry) return;
    if (!/^100(?:644|755) /.test(entry)) { warn(file); return; }
    try {
      if (worktree) {
        const path = await safePath(root, file);
        if (!(await lstat(path)).isFile()) return;
        return new TextDecoder("utf-8", { fatal: true }).decode(await readFile(path));
      }
      return new TextDecoder("utf-8", { fatal: true }).decode(await readFile(resolve(folder, file)));
    } catch (error) {
      if (!worktree || (error as NodeJS.ErrnoException).code !== "ENOENT") warn(file);
      return;
    }
  }
  const source = await read("sgconfig.yml");
  if (source === undefined) {
    if (!result.invalid.has("sgconfig.yml")) result.present = false;
    return result;
  }
  try {
    result.config = parseConfig(source);
    for (const key of ["ruleDirs", "utilDirs"]) {
      const dirs = result.config[key] ?? [];
      if (!Array.isArray(dirs) || dirs.some(dir => typeof dir !== "string" || !safeDir(dir) || !safeDir(normalizeDir(dir)))) throw new Error();
    }
    for (const key of ["ruleDirs", "utilDirs"]) {
      const dirs = result.config[key] ?? [];
      const seen = new Set<string>();
      for (const raw of dirs as string[]) {
        const dir = normalizeDir(raw);
        const blocked = worktree ? await throughLink(root, dir) : listedLink(dir, entries, fold);
        if (blocked) result.blocked.add(dir);
        for (const [file, mode] of entries) {
          if (fold(file) !== fold(dir) && dir !== "." && !fold(file).startsWith(fold(dir) + "/") && !fold(dir).startsWith(fold(file) + "/")) continue;
          if (seen.has(file)) continue;
          seen.add(file);
          if (mode.startsWith("160000 ")) {
            const oid = mode.split(" ")[revision ? 2 : 1]!;
            const checkedOut = worktree && await lstat(resolve(root, file, ".git")).catch(() => undefined);
            result.links.set(file, checkedOut ? (await git(resolve(root, file), ["rev-parse", "HEAD"]).catch(() => oid)).trim() : oid);
            continue;
          }
          if (mode.startsWith("120000 ")) {
            const parent = file.split("/").slice(0, -1).join("/") || ".";
            const value = worktree ? (await throughLink(root, parent) ? undefined : await readlink(resolve(root, file)).catch(() => undefined)) : await gitBlob(root, `${revision ?? ""}:${file}`);
            if (value !== undefined) result.links.set(file, normalizeLinkTarget(value, process.platform));
            continue;
          }
          if (blocked) continue;
          if (!/\.ya?ml$/i.test(file) || fold(dir).startsWith(fold(file) + "/")) continue;
          try {
            const content = await read(file);
            if (content === undefined) continue;
            const docs = ruleDocuments(content, key === "ruleDirs");
            if (key === "utilDirs") result.utils.set(file, docs);
            else for (const document of docs) result.rules.push({ file, id: document.id as string, document });
          } catch { warn(file); }
        }
      }
    }
  } catch { warn("sgconfig.yml"); }
  return result;
}

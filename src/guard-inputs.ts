import { lstat, mkdir, readFile } from "node:fs/promises";
import { isAbsolute, posix, resolve, win32 } from "node:path";
import { isMap, parseDocument, parseAllDocuments } from "yaml";
import { exportIndex, git, gitBlob } from "./git.js";
import { object } from "./store.js";

export const normalizeDir = (dir: string) => posix.normalize(dir.replaceAll("\\", "/")).replace(/\/$/, "");

export function safeDir(dir: string): boolean {
  return !!dir && !dir.includes("\0") && !isAbsolute(dir) && !win32.isAbsolute(dir) && dir !== ".." && !dir.startsWith("../");
}
export async function ignoreCase(root: string): Promise<boolean> {
  return (await git(root, ["config", "--bool", "core.ignorecase"]).catch(() => "")).trim() === "true";
}

export function parseConfig(source: string): Record<string, unknown> {
  const doc = parseDocument(source);
  if (doc.errors.length || (doc.contents !== null && !isMap(doc.contents))) throw new Error("Invalid config");
  return object(doc.toJS()) ?? {};
}

export function ruleDocuments(content: string, installed: boolean): Record<string, unknown>[] {
  return parseAllDocuments(content).map(doc => {
    const value = object(doc.toJS());
    if (doc.errors.length || typeof value?.id !== "string" || !object(value.rule) ||
      (installed && typeof value.language !== "string")) throw new Error("Invalid rule");
    return value;
  });
}

export function listingEntries(listing: string): Map<string, string> {
  return new Map(listing.split("\0").filter(Boolean).map(entry => {
    const tab = entry.indexOf("\t");
    return [entry.slice(tab + 1), entry.slice(0, tab)];
  }));
}

export function scanDirectories(source: Record<string, unknown>, blocked: Set<string>, fold: (value: string) => string) {
  const config = { ...source };
  for (const key of ["ruleDirs", "utilDirs"]) {
    if (Array.isArray(config[key])) config[key] = config[key].filter(dir => ![...blocked].some(path => fold(path) === fold(normalizeDir(dir))));
  }
  return config;
}

function directories(source: string): string[] {
  const config = parseConfig(source);
  return ["ruleDirs", "utilDirs"].flatMap(key => {
    const dirs = config[key] ?? [];
    if (!Array.isArray(dirs) || dirs.some(dir => typeof dir !== "string")) throw new Error("Invalid config directories");
    return dirs.map(normalizeDir);
  });
}

export async function throughLink(root: string, dir: string): Promise<boolean> {
  let path = root;
  for (const part of dir.split("/")) {
    path = resolve(path, part);
    const stat = await lstat(path).catch(() => undefined);
    if (!stat) return false;
    if (stat.isSymbolicLink()) return true;
  }
  return false;
}

export function listedLink(dir: string, entries: Map<string, string>, fold: (value: string) => string): boolean {
  return [...entries].some(([file, mode]) => mode.startsWith("120000 ") &&
    (fold(dir) === fold(file) || fold(dir).startsWith(fold(file) + "/")));
}

export async function guardTriggered(root: string, base: string, head?: string, protect = false): Promise<boolean> {
  const magic = await ignoreCase(root) ? ":(top,icase,literal)" : ":(top,literal)";
  const diff = (paths: string[], revisions: string[]) => git(root,
    ["diff", "--no-ext-diff", "--no-renames", "--ignore-submodules=none", "--raw", "-z", ...revisions, "--", ...paths]);
  const ranges = head ? [[base, head]] : [["--cached", base], [base]];
  let dirs: string[] = [];
  try {
    const config = resolve(root, "sgconfig.yml");
    if ((await lstat(config)).isFile()) dirs = directories(await readFile(config, "utf8"));
  } catch { /* Config changes are still checked. */ }
  if (head) {
    try { dirs.push(...directories(await gitBlob(root, `${head}:sgconfig.yml`))); } catch { /* Config changes are still checked. */ }
  }
  const paths = [...new Set(dirs)].filter(safeDir);
  if (protect && (await Promise.all(paths.map(dir => throughLink(root, dir)))).some(Boolean)) return true;
  const parents = paths.flatMap(dir => dir.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/")));
  const fold = (value: string) => magic.includes("icase") ? value.toLowerCase() : value;
  const results = await Promise.all(ranges.map(range => diff(
    [...new Set(["sgconfig.yml", ...paths, ...parents])].map(dir => dir === "." ? "." : magic + dir), range)));
  return results.some(raw => {
    const fields = raw.split("\0");
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const file = fold(fields[i + 1]!);
      if (file === "sgconfig.yml" || paths.some(dir => dir === "." || file === fold(dir) || file.startsWith(fold(dir) + "/"))) return true;
      if (parents.some(dir => file === fold(dir)) && /^:(?:(?:160000|120000) \d+|\d+ (?:160000|120000)) /.test(fields[i]!)) return true;
    }
    return false;
  });
}

export async function exportConfig(root: string, revision: string | undefined, dest: string, entries: Map<string, string>, fold: (value: string) => string, listing: string): Promise<void> {
  if (!/^100(?:644|755) /.test(entries.get("sgconfig.yml") ?? "")) return;
  let dirs: string[] = [];
  try { dirs = directories(await gitBlob(root, `${revision ?? ""}:sgconfig.yml`)); } catch { /* State validation reports invalid config. */ }
  dirs = dirs.filter(safeDir);
  const targets = dirs.filter(dir => !listedLink(dir, entries, fold));
  const paths = [...entries].filter(([file, mode]) => /^100(?:644|755) /.test(mode) &&
    (file === "sgconfig.yml" || targets.some(dir => dir === "." || fold(file).startsWith(fold(dir) + "/")))).map(([file]) => file);
  await exportIndex(root, paths, dest, revision, listing);
  for (const target of targets) {
    const spelling = paths.find(file => fold(file).startsWith(fold(target) + "/"))?.split("/").slice(0, target.split("/").length).join("/") ?? target;
    await mkdir(resolve(dest, spelling), { recursive: true });
  }
}

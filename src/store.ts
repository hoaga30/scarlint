import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isMap, isSeq, parseAllDocuments, parseDocument, stringify } from "yaml";
import { dialects } from "./schema.js";
import { ScarlintError, type EnsureLayout, type ListRules, type RecordHits, type SaveRule, type StoredRule } from "./types.js";

export function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export async function safePath(root: string, path: string, symlinkExitCode = 1): Promise<string> {
  let file = root;
  for (const part of path.split("/")) {
    file = join(file, part);
    try {
      if ((await lstat(file)).isSymbolicLink()) {
        throw new ScarlintError(`Refusing to follow a symlink at ${path}.`, undefined, symlinkExitCode);
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  return file;
}

export async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

export async function atomicWrite(file: string, content: string, exclusive = false, mode?: number): Promise<void> {
  const previousMode = exclusive ? undefined : await lstat(file).then(stat => stat.mode & 0o7777).catch(error => { if (!missing(error)) throw error; });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(content);
      await handle.chmod(previousMode ?? ((mode ?? 0o666) & ~process.umask()));
    } finally {
      await handle.close();
    }
    if (exclusive) await link(temporary, file);
    else await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function configDocument(source: string) {
  const document = parseDocument(source);
  if (document.errors.length || (document.contents !== null && !isMap(document.contents))) {
    throw new ScarlintError("Invalid sgconfig.yml.");
  }
  if (document.has("customLanguages")) {
    throw new ScarlintError("sgconfig.yml cannot load custom language libraries.");
  }
  return document;
}

export function scanConfig(root: string): Promise<string>;
export function scanConfig(root: string, allowMissing: () => Promise<boolean>): Promise<string | undefined>;
export async function scanConfig(root: string, allowMissing?: () => Promise<boolean>): Promise<string | undefined> {
  const rules = await safePath(root, ".scarlint/rules");
  await safePath(root, ".scarlint/tests");
  const file = await safePath(root, "sgconfig.yml");
  const source = await readOptional(file);
  if (source === undefined) {
    if (await allowMissing?.()) return;
    throw new ScarlintError("Missing sgconfig.yml.", "Run scarlint init.");
  }
  const document = configDocument(source);
  const canonicalRoot = await realpath(root);
  let listsScarlintRules = false;
  for (const key of ["ruleDirs", "utilDirs"]) {
    if (!document.has(key)) continue;
    const sequence = document.get(key);
    const dirs: unknown = isSeq(sequence) ? sequence.toJSON() : undefined;
    if (!Array.isArray(dirs) || dirs.some((dir) => typeof dir !== "string" || !dir)) {
      throw new ScarlintError(`sgconfig.yml ${key} must contain directory paths.`);
    }
    for (const dir of dirs) {
      const canonical = await realpath(resolve(root, dir)).catch(async error => {
        if (missing(error) && await allowMissing?.()) return;
        throw new ScarlintError(`Cannot resolve sgconfig.yml ${key} path ${JSON.stringify(dir)}.`);
      });
      if (canonical === undefined) continue;
      const path = relative(canonicalRoot, canonical);
      if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) {
        throw new ScarlintError(`sgconfig.yml ${key} path ${JSON.stringify(dir)} must resolve inside the repository.`);
      }
      if (key === "ruleDirs" && relative(join(canonicalRoot, ".scarlint/rules"), canonical) === "") {
        listsScarlintRules = true;
      }
    }
  }
  if (!listsScarlintRules && (await lstat(rules).catch((error) => {
    if (!missing(error)) throw error;
  }))?.isDirectory()) {
    throw new ScarlintError("sgconfig.yml ruleDirs must list .scarlint/rules.");
  }
  return file;
}

export const ensureLayout: EnsureLayout = async (root) => {
  const config = await safePath(root, "sgconfig.yml");
  const ignore = await safePath(root, ".scarlint/.gitignore");
  const source = await readOptional(config);
  const document = configDocument(source ?? "");
  for (const [key, value] of [
    ["ruleDirs", ".scarlint/rules"],
    ["testConfigs", { testDir: ".scarlint/tests" }],
  ] as const) {
    if (!document.has(key)) document.set(key, document.createNode([]));
    const sequence = document.get(key);
    if (!isSeq(sequence)) throw new ScarlintError(`sgconfig.yml ${key} must be a sequence.`);
    const values: unknown[] = sequence.toJSON() as unknown[];
    if (!values.some((entry) => typeof value === "string" ? entry === value : object(entry)?.testDir === value.testDir)) {
      sequence.add(document.createNode(value));
    }
  }
  const directories = await Promise.all(["rules", "tests", "pending"].map((dir) => safePath(root, `.scarlint/${dir}`)));
  for (const directory of directories) await mkdir(directory, { recursive: true });
  const restored: string[] = [];
  // Git drops empty folders, and a clone without them would fail every check.
  for (const dir of ["rules", "tests"]) {
    const path = `.scarlint/${dir}/.gitkeep`;
    const keep = await safePath(root, path);
    if (await readOptional(keep) === undefined) {
      await atomicWrite(keep, "");
      if (source !== undefined) restored.push(path);
    }
  }
  const text = document.toString();
  const changed: string[] = [];
  if (source !== text) {
    await atomicWrite(config, text);
    changed.push("sgconfig.yml");
  }
  let ignored = await readOptional(ignore) ?? "";
  const previous = ignored;
  for (const entry of ["pending/", "state.json"]) {
    if (!ignored.split(/\r?\n/).includes(entry)) ignored += `${ignored && !ignored.endsWith("\n") ? "\n" : ""}${entry}\n`;
  }
  if (ignored !== previous) {
    await atomicWrite(ignore, ignored);
    changed.push(".scarlint/.gitignore");
  }
  return [...changed, ...restored];
};

const idPattern = /^[a-z][a-z0-9-]*$/;

export function requireId(id: string): void {
  if (id === "scarlint-suppression" || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id) || !idPattern.test(id)) throw new ScarlintError("Invalid rule ID.", undefined, 2);
}

export async function ruleFiles(root: string, folder = ".scarlint/rules"): Promise<string[]> {
  const dir = await safePath(root, folder);
  try {
    const files: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = folder === "." ? entry.name : `${folder}/${entry.name}`;
      if (entry.isDirectory() && path !== ".git") files.push(...await ruleFiles(root, path));
      else if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) files.push(path);
    }
    return files.sort();
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

export async function loadDocuments(root: string, file: string) {
  return parseAllDocuments(await readFile(await safePath(root, file), "utf8"));
}

export async function configuredRuleFiles(root: string): Promise<string[]> {
  const config = configDocument(await readOptional(await safePath(root, "sgconfig.yml")) ?? "");
  const dirs = config.get("ruleDirs");
  if (!isSeq(dirs)) return [];
  const files = new Set<string>();
  for (const dir of dirs.toJSON() as unknown[]) {
    if (typeof dir !== "string" || !dir) continue;
    const folder = relative(root, resolve(root, dir)).split(sep).join("/") || ".";
    if (folder === ".." || folder.startsWith("../") || isAbsolute(folder) || folder === ".scarlint/rules") continue;
    for (const file of await ruleFiles(root, folder)) {
      if (!file.startsWith(".scarlint/rules/")) files.add(file);
    }
  }
  return [...files].sort();
}

export function isLanguageVariant(rule: StoredRule, base: StoredRule): boolean {
  // Saved variants share the original rule's file and verification metadata.
  return rule.file === base.file && rule.created !== null && rule.created === base.created &&
    rule.source !== null && rule.source === base.source &&
    dialects.some(({ language }) => language === base.language) &&
    dialects.some(({ language, suffix }) => rule.language === language &&
      language !== base.language && rule.id === `${base.id}-${suffix}`);
}

export const saveRule: SaveRule = async (root, accepted, { exactId = false } = {}) => {
  requireId(accepted.id);
  await ensureLayout(root);
  const used = new Set((await listRules(root)).map(({ id }) => id));
  for (let suffix = 1; ; suffix++) {
    if (exactId && suffix > 1) throw new ScarlintError(`A rule or test file conflicts with ${accepted.id}.`);
    const id = suffix === 1 ? accepted.id : `${accepted.id.slice(0, 59 - String(suffix).length)}-${suffix}`;
    const documents = accepted.documents.map((entry) => {
      requireId(entry.id);
      if (entry.id !== accepted.id && !entry.id.startsWith(`${accepted.id}-`)) {
        throw new ScarlintError("Rule document ID does not match its candidate.");
      }
      const docId = id + entry.id.slice(accepted.id.length);
      const yaml = parseDocument(entry.yaml);
      if (yaml.errors.length || !isMap(yaml.contents)) throw new ScarlintError("Invalid rule document.");
      yaml.set("id", docId);
      return { id: docId, yaml: yaml.toString().replace(/^---\r?\n/, ""), examples: entry.examples ?? accepted.examples };
    });
    if (documents.some((entry) => used.has(entry.id))) continue;
    const rule = `.scarlint/rules/${id}.yml`;
    const entries = documents.map((entry): [string, string] => [
      `.scarlint/tests/${entry.id}-test.yml`,
      stringify({ id: entry.id, ...entry.examples }),
    ]);
    if (new Set(entries.map(([file]) => file)).size !== entries.length || !entries.length) {
      throw new ScarlintError("Expected distinct rule documents.");
    }
    const written: string[] = [];
    try {
      for (const [file, data] of entries) {
        await atomicWrite(await safePath(root, file), data, true);
        written.push(file);
      }
      await atomicWrite(await safePath(root, rule), documents.map((doc) => doc.yaml).join("---\n"), true);
      return [rule, ...written];
    } catch (error) {
      for (const file of written) await rm(await safePath(root, file));
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
};

interface Hit { count: number; last: string }

async function readState(file: string): Promise<Record<string, unknown>> {
  const source = (await stateEntry(file))?.isFile() ? await readOptional(file) : undefined;
  if (source !== undefined) {
    try {
      const state = object(JSON.parse(source));
      if (state?.version === 1) return state;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return { version: 1 };
}

function stateEntry(file: string) {
  return lstat(file).catch(error => { if (!missing(error)) throw error; });
}

function stopHashes(state: Record<string, unknown>, agent: string): string[] {
  const hashes = object(state.stopFindings)?.[agent];
  return Array.isArray(hashes) ? hashes.filter(hash => typeof hash === "string") : [];
}

async function updateState(file: string, update: (state: Record<string, unknown>) => Record<string, unknown> | undefined) {
  const entry = await stateEntry(file);
  if (entry && !entry.isFile()) return;
  const state = update(await readState(file));
  if (state) {
    const latest = await stateEntry(file);
    if (!latest || latest.isFile()) await atomicWrite(file, JSON.stringify(state) + "\n");
  }
}

export async function reportStopFindings(root: string, agent: "claude" | "codex", hashes: string[],
  report: (pending: string[], written: string[]) => Promise<void>): Promise<void> {
  const dir = await safePath(root, ".scarlint");
  const file = join(dir, "state.json");
  const previous = new Set(stopHashes(await readState(file), agent));
  const written: string[] = [];
  try {
    await report(hashes.filter(hash => !previous.has(hash)), written);
  } finally {
    if (written.length) await mkdir(dir, { recursive: true });
    const current = new Set(hashes);
    await updateState(file, state => {
      const last = stopHashes(state, agent);
      const next = [...new Set([...last.filter(hash => !previous.has(hash) || current.has(hash)), ...written])];
      if (next.length === last.length && next.every((hash, i) => hash === last[i])) return;
      return { ...state, stopFindings: { ...object(state.stopFindings), [agent]: next } };
    });
  }
}

function hitsFrom(state: Record<string, unknown>): Map<string, Hit> {
  const hits = new Map<string, Hit>();
  for (const [id, raw] of Object.entries(object(state.hits) ?? {})) {
    const hit = object(raw);
    if (typeof hit?.count === "number" && Number.isSafeInteger(hit.count) && hit.count >= 0 &&
      typeof hit.last === "string") hits.set(id, { count: hit.count, last: hit.last });
  }
  return hits;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export const listRules: ListRules = async (root) => {
  const stateFile = join(await safePath(root, ".scarlint"), "state.json");
  const hits = hitsFrom(await readState(stateFile).catch(() => ({})));
  const rules = [];
  for (const file of await ruleFiles(root)) {
    for (const doc of await loadDocuments(root, file)) {
      if (doc.errors.length) continue;
      const rule = object(doc.toJS());
      if (typeof rule?.id !== "string") continue;
      if (rule.id === "scarlint-suppression") requireId(rule.id);
      const metadata = object(object(rule.metadata)?.scarlint);
      rules.push({
        id: rule.id, file, language: stringOrNull(rule.language) ?? "",
        severity: stringOrNull(rule.severity) ?? "", message: stringOrNull(rule.message) ?? "",
        files: Array.isArray(rule.files) ? rule.files.filter((value): value is string => typeof value === "string") : [],
        created: stringOrNull(metadata?.created), source: stringOrNull(metadata?.source),
        hits: hits.get(rule.id)?.count ?? 0,
      });
    }
  }
  return rules;
};

export async function forgetHits(root: string, ids: Set<string>): Promise<void> {
  try {
    const file = join(await safePath(root, ".scarlint"), "state.json");
    await updateState(file, state => {
      const hits = hitsFrom(state);
      const size = hits.size;
      for (const id of ids) hits.delete(id);
      if (hits.size !== size) return { ...state, hits: Object.fromEntries(hits) };
    });
  } catch {
    // Local hit counts must never break removal.
  }
}

export const recordHits: RecordHits = async (root, findings) => {
  findings = findings.filter(finding => finding.ruleId !== "scarlint-suppression");
  if (!findings.length) return;
  try {
    const file = join(await safePath(root, ".scarlint"), "state.json");
    const last = new Date().toISOString();
    await updateState(file, state => {
      const hits = hitsFrom(state);
      for (const { ruleId } of findings) hits.set(ruleId, { count: (hits.get(ruleId)?.count ?? 0) + 1, last });
      return { ...state, hits: Object.fromEntries(hits) };
    });
  } catch {
    // Hit counts must never break a check.
  }
};


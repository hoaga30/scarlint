import { createHash } from "node:crypto";
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { parse, stringify } from "yaml";
import { languageOf, scan } from "./astgrep.js";
import { changedHunks, exportIndex, commitId, git, hasWorktreeChanges, headOrEmptyTree, recreatedHunks, untrackedFiles } from "./git.js";
import { guardFinding, ruleChanges, guardTriggered } from "./guard.js";
import { throughLink } from "./guard-inputs.js";
import { redact } from "./redact.js";
import { sanitizeTerminal } from "./review.js";
import { atomicWrite, missing, object, recordHits, scanConfig } from "./store.js";
import { ScarlintError, type Finding } from "./types.js";
import { suppressions } from "./suppression.js";
import { touches } from "./verify.js";

const ruleChangeFindings = new WeakSet<Finding>();

export function isRuleChangeFinding(finding: Finding): boolean {
  return ruleChangeFindings.has(finding);
}

export function inside(root: string, file: string): string | undefined {
  const path = relative(root, file);
  if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) return;
  return path.split(sep).join("/") || ".";
}

export function formatFinding(finding: Finding): string {
  const escape = (value: string) => value.replace(/[\r\n\u2028\u2029]/g, char => JSON.stringify(char).slice(1, -1).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029"));
  const header = (value: string) => sanitizeTerminal(escape(redact(value).text));
  const message = sanitizeTerminal(redact(finding.message).text.replace(/\r\n|[\r\n\u2028\u2029]/g, "\n  "));
  return `${header(finding.file)}:${finding.line}:${finding.column}  ${finding.severity}  ${header(finding.ruleId)}\n${message}`;
}

export async function scanChanges(root: string, config: string, paths: string[], added: (finding: Finding) => boolean, edited = false) {
  return [...await scan(root, { config }, paths), ...await suppressions(root, paths, edited)].filter(added);
}

async function copyScanConfig(root: string, temp: string, file: string): Promise<string> {
  const config = object(parse(await readFile(file, "utf8"))) ?? {};
  const canonicalRoot = await realpath(root);
  const copyRoot = basename(await mkdtemp(resolve(temp, ".scarlint-scan-")));
  for (const key of ["ruleDirs", "utilDirs"]) {
    const dirs = config[key] ?? [];
    if (!Array.isArray(dirs) || dirs.some((dir) => typeof dir !== "string")) {
      throw new ScarlintError(`sgconfig.yml ${key} must contain directory paths.`);
    }
    const copied = [];
    for (const [index, dir] of dirs.entries()) {
      const source = await realpath(resolve(root, dir)).catch(error => { if (!missing(error)) throw error; });
      if (source === undefined) continue;
      if (!inside(canonicalRoot, source)) throw new ScarlintError(`Invalid staged scan directory in ${key}.`);
      const destination = `${copyRoot}/${key}/${index}`;
      await cp(source, resolve(temp, destination), {
        recursive: true,
        filter: async (file) => {
          const entry = await lstat(file);
          return entry.isDirectory() || (entry.isFile() && /\.ya?ml$/i.test(file));
        },
      });
      copied.push(destination);
    }
    config[key] = copied;
  }
  delete config.testConfigs;
  // A repository directory named sgconfig.yml can contain supported source files.
  const occupied = await lstat(resolve(temp, "sgconfig.yml")).catch((error) => {
    if (!missing(error)) throw error;
  });
  const destination = resolve(temp, occupied ? `${copyRoot}.yml` : "sgconfig.yml");
  await atomicWrite(destination, stringify(config), true);
  return destination;
}

function changedScanConfig(root: string, base: string) {
  let previous: Promise<boolean> | undefined;
  return scanConfig(root, () => previous ??= git(root, ["ls-tree", base, "--", "sgconfig.yml"])
    .then(listing => /^100(?:644|755) blob /.test(listing)));
}

async function scanChangedTree(root: string, tree: string, config: string | undefined, paths: string[],
  added: (finding: Finding) => boolean, edited = false): Promise<Finding[]> {
  if (!paths.length) return [];
  if (!config) return (await suppressions(tree, paths, edited)).filter(added);
  return scanChanges(tree, await copyScanConfig(root, tree, config), paths, added, edited);
}

async function oldMatches(tree: string, folder: string, paths: string[], findings: Finding[],
  added: (finding: Finding) => boolean, renames: Map<string, string[]>) {
  if (!paths.length) return [];
  const old = await scan(tree, { config: await copyScanConfig(folder, tree, await scanConfig(folder)) }, paths);
  return old.filter(match => added(match) && !findings.some(f =>
    (f.ruleId === match.ruleId || renames.get(match.ruleId)?.includes(f.ruleId)) &&
    f.file === match.file && f.line === match.line && f.column === match.column &&
    f.endLine === match.endLine && f.endColumn === match.endColumn));
}

const priorRuleMessage = " (rule as it was before this change)";

export async function checkWorktree(root: string): Promise<Map<string, Finding>> {
  const base = await headOrEmptyTree(root);
  const config = await changedScanConfig(root, base);
  const result = new Map<string, Finding>();
  if (!await hasWorktreeChanges(root)) return result;
  const untracked = new Set(await untrackedFiles(root));
  const worktreeDeletes = new Set<string>();
  const hunks = await changedHunks(root, { staged: false, revisions: [base], worktreeDeletes });
  const candidates = new Set([...hunks.keys(), ...untracked, ...worktreeDeletes]);
  const added = (finding: Finding) => untracked.has(finding.file) || touches(finding, hunks.get(finding.file) ?? [], "new");
  const temp = await mkdtemp(resolve(tmpdir(), "scarlint-stop-"));
  try {
    const tree = resolve(temp, "tree");
    const folder = resolve(temp, "base");
    const paths: string[] = [];
    const recreated: string[] = [];
    for (const path of candidates) {
      if (!languageOf(path) || (!untracked.has(path) && !worktreeDeletes.has(path) && !hunks.get(path)?.some(hunk => hunk.new.count > 0))) continue;
      if (await throughLink(root, path)) continue;
      const source = resolve(root, path);
      const destination = resolve(tree, path);
      try {
        if (!(await lstat(source)).isFile()) continue;
        await mkdir(dirname(destination), { recursive: true });
        await copyFile(source, destination);
        if (worktreeDeletes.has(path)) recreated.push(path);
        else paths.push(path);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    // Git reports a staged deletion even if the working tree has the file again.
    const originals = resolve(temp, "deleted");
    await exportIndex(root, recreated, originals, base);
    for (const path of recreated) {
      const before = resolve(originals, path);
      const regular = await lstat(before).catch(error => { if (!missing(error)) throw error; });
      if (regular) {
        untracked.delete(path);
        const ranges = await recreatedHunks(root, before, resolve(tree, path));
        if (!ranges.some(hunk => hunk.new.count > 0)) continue;
        hunks.set(path, ranges);
      } else {
        untracked.add(path);
      }
      paths.push(path);
    }
    const findings = await scanChangedTree(root, tree, config, paths, added, true);
    const guard = await ruleChanges(root, base, undefined, folder, [...untracked]);
    if (guard.present && guard.warnings.length) {
      for (const match of await oldMatches(tree, folder, paths, findings, added, guard.renames)) {
        findings.push({ ...match, message: match.message + priorRuleMessage });
      }
    }
    const occurrences = new Map<string, number>();
    const remember = (key: string[], finding: Finding) => {
      const identity = JSON.stringify(key);
      const ordinal = (occurrences.get(identity) ?? 0) + 1;
      occurrences.set(identity, ordinal);
      const hash = createHash("sha256").update(`${ordinal}:${identity}`).digest("hex");
      result.set(hash, finding);
    };
    const lines = new Map<string, string[]>();
    for (const finding of findings) {
      let source = lines.get(finding.file);
      if (!source) {
        source = (await readFile(resolve(tree, finding.file), "utf8")).split(/\r?\n/);
        lines.set(finding.file, source);
      }
      const matchedLines = source.slice(finding.line - 1, finding.endLine).map(line => line.trim().replace(/\s+/g, " "));
      remember([finding.ruleId, finding.file, ...matchedLines], finding);
    }
    for (const finding of guard.warnings) {
      ruleChangeFindings.add(finding);
      remember([finding.file, finding.message], finding);
    }
    return result;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function changedFindings(root: string, revisions?: [string, string], protect = false): Promise<Finding[]> {
  const base = revisions?.[0] ?? await headOrEmptyTree(root);
  const trigger = guardTriggered(root, base, revisions?.[1], protect).then(value => ({ value, error: undefined }), error => ({ value: false, error }));
  const hunks = await changedHunks(root, { staged: !revisions, revisions: revisions ?? [base] });
  for (const [path, ranges] of hunks) {
    const added = ranges.filter((hunk) => hunk.new.count > 0);
    if (!added.length || !languageOf(path)) hunks.delete(path);
    else hunks.set(path, added);
  }
  const temp = await mkdtemp(resolve(tmpdir(), "scarlint-index-"));
  try {
    const tree = resolve(temp, "tree");
    await exportIndex(root, [...hunks.keys()], tree, revisions?.[1]);
    const paths: string[] = [];
    for (const path of hunks.keys()) {
      try {
        if ((await lstat(resolve(tree, path))).isFile()) paths.push(path);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    const added = (finding: Finding) => touches(finding, hunks.get(finding.file) ?? [], "new");
    const configMissing = !revisions && !paths.length && !await lstat(resolve(root, "sgconfig.yml")).catch(error => {
      if (!missing(error)) throw error;
    });
    const config = revisions ? (paths.length ? await scanConfig(root) : undefined)
      : (paths.length || configMissing ? await changedScanConfig(root, base) : undefined);
    const findings = await scanChangedTree(root, tree, config, paths, added);
    if (!revisions) await recordHits(root, findings);
    const guarded: Finding[] = [];
    const triggered = await trigger;
    if (triggered.error) throw triggered.error;
    if (triggered.value) {
      try {
        const folder = resolve(temp, "base");
        const guard = await ruleChanges(root, base, revisions?.[1], folder);
        guarded.push(...guard.warnings);
        if (protect) for (const dir of guard.blocked) guarded.push(guardFinding(dir, "goes through a symbolic link, so rule changes cannot be compared"));
        const old = guard.present ? await oldMatches(tree, folder, paths, findings, added, guard.renames) : [];
        for (const match of old) {
          const clean = (value: string) => sanitizeTerminal(redact(value).text);
          guarded.push({ ...match, file: clean(match.file), ruleId: clean(match.ruleId),
            text: clean(match.text), message: clean(match.message + priorRuleMessage) });
        }
      } catch {
        guarded.push(guardFinding("sgconfig.yml", "Could not scan rule configuration as it was before this change."));
      }
    }
    for (const finding of guarded) {
      const reported = { ...finding, severity: protect ? "error" : "warning" };
      ruleChangeFindings.add(reported);
      findings.push(reported);
    }
    return findings;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function check(root: string, paths: string[], staged: boolean, since?: string, protect = false): Promise<Finding[]> {
  if (protect && !staged && since === undefined) throw new ScarlintError("--protect-rules requires --staged or --since.", undefined, 2);
  if (since !== undefined) {
    if (!since || staged || paths.length) throw new ScarlintError("--since requires a revision and cannot be combined with --staged or paths.", undefined, 2);
    const head = await commitId(root, "HEAD");
    let base: string;
    if (/^(?:0{40}|0{64})$/.test(since)) {
      console.error("No earlier version for this branch. Running a full check of HEAD.");
      base = (await git(root, ["hash-object", "-t", "tree", "--stdin"], "")).trim();
    } else {
      let commit: string | undefined;
      try {
        commit = await commitId(root, since);
      } catch (error) {
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(since)) {
          throw new ScarlintError((error as Error).message, "A shallow clone may lack the revision or merge base. Use fetch-depth: 0.");
        }
        if (await git(root, ["cat-file", "-t", since]).catch(() => "")) throw error;
        console.error("Git revision " + since + " is unavailable. Running a full check of HEAD.");
      }
      base = commit ? (await git(root, ["merge-base", commit, head]).catch(() => "")).trim() : "";
      if (!base) {
        if (commit) console.error("No merge base with HEAD. Running a full check of HEAD.");
        base = (await git(root, ["hash-object", "-t", "tree", "--stdin"], "")).trim();
      }
    }
    return changedFindings(root, [base, head], protect);
  }
  if (staged && paths.length) throw new ScarlintError("--staged cannot be combined with paths.", undefined, 2);
  if (!staged) {
    const canonical = await realpath(root);
    for (const path of paths) {
      try {
        if (!inside(canonical, await realpath(resolve(root, path)))) {
          throw new ScarlintError("Check paths must be inside the repository.", undefined, 2);
        }
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
  }
  if (!staged) return scan(root, { config: await scanConfig(root) }, paths.length ? paths : ["."]);
  return changedFindings(root, undefined, protect);
}

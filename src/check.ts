import { cp, lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { parse, stringify } from "yaml";
import { languageOf, scan } from "./astgrep.js";
import { changedHunks, exportIndex, commitId, git, headOrEmptyTree } from "./git.js";
import { guardFinding, ruleChanges, guardTriggered } from "./guard.js";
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

async function copyScanConfig(root: string, temp: string): Promise<string> {
  const config = object(parse(await readFile(await scanConfig(root), "utf8"))) ?? {};
  const canonicalRoot = await realpath(root);
  const copyRoot = basename(await mkdtemp(resolve(temp, ".scarlint-scan-")));
  for (const key of ["ruleDirs", "utilDirs"]) {
    const dirs = config[key] ?? [];
    if (!Array.isArray(dirs) || dirs.some((dir) => typeof dir !== "string")) {
      throw new ScarlintError(`sgconfig.yml ${key} must contain directory paths.`);
    }
    const copied = [];
    for (const [index, dir] of dirs.entries()) {
      const source = await realpath(resolve(root, dir));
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
  const file = resolve(temp, occupied ? `${copyRoot}.yml` : "sgconfig.yml");
  await atomicWrite(file, stringify(config), true);
  return file;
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
    const findings = paths.length ? [...await scan(tree, { config: await copyScanConfig(root, tree) }, paths),
      ...await suppressions(tree, paths)].filter(added) : [];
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
        const old = guard.present && paths.length ? await scan(tree, { config: await copyScanConfig(folder, tree) }, paths) : [];
        for (const match of old.filter(added)) {
          if (findings.some(f => (f.ruleId === match.ruleId || guard.renames.get(match.ruleId)?.includes(f.ruleId)) &&
            f.file === match.file && f.line === match.line && f.column === match.column && f.endLine === match.endLine && f.endColumn === match.endColumn)) continue;
          const clean = (value: string) => sanitizeTerminal(redact(value).text);
          guarded.push({ ...match, file: clean(match.file), ruleId: clean(match.ruleId),
            text: clean(match.text), message: clean(match.message + " (rule as it was before this change)") });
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

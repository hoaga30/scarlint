import { cp, lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { parse, stringify } from "yaml";
import { languageOf, scan } from "./astgrep.js";
import { changedHunks, exportIndex } from "./git.js";
import { sanitizeTerminal } from "./review.js";
import { atomicWrite, missing, object, recordHits, scanConfig } from "./store.js";
import { ScarlintError, type Finding } from "./types.js";
import { touches } from "./verify.js";

export function inside(root: string, file: string): string | undefined {
  const path = relative(root, file);
  if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) return;
  return path.split(sep).join("/") || ".";
}

export function formatFinding(finding: Finding): string {
  return sanitizeTerminal(`${finding.file}:${finding.line}:${finding.column}  ${finding.severity}  ${finding.ruleId}\n${finding.message}`);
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

async function stagedFindings(root: string): Promise<Finding[]> {
  const hunks = await changedHunks(root, { staged: true });
  for (const [path, ranges] of hunks) {
    const added = ranges.filter((hunk) => hunk.new.count > 0);
    if (!added.length || !languageOf(path)) hunks.delete(path);
    else hunks.set(path, added);
  }
  if (!hunks.size) return [];
  const temp = await mkdtemp(resolve(tmpdir(), "scarlint-index-"));
  try {
    const tree = resolve(temp, "tree");
    await exportIndex(root, [...hunks.keys()], tree);
    const paths = [];
    for (const path of hunks.keys()) {
      try {
        if ((await lstat(resolve(tree, path))).isFile()) paths.push(path);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    if (!paths.length) return [];
    const config = await copyScanConfig(root, tree);
    return (await scan(tree, { config }, paths))
      .filter((finding) => touches(finding, hunks.get(finding.file) ?? [], "new"));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function check(root: string, paths: string[], staged: boolean): Promise<Finding[]> {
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
  if (!staged) return scan(root, { config: await scanConfig(root) }, paths);
  const findings = await stagedFindings(root);
  await recordHits(root, findings);
  return findings;
}

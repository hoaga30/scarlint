import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { languageOf } from "./astgrep.js";
import {
  ScarlintError, type ChangedFile, type ChangedHunks, type CollectChange, type ExportIndex,
  type Git, type Hunk, type RepoRoot, type TrackedFiles,
} from "./types.js";

function gitBinary(root: string): string {
  const windows = process.platform === "win32";
  const current = windows ? resolve(root).toLowerCase() : resolve(root);
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir) || (windows ? resolve(dir).toLowerCase() : resolve(dir)) === current) continue;
    const binary = join(dir, windows ? "git.exe" : "git");
    if (statSync(binary, { throwIfNoEntry: false })?.isFile()) return binary;
  }
  throw new ScarlintError("Git could not be located on PATH.");
}

export const git: Git = (root, args, input) => new Promise((resolveGit, reject) => {
  const child = spawn(gitBinary(root), ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
    cwd: root, shell: false, windowsHide: true, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  });
  let stdout = "";
  let stderr = "";
  let inputError: Error | undefined;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  child.on("error", (error) => reject(new ScarlintError(`Could not run git: ${error.message}`)));
  child.stdin.on("error", (error) => { inputError = error; });
  child.stdin.end(input);
  child.on("close", (code) => {
    if (code === 0 && !inputError) {
      resolveGit(stdout);
      return;
    }
    const detail = stderr.trim().split(/\r?\n/)[0] || inputError?.message || `exit ${code ?? "unknown"}`;
    reject(new ScarlintError(`Git failed: ${detail}`));
  });
});

const slash = (path: string) => path.split(sep).join("/");
const withoutFinalNewline = (text: string) => text.replace(/\r?\n$/, "");
const nulFields = (text: string) => text.split("\0").slice(0, -1);

export const repoRoot: RepoRoot = async (cwd) => slash(withoutFinalNewline(await git(cwd, ["rev-parse", "--show-toplevel"])));

export const trackedFiles: TrackedFiles = async (root) => [
  ...new Set(nulFields(await git(root, ["ls-files", "--cached", "-z"])).map(slash)),
];

async function noFilters(root: string): Promise<string[]> {
  const keys = nulFields(await git(root, ["config", "--null", "--name-only", "--list"]));
  const options = [];
  for (const key of new Set(keys)) {
    if (/^filter\..+\.(?:clean|smudge|process|required)$/.test(key)) {
      options.push("-c", `${key}=${key.endsWith(".required") ? "false" : ""}`);
    }
  }
  return options;
}

export const exportIndex: ExportIndex = async (root, paths, dest) => {
  if (!paths.length) return;
  if (paths.some((path) => !path || path.includes("\0"))) {
    throw new ScarlintError("Index paths must be nonempty and cannot contain NUL characters.");
  }
  const prefix = slash(resolve(dest)) + "/";
  await mkdir(prefix, { recursive: true });
  await git(root, [...await noFilters(root), "checkout-index", "-z", "--stdin", `--prefix=${prefix}`], paths.join("\0") + "\0");
};

const diffOptions = [
  "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative",
  "--ignore-submodules=all", "--find-renames",
];
const patchOptions = [
  "--patch", "--unified=0", "--src-prefix=a/", "--dst-prefix=b/",
  "--output-indicator-old=-", "--output-indicator-new=+", "--output-indicator-context= ",
];

interface DiffPath {
  status: string;
  path: string;
  oldPath: string;
}

async function diffPaths(root: string, options: string[], revisions: string[], paths: string[] = []): Promise<DiffPath[]> {
  const fields = nulFields(await git(root, [...options, "--name-status", "-z", ...revisions, "--", ...paths]));
  const entries = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    const oldPath = fields[index++];
    const path = status?.startsWith("R") || status?.startsWith("C") ? fields[index++] : oldPath;
    if (!status || !oldPath || !path) throw new ScarlintError("Git returned an incomplete diff path.");
    entries.push({ status, oldPath: slash(oldPath), path: slash(path) });
  }
  return entries;
}

function parseHunks(patch: string): Hunk[] {
  return Array.from(patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm), (match) => ({
    old: { start: Number(match[1]), count: Number(match[2] ?? 1) },
    new: { start: Number(match[3]), count: Number(match[4] ?? 1) },
  }));
}

function filePatch(root: string, options: string[], revisions: string[], { oldPath, path }: DiffPath) {
  return git(root, [...options, ...patchOptions, ...revisions, "--", ...(oldPath === path ? [path] : [oldPath, path])]);
}

async function headOrEmptyTree(root: string): Promise<string> {
  const head = withoutFinalNewline(await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => ""));
  if (head) return head;
  return withoutFinalNewline(await git(root, ["hash-object", "-t", "tree", "--stdin"], ""));
}

export const changedHunks: ChangedHunks = async (root, { staged, paths }) => {
  const result = new Map<string, Hunk[]>();
  if (paths?.length === 0) return result;
  const options = [
    ...await noFilters(root), "--literal-pathspecs", ...diffOptions, ...(staged ? ["--cached"] : []),
  ];
  const revisions = [await headOrEmptyTree(root)];
  const entries = await diffPaths(root, options, revisions, paths);
  for (const entry of entries) {
    const patch = await filePatch(root, options, revisions, entry);
    result.set(entry.path, parseHunks(patch));
  }
  return result;
};

async function commitId(root: string, rev: string): Promise<string> {
  if (!rev || rev.startsWith("-") || rev.includes("\0")) {
    throw new ScarlintError(`Invalid Git revision ${JSON.stringify(rev)}.`);
  }
  try {
    return withoutFinalNewline(await git(root, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`]));
  } catch (error) {
    throw new ScarlintError(`Cannot resolve Git revision ${JSON.stringify(rev)} to a commit.`, (error as Error).message);
  }
}

export const collectChange: CollectChange = async (root, source) => {
  const filterOptions = await noFilters(root);
  if (source.kind === "auto") {
    const status = await git(root, [...filterOptions, "status", "--porcelain=v1", "-z", "--ignore-submodules=all"]);
    source = status ? { kind: "worktree" } : { kind: "commit", rev: "HEAD" };
  }
  const options = [
    ...filterOptions, "--literal-pathspecs", ...diffOptions, ...(source.kind === "staged" ? ["--cached"] : []),
  ];
  let beforeCommit: string;
  let afterCommit: string | undefined;
  let label: string = source.kind;
  let message = "";
  if (source.kind === "commit") {
    afterCommit = await commitId(root, source.rev);
    const parents = withoutFinalNewline(await git(root, ["rev-list", "--parents", "-n", "1", afterCommit])).split(" ").slice(1);
    if (parents.length > 1) throw new ScarlintError("Cannot learn from a merge commit.");
    if (!parents[0]) throw new ScarlintError("Cannot learn from a root commit because it has no before version.");
    beforeCommit = parents[0];
    label = `commit ${afterCommit}`;
    message = withoutFinalNewline(await git(root, ["show", "-s", "--format=%B", afterCommit, "--"])).trimEnd();
  } else {
    beforeCommit = await commitId(root, "HEAD");
  }
  const revisions = afterCommit ? [beforeCommit, afterCommit] : [beforeCommit];
  const entries = (await diffPaths(root, options, revisions)).filter(({ path }) => languageOf(path));
  if (entries.length > 20) throw new ScarlintError(`The change touches ${entries.length} supported files, exceeding the limit of 20.`);
  const files: ChangedFile[] = [];
  let diff = "";
  let bytes = 0;
  for (const entry of entries) {
    const { status, oldPath, path } = entry;
    if (!/^[DMR]/.test(status)) continue;
    const patch = await filePatch(root, options, revisions, entry);
    const hunks = parseHunks(patch);
    if (!hunks.length && !status.startsWith("R")) continue;
    bytes += Buffer.byteLength(patch);
    if (bytes > 60 * 1024) throw new ScarlintError("The supported diff exceeds the 60 KB limit.");
    const before = await git(root, ["cat-file", "blob", `${beforeCommit}:${oldPath}`]);
    let after = "";
    if (!status.startsWith("D")) {
      if (afterCommit || source.kind === "staged") {
        after = await git(root, ["cat-file", "blob", `${afterCommit ?? ""}:${path}`]);
      } else {
        const file = resolve(root, path);
        if (!(await lstat(file)).isFile()) continue;
        after = await readFile(file, "utf8");
      }
    }
    files.push({ path, oldPath, before, after, hunks });
    diff += patch;
  }
  if (!files.length) throw new ScarlintError("No supported files have textual changes with a before version.");
  return { source: label, files, diff, message };
};

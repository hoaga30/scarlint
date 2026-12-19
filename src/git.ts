import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep, win32 } from "node:path";
import type { Readable } from "node:stream";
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

async function runGit<T>(root: string, args: string[], input: string | undefined, read: (stdout: Readable) => Promise<T>, allowDifference = false): Promise<T> {
  const child = spawn(gitBinary(root), ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
    cwd: root, shell: false, windowsHide: true, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  });
  let stderr = "";
  let inputError: Error | undefined;
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  child.stdin.on("error", (error) => { inputError = error; });
  const done = new Promise<void>((resolveGit, reject) => {
    child.on("error", (error) => reject(new ScarlintError(`Could not run git: ${error.message}`)));
    child.on("close", (code) => {
      if ((code === 0 || (allowDifference && code === 1 && !stderr)) && !inputError) {
        resolveGit();
        return;
      }
      const detail = stderr.trim().split(/\r?\n/)[0] || inputError?.message || `exit ${code ?? "unknown"}`;
      reject(new ScarlintError(`Git failed: ${detail}`));
    });
  });
  child.stdin.end(input);
  try {
    const [output] = await Promise.all([read(child.stdout), done]);
    return output;
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

export const git: Git = (root, args, input) => runGit(root, args, input, async (stdout) => {
  if (args.includes("-z") || args.includes("--show-toplevel")) {
    const chunks: Buffer[] = [];
    for await (const chunk of stdout) chunks.push(chunk);
    return decodeGitPaths(Buffer.concat(chunks));
  }
  return readText(stdout);
});

async function readText(stdout: Readable): Promise<string> {
  let output = "";
  for await (const chunk of stdout.setEncoding("utf8")) output += chunk;
  return output;
}

export async function gitBlob(root: string, spec: string): Promise<string> {
  return runGit(root, ["cat-file", "blob", spec], undefined, async stdout => {
    const chunks: Buffer[] = [];
    for await (const chunk of stdout) chunks.push(chunk);
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  });
}

export function decodeGitPaths(bytes: Buffer): string {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    return decoder.decode(bytes);
  } catch {
    for (const field of bytes.toString("latin1").split("\0")) {
      try {
        decoder.decode(Buffer.from(field, "latin1"));
      } catch {
        const escaped = Array.from(field, char => {
          const code = char.charCodeAt(0);
          return code >= 32 && code < 127 && char !== "\\" && char !== '"'
            ? char : "\\x" + code.toString(16).padStart(2, "0");
        }).join("");
        throw new ScarlintError("Invalid UTF-8 in Git path \"" + escaped + "\".");
      }
    }
    throw new ScarlintError("Invalid UTF-8 in Git path output.");
  }
}

const slash = (path: string) => path.split(sep).join("/");
const withoutFinalNewline = (text: string) => text.replace(/\r?\n$/, "");
const nulFields = (text: string) => text.split("\0").slice(0, -1);

export const repoRoot: RepoRoot = async (cwd) => slash(withoutFinalNewline(await git(cwd, ["rev-parse", "--show-toplevel"])));

export const trackedFiles: TrackedFiles = async (root) => [
  ...new Set(nulFields(await git(root, ["ls-files", "--cached", "-z"])).map(slash)),
];

export async function projectFiles(root: string): Promise<string[]> {
  return [...new Set(nulFields(await git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])).map(slash))];
}

export async function untrackedFiles(root: string): Promise<string[]> {
  return nulFields(await git(root, ["ls-files", "--others", "--exclude-standard", "-z"])).map(slash);
}

export async function hasWorktreeChanges(root: string): Promise<boolean> {
  return !!await git(root, [...await noFilters(root), "status", "--porcelain=v1", "-z",
    "--ignore-submodules=all", "--untracked-files=normal"]);
}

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

export const exportIndex: ExportIndex = async (root, paths, dest, commit, listing) => {
  if (!paths.length) return;
  if (paths.some((path) => !path || path.includes("\0") || isAbsolute(path) ||
      (process.platform === "win32" && (win32.parse(path).root || /[\\:]/.test(path))) ||
      path.split("/").some((part) => !part || part === "." || part === ".."))) {
    throw new ScarlintError("Invalid index export path.");
  }
  const wanted = new Set(paths);
  const entries = nulFields(listing ?? await git(root, commit ? ["ls-tree", "-r", "-z", commit] : ["ls-files", "-s", "-z"])).flatMap((entry) => {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    const match = (commit ? /^100(?:644|755) blob ([a-f0-9]+)$/ : /^100(?:644|755) ([a-f0-9]+) 0$/).exec(entry.slice(0, tab));
    return match?.[1] && wanted.has(path) ? [{ path, oid: match[1] }] : [];
  });
  if (!entries.length) return;
  await runGit(root, ["cat-file", "--batch"], entries.map(({ oid }) => oid + "\n").join(""), async (stdout) => {
    const chunks = stdout[Symbol.asyncIterator]();
    let chunk = Buffer.alloc(0) as Buffer<ArrayBufferLike>;
    async function take(size: number): Promise<Buffer> {
      const parts = [];
      while (size > 0) {
        if (!chunk.length) {
          const next = await chunks.next();
          if (next.done) throw new ScarlintError("Incomplete Git index blob.");
          chunk = next.value;
        }
        const count = Math.min(size, chunk.length);
        parts.push(chunk.subarray(0, count));
        chunk = chunk.subarray(count);
        size -= count;
      }
      return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
    }
    for (const { path, oid } of entries) {
      let header = "";
      while (!header.endsWith("\n") && header.length < 128) header += (await take(1)).toString("ascii");
      const match = /^([a-f0-9]+) blob (\d+)\n$/.exec(header);
      const size = Number(match?.[2]);
      if (match?.[1] !== oid || !Number.isSafeInteger(size)) {
        throw new ScarlintError(`Could not read Git index blob for ${JSON.stringify(path)}.`);
      }
      const blob = await take(size);
      if ((await take(1))[0] !== 10) throw new ScarlintError("Invalid Git index blob terminator.");
      const file = resolve(dest, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, blob, { flag: "wx" });
    }
  });
};

const diffOptions = [
  "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative",
  "--ignore-submodules=all", "--find-renames", "--text", "-O", process.platform === "win32" ? "NUL" : devNull,
];
const patchOptions = [
  "--patch", "--unified=0", "--inter-hunk-context=0", "--src-prefix=a/", "--dst-prefix=b/",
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

function patchBatches(entries: DiffPath[], fixedArgs: string[]): DiffPath[][] {
  const batches: DiffPath[][] = [];
  // Allow for Windows argument quoting, the executable and Git's fixed options.
  const cost = (arg: string) => 2 * Buffer.byteLength(arg) + 3;
  const overhead = 4096 + fixedArgs.reduce((sum, arg) => sum + cost(arg), 0);
  let batch: DiffPath[] = [];
  let size = overhead;
  for (const entry of entries) {
    const length = cost(entry.path) + (entry.oldPath === entry.path ? 0 : cost(entry.oldPath));
    if (batch.length && size + length > 30000) {
      batches.push(batch);
      batch = [];
      size = overhead;
    }
    batch.push(entry);
    size += length;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

async function batchHunks(root: string, options: string[], revisions: string[], entries: DiffPath[]): Promise<Hunk[][] | undefined> {
  const paths = entries.flatMap(({ path, oldPath }) => path === oldPath ? [path] : [oldPath, path]);
  if (new Set(paths).size !== paths.length) return;
  return runGit(root, [...options, "--raw", "-z", ...patchOptions, ...revisions, "--", ...paths], undefined, async stdout => {
    const parts: Hunk[][] = [];
    let pending = "";
    let inPatch = false;
    let unexpected = false;
    const line = (value: string) => {
      if (value.startsWith("diff --git ")) parts.push([]);
      else if (parts.length) parts[parts.length - 1]!.push(...parseHunks(value));
      else if (value) unexpected = true;
    };
    for await (const chunk of stdout.setEncoding("utf8")) {
      pending += chunk;
      if (!inPatch) {
        // With --raw -z --patch Git separates the raw records from the patch
        // with an extra NUL. Verify their order before associating any hunks.
        const separator = pending.indexOf("\0\0");
        if (separator < 0) continue;
        const fields = pending.slice(0, separator).split("\0");
        let index = 0;
        for (const { status, oldPath, path } of entries) {
          const header = fields[index++];
          if (!header?.startsWith(":") || header.split(" ").at(-1) !== status || fields[index++] !== oldPath ||
              (oldPath !== path && fields[index++] !== path)) unexpected = true;
        }
        if (index !== fields.length) unexpected = true;
        pending = pending.slice(separator + 2);
        inPatch = true;
      }
      const lines = pending.split("\n");
      pending = lines.pop()!;
      for (const value of lines) line(value);
    }
    if (inPatch && pending) line(pending);
    if (inPatch && !unexpected && parts.length === entries.length) return parts;
  });
}

export async function headOrEmptyTree(root: string): Promise<string> {
  const head = withoutFinalNewline(await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => ""));
  if (head) return head;
  return withoutFinalNewline(await git(root, ["hash-object", "-t", "tree", "--stdin"], ""));
}

export async function recreatedHunks(root: string, before: string, after: string): Promise<Hunk[]> {
  return parseHunks(await runGit(root, ["diff", "--no-index", ...diffOptions.slice(1), ...patchOptions, "--ignore-cr-at-eol", "--", before, after],
    undefined, readText, true));
}

export const changedHunks: ChangedHunks = async (root, { staged, paths, revisions: range, worktreeDeletes }) => {
  const result = new Map<string, Hunk[]>();
  if (paths?.length === 0) return result;
  const options = [
    ...await noFilters(root), "--literal-pathspecs", ...diffOptions, "--ignore-cr-at-eol", ...(staged ? ["--cached"] : []),
  ];
  const revisions = range ? range.filter((rev): rev is string => rev !== undefined) : [await headOrEmptyTree(root)];
  // A pathspec containing only a rename destination hides the source from Git.
  const entries = await diffPaths(root, options, revisions);
  const wanted = paths && new Set(paths);
  const patches: DiffPath[] = [];
  const fallback: DiffPath[] = [];
  for (const entry of entries) {
    if (!languageOf(entry.path) || (wanted && !wanted.has(entry.path))) continue;
    if (worktreeDeletes && entry.status === "D") {
      worktreeDeletes.add(entry.path);
      continue;
    }
    if (entry.status.startsWith("R") && !languageOf(entry.oldPath)) {
      result.set(entry.path, [{ old: { start: 0, count: 0 }, new: { start: 1, count: Number.MAX_SAFE_INTEGER } }]);
      continue;
    }
    result.set(entry.path, []);
    // Copies can include source changes; type changes can emit two patch headers.
    (/^[ADMR]/.test(entry.status) ? patches : fallback).push(entry);
  }
  const batches = patchBatches(patches, [...options, "--raw", "-z", ...patchOptions, ...revisions]);
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let batch = batches.shift(); batch; batch = batches.shift()) {
      const hunks = batch.length > 1 ? await batchHunks(root, options, revisions, batch).catch(() => undefined) : undefined;
      if (hunks) batch.forEach((entry, index) => result.set(entry.path, hunks[index]!));
      else if (batch.length === 1) fallback.push(batch[0]!);
      else {
        const middle = Math.floor(batch.length / 2);
        batches.push(batch.slice(0, middle), batch.slice(middle));
      }
    }
  }));
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let entry = fallback.shift(); entry; entry = fallback.shift()) {
      result.set(entry.path, parseHunks(await filePatch(root, options, revisions, entry)));
    }
  }));
  return result;
};

export async function commitId(root: string, rev: string): Promise<string> {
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

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { decodeGitPaths, changedHunks, collectChange, exportIndex, git, hasWorktreeChanges, repoRoot, trackedFiles } from "../src/git.js";

async function repository(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "scarlint git "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  run("init", "-q");
  run("config", "--local", "user.name", "Scarlint Test");
  run("config", "--local", "user.email", "test@example.invalid");
  run("config", "--local", "core.autocrlf", "false");
  return { root, run };
}

test("index hunks and export work without HEAD and use literal paths", async (t) => {
  const { root, run } = await repository(t);
  const path = "- café [x].ts";
  await writeFile(join(root, path), "one\r\ntwo\r\n");
  run("add", "--", path);
  await writeFile(join(root, path), "different worktree");
  assert.deepEqual(await trackedFiles(root), [path]);
  assert.deepEqual([...await changedHunks(root, { staged: true, paths: [path] })], [[path, [
    { old: { start: 0, count: 0 }, new: { start: 1, count: 2 } },
  ]]]);
  assert.equal((await changedHunks(root, { staged: true, paths: [] })).size, 0);
  const dest = join(root, "export space");
  await mkdir(dest);
  await exportIndex(root, [], dest);
  await exportIndex(root, [path], dest);
  assert.equal(await readFile(join(dest, path), "utf8"), "one\r\ntwo\r\n");
  assert.equal(await realpath(await repoRoot(dest)), await realpath(root));
  await assert.rejects(collectChange(root, { kind: "commit", rev: "HEAD" }), /commit|HEAD/i);
  await assert.rejects(collectChange(root, { kind: "commit", rev: "--help" }), /revision/i);
  assert.equal((await git(root, ["ls-files", "-z"])), path + "\0");
});

test("a configured diff order file cannot hide a real changed path", async (t) => {
  const { root, run } = await repository(t);
  await writeFile(join(root, "source.ts"), "const before = 1;\n");
  run("add", "source.ts");
  run("commit", "-qm", "Baseline");
  run("config", "diff.orderFile", "does-not-exist.order");
  await writeFile(join(root, "source.ts"), "const after = 1;\n");
  assert.deepEqual([...await changedHunks(root, { staged: false })].map(([path]) => path), ["source.ts"]);
});

test("index export writes exact blobs and skips symlink and submodule modes", async (t) => {
  const { root, run } = await repository(t);
  await writeFile(join(root, "base.ts"), "const base = 1;\n");
  run("add", "base.ts");
  run("commit", "-qm", "Baseline");
  await writeFile(join(root, ".gitattributes"), "a.ts text eol=crlf\nb.ts working-tree-encoding=UTF-16LE\n");
  await writeFile(join(root, "a.ts"), "const a = 1;\r\n");
  await writeFile(join(root, "b.ts"), Buffer.from("const b = 1;\n", "utf16le"));
  const binary = Buffer.from([0xff, 0x00, 0x0a, 0x80]);
  await writeFile(join(root, "binary.ts"), binary);
  run("add", "a.ts", "b.ts", "binary.ts");
  const oid = run("rev-parse", ":a.ts").trim();
  const head = run("rev-parse", "HEAD").trim();
  run("update-index", "--add", "--cacheinfo", `120000,${oid},link.ts`);
  run("update-index", "--add", "--cacheinfo", `160000,${head},module.ts`);
  const dest = join(root, "export");
  await exportIndex(root, ["a.ts", "b.ts", "binary.ts", "link.ts", "module.ts"], dest);
  assert.equal(await readFile(join(dest, "a.ts"), "utf8"), "const a = 1;\n");
  assert.equal(await readFile(join(dest, "b.ts"), "utf8"), "const b = 1;\n");
  assert.deepEqual(await readFile(join(dest, "binary.ts")), binary);
  for (const path of ["link.ts", "module.ts"]) {
    await assert.rejects(lstat(join(dest, path)), { code: "ENOENT" });
  }
});

test("collectChange preserves CRLF and both Unicode paths through a rename", async (t) => {
  const { root, run } = await repository(t);
  const oldPath = "- avant café.ts";
  const path = "- après café.ts";
  const before = "const a = 1;\r\nconst b = 2;\r\nlegacy(1);\r\nconst c = 3;\r\n";
  const after = before.replace("legacy", "modern");
  await writeFile(join(root, oldPath), before);
  run("add", "--", oldPath);
  run("commit", "-qm", "Initial commit");
  await assert.rejects(collectChange(root, { kind: "auto" }), /root commit/i);
  await rename(join(root, oldPath), join(root, path));
  await writeFile(join(root, path), after);
  run("add", "-A");
  const staged = await collectChange(root, { kind: "staged" });
  assert.equal(staged.source, "staged");
  assert.deepEqual(staged.files, [{
    path, oldPath, before, after, hunks: [{ old: { start: 3, count: 1 }, new: { start: 3, count: 1 } }],
  }]);
  assert.match(staged.diff, /-legacy\(1\);/);
  assert.match(staged.diff, /\+modern\(1\);/);
  assert.equal((await collectChange(root, { kind: "auto" })).source, "worktree");
  run("commit", "-qm", "Change the legacy call", "-m", "Commit body");
  const committed = await collectChange(root, { kind: "auto" });
  assert.match(committed.source, /^commit [0-9a-f]+$/);
  assert.match(committed.message, /Change the legacy call\n\nCommit body/);
  assert.deepEqual(committed.files, staged.files);
});

test("diff and index export disable repository-configured filters", async (t) => {
  const { root, run } = await repository(t);
  const file = join(root, "source.ts");
  await writeFile(file, "legacy(1);\n");
  run("add", "--", "source.ts");
  run("commit", "-qm", "Baseline");
  await writeFile(file, "modern(1);\n");
  run("add", "--", "source.ts");
  await writeFile(file, "modern(2);\n");
  await writeFile(join(root, ".gitattributes"), "*.ts filter=custom\n");
  run("config", "--local", "filter.custom.clean", "scarlint-test-filter-does-not-exist");
  run("config", "--local", "filter.custom.smudge", "scarlint-test-filter-does-not-exist");
  run("config", "--local", "filter.custom.required", "true");
  const change = await collectChange(root, { kind: "worktree" });
  assert.equal(change.files[0]?.after, "modern(2);\n");
  const dest = join(root, "export");
  await exportIndex(root, ["source.ts"], dest);
  assert.equal(await readFile(join(dest, "source.ts"), "utf8"), "modern(1);\n");
});

test("Git paths decode strictly, preserving valid UTF-8", () => {
  assert.equal(decodeGitPaths(Buffer.from("caf?.ts\0")), "caf?.ts\0");
  assert.throws(() => decodeGitPaths(Buffer.from([98, 97, 100, 45, 255, 46, 116, 115, 0])), /bad-\\xff\.ts/);
});

test("invalid UTF-8 staged filename fails explicitly", { skip: process.platform === "win32" || process.platform === "darwin" }, async t => {
  const { root, run } = await repository(t);
  await writeFile(Buffer.concat([Buffer.from(root + "/bad-"), Buffer.from([255]), Buffer.from(".ts")]), "bad();\n");
  run("add", "-A");
  await assert.rejects(changedHunks(root, { staged: true }), /bad-\\xff\.ts/);
});

test("inter-hunk context cannot include unchanged lines", async t => {
  const { root, run } = await repository(t);
  await writeFile(join(root, "a.ts"), "one();\nbad();\nthree();\n");
  run("add", "-A");
  run("commit", "-m", "baseline");
  run("config", "diff.interHunkContext", "1");
  await writeFile(join(root, "a.ts"), "first();\nbad();\nthird();\n");
  run("add", "-A");
  const hunks = await changedHunks(root, { staged: true });
  assert.deepEqual(hunks.get("a.ts")?.map(h => h.new), [{ start: 1, count: 1 }, { start: 3, count: 1 }]);
});

test("status ignores submodule changes without running submodule filters", async t => {
  const { root, run } = await repository(t);
  const submodule = await repository(t);
  await writeFile(join(submodule.root, ".gitattributes"), "*.ts filter=marker\n");
  await writeFile(join(submodule.root, "source.ts"), "before();\n");
  submodule.run("add", ".");
  submodule.run("commit", "-qm", "Submodule baseline");
  run("-c", "protocol.file.allow=always", "submodule", "add", "--", submodule.root, "module");
  run("commit", "-qm", "Add submodule");
  run("-C", "module", "config", "filter.marker.clean", "echo ran > filter-ran; cat");
  await writeFile(join(root, "module", "source.ts"), "bad('changed');\n");
  assert.equal(await hasWorktreeChanges(root), false);
  await assert.rejects(lstat(join(root, "module", "filter-ran")), { code: "ENOENT" });
});

test("check hunks ignore CRLF conversions and learn keeps the full patch", async t => {
  const { root, run } = await repository(t);
  await writeFile(join(root, "source.ts"), "bad();\nold();\n");
  run("add", ".");
  run("commit", "-qm", "Baseline");
  await writeFile(join(root, "source.ts"), "bad();\r\nnewer();\r\n");
  assert.deepEqual((await changedHunks(root, { staged: false })).get("source.ts")?.map(hunk => hunk.new), [{ start: 2, count: 1 }]);
  run("add", ".");
  assert.deepEqual((await changedHunks(root, { staged: true })).get("source.ts")?.map(hunk => hunk.new), [{ start: 2, count: 1 }]);
  const change = await collectChange(root, { kind: "staged" });
  assert.match(change.diff, /^-bad\(\);\n/m);
  assert.match(change.diff, /^\+bad\(\);\r\n/m);
  assert.match(change.diff, /^\+newer\(\);\r\n/m);
  run("commit", "-qm", "Change source");
  assert.deepEqual((await changedHunks(root, { staged: false, revisions: ["HEAD~1", "HEAD"] })).get("source.ts")?.map(hunk => hunk.new),
    [{ start: 2, count: 1 }]);
});

test("batched hunks match individual diffs across Git path and patch formats", async t => {
  const { root, run } = await repository(t);
  const odd = ["- space [x].ts", "caf\u00e9.ts", ...(process.platform === "win32" ? [] : [':quote".ts'])];
  const before = "one\ntwo\nthree\nfour\nfive\nsix\n";
  const paths = [...odd, "rename.ts", "copy.ts", "mode.ts", "delete.ts", "type.ts", "link.ts", "binary.ts", "crlf.ts"];
  for (const path of paths) await writeFile(join(root, path), `${path}\n${before}`);
  run("--literal-pathspecs", "add", "--", ...paths);
  const blob = run("rev-parse", ":link.ts");
  run("update-index", "--cacheinfo", `120000,${blob},link.ts`);
  const compare = async (revisions?: [string, string?]) => {
    const options = revisions ? { staged: false, revisions } : { staged: true };
    const batch = await changedHunks(root, options);
    assert.ok(batch.size > 1);
    for (const [path, hunks] of batch) {
      assert.deepEqual(await changedHunks(root, { ...options, paths: [path] }), new Map([[path, hunks]]));
    }
    return batch;
  };
  await compare(); // Unborn repository.
  run("commit", "-qm", "Baseline");
  const head = run("rev-parse", "HEAD");
  for (const path of odd) await writeFile(join(root, path), `${path}\ndiff --git fake\n${before}`);
  await rename(join(root, "rename.ts"), join(root, "renamed.ts"));
  await writeFile(join(root, "renamed.ts"), `rename.ts\n${before.replace("three", "updated")}`);
  await writeFile(join(root, "copied.ts"), `copy.ts\n${before}`);
  await writeFile(join(root, "copy.ts"), `copy.ts\n${before.replace("six", "changed")}`);
  await rm(join(root, "delete.ts"));
  await writeFile(join(root, "binary.ts"), Buffer.from([0, 255, 10, 128]));
  await writeFile(join(root, "crlf.ts"), `crlf.ts\r\n${before.replace(/\n/g, "\r\n").replace("six", "changed")}`);
  run("--literal-pathspecs", "add", "--", ...odd, "renamed.ts", "rename.ts", "copied.ts", "copy.ts", "delete.ts", "binary.ts", "crlf.ts");
  run("update-index", "--chmod=+x", "mode.ts");
  run("update-index", "--cacheinfo", `120000,${blob},type.ts`);
  run("update-index", "--cacheinfo", `120000,${run("rev-parse", ":copy.ts")},link.ts`);
  run("update-index", "--add", "--cacheinfo", `160000,${head},module.ts`);
  run("config", "diff.renames", "copies");
  for (const quote of ["true", "false"]) {
    run("config", "core.quotePath", quote);
    await compare();
    // Exercise the normal batch even when the full set requires fallback.
    const batch = await changedHunks(root, { staged: true, paths: odd });
    for (const path of odd) assert.deepEqual(batch.get(path), (await changedHunks(root, { staged: true, paths: [path] })).get(path));
  }
  run("commit", "-qm", "Changes");
  await compare([head, "HEAD"]);
});

test("batch falls back when a raw entry has no patch", async t => {
  const { root, run } = await repository(t);
  await writeFile(join(root, "a.ts"), "one\n");
  await writeFile(join(root, "b.ts"), "two\n");
  run("add", ".");
  run("commit", "-qm", "Baseline");
  await writeFile(join(root, "a.ts"), "one\r\n");
  await writeFile(join(root, "b.ts"), "three\n");
  run("add", ".");
  const batch = await changedHunks(root, { staged: true });
  assert.ok(!(batch.get("a.ts") ?? []).some(hunk => hunk.new.count > 0));
  assert.deepEqual(batch.get("b.ts"), [{ old: { start: 1, count: 1 }, new: { start: 1, count: 1 } }]);
  // A type change necessarily requires the per-file path, independently of
  // whether this Git version emits a header for the CRLF-only change.
  run("update-index", "--cacheinfo", `120000,${run("rev-parse", ":a.ts")},a.ts`);
  const typeChange = await changedHunks(root, { staged: true });
  for (const path of ["a.ts", "b.ts"]) {
    assert.deepEqual(typeChange.get(path), (await changedHunks(root, { staged: true, paths: [path] })).get(path));
  }
});

test("batch splits when a deleted file path also selects new descendants", async t => {
  const { root, run } = await repository(t);
  await writeFile(join(root, "a.ts"), "one\n");
  await writeFile(join(root, "b.ts"), "two\n");
  run("add", ".");
  run("commit", "-qm", "Baseline");
  await rm(join(root, "a.ts"));
  await mkdir(join(root, "a.ts"));
  await writeFile(join(root, "a.ts", "child.ts"), "different\n");
  await writeFile(join(root, "b.ts"), "three\n");
  run("add", ".");
  const options = { staged: true };
  const batch = await changedHunks(root, { ...options, paths: ["a.ts", "b.ts"] });
  for (const path of ["a.ts", "b.ts"]) {
    const single = await changedHunks(root, { ...options, paths: [path] });
    assert.ok(single.has(path));
    assert.deepEqual(batch.get(path), single.get(path));
  }
});

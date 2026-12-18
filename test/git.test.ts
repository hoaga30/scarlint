import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { changedHunks, collectChange, exportIndex, git, repoRoot, trackedFiles } from "../src/git.js";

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

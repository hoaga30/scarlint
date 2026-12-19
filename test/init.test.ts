import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { git } from "../src/git.js";
import { init } from "../src/init.js";

test("invalid settings abort before creating layout and repeated init merges once", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint init "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, ".codex");
  await mkdir(dir);
  const file = join(dir, "hooks.json");
  await writeFile(file, "{");
  const options = { agents: ["codex"] as const, preCommit: false, githubAction: true };
  await assert.rejects(init(root, options));
  await assert.rejects(readFile(join(root, "sgconfig.yml")), { code: "ENOENT" });
  await writeFile(file, '{"other":true}');
  await init(root, options);
  const workflow = await readFile(join(root, ".github/workflows/scarlint.yml"), "utf8");
  assert.match(workflow, /fetch-depth: 0/);
  assert.ok(workflow.includes('run: npx --no-install scarlint check --since "$BASE_SHA"'));
  assert.ok(workflow.includes('BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.before }}'));
  const first = await readFile(file, "utf8");
  assert.deepEqual(await init(root, options), ["Already set up. No files changed."]);
  assert.equal(await readFile(file, "utf8"), first);
  assert.equal(JSON.parse(first).other, true);
  assert.equal(first.match(/scarlint hook codex/g)?.length, 2);
  await rm(join(root, ".scarlint/rules/.gitkeep"));
  assert.deepEqual(await init(root, options), [
    ".scarlint/rules/.gitkeep",
    "Commit these files so that everyone who clones the repo gets the rules.",
  ]);
});

test("pre-commit is written once per repo and never into a shared hooks folder", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "scarlint hooks "));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "repo");
  const shared = join(base, "shared");
  await mkdir(root);
  await mkdir(shared);
  await git(root, ["init", "-q"]);
  const options = { agents: [], preCommit: true, githubAction: false };
  const defaultOutput = await init(root, options);
  assert.ok(!defaultOutput.includes(".git/hooks/pre-commit"));
  assert.match(defaultOutput.at(-1) ?? "", /Installed on this machine only: .*pre-commit/);
  assert.deepEqual(await init(root, options), ["Already set up. No files changed."]);
  await git(root, ["config", "core.hooksPath", shared]);
  assert.match((await init(root, options)).join("\n"), /shared hooks folder/);
  await assert.rejects(readFile(join(shared, "pre-commit")), { code: "ENOENT" });

  await git(root, ["config", "core.hooksPath", ".githooks"]);
  assert.match((await init(root, options)).join("\n"), /Installed on this machine only: .*pre-commit/);
  const hook = join(root, ".githooks", "pre-commit");
  assert.match(await readFile(hook, "utf8"), /scarlint check --staged/);
  assert.deepEqual(await init(root, options), ["Already set up. No files changed."]);
  await writeFile(hook, "mine");
  assert.match((await init(root, options)).join("\n"), /Existing pre-commit hook/);
  assert.equal(await readFile(hook, "utf8"), "mine");
});

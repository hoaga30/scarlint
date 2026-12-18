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
  await init(root, options);
  assert.equal(await readFile(file, "utf8"), first);
  assert.equal(JSON.parse(first).other, true);
  assert.equal(first.match(/scarlint hook codex/g)?.length, 1);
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
  await git(root, ["config", "core.hooksPath", shared]);
  assert.match((await init(root, options)).join("\n"), /shared hooks folder/);
  await assert.rejects(readFile(join(shared, "pre-commit")), { code: "ENOENT" });

  await git(root, ["config", "core.hooksPath", ".githooks"]);
  await init(root, options);
  const hook = join(root, ".githooks", "pre-commit");
  assert.match(await readFile(hook, "utf8"), /scarlint check --staged/);
  assert.doesNotMatch((await init(root, options)).join("\n"), /Existing pre-commit hook/);
  await writeFile(hook, "mine");
  assert.match((await init(root, options)).join("\n"), /Existing pre-commit hook/);
  assert.equal(await readFile(hook, "utf8"), "mine");
});

test("Gemini init merges settings, preserves permissions and is idempotent", async t => {
  const { chmod, stat } = await import("node:fs/promises");
  for (const existing of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), "scarlint gemini "));
    t.after(() => rm(root, { recursive: true, force: true }));
    const file = join(root, ".gemini/settings.json");
    const other = { name: "other", type: "command", command: "echo other", timeout: 1000 };
    if (existing) {
      await mkdir(join(root, ".gemini"));
      await writeFile(file, JSON.stringify({ other: true, hooks: { BeforeTool: [], AfterTool: [{ matcher: "write_file|replace", hooks: [other] }] } }));
      if (process.platform !== "win32") await chmod(file, 0o640);
    }
    const options = { agents: ["gemini"] as const, preCommit: false, githubAction: false };
    await init(root, options);
    const first = await readFile(file, "utf8");
    const settings = JSON.parse(first);
    const hooks = settings.hooks.AfterTool;
    assert.equal(hooks.length, 1);
    assert.equal(hooks[0].matcher, "write_file|replace");
    assert.deepEqual(hooks[0].hooks, [...(existing ? [other] : []), { name: "scarlint", type: "command", command: "npx --no-install scarlint hook gemini", timeout: 30000 }]);
    if (existing) {
      assert.equal(settings.other, true);
      assert.deepEqual(settings.hooks.BeforeTool, []);
      if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o640);
    }
    await init(root, options);
    assert.equal(await readFile(file, "utf8"), first);
    assert.doesNotMatch(await readFile(join(root, ".scarlint/.gitignore"), "utf8"), /discarded\.json/);
  }
});

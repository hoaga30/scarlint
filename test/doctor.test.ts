import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addRules } from "../src/add.js";
import { doctor } from "../src/doctor.js";
import { git } from "../src/git.js";
import { init } from "../src/init.js";

async function project(t: TestContext, preCommit = true, rules = true) {
  const root = await mkdtemp(join(tmpdir(), "scarlint-health-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, ["init"]);
  await init(root, { agents: ["claude", "codex"], preCommit, githubAction: false });
  if (rules) assert.equal(await addRules(root, ["no-eval"], false, "2026-12-19"), 0);
  return root;
}

async function diagnose(t: TestContext, root: string) {
  const before = (await readdir(tmpdir())).filter(name => name.startsWith("scarlint-doctor-"));
  const lines: string[] = [];
  const log = t.mock.method(console, "log", (line: string) => lines.push(line));
  try {
    const code = await doctor(root);
    assert.deepEqual((await readdir(tmpdir())).filter(name => name.startsWith("scarlint-doctor-")).sort(), before.sort());
    return { code, output: lines.join("\n") };
  } finally {
    log.mock.restore();
  }
}

test("doctor reports a protected project and Codex trust note", async t => {
  const root = await project(t);
  const { code, output } = await diagnose(t, root);
  assert.equal(code, 0);
  assert.match(output, /ok +Codex: trust \(\/hooks\)/);
  assert.match(output, /ok +Canary: no-eval/);
  assert.match(output, /protected$/);
});

test("doctor detects missing pre-commit hook", async t => {
  const { code, output } = await diagnose(t, await project(t, false));
  assert.equal(code, 1);
  assert.match(output, /problem +Pre-commit: no pre-commit hook - npx scarlint init\n/);
  assert.match(output, /1 problem$/);
});

test("doctor honors core.hooksPath", async t => {
  const root = await project(t, false);
  await git(root, ["config", "core.hooksPath", "custom-hooks"]);
  await mkdir(join(root, "custom-hooks"));
  await writeFile(join(root, "custom-hooks/pre-commit"), "#!/bin/sh\nnpx --no-install scarlint check --staged\n", { mode: 0o755 });
  const { code, output } = await diagnose(t, root);
  assert.equal(code, 0);
  assert.match(output, /ok +Pre-commit:/);
});

test("doctor reports failed rule tests", async t => {
  const root = await project(t);
  await writeFile(join(root, ".scarlint/tests/no-eval-test.yml"), "id: no-eval\nvalid: ['eval(1)']\ninvalid: ['good()']\n");
  const { code, output } = await diagnose(t, root);
  assert.equal(code, 1);
  assert.match(output, /problem +Rule tests:.*fail/i);
  assert.match(output, /1 problem$/);
});

test("doctor reports no rules and skips tests", async t => {
  const { code, output } = await diagnose(t, await project(t, true, false));
  assert.equal(code, 1);
  assert.match(output, /problem +Rules: no rules installed/);
  assert.match(output, /skipped +Rule tests: no rules installed/);
  assert.match(output, /1 problem$/);
});

test("doctor reports one problem outside Git", async t => {
  const root = await mkdtemp(join(tmpdir(), "scarlint-health-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { code, output } = await diagnose(t, root);
  assert.equal(code, 1);
  assert.equal(output.split("\n").filter(line => line.startsWith("problem ")).length, 1);
  assert.match(output, /problem +Git:/);
  assert.match(output, /1 problem$/);
});

test("doctor distinguishes custom hooks and comments", async t => {
  const root = await project(t);
  const file = join(root, ".git/hooks/pre-commit");
  await writeFile(file, "#!/bin/sh\necho custom\nnpx --no-install scarlint check --staged\n");
  const custom = await diagnose(t, root);
  assert.equal(custom.code, 0);
  assert.match(custom.output, /custom hook, not run by doctor/);
  assert.match(custom.output, /checks passed$/);
  await writeFile(file, "#!/bin/sh\n# npx --no-install scarlint check --staged\n");
  const comment = await diagnose(t, root);
  assert.equal(comment.code, 1);
  assert.match(comment.output, /missing scarlint command/);
});

test("doctor refuses symlinked agent settings", async t => {
  const root = await project(t);
  const file = join(root, ".claude/settings.json");
  const target = join(root, "settings.json");
  await rename(file, target);
  try { await symlink(target, file); } catch { t.skip("symlinks unavailable"); return; }
  const result = await diagnose(t, root);
  assert.equal(result.code, 1);
  assert.match(result.output, /Refusing to follow a symlink/);
});

test("doctor checks Gemini configuration and reports waiting candidates", async t => {
  const root = await project(t);
  await init(root, { agents: ["gemini"], preCommit: false, githubAction: false });
  await writeFile(join(root, ".scarlint/pending/example.json"), "{}");
  const healthy = await diagnose(t, root);
  assert.equal(healthy.code, 0);
  assert.match(healthy.output, /ok +Gemini CLI/);
  assert.match(healthy.output, /Waiting candidates: 1/);
  await writeFile(join(root, ".gemini/settings.json"), "{}");
  const broken = await diagnose(t, root);
  assert.equal(broken.code, 1);
  assert.match(broken.output, /problem +Gemini CLI:.*missing scarlint hook/);
});

test("doctor rejects malformed Gemini entries and init repairs only its own hook", async t => {
  const root = await project(t);
  const options = { agents: ["gemini"] as const, preCommit: false, githubAction: false };
  await init(root, options);
  const file = join(root, ".gemini/settings.json");
  const own = { name: "scarlint", type: "command", command: "npx --no-install scarlint hook gemini", timeout: 30000 };
  const other = { name: "other", type: "command", command: "echo other", timeout: 1000 };
  const { readFile } = await import("node:fs/promises");
  for (const change of [{ name: "wrong" }, { type: "wrong" }, { timeout: 1 }]) {
    const settings = { hooks: { AfterTool: [{ matcher: "write_file|replace", hooks: [other, { ...own, ...change }] }] } };
    await writeFile(file, JSON.stringify(settings));
    assert.match((await diagnose(t, root)).output, /problem +Gemini CLI/);
    await init(root, options);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")).hooks.AfterTool[0].hooks, [other, own]);
    assert.match((await diagnose(t, root)).output, /ok +Gemini CLI/);
  }
});

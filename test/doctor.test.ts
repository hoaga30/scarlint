import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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

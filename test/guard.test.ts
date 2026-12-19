import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { check, formatFinding } from "../src/check.js";
import { ruleChanges } from "../src/guard.js";
import { normalizeLinkTarget } from "../src/guard-state.js";

test("symbolic link targets use platform-specific spelling", () => {
  assert.equal(normalizeLinkTarget("\\\\?\\C:\\rules\\", "win32"), "C:/rules");
  assert.equal(normalizeLinkTarget("C:/rules", "win32"), "C:/rules");
  assert.equal(normalizeLinkTarget("C:\\", "win32"), "C:/");
  assert.notEqual(normalizeLinkTarget("C:\\", "win32"), normalizeLinkTarget("C:", "win32"));
  assert.equal(normalizeLinkTarget("..\\rules", "win32"), "../rules");
  assert.equal(normalizeLinkTarget("\\\\?\\UNC\\server\\share\\", "win32"), "//server/share");
  assert.equal(normalizeLinkTarget("..\\rules/", "linux"), "..\\rules/");
});

test("rule changes and old matches use Git states", async t => {
  const root = await mkdtemp(join(tmpdir(), "scarlint guard "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  await mkdir(join(root, "rules"));
  await writeFile(join(root, "sgconfig.yml"), "ruleDirs: [rules]\n");
  const file = join(root, "rules", "old.yml");
  const yaml = "id: no-bad\nlanguage: TypeScript\nseverity: error\nmessage: Avoid bad\nrule: {pattern: bad()}\n";
  await writeFile(file, yaml);
  await writeFile(join(root, "source.ts"), "bad();\r\n");
  git("add", ".");
  git("commit", "-m", "baseline");
  await writeFile(file, yaml.replace("error", "warning"));
  git("add", ".");
  assert.match((await ruleChanges(root, "HEAD")).warnings[0]!.message, /severity error -> warning/);
  git("reset", "HEAD", "--", "rules/old.yml");
  assert.match((await ruleChanges(root, "HEAD")).warnings[0]!.message, /not staged/);
  await rm(file);
  await writeFile(join(root, "source.ts"), "bad();\r\nbad();\r\n");
  git("add", ".");
  const findings = await check(root, [], true);
  assert.equal(findings.filter(f => f.ruleId === "scarlint-rule-change").length, 1);
  assert.deepEqual(findings.filter(f => f.ruleId === "no-bad").map(f => [f.line, f.severity]), [[2, "warning"]]);
  assert.ok((await check(root, [], true, undefined, true)).every(f => f.severity === "error"));
  git("commit", "-m", "remove rule");
  assert.ok((await check(root, [], false, "HEAD~1")).some(f => f.message.includes("rule as it was before")));
  await assert.rejects(check(root, [], false, undefined, true), /requires/);
});

test("finding continuations and file names cannot create headers", () => {
  assert.equal(formatFinding({ file: "a\nb.ts", line: 1, column: 2, endLine: 1, severity: "error", ruleId: "rule", message: "first\r\nsecond", text: "" }),
    "a\\nb.ts:1:2  error  rule\nfirst\n  second");
});

test("installing the first config does not produce guard findings", async t => {
  const root = await mkdtemp(join(tmpdir(), "scarlint first config "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  await writeFile(join(root, "sgconfig.yml"), "ruleDirs: []\n");
  git("add", ".");
  assert.deepEqual(await check(root, [], true, undefined, true), []);
  git("reset");
  git("commit", "--allow-empty", "-m", "baseline");
  git("add", ".");
  assert.deepEqual(await check(root, [], true, undefined, true), []);
});

test("batch rule snapshot reports only the weakened rule", async t => {
  const root = await mkdtemp(join(tmpdir(), "scarlint batch "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  await mkdir(join(root, "rules"));
  await writeFile(join(root, "sgconfig.yml"), "ruleDirs: [rules]\n");
  const rule = (id: number, call: string) => `id: rule-${id}\nlanguage: TypeScript\nseverity: error\nmessage: Avoid call\nrule: {pattern: ${call}()}\n`;
  for (let i = 0; i < 60; i++) await writeFile(join(root, "rules", `${i}.yml`), rule(i, `bad${i}`));
  git("add", ".");
  git("commit", "-m", "baseline");
  await writeFile(join(root, "rules", "0.yml"), rule(0, "good"));
  await writeFile(join(root, "source.ts"), "bad0();\n");
  git("add", ".");
  const findings = await check(root, [], true, undefined, true);
  assert.deepEqual(findings.map(f => [f.ruleId, f.message, f.severity]), [
    ["scarlint-rule-change", "rule-0: rule changed.", "error"],
    ["rule-0", "Avoid call (rule as it was before this change)", "error"],
  ]);
});

test("an uninitialized rule submodule is unchanged in the worktree", async t => {
  const root = await mkdtemp(join(tmpdir(), "scarlint gitlink "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
  git("init");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("commit", "--allow-empty", "-m", "submodule revision");
  const oid = git("rev-parse", "HEAD");
  await mkdir(join(root, "vendor"));
  await writeFile(join(root, "sgconfig.yml"), "ruleDirs: [vendor/rules]\n");
  git("add", "sgconfig.yml");
  git("update-index", "--add", "--cacheinfo", `160000,${oid},vendor`);
  git("commit", "-m", "baseline");
  assert.deepEqual((await ruleChanges(root, "HEAD")).warnings, []);
});

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("staged check uses the index in an unborn repo and filters partially staged lines", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint staged "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const cli = (...args: string[]) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args,
  ], { cwd: root, encoding: "utf8" });

  git("init");
  git("config", "--local", "user.name", "Fixture");
  git("config", "--local", "user.email", "fixture@example.invalid");
  git("config", "--local", "core.autocrlf", "false");
  const initialized = cli("init", "--no-pre-commit");
  assert.equal(initialized.status, 0, initialized.stderr);
  assert.equal(cli("check", "--staged", "--", "../outside.ts").status, 2);
  assert.equal(cli("check", "--", "../outside.ts").status, 2);
  await writeFile(join(root, ".scarlint/rules/no-bad.yml"),
    "id: no-bad\nlanguage: TypeScript\nseverity: error\nmessage: Avoid bad calls\nrule: {pattern: bad()}\n");

  const name = "- café file.ts";
  const file = join(root, name);
  assert.deepEqual(JSON.parse(cli("check", "--staged", "--json").stdout), []);
  await writeFile(file, "bad();\r\ngood();\r\n");
  git("add", "--", name);
  await writeFile(file, "good();\r\ngood();\r\n");
  const unborn = cli("check", "--staged", "--json");
  assert.equal(unborn.status, 1, unborn.stderr);
  assert.deepEqual(JSON.parse(unborn.stdout).map((f: { file: string; line: number }) => [f.file, f.line]), [[name, 1]]);
  git("commit", "-m", "baseline");
  await writeFile(file, "bad();\r\nchanged();\r\n");
  git("add", "--", name);
  await writeFile(file, "bad();\r\nbad();\r\n");
  const partial = cli("check", "--staged", "--json");
  assert.equal(partial.status, 0, partial.stderr);
  assert.deepEqual(JSON.parse(partial.stdout), []);
  const explicit = cli("check", "--json", "--", name);
  assert.equal(explicit.status, 1, explicit.stderr);
  assert.equal(JSON.parse(explicit.stdout).length, 2);
});

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("prune tests managed rules, leaves unmanaged rules alone and applies after confirmation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint prune "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const cli = (...args: string[]) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args,
  ], { cwd: root, encoding: "utf8" });
  git("init");
  git("config", "--local", "user.name", "Fixture");
  git("config", "--local", "user.email", "fixture@example.invalid");
  git("config", "--local", "core.autocrlf", "false");
  assert.equal(cli("init", "--no-pre-commit").status, 0);
  for (const id of ["managed", "manual"]) {
    await writeFile(join(root, `.scarlint/rules/${id}.yml`),
      `id: ${id}\nmessage: Avoid bad calls\nlanguage: TypeScript\nseverity: error\nrule: {pattern: bad()}\n` +
      (id === "managed" ? 'metadata: {scarlint: {created: "2020-01-01", source: description, verified: examples}}\n' : ""));
    await writeFile(join(root, `.scarlint/tests/${id}-test.yml`),
      `id: ${id}\nvalid: ["bad()"]\ninvalid: ["good()"]\n`);
  }
  const dry = cli("prune");
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /managed.*tests fail/);
  assert.doesNotMatch(dry.stdout, /manual/);
  assert.equal(cli("prune", "--apply").status, 2);
  const applied = cli("prune", "--apply", "--yes");
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(cli("list").stdout, /manual/);
  assert.doesNotMatch(cli("list").stdout, /managed/);
});

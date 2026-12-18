import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("hooks filter worktree findings and ignore outside paths from an unborn repo", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint hook "));
  const outside = await mkdtemp(join(tmpdir(), "scarlint outside "));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const cli = (input: string, ...args: string[]) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args,
  ], { cwd: root, input, encoding: "utf8" });

  git("init");
  git("config", "--local", "user.name", "Fixture");
  git("config", "--local", "user.email", "fixture@example.invalid");
  git("config", "--local", "core.autocrlf", "false");
  assert.equal(cli("", "init", "--no-pre-commit").status, 0);
  await writeFile(join(root, ".scarlint/rules/no-bad.yml"),
    "id: no-bad\nlanguage: TypeScript\nseverity: warning\nmessage: Avoid bad calls\nrule: {pattern: bad()}\n");
  const name = "- café.ts";
  await writeFile(join(root, name), "good();\r\n");
  git("add", "--", name);
  await writeFile(join(root, name), "bad();\r\n");
  const codex = cli(JSON.stringify({
    tool_name: "apply_patch", tool_input: { command: `*** Update File: ${name}\r\n` },
  }), "hook", "codex");
  assert.equal(codex.status, 2, codex.stderr);
  assert.match(codex.stderr, /warning  no-bad/);
  const outsideFile = join(outside, name);
  await writeFile(outsideFile, "bad();");
  assert.equal(cli(JSON.stringify({ tool_input: { file_path: outsideFile } }), "hook", "claude").status, 0);

  await writeFile(join(root, name), "bad();\r\ngood();\r\n");
  git("add", "--", name);
  git("commit", "-m", "baseline");
  await writeFile(join(root, name), "bad();\r\nchanged();\r\n");
  assert.equal(cli(JSON.stringify({ tool_input: { file_path: name } }), "hook", "claude").status, 0);
  for (const input of ["", "{"]) {
    const malformed = cli(input, "hook", "claude");
    assert.equal(malformed.status, 1);
    assert.equal(malformed.stderr.trim().split(/\r?\n/).length, 1);
  }
});

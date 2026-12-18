import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  const name = "- caf\u00E9.ts";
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

test("hooks report named suppressions and edits to configured rules", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint hook edits "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const cli = (input: string, ...args: string[]) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args,
  ], { cwd: root, input, encoding: "utf8" });
  const codex = (patch: string) => cli(JSON.stringify({
    tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n${patch}\n*** End Patch\n` },
  }), "hook", "codex");
  const claude = (file_path: string) => cli(JSON.stringify({
    tool_name: "Edit", tool_input: { file_path },
  }), "hook", "claude");

  git("init");
  git("config", "--local", "user.name", "Fixture");
  git("config", "--local", "user.email", "fixture@example.invalid");
  git("config", "--local", "core.autocrlf", "false");
  assert.equal(cli("", "init", "--no-pre-commit").status, 0);
  const rule = "id: no-bad\nlanguage: TypeScript\nseverity: error\nmessage: Avoid bad calls\nrule: {pattern: bad()}\n";
  await writeFile(join(root, ".scarlint/rules/x.yml"), rule);
  await writeFile(join(root, "suppression.ts"), "bad();\n");
  git("add", "--", ".scarlint/rules/x.yml", "suppression.ts");
  git("commit", "-m", "Baseline");

  for (const agent of ["claude", "codex"] as const) {
    await t.test(`${agent} reports a named suppression`, async () => {
      await writeFile(join(root, "suppression.ts"), "// ast-grep-ignore: no-bad\nbad();\n");
      const result = agent === "claude" ? claude("suppression.ts") : codex(
        "*** Update File: suppression.ts\n@@\n+// ast-grep-ignore: no-bad\n bad();",
      );
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /suppression\.ts:1:1  error  scarlint-suppression/);
      assert.doesNotMatch(result.stderr, /error  no-bad/);
    });
  }

  await t.test("Codex reports both a rule edit and a source violation in one patch", async () => {
    await writeFile(join(root, ".scarlint/rules/x.yml"), rule.replace("Avoid bad calls", "Use good calls"));
    await writeFile(join(root, "violation.ts"), "bad();\n");
    const result = codex("*** Update File: .scarlint/rules/x.yml\n@@\n-message: Avoid bad calls\n+message: Use good calls\n" +
      "*** Add File: violation.ts\n+bad();");
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /You changed scarlint rules/);
    assert.match(result.stderr, /violation\.ts:1:1  error  no-bad/);
  });

  await t.test("Codex reports a deleted rule file", async () => {
    await rm(join(root, ".scarlint/rules/x.yml"));
    const result = codex("*** Delete File: .scarlint/rules/x.yml");
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /You changed scarlint rules/);
  });

  await t.test("Claude reports an edit in a custom ruleDirs directory", async () => {
    await mkdir(join(root, "custom-rules"));
    await writeFile(join(root, "sgconfig.yml"), "ruleDirs: [.scarlint/rules, custom-rules]\n");
    await writeFile(join(root, "custom-rules/x.yml"), rule);
    const result = claude("custom-rules/x.yml");
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /You changed scarlint rules/);
  });

  await t.test("Codex ignores an ordinary YAML edit", async () => {
    await writeFile(join(root, "settings.yml"), "mode: old\n");
    git("add", "--", "settings.yml");
    await writeFile(join(root, "settings.yml"), "mode: new\n");
    const result = codex("*** Update File: settings.yml\n@@\n-mode: old\n+mode: new");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
  });
});

test("Gemini hook sends violations on stderr and keeps stdout empty", async t => {
  const root = await mkdtemp(join(tmpdir(), "scarlint gemini hook "));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init"], { cwd: root, stdio: "pipe" });
  const cli = (input: string, ...args: string[]) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args,
  ], { cwd: root, input, encoding: "utf8" });
  assert.equal(cli("", "init", "--agent", "gemini", "--no-pre-commit").status, 0);
  for (const payload of [{}, { tool_name: null }, { tool_name: 42 }, { tool_name: ["write_file"] }]) assert.equal(cli(JSON.stringify(payload), "hook", "gemini").status, 1);
  await writeFile(join(root, ".scarlint/rules/no-bad.yml"), "id: no-bad\nlanguage: TypeScript\nseverity: error\nmessage: Avoid bad calls\nrule: {pattern: bad()}\n");
  for (const [tool_name, source, code] of [["write_file", "bad();", 2], ["replace", "good();", 0]] as const) {
    await writeFile(join(root, "source.ts"), source);
    const result = cli(JSON.stringify({ tool_name, tool_input: { file_path: "source.ts" } }), "hook", "gemini");
    assert.equal(result.status, code, result.stderr);
    assert.equal(result.stdout, "");
    if (code) assert.match(result.stderr, /no-bad\r?\nAvoid bad calls/);
    else assert.equal(result.stderr, "");
  }
});

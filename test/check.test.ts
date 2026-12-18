import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Finding } from "../src/types.js";

test("checks and installed hooks succeed after init with no rules", async t => {
  const root = await mkdtemp(join(tmpdir(), "scarlint empty gates "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const cli = (input: string, ...args: string[]) => spawnSync(process.execPath, [entry, ...args],
    { cwd: root, input, encoding: "utf8" });
  git("init");
  git("config", "--local", "user.name", "Fixture");
  git("config", "--local", "user.email", "fixture@example.invalid");
  git("config", "--local", "core.hooksPath", ".git/hooks");
  git("commit", "--allow-empty", "-m", "Baseline");
  assert.equal(cli("", "init", "--agent", "claude").status, 0);

  // Expose the compiled CLI to npx in the fixture without downloading a package.
  const bin = join(root, "node_modules", ".bin");
  await mkdir(bin, { recursive: true });
  const shellQuote = (path: string) => "'" + path.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
  await writeFile(join(bin, "scarlint"), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(entry)} "$@"\n`, { mode: 0o755 });
  await writeFile(join(bin, "scarlint.cmd"), `@"${process.execPath}" "${entry}" %*\r\n`);

  await writeFile(join(root, "source.ts"), "const value = 1;\n");
  git("add", "--", "source.ts");
  for (const args of [["check"], ["check", "--staged"], ["check", "--since", "HEAD"]]) {
    const result = cli("", ...args, "--json");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), []);
  }
  const edit = cli(JSON.stringify({ tool_input: { file_path: "source.ts" } }), "hook", "claude");
  assert.equal(edit.status, 0, edit.stderr);
  git("commit", "-m", "Add source through installed hook");
});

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
  git("commit", "-m", "safe changes");
  const old = cli("check", "--since", "HEAD~1", "--json");
  assert.equal(old.status, 0, old.stderr);
  assert.deepEqual(JSON.parse(old.stdout), []);
  git("add", "--", name);
  git("commit", "-m", "new match");
  await writeFile(file, "good();\r\ngood();\r\n");
  const newer = cli("check", "--since", "HEAD~2", "--json");
  assert.equal(newer.status, 1, newer.stderr);
  assert.deepEqual(JSON.parse(newer.stdout).map((f: { line: number }) => f.line), [2]);
  const zero = cli("check", "--since", "0".repeat(40), "--json");
  assert.equal(zero.status, 1, zero.stderr);
  assert.match(zero.stderr, /full check/);
  assert.equal(JSON.parse(zero.stdout).length, 2);
  const absent = cli("check", "--since", "f".repeat(40), "--json");
  assert.equal(absent.status, 1, absent.stderr);
  assert.match(absent.stderr, /unavailable.*full check/);
  assert.equal(JSON.parse(absent.stdout).length, 2);
  const tree = git("rev-parse", "HEAD^{tree}").toString().trim();
  const unrelated = git("commit-tree", tree, "-m", "unrelated").toString().trim();
  const noBase = cli("check", "--since", unrelated, "--json");
  assert.equal(noBase.status, 1, noBase.stderr);
  assert.match(noBase.stderr, /No merge base.*full check/);
  assert.equal(JSON.parse(noBase.stdout).length, 2);
  assert.equal(cli("check", "--since=--help").status, 1);
  const unknown = cli("check", "--since", "no-such-revision");
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /fetch-depth: 0/);
  assert.equal(cli("check", "--since=").status, 2);
  assert.equal(cli("check", "--since", "HEAD", "--staged").status, 2);
  assert.equal(cli("check", "--since", "HEAD", name).status, 2);
  await writeFile(file, "bad();\r\nbad();\r\n");
  const explicit = cli("check", "--json", "--", name);
  assert.equal(explicit.status, 1, explicit.stderr);
  assert.equal(JSON.parse(explicit.stdout).length, 2);
});

test("staged globs use repo-relative paths even with a staged config and similarly named directories", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint scoped "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const cli = (...args: string[]) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args,
  ], { cwd: root, encoding: "utf8" });
  git("init");
  assert.equal(cli("init", "--no-pre-commit").status, 0);
  await writeFile(join(root, "sgconfig.yml"), "bad staged config");
  git("add", "sgconfig.yml");
  await writeFile(join(root, "sgconfig.yml"), "ruleDirs: [.scarlint/rules]\n");
  await writeFile(join(root, ".scarlint/rules/no-bad.yml"),
    "id: no-bad\nlanguage: TypeScript\nseverity: error\nmessage: Avoid bad calls\nrule: {pattern: bad()}\n" +
    "files: ['src/**/*.ts']\nignores: ['src/ignored.ts']\n");
  for (const path of ["src", "ruleDirs", "utilDirs"]) {
    await mkdir(join(root, path));
    await writeFile(join(root, path, "source.ts"), "bad();\n");
  }
  await writeFile(join(root, "src/ignored.ts"), "bad();\n");
  git("add", "src", "ruleDirs", "utilDirs");
  const result = cli("check", "--staged", "--json");
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).map((f: { file: string }) => f.file), ["src/source.ts"]);
});

test("both gates check a pure rename into TypeScript and changes marked -diff", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint gates "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const cli = (args: string[], input?: string) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args,
  ], { cwd: root, encoding: "utf8", ...(input === undefined ? {} : { input }) });
  git("init");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  assert.equal(cli(["init", "--no-pre-commit"]).status, 0);
  await writeFile(join(root, ".scarlint/rules/no-bad.yml"),
    "id: no-bad\nlanguage: TypeScript\nseverity: error\nmessage: Avoid bad calls\nrule: {pattern: bad()}\n");
  await writeFile(join(root, ".gitattributes"), "*.ts -diff\n");
  await writeFile(join(root, "old.txt"), "bad();\n");
  await writeFile(join(root, "binary.ts"), "good();\n");
  git("add", "old.txt", "binary.ts", ".gitattributes");
  git("commit", "-m", "Baseline");
  git("mv", "old.txt", "renamed.ts");
  await writeFile(join(root, "binary.ts"), "bad();\n");
  git("add", "binary.ts");
  const staged = cli(["check", "--staged", "--json"]);
  assert.equal(staged.status, 1, staged.stderr);
  assert.deepEqual(JSON.parse(staged.stdout).map((f: { file: string }) => f.file).sort(), ["binary.ts", "renamed.ts"]);
  for (const file_path of ["binary.ts", "renamed.ts"]) {
    const hook = cli(["hook", "claude"], JSON.stringify({ tool_input: { file_path } }));
    assert.equal(hook.status, 2, hook.stderr);
    assert.match(hook.stderr, /no-bad/);
  }
});

test("list and check accept mixed-case and namespaced rule IDs on disk", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint existing ids "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const cli = (...args: string[]) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args,
  ], { cwd: root, encoding: "utf8" });

  git("init");
  const initialized = cli("init", "--no-pre-commit");
  assert.equal(initialized.status, 0, initialized.stderr);
  for (const { file, id, pattern } of [
    { file: "mixed-case.yml", id: "NoFoo", pattern: "foo()" },
    { file: "namespaced.yml", id: "team/no-foo", pattern: "team.foo()" },
  ]) {
    await writeFile(join(root, ".scarlint/rules", file),
      `id: ${id}\nlanguage: TypeScript\nseverity: error\nmessage: Avoid ${pattern}\nrule: {pattern: '${pattern}'}\n`);
  }
  await writeFile(join(root, "sample.ts"), "foo();\nteam.foo();\n");
  const list = cli("list");
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^NoFoo  TypeScript  error /m);
  assert.match(list.stdout, /^team\/no-foo  TypeScript  error /m);

  const result = cli("check", "--json", "--", "sample.ts");
  assert.equal(result.status, 1, result.stderr);
  const findings: Finding[] = JSON.parse(result.stdout);
  assert.deepEqual(findings.map(({ ruleId, line }) => [ruleId, line]).sort(), [["NoFoo", 1], ["team/no-foo", 2]]);
});

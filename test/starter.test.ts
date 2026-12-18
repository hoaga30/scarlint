import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { addRules } from "../src/add.js";
import { starterRules, type StarterRule } from "../src/starter.js";
import { verify } from "../src/verify.js";

function starterId(rule: StarterRule): string {
  const id = parseDocument(rule.candidate.ruleYaml).get("id");
  if (typeof id !== "string") throw new Error("starter rule missing id");
  return id;
}

function cli(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args,
  ], { cwd: root, encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

async function repository(t: TestContext, files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "scarlint starter "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  git("config", "--local", "user.name", "Scarlint Test");
  git("config", "--local", "user.email", "test@example.invalid");
  git("config", "--local", "core.autocrlf", "false");
  for (const [path, content] of Object.entries(files)) await writeFile(join(root, path), content);
  git("add", "-A");
  git("commit", "-qm", "Baseline");
  return root;
}

test("every starter rule verifies against tracked TypeScript and Python files", async (t) => {
  const root = await repository(t, {
    "sample.ts": "const node = { ref: (props as any).ref } as unknown as Node;\n",
    "sample.tsx": "export const ready = true;\n",
    "sample.js": "export const ready = true;\n",
    "sample.py": "print(\"ok\")\n",
  });
  for (const rule of starterRules) {
    const id = starterId(rule);
    for (const examples of Object.values(rule.candidate.examples)) {
      assert.ok(examples.length >= 2 && examples.length <= 5, id);
    }
    const result = await verify({
      root, candidate: rule.candidate, source: "starter", created: "2026-12-18",
    });
    assert.equal(result.ok, true, `${id}\n${result.ok ? "" : result.failures.join("\n")}`);
    if (id === "no-as-any") {
      assert.deepEqual(result.accepted.existing.map(({ text }) => text), ["props as any"]);
    }
    if (id === "no-tls-verify-off") {
      assert.deepEqual(result.accepted.documents.map(({ language }) => language), ["TypeScript", "Tsx", "JavaScript"]);
    }
  }
});

test("add writes a rule once and rejects an unknown id before writing", async (t) => {
  const root = await repository(t, { "sample.ts": "export const ready = true;\n" });
  const unknown = cli(root, "add", "no-eval", "no-such-rule");
  assert.equal(unknown.status, 2, unknown.stderr);
  assert.match(unknown.stderr, /no-such-rule/);
  assert.match(unknown.stderr, /Run npx scarlint add to list starter rules/);
  await assert.rejects(readdir(join(root, ".scarlint/rules")));
  const added = cli(root, "add", "no-eval");
  assert.equal(added.status, 0, added.stderr);
  assert.deepEqual(added.stdout.trim().split(/\r?\n/), ["added no-eval", "Rules saved in .scarlint/rules."]);
  const rule = await readFile(join(root, ".scarlint/rules/no-eval.yml"), "utf8");
  assert.match(rule, /id: no-eval/);
  const tests = await readdir(join(root, ".scarlint/tests"));
  assert.ok(tests.some((name) => name.startsWith("no-eval")));
  const again = cli(root, "add", "no-eval");
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /no-eval is already installed/);
  assert.equal(await readFile(join(root, ".scarlint/rules/no-eval.yml"), "utf8"), rule);
});

test("add preserves an existing variant test and cleans up after a write conflict", async (t) => {
  const root = await repository(t, { "sample.js": "export const ready = true;\n" });
  const tests = join(root, ".scarlint/tests");
  await mkdir(tests, { recursive: true });
  const conflict = join(tests, "no-eval-js-test.yml");
  await writeFile(conflict, "existing test\n");

  const result = cli(root, "add", "no-eval", "no-empty-catch");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /conflicts with no-eval/);
  assert.equal(await readFile(conflict, "utf8"), "existing test\n");
  assert.deepEqual((await readdir(tests)).filter((name) => name.startsWith("no-eval")), ["no-eval-js-test.yml"]);
  const rules = await readdir(join(root, ".scarlint/rules"));
  assert.ok(!rules.some((name) => name.startsWith("no-eval")));
  assert.ok(rules.includes("no-empty-catch.yml"));

  const { candidate } = starterRules.find((rule) => starterId(rule) === "no-skipped-tests")!;
  const examples = candidate.examples;
  t.after(() => { candidate.examples = examples; });
  candidate.examples = { ...examples, invalid: [] };
  const errors = t.mock.method(console, "error", () => {});
  assert.equal(await addRules(root, ["no-eval", "no-skipped-tests"], false, "2026-12-18"), 5);
  assert.equal(errors.mock.callCount(), 2);
  assert.match(String(errors.mock.calls[0]?.arguments[0]), /^no-skipped-tests/);
  assert.match(String(errors.mock.calls[1]?.arguments[0]), /conflicts with no-eval/);
});

test("--all in a Python repository adds only Python starter rules", async (t) => {
  const root = await repository(t, { "app.py": "print(\"ok\")\n" });
  const result = cli(root, "add", "--all");
  assert.equal(result.status, 0, result.stderr);
  const written = (await readdir(join(root, ".scarlint/rules"))).filter((name) => name.endsWith(".yml")).sort();
  const python = starterRules.filter((rule) => rule.group === "python").map(starterId);
  assert.deepEqual(written, python.map((id) => `${id}.yml`).sort());
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    ...python.map((id) => `added ${id}`),
    "Rules saved in .scarlint/rules.",
  ]);
});

test("--all detects untracked source files in a new repository", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint starter "));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  await writeFile(join(root, "app.py"), "print(\"ok\")\n");
  const result = cli(root, "add", "--all");
  assert.equal(result.status, 0, result.stderr);
  const written = (await readdir(join(root, ".scarlint/rules"))).filter((name) => name.endsWith(".yml"));
  assert.deepEqual(written.sort(), starterRules.filter((rule) => rule.group === "python").map((rule) => `${starterId(rule)}.yml`).sort());
});

test("--all ignores untracked source files excluded by Git", async (t) => {
  const root = await repository(t, { ".gitignore": "ignored.py\n" });
  await writeFile(join(root, "ignored.py"), "print(\"ok\")\n");
  const result = cli(root, "add", "--all");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No TypeScript, JavaScript or Python files were found/);
  assert.match(result.stdout, /npx scarlint add <id> to add a rule anyway/);
  await assert.rejects(readdir(join(root, ".scarlint/rules")), { code: "ENOENT" });
});

test("verify limits existing matches by default, and add --all skips rules over the limit", async (t) => {
  const root = await repository(t, { "app.py": "eval(source)\n".repeat(11) });
  const rule = starterRules.find((rule) => starterId(rule) === "no-eval-py")!;
  const verified = await verify({ root, candidate: rule.candidate, source: "starter", created: "2026-12-18" });
  assert.equal(verified.ok, false);
  assert.match(verified.failures.join("\n"), /11 existing findings.*expected at most 10/);

  const all = cli(root, "add", "--all");
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /^no-eval-py: 11 existing matches\. Run npx scarlint add no-eval-py to add it anyway\.$/m);
  const path = join(root, ".scarlint/rules/no-eval-py.yml");
  await assert.rejects(readFile(path, "utf8"), { code: "ENOENT" });
  assert.ok((await readdir(join(root, ".scarlint/rules"))).includes("no-shell-true-py.yml"));

  const added = cli(root, "add", "no-eval-py");
  assert.equal(added.status, 0, added.stderr);
  assert.deepEqual(added.stdout.trim().split(/\r?\n/), [
    "added no-eval-py, 11 existing matches",
    "Rules saved in .scarlint/rules.",
  ]);
  assert.match(await readFile(path, "utf8"), /id: no-eval-py/);
  assert.equal(cli(root, "check", "--staged").status, 0);
  assert.equal(cli(root, "check").status, 1);
});

for (const args of [["no-eval"], ["--all"]]) {
  test("starter variants protect future files: " + args.join(" "), async t => {
    const root = await repository(t, { "app.py": "print(1)\n" });
    await writeFile(join(root, "app.js"), "eval('1');\n");
    const added = cli(root, "add", ...args);
    assert.equal(added.status, 0, added.stderr);
    for (const file of ["app.js", "later.tsx"]) {
      await writeFile(join(root, file), "eval('1');\n");
      execFileSync("git", ["add", "--", file], { cwd: root });
      const result = cli(root, "check", "--staged", "--json");
      assert.equal(result.status, 1, result.stderr);
      assert.ok(JSON.parse(result.stdout).some((finding: { file: string }) => finding.file === file));
    }
  });
}

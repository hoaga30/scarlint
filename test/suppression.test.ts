import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { suppressions } from "../src/suppression.js";
import { requireId } from "../src/store.js";
import type { Finding } from "../src/types.js";

test("suppression directives distinguish blanket and scoped comments", async t => {
  const root = await mkdtemp(join(tmpdir(), "scarlint-suppression-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "a.ts"), '// ast-grep-ignore\nbad(); /* ast-grep-ignore: one, two */\n// mention ast-grep-ignore\n"ast-grep-ignore";\n');
  assert.deepEqual((await suppressions(root, ["a.ts"])).map(f => f.severity), ["error", "warning"]);
  assert.deepEqual((await suppressions(root, ["a.ts"], true)).map(f => f.severity), ["error", "error"]);
  assert.throws(() => requireId("scarlint-suppression"));
});

async function repository(t: TestContext, baseline: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "scarlint suppression check "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const cli = (...args: string[]) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args,
  ], { cwd: root, encoding: "utf8" });

  git("init");
  git("config", "--local", "user.name", "Fixture");
  git("config", "--local", "user.email", "fixture@example.invalid");
  git("config", "--local", "core.autocrlf", "false");
  for (const [file, source] of Object.entries(baseline)) await writeFile(join(root, file), source);
  git("add", "--", ...Object.keys(baseline));
  git("commit", "-m", "Baseline");
  const installed = cli("add", "no-as-any");
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /^added no-as-any(?:, 1 existing match)?$/m);
  return { root, git, cli };
}

test("staged check classifies suppression directives on added lines", async (t) => {
  const old = "// ast-grep-ignore\nconst value = 1;\n";
  const { root, git, cli } = await repository(t, { "old.ts": old });
  const cases = [
    { name: "own-line comment", source: "// ast-grep-ignore\nconst value = input as any;\n", severity: "error" },
    { name: "trailing comment", source: "const value = 1; // ast-grep-ignore\n", severity: "error" },
    { name: "directive on the second line of a block comment", source: "/*\n * ast-grep-ignore\n */\nconst value = 1;\n", severity: "error" },
    { name: "first-line comment followed by an empty line", source: "// ast-grep-ignore\n\nconst value = 1;\n", severity: "error" },
    { name: "JSX comment", file: "sample.tsx", source: "const view = <div>{/* ast-grep-ignore */}</div>;\n", severity: "error" },
    { name: "Python comment", file: "sample.py", source: "# ast-grep-ignore\nvalue = 1\n", severity: "error" },
    { name: "empty id", source: "// ast-grep-ignore:\nconst value = 1;\n", severity: "error" },
    { name: "reason only", source: "// ast-grep-ignore: -- reason\nconst value = 1;\n", severity: "error" },
    { name: "named suppression", source: "// ast-grep-ignore: no-as-any\nconst value = input as any;\n", severity: "warning" },
    { name: "named suppression with rationale", source: "// ast-grep-ignore: no-as-any -- legacy API\nconst value = 1;\n", severity: "warning" },
    { name: "mention in a comment", source: "// please ast-grep-ignore\nconst value = 1;\n" },
    { name: "word in a string", source: 'const value = "ast-grep-ignore";\n' },
    { name: "unchanged comment", file: "old.ts", source: old.replace("= 1", "= 2") },
  ];
  for (const { name, file = "sample.ts", source, severity } of cases) {
    await t.test(name, async (t) => {
      await writeFile(join(root, file), source);
      git("add", "--", file);
      t.after(() => { git("restore", "--staged", "--", file); });

      const result = cli("check", "--staged", "--json");
      assert.equal(result.status, severity === "error" ? 1 : 0, result.stderr || result.stdout);
      const findings: Finding[] = JSON.parse(result.stdout);
      assert.deepEqual(findings.map(({ file, ruleId, severity }) => ({ file, ruleId, severity })),
        severity ? [{ file, ruleId: "scarlint-suppression", severity }] : []);
    });
  }
});

test("check --since reports blanket, named, and block suppressions from HEAD", async (t) => {
  const safe = "const value = 1;\n";
  const { root, git, cli } = await repository(t, { "blanket.ts": safe, "named.ts": safe, "block.ts": safe });
  await writeFile(join(root, "blanket.ts"), "// ast-grep-ignore\n" + safe);
  await writeFile(join(root, "named.ts"), "// ast-grep-ignore: no-as-any\nconst value = input as any;\n");
  await writeFile(join(root, "block.ts"), "/*\n * ast-grep-ignore\n */\n" + safe);
  git("add", "--", "blanket.ts", "named.ts", "block.ts");
  git("commit", "-m", "Add suppression directives");
  await writeFile(join(root, "block.ts"), safe);

  const result = cli("check", "--since", "HEAD~1", "--json");
  assert.equal(result.status, 1, result.stderr || result.stdout);
  const findings: Finding[] = JSON.parse(result.stdout);
  assert.deepEqual(findings.map(({ file, ruleId, severity }) => [file, ruleId, severity]).sort(), [
    ["blanket.ts", "scarlint-suppression", "error"],
    ["block.ts", "scarlint-suppression", "error"],
    ["named.ts", "scarlint-suppression", "warning"],
  ]);
});

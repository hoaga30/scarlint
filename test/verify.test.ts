import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { collectChange } from "../src/git.js";
import type { Candidate, VerifyOptions } from "../src/types.js";
import { checkFitClaim, independentCheck, touches, verify } from "../src/verify.js";
import { saveRule, scanConfig } from "../src/store.js";
import { runRuleTests } from "../src/astgrep.js";
import { check } from "../src/check.js";

const candidate: Candidate = {
  ruleYaml: "id: no-legacy\nlanguage: TypeScript\nseverity: warning\nmessage: Avoid the legacy call.\nrule:\n  pattern: legacy($ARG)\n",
  examples: { valid: ["modern(1);", "safe(2);"], invalid: ["legacy(1);", "legacy(2);"] },
};

async function repository(t: TestContext, files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "scarlint verify "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  run("init", "-q");
  run("config", "--local", "user.name", "Scarlint Test");
  run("config", "--local", "user.email", "test@example.invalid");
  run("config", "--local", "core.autocrlf", "false");
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  run("add", "-A");
  run("commit", "-qm", "Baseline");
  return { root, candidate, source: "description", created: "2026-12-18" } satisfies VerifyOptions;
}

test("verify rejects memorized examples even when the rule passes them", async (t) => {
  const opts = await repository(t, { "one.ts": "legacy(1);", "two.ts": "legacy(2);" });
  await writeFile(join(opts.root, "one.ts"), "modern(1);");
  await writeFile(join(opts.root, "two.ts"), "modern(2);");
  const change = await collectChange(opts.root, { kind: "worktree" });
  const result = await verify({ ...opts, change });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.failures.join("\n"), /invalid example.*removed/i);
});

test("verify reports too-broad rules and keeps up to ten samples", async (t) => {
  const opts = await repository(t, { "caf\u00E9 code.ts": "legacy(1);\n".repeat(11) });
  const result = await verify(opts);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.failures.join("\n"), /11 existing/);
    assert.equal(result.failures.join("\n").match(/caf\u00E9 code\.ts:\d+/g)?.length, 10);
  }
});

test("verify accepts pure insertions only if the old finding vanishes", async (t) => {
  const opts = await repository(t, { "- caf\u00E9.ts": "legacy(1);\r\n" });
  const ruleYaml = candidate.ruleYaml.replace(
    "pattern: legacy($ARG)", "pattern: legacy($ARG)\n  not:\n    inside:\n      kind: if_statement\n      stopBy: end",
  );
  const guarded = { ...candidate, ruleYaml, examples: { ...candidate.examples, valid: ["if (ok) {\nlegacy(1);\n}", "modern(2);"] } };
  await writeFile(join(opts.root, "- caf\u00E9.ts"), "if (ok) {\r\nlegacy(1);\r\n}\r\n");
  const change = await collectChange(opts.root, { kind: "worktree" });
  assert.ok(change.files[0]?.hunks.every((hunk) => hunk.old.count === 0));
  assert.equal((await verify({ ...opts, candidate: guarded, change })).ok, true);
  const unchanged = await verify({ ...opts, change });
  assert.equal(unchanged.ok, false);
  if (!unchanged.ok) assert.match(unchanged.failures.join("\n"), /before.*after|vanish/i);
  assert.equal(touches({ line: 1, endLine: 1 }, [{ old: { start: 0, count: 0 }, new: { start: 1, count: 1 } }], "old"), true);
  assert.equal(touches({ line: 1, endLine: 1 }, [{ old: { start: 1, count: 1 }, new: { start: 0, count: 0 } }], "new"), false);
});

test("verify adds tracked JS-family variants and lists existing findings", async (t) => {
  const opts = await repository(t, { "live.tsx": "legacy(1);", "live.js": "legacy(2);" });
  const result = await verify(opts);
  assert.equal(result.ok, true, JSON.stringify(result));
  if (result.ok) {
    assert.deepEqual(result.accepted.documents.map(({ id }) => id), ["no-legacy", "no-legacy-tsx", "no-legacy-js"]);
    assert.equal(result.accepted.filesScanned, 2);
    assert.deepEqual(result.accepted.existing.map(({ file }) => file).sort(), ["live.js", "live.tsx"]);
    assert.match(result.accepted.documents[0]?.yaml ?? "", /verified: examples/);
  }
});

test("verify respects relative files globs in snapshots and keeps diverging worktree hits visible", async (t) => {
  const opts = await repository(t, { "src/a.ts": "legacy(1);", "outside.ts": "legacy(2);" });
  await writeFile(join(opts.root, "src", "a.ts"), "modern(1);");
  execFileSync("git", ["add", "--", "src/a.ts"], { cwd: opts.root });
  const change = await collectChange(opts.root, { kind: "staged" });
  await writeFile(join(opts.root, "src", "a.ts"), "legacy(3);");
  const scoped = { ...candidate, ruleYaml: candidate.ruleYaml + "files: ['src/**']\n" };
  const result = await verify({ ...opts, candidate: scoped, change, source: change.source });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (result.ok) assert.deepEqual(result.accepted.existing.map(({ file, line }) => [file, line]), [["src/a.ts", 1]]);
});

test("verify drops a variant with no parseable invalid examples with a note", async (t) => {
  const opts = await repository(t, { "live.tsx": "modern(1);", "live.js": "modern(2);" });
  const typed = {
    ruleYaml: candidate.ruleYaml.replace("pattern: legacy($ARG)", "kind: as_expression"),
    examples: { valid: ["const a = 1;", "const b = 2;"], invalid: ["const x = value as X;", "const y = other as number;"] },
  };
  const result = await verify({ ...opts, candidate: typed });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (result.ok) {
    assert.deepEqual(result.accepted.documents.map(({ id }) => id), ["no-legacy", "no-legacy-tsx"]);
    assert.deepEqual(result.accepted.notes, ["No JavaScript version: no invalid example parses in that dialect."]);
  }
});

test("verify filters JSX examples per dialect and saves runnable tests", async (t) => {
  const opts = await repository(t, { "live.ts": "legacy(1);", "live.tsx": "modern(2);", ".yarn/releases/hidden.ts": "legacy(3);" });
  const mixed = {
    ruleYaml: candidate.ruleYaml.replace("TypeScript", "Tsx").replace("warning", "error") + "files: ['**/*.ts', '**/*.tsx']\n",
    examples: { valid: candidate.examples.valid, invalid: ["const view = <div>{legacy(3)}</div>;", ...candidate.examples.invalid] },
  };
  const result = await verify({ ...opts, candidate: mixed });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;
  assert.deepEqual(result.accepted.documents.map(({ language }) => language), ["Tsx", "TypeScript"]);
  assert.deepEqual(result.accepted.documents[1]?.examples, candidate.examples);
  assert.deepEqual(result.accepted.existing.map(({ file }) => file), ["live.ts"]);
  await saveRule(opts.root, result.accepted);
  assert.equal((await runRuleTests(await scanConfig(opts.root))).ok, true);
  assert.deepEqual((await check(opts.root, [], false)).map(({ file, severity }) => [file, severity]), [["live.ts", "error"]]);
  await writeFile(join(opts.root, "live.ts"), "legacy(2);");
  execFileSync("git", ["add", "--", "live.ts"], { cwd: opts.root });
  assert.deepEqual((await check(opts.root, [], true)).map(({ file, severity }) => [file, severity]), [["live.ts", "error"]]);
  const jsxOnly = { ...mixed, examples: { valid: ["const a = <div />;", "const b = <span />;"], invalid: ["const a = <div>{legacy(1)}</div>;", "const b = <span>{legacy(2)}</span>;"] } };
  const rejected = await verify({ ...opts, candidate: jsxOnly });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.match(rejected.failures.join("\n"), /examples that parse in both TypeScript and Tsx/);
});

test("verify ignores the repository's ast-grep config and keeps repo-relative globs", async (t) => {
  const opts = await repository(t, { "src/good.ts": "legacy(1);" });
  const rule = { ...candidate, ruleYaml: candidate.ruleYaml + "files: ['src/**/*.ts']\n" };
  await writeFile(join(opts.root, "sgconfig.yml"), "invalid config");
  const result = await verify({ ...opts, candidate: rule });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (result.ok) assert.deepEqual(result.accepted.existing.map(({ file }) => file), ["src/good.ts"]);
});

test("verify reports unreadable sources without losing other findings", async (t) => {
  const opts = await repository(t, { "src/good.ts": "legacy(1);", "src/encoded.ts": "legacy(2);" });
  await writeFile(join(opts.root, "src/encoded.ts"), Buffer.from([0xff]));
  const result = await verify(opts);
  assert.equal(result.ok, true, JSON.stringify(result));
  if (result.ok) {
    assert.equal(result.accepted.filesScanned, 1);
    assert.deepEqual(result.accepted.existing.map(({ file }) => file), ["src/good.ts"]);
    assert.match(result.accepted.notes.join("\n"), /Skipped "src\/encoded\.ts"/);
  }
});

test("verify rejects traversal and cleans temporary directories even on failure", async (t) => {
  const opts = await repository(t, { "source.ts": "legacy(1);" });
  await writeFile(join(opts.root, "source.ts"), "modern(1);");
  const change = await collectChange(opts.root, { kind: "worktree" });
  const file = change.files[0]!;
  const scratch = join(opts.root, "temp");
  await mkdir(scratch);
  const key = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const previous = process.env[key];
  process.env[key] = scratch;
  try {
    const result = await verify({ ...opts, change: { ...change, files: [{ ...file, oldPath: "../escape.ts" }] } });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.failures.join("\n"), /\.\.\/escape\.ts/);
    const badExamples = { ...candidate, examples: { ...candidate.examples, valid: ["legacy(3);", "safe(4);"] } };
    const failed = await verify({ ...opts, candidate: badExamples, change });
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.match(failed.failures.join("\n"), /valid example 1.*line 1.*expected no finding/i);
    assert.deepEqual(await readdir(scratch), []);
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

test("unscoped in-place scan agrees with snapshot and skips outside symlinks", async (t) => {
  const opts = await repository(t, { "live.ts": "legacy(1);", "good.ts": "modern(1);", "sgconfig.yml": "languageGlobs: {Python: ['*.ts']}\nruleDirs: [missing]\n" });
  const outside = await mkdtemp(join(tmpdir(), "scarlint outside "));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "outside.ts"), "legacy(2);");
  try {
    await symlink(join(outside, "outside.ts"), join(opts.root, "link.ts"), "file");
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    t.diagnostic("Platform refuses symlinks");
  }
  const live = await verify(opts);
  const copy = await verify({ ...opts, candidate: { ...candidate, ruleYaml: candidate.ruleYaml + "files: ['**/*.ts']\n" } });
  assert.equal(live.ok, true, JSON.stringify(live));
  assert.equal(copy.ok, true, JSON.stringify(copy));
  if (live.ok && copy.ok) {
    assert.deepEqual(live.accepted.existing, copy.accepted.existing);
    assert.deepEqual(live.accepted.existing.map(({ file }) => file), ["live.ts"]);
    assert.equal(live.accepted.filesScanned, 2);
  }
});

test("snippet scans respect scope, language and safe fallback paths", async () => {
  const documents = [{
    id: "no-legacy", language: "TypeScript" as const, examples: candidate.examples,
    yaml: candidate.ruleYaml + "files: ['src/**']\nignores: ['src/**/exports/**']\n",
  }];
  const code = "legacy(1);";
  const obeys = [{ path: "src/auth/exports/index.ts", code }, { path: "src/example.mjs", code }];
  assert.deepEqual(await independentCheck(documents, {
    valid: obeys, invalid: [code, { path: "../../x.ts", code }, { path: "C:/x.ts", code }],
  }), []);
  assert.deepEqual(await independentCheck(documents, {
    valid: obeys, invalid: [code, { path: "other/index.ts", code }, { path: "src/example.mjs", code }],
  }), [
    'Violates but unmatched (other/index.ts): "legacy(1);"',
    'Violates but language is not covered (src/example.mjs): "legacy(1);"',
  ]);
  assert.equal(await checkFitClaim(documents, code, true, "src/auth/exports/index.ts"), "refuted");
  assert.equal(await checkFitClaim(documents, code, false, "other/index.ts"), "confirmed");
  assert.equal(await checkFitClaim(documents, code, true, "../../x.ts"), "unevaluable");
  assert.equal(await checkFitClaim(documents, code, true, "C:/x.ts"), "unevaluable");
  assert.equal(await checkFitClaim(documents, "const = ;", true, "src/example.ts"), "unevaluable");
  assert.equal(await checkFitClaim(documents, code, false, "src/example.js"), "unevaluable");
  assert.equal(await checkFitClaim(documents, code, true, "src/example.js"), "unevaluable");
  const special = [{ ...documents[0]!, yaml: candidate.ruleYaml + "files: ['src/special*.ts']\n" }];
  assert.equal(await checkFitClaim(special, code, true, "src/special:case.ts"), process.platform === "win32" ? "unevaluable" : "confirmed");
  for (const device of ["COM\u00B9", "LPT\u00B2", "COM\u00B3"]) {
    assert.equal(await checkFitClaim(documents, code, true, `other/${device}.ts`), process.platform === "win32" ? "unevaluable" : "refuted");
  }
});

test("portable rules require JS examples only when JS files are in scope", async (t) => {
  const opts = await repository(t, { "src/live.ts": "legacy(1);", "src/live.js": "legacy(2);" });
  const typed = { ...candidate, ruleYaml: candidate.ruleYaml + "files: ['src/**']\n",
    examples: { ...candidate.examples, invalid: ["legacy(value as string);", "legacy(other as number);"] } };
  const rejected = await verify({ ...opts, candidate: typed });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.match(rejected.failures.join("\n"), /without TypeScript-only syntax/);
  const accepted = await verify({ ...opts, candidate: { ...typed, ruleYaml: typed.ruleYaml + "ignores: ['**/*.js']\n" } });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  if (accepted.ok) assert.deepEqual(accepted.accepted.documents.map(({ language }) => language), ["TypeScript"]);
});

test("extension-excluded variants have no saved documents or tests", async (t) => {
  const opts = await repository(t, { "live.ts": "legacy(1);", "live.tsx": "legacy(2);", "live.js": "legacy(3);" });
  const scoped = { ...candidate, ruleYaml: candidate.ruleYaml + "files: ['**/*.ts']\n" };
  const result = await verify({ ...opts, candidate: scoped, allLanguageVariants: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;
  assert.deepEqual(result.accepted.documents.map(({ language }) => language), ["TypeScript"]);
  await saveRule(opts.root, result.accepted);
  assert.deepEqual((await readdir(join(opts.root, ".scarlint/rules"))).filter((file) => file.endsWith(".yml")), ["no-legacy.yml"]);
  assert.deepEqual((await readdir(join(opts.root, ".scarlint/tests"))).filter((file) => file.endsWith(".yml")), ["no-legacy-test.yml"]);
  assert.equal((await runRuleTests(await scanConfig(opts.root))).ok, true);
  const broad = await verify({ ...opts, candidate: { ...candidate, ruleYaml: candidate.ruleYaml + "files: ['future/**']\n" } });
  assert.equal(broad.ok, true, JSON.stringify(broad));
  if (broad.ok) assert.equal(broad.accepted.documents.length, 3);
});

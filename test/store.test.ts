import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ensureLayout, listRules, recordHits, saveRule, scanConfig } from "../src/store.js";
import type { AcceptedCandidate } from "../src/types.js";

test("saves unique document and test IDs and recovers corrupt hit state", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint store "));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "sgconfig.yml"), "# retain me\r\nruleDirs: []\r\n");
  const candidate: AcceptedCandidate = {
    id: "no-bad", message: "Avoid bad calls", severity: "error",
    documents: ["no-bad", "no-bad-js"].map((id, index) => ({
      id, language: index ? "JavaScript" : "TypeScript",
      yaml: `id: ${id}\nlanguage: ${index ? "JavaScript" : "TypeScript"}\nseverity: error\nmessage: Avoid bad calls\nrule: {pattern: bad()}\n`,
    })),
    examples: { valid: ["good()"], invalid: ["bad()"] },
    existing: [], filesScanned: 0, scanMs: 0, notes: [],
  };
  await ensureLayout(root);
  await saveRule(root, candidate);
  await Promise.all([saveRule(root, candidate), saveRule(root, candidate)]);
  assert.deepEqual((await listRules(root)).map(({ id }) => id).sort(),
    ["no-bad", "no-bad-2", "no-bad-2-js", "no-bad-3", "no-bad-3-js", "no-bad-js"]);
  assert.match(await readFile(join(root, ".scarlint/tests/no-bad-2-js-test.yml"), "utf8"), /id: no-bad-2-js/);
  assert.match(await readFile(join(root, "sgconfig.yml"), "utf8"), /# retain me/);
  await writeFile(join(root, ".scarlint/state.json"), "{");
  await recordHits(root, [{ ruleId: "no-bad", file: "a.ts", line: 1, column: 1, endLine: 1, severity: "error", message: "", text: "" }]);
  assert.equal((await listRules(root)).find(({ id }) => id === "no-bad")?.hits, 1);
});

test("staged suppressions leave the hit counts shown by list unchanged", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint suppression hits "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const cli = (...args: string[]) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args,
  ], { cwd: root, encoding: "utf8" });

  git("init");
  await ensureLayout(root);
  await writeFile(join(root, ".scarlint/rules/no-bad.yml"),
    "id: no-bad\nlanguage: TypeScript\nseverity: error\nmessage: Avoid bad calls\nrule: {pattern: bad()}\n");
  const source = join(root, "sample.ts");
  await writeFile(source, "bad();\n");
  git("add", "--", "sample.ts");
  const violation = cli("check", "--staged");
  assert.equal(violation.status, 1, violation.stderr);
  assert.match(violation.stdout, /error  no-bad/);
  const before = cli("list");
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stdout, /^no-bad  TypeScript  error +1$/m);

  await writeFile(source, "// ast-grep-ignore: no-bad\nbad();\n");
  git("add", "--", "sample.ts");
  const suppression = cli("check", "--staged");
  assert.equal(suppression.status, 0, suppression.stderr || suppression.stdout);
  assert.match(suppression.stdout, /warning  scarlint-suppression/);
  const after = cli("list");
  assert.equal(after.status, 0, after.stderr);
  assert.equal(after.stdout, before.stdout);
});

test("layout rejects a .scarlint junction outside the repo", async (t) => {
  const { symlink, readdir } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "scarlint link "));
  const outside = await mkdtemp(join(tmpdir(), "scarlint outside "));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  await symlink(outside, join(root, ".scarlint"), "junction");
  await assert.rejects(ensureLayout(root));
  assert.deepEqual(await readdir(outside), []);
});

test("scan config rejects real paths outside the repo and requires its installed rules", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint config "));
  const outside = await mkdtemp(join(tmpdir(), "scarlint external "));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  await ensureLayout(root);
  const config = join(root, "sgconfig.yml");
  await symlink(outside, join(root, "escape"), "junction");
  for (const key of ["ruleDirs", "utilDirs"]) {
    await writeFile(config, key === "ruleDirs" ? "ruleDirs: [escape]\n" :
      "ruleDirs: [.scarlint/rules]\nutilDirs: [escape]\n");
    await assert.rejects(scanConfig(root), new RegExp(`${key}.*inside the repository`));
  }
  await writeFile(config, "ruleDirs: []\n");
  await assert.rejects(scanConfig(root), /ruleDirs must list \.scarlint\/rules/);
  await writeFile(config, "ruleDirs: ['./.scarlint/rules/']\n");
  assert.equal(await scanConfig(root), config);
});

test("atomicWrite writes privately then applies the destination mode", async t => {
  if (process.platform === "win32") { t.skip("POSIX permissions"); return; }
  const { atomicWrite } = await import("../src/store.js");
  const { stat, open, chmod } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "scarlint mode "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "data");
  const handle = await open(join(root, "probe"), "wx", 0o600);
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const original = prototype.writeFile;
  let observed = false;
  t.mock.method(prototype, "writeFile", async function (this: typeof handle, ...args: Parameters<typeof handle.writeFile>) {
    assert.equal((await this.stat()).mode & 0o777, 0o600 & ~process.umask());
    observed = true;
    return original.apply(this, args);
  });
  await atomicWrite(file, "new");
  assert.equal((await stat(file)).mode & 0o777, 0o666 & ~process.umask());
  await chmod(file, 0o640);
  await atomicWrite(file, "replacement");
  assert.equal((await stat(file)).mode & 0o777, 0o640);
  assert.ok(observed);
});

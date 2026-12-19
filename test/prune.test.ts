import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

async function project(t: TestContext) {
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
  return { root, cli };
}

const rule = (id: string, language = "TypeScript") =>
  `id: ${id}\nmessage: Avoid bad calls\nlanguage: ${language}\nseverity: error\nrule: {pattern: bad()}\n`;
const managed = 'metadata: {scarlint: {created: "2020-01-01", source: description, verified: examples}}\n';

test("prune tests managed rules, leaves unmanaged rules alone and reports deleted files", async (t) => {
  const { root, cli } = await project(t);
  for (const id of ["managed", "manual"]) {
    await writeFile(join(root, `.scarlint/rules/${id}.yml`),
      rule(id) + (id === "managed" ? managed : ""));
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
  assert.match(applied.stdout, /Deleted \.scarlint\/rules\/managed\.yml/);
  assert.match(applied.stdout, /Deleted \.scarlint\/tests\/managed-test\.yml/);
  assert.match(cli("list").stdout, /manual/);
  assert.doesNotMatch(cli("list").stdout, /managed/);
  assert.match(cli("prune").stdout, /Nothing to prune\. Age limit: 90 days.*--days/);
  assert.match(cli("prune", "--days", "12").stdout, /Nothing to prune\. Age limit: 12 days.*--days/);
});

test("remove validates all IDs and removes saved variants while keeping unrelated documents", async t => {
  const { root, cli } = await project(t);
  const file = join(root, ".scarlint/rules/no-eval.yml");
  const alone = join(root, ".scarlint/rules/alone.yml");
  const variants = [["no-eval", "TypeScript"], ["no-eval-js", "JavaScript"], ["no-eval-tsx", "Tsx"]] as const;
  const python = rule("no-eval-py", "Python") + managed;
  const original = [...variants.map(([id, lang]) => rule(id, lang) + managed), python].join("---\n");
  await writeFile(file, original);
  await writeFile(alone, rule("alone"));
  for (const id of [...variants.map(([id]) => id), "no-eval-py"]) {
    await writeFile(join(root, `.scarlint/tests/${id}-test.yml`), `id: ${id}\n`);
  }
  const empty = cli("remove");
  assert.equal(empty.status, 2, empty.stderr);
  assert.match(empty.stderr, /Usage: scarlint remove <id\.\.\.>/);
  const unknown = cli("remove", "no-eval", "../unknown");
  assert.equal(unknown.status, 1, unknown.stderr);
  assert.match(unknown.stderr, /Unknown rule "\.\.\/unknown".*Saved rule IDs:.*no-eval/);
  assert.equal(await readFile(file, "utf8"), original);
  const discarded = cli("discard", "no-eval");
  assert.equal(discarded.status, 1, discarded.stderr);
  assert.match(discarded.stderr, /scarlint remove no-eval/);

  const hit = { count: 2, last: "2026-01-01" };
  const state = join(root, ".scarlint/state.json");
  await writeFile(state, JSON.stringify({ version: 1, hits: Object.fromEntries([...variants.map(([id]) => id), "alone", "no-eval-py"].map(id => [id, hit])) }));
  const result = cli("remove", "no-eval", "alone");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(await readFile(state, "utf8")), { version: 1, hits: { "no-eval-py": hit } });
  assert.match(result.stdout, /Changed \.scarlint\/rules\/no-eval\.yml/);
  assert.match(result.stdout, /Deleted \.scarlint\/rules\/alone\.yml/);
  assert.match(result.stdout, /Commit this change so that everyone gets it\./);
  for (const [id] of variants) {
    assert.ok(result.stdout.includes(`Deleted .scarlint/tests/${id}-test.yml`));
    await assert.rejects(readFile(join(root, `.scarlint/tests/${id}-test.yml`)), { code: "ENOENT" });
  }
  await assert.rejects(readFile(alone), { code: "ENOENT" });
  assert.deepEqual(parse(await readFile(file, "utf8")), parse(python));
  assert.equal(await readFile(join(root, ".scarlint/tests/no-eval-py-test.yml"), "utf8"), "id: no-eval-py\n");
});

test("remove directs users to configured rules that must be edited by hand", async t => {
  const { root, cli } = await project(t);
  await mkdir(join(root, "custom/nested"), { recursive: true });
  const file = join(root, "custom/nested/custom.yml");
  await writeFile(file, rule("custom"));
  await writeFile(join(root, "sgconfig.yml"), "ruleDirs: [.scarlint/rules, custom]\n");
  const result = cli("remove", "custom");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /custom\/nested\/custom\.yml.*edited by hand/);
  assert.equal(await readFile(file, "utf8"), rule("custom"));
});

test("remove checks test symlinks before touching any selected rule", async t => {
  const { root, cli } = await project(t);
  for (const id of ["first", "second"]) await writeFile(join(root, `.scarlint/rules/${id}.yml`), rule(id));
  const target = join(root, "untouched.yml");
  const file = join(root, ".scarlint/tests/second-test.yml");
  await writeFile(file, "id: second\n");
  await rename(file, target);
  try { await symlink(target, file); } catch { t.skip("symlinks unavailable"); return; }
  const result = cli("remove", "first", "second");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Refusing to follow a symlink/);
  assert.equal(await readFile(target, "utf8"), "id: second\n");
  for (const id of ["first", "second"]) assert.equal(await readFile(join(root, `.scarlint/rules/${id}.yml`), "utf8"), rule(id));
});

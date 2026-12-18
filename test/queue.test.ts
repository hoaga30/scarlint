import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile, chmod, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Interface } from "node:readline/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { ensureLayout } from "../src/store.js";
import { reviewQueue } from "../src/review.js";

async function project(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "scarlint queue "));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init"], { cwd: root, stdio: "pipe" });
  await ensureLayout(root);
  const dir = join(root, ".scarlint/pending");
  const ledger = join(root, ".scarlint/discarded.json");
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args], { cwd: root, encoding: "utf8" });
    if (result.error) throw result.error;
    return result;
  };
  const put = async (id: string, extra: object = {}, legacy = false) => {
    const value = {
      documents: [{ yaml: `id: ${id}\nlanguage: TypeScript\nseverity: error\nmessage: Avoid bad calls\nrule: {pattern: bad()}\n` }],
      examples: { valid: ["good()", "ok()"], invalid: ["bad();", "const result = bad();"] },
      ...(!legacy && { instruction: { file: "AGENTS.md", line: 2, sentence: id, description: "Avoid bad calls" } }),
      ...extra,
    };
    await writeFile(join(dir, id + ".json"), JSON.stringify(value));
  };
  return { root, dir, ledger, cli, put };
}

test("pending lists sorted candidates, tolerates unreadable and legacy files, quotes file text", async t => {
  const { dir, cli, put } = await project(t);
  const empty = cli("pending");
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /scarlint review/);
  await put("z-last", {}, true);
  await put("a-first", { message: "Message\nCreated: 99\x1b[2J", instruction: { file: "AGENTS.md", line: 2, sentence: "Avoid bad calls\nCreated: 99", description: "Avoid bad calls" } });
  await mkdir(join(dir, "b-unreadable.json"));
  await put("c-invalid", { instruction: { file: "AGENTS.md", line: 2, sentence: 42, description: "Bad" } });
  await put("d-invalid", { documents: [{ id: "d-invalid", language: "TypeScript", yaml: "{}" }], message: "Invalid rule", severity: "error" });
  const result = cli("pending");
  assert.match(result.stdout, /d-invalid[\s\S]*cannot be read/);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /a-first\r?\n[\s\S]*b-unreadable[\s\S]*cannot be read[\s\S]*c-invalid[\s\S]*cannot be read[\s\S]*z-last\r?\n/);
  assert.match(result.stdout, /AGENTS.md:2 Avoid bad calls/);
  assert.match(result.stdout, /Existing matches: 0/);
  assert.equal(result.stdout.split(/\r?\n/).filter(line => line === "  | Created: 99").length, 2);
  assert.doesNotMatch(result.stdout, /\x1b/);
  assert.match(result.stdout, /Run scarlint review[^\n]*\s*$/);
});

test("multi-id accept and discard validate all ids before changing files", async t => {
  const { root, dir, ledger, cli, put } = await project(t);
  await put("a-rule", {}, true);
  await put("b-rule");
  const before = await readFile(join(dir, "a-rule.json"), "utf8");
  for (const command of ["accept", "discard"]) {
    for (const id of ["missing", "../x", "con", "a/b"]) {
      assert.notEqual(cli(command, "a-rule", id).status, 0);
      assert.equal(await readFile(join(dir, "a-rule.json"), "utf8"), before);
      assert.deepEqual((await readdir(dir)).sort(), ["a-rule.json", "b-rule.json"]);
      await assert.rejects(readFile(ledger), { code: "ENOENT" });
      assert.deepEqual(await readdir(join(root, ".scarlint/rules")), [".gitkeep"]);
    }
  }
  const accepted = cli("accept", "a-rule", "b-rule");
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  assert.match(accepted.stdout, /^a-rule\r?$/m);
  assert.match(accepted.stdout, /^b-rule\r?$/m);
  assert.doesNotMatch(accepted.stdout, /^a-rule-test\r?$/m);
  assert.deepEqual(await readdir(dir), []);
  for (const id of ["a-rule", "b-rule"]) assert.match(await readFile(join(root, ".scarlint/rules", id + ".yml"), "utf8"), /verified: examples/);
  await put("c-rule");
  await put("d-rule");
  assert.equal(cli("discard", "d-rule", "c-rule").status, 0);
  assert.deepEqual(await readdir(dir), []);
});

test("discard ledger is stable, deduplicated, redacted and restartable", async t => {
  const { dir, ledger, cli, put } = await project(t);
  const instruction = { file: "AGENTS.md", line: 3, sentence: "A  sentence", description: "Avoid bad calls" };
  await put("z-rule");
  await put("a-rule", { instruction });
  assert.equal(cli("discard", "z-rule", "a-rule").status, 0);
  const first = await readFile(ledger, "utf8");
  const entries = JSON.parse(first);
  assert.deepEqual(entries.map((entry: { sentence: string }) => entry.sentence), ["A sentence", "z-rule"]);
  assert.equal(first, JSON.stringify(entries, null, 2) + "\n");
  // Recreate the pending file as if the process stopped after writing the ledger.
  await put("a-rule", { instruction });
  assert.equal(cli("discard", "a-rule").status, 0);
  assert.equal(await readFile(ledger, "utf8"), first);
  await assert.rejects(readFile(join(dir, "a-rule.json")), { code: "ENOENT" });
  await put("b-rule");
  await writeFile(ledger, "{broken");
  const broken = cli("discard", "b-rule");
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /discarded\.json/);
  assert.equal(await readFile(ledger, "utf8"), "{broken");
  await readFile(join(dir, "b-rule.json"));
  const secret = "ghp_" + "a".repeat(36);
  entries[0].description = secret;
  entries[0].extra = secret;
  entries[0].sentence = 'api_key\u00a0=\u00a0"DummyCredential12345"';
  await writeFile(ledger, JSON.stringify(entries));
  if (process.platform !== "win32") await chmod(ledger, 0o640);
  assert.equal(cli("discard", "b-rule").status, 0);
  assert.doesNotMatch(await readFile(ledger, "utf8"), new RegExp(secret + "|DummyCredential12345|extra"));
  if (process.platform !== "win32") assert.equal((await stat(ledger)).mode & 0o777, 0o640);
});

test("review accepts, discards, skips, handles changed and failing candidates, then quits", async t => {
  const { root, dir, ledger, put } = await project(t);
  for (const id of ["a-rule", "b-rule", "c-rule", "d-rule", "e-rule", "f-rule", "g-rule"]) await put(id);
  await put("e-rule", { examples: { valid: [], invalid: [] } });
  for (const stream of [process.stdin, process.stdout]) {
    const original = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(stream, "isTTY", original);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  const output: string[] = [];
  t.mock.method(console, "log", (line: string) => output.push(line));
  t.mock.method(console, "error", (line: string) => output.push(line));
  let index = 0;
  t.mock.method(Interface.prototype, "question", async () => {
    if (index === 4) await put("d-rule", { message: "Changed" });
    return ["a", "y", "d", "s", "a", "a", "q"][index++];
  });
  assert.equal(await reviewQueue(root, []), 1);
  assert.equal(index, 7);
  assert.deepEqual((await readdir(dir)).sort(), ["c-rule", "d-rule", "e-rule", "f-rule", "g-rule"].map(id => id + ".json"));
  assert.match(await readFile(join(root, ".scarlint/rules/a-rule.yml"), "utf8"), /verified: examples/);
  assert.match(await readFile(ledger, "utf8"), /"sentence": "b-rule"/);
  assert.match(output.join("\n"), /changed since review/);
  assert.match(output.join("\n"), /Accepted: 1, discarded: 1, skipped: 1, failed: 2, remaining: 5/);
});

test("review without a terminal reports alternatives inside and outside Git", async t => {
  const { cli } = await project(t);
  const outside = await mkdtemp(join(tmpdir(), "scarlint outside "));
  t.after(() => rm(outside, { recursive: true, force: true }));
  for (const result of [cli("review"), spawnSync(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "review"], { cwd: outside, encoding: "utf8" })]) {
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /terminal.*pending.*accept.*discard/);
  }
});


test("pending rejects invalid YAML and inconsistent document identity", async t => {
  const { root, cli, put } = await project(t);
  const { loadPending } = await import("../src/queue.js");
  const yaml = "id: no-bad\nlanguage: TypeScript\nseverity: error\nmessage: Avoid bad calls\nrule: {pattern: bad()}\n";
  for (const doc of [{ yaml: "{}" }, { yaml, id: "wrong" }, { yaml, language: "Python" }]) {
    await put("no-bad", { documents: [{ yaml }, doc] });
    await assert.rejects(loadPending(root, "no-bad"), /cannot be read/);
    assert.equal(cli("pending").status, 1);
  }
});

test("discard rewrites unknown fields even when the decision already exists", async t => {
  const { ledger, cli, put } = await project(t);
  await put("no-bad");
  assert.equal(cli("discard", "no-bad").status, 0);
  const original = await readFile(ledger, "utf8");
  const entries = JSON.parse(original);
  entries[0].extra = "ghp_" + "a".repeat(36);
  await writeFile(ledger, JSON.stringify(entries));
  await put("no-bad");
  assert.equal(cli("discard", "no-bad").status, 0);
  assert.equal(await readFile(ledger, "utf8"), original);
});

test("review asks again only when verified documents change", async t => {
  const { root, dir, put } = await project(t);
  const { verify } = await import("../src/verify.js");
  const { loadPending } = await import("../src/queue.js");
  for (const stream of [process.stdin, process.stdout]) {
    const original = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(stream, "isTTY", original);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  const questions: string[] = [];
  t.mock.method(Interface.prototype, "question", async (question: string) => {
    questions.push(question);
    return questions.length === 1 ? "a" : "n";
  });
  for (const id of ["unchanged", "changed"]) {
    await put(id);
    const value = await loadPending(root, id);
    const result = await verify({ root, created: "2026-01-01", source: "description",
      candidate: { ruleYaml: value.documents[0]!.yaml, examples: value.examples } });
    assert.ok(result.ok);
    await put(id, result.accepted);
    questions.length = 0;
    if (id === "changed") await writeFile(join(root, "source.js"), "good();");
    assert.equal(await reviewQueue(root, [id]), 0);
    assert.equal(questions.length, id === "changed" ? 2 : 1);
    assert.equal((await readdir(dir)).includes(id + ".json"), id === "changed");
  }
});

test("accept quotes and redacts verification failures", async t => {
  const { root, cli, put } = await project(t);
  const secret = "ghp_" + "a".repeat(36);
  await writeFile(join(root, secret + ".ts"), "bad();\n".repeat(12));
  await put("no-bad");
  const result = cli("accept", "no-bad");
  assert.equal(result.status, 5);
  assert.doesNotMatch(result.stderr, new RegExp(secret));
  assert.match(result.stderr, /  \| Rule is too broad/);
});

test("pending accepts only generated overlength document ids", async t => {
  const { root, put } = await project(t);
  const { loadPending } = await import("../src/queue.js");
  const base = "a".repeat(60);
  const yaml = (id: string, language: string) => `id: ${id}\nlanguage: ${language}\nseverity: error\nmessage: Avoid bad calls\nrule: {pattern: bad()}\n`;
  const primary = { yaml: yaml(base, "TypeScript") };
  await put(base, { documents: [primary, { yaml: yaml(base + "-js", "JavaScript") }, { yaml: yaml(base + "-tsx", "Tsx") }] });
  assert.equal((await loadPending(root, base)).documents.length, 3);
  for (const [id, language] of [[base + "-other", "JavaScript"], [base + "-js", "Tsx"], [base + "-ts", "TypeScript"], ["b".repeat(60) + "-js", "JavaScript"]] as const) {
    await put(base, { documents: [primary, { yaml: yaml(id, language) }] });
    await assert.rejects(loadPending(root, base), /cannot be read/);
  }
  await put(base, { documents: [{ yaml: yaml(base + "-js", "JavaScript") }] });
  await assert.rejects(loadPending(root, base), /cannot be read/);
});

test("discard without instruction leaves an absent ledger absent", async t => {
  const { root, dir, ledger, put } = await project(t);
  const { discard } = await import("../src/queue.js");
  await put("legacy", {}, true);
  assert.equal(await discard(root, ["legacy"]), 0);
  assert.deepEqual(await readdir(dir), []);
  await assert.rejects(readFile(ledger), { code: "ENOENT" });
});

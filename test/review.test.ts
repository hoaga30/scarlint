import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Interface } from "node:readline/promises";
import { test } from "node:test";
import { editorArgs, review, sanitizeTerminal } from "../src/review.js";

test("terminal controls cannot change the displayed review", () => {
  assert.equal(sanitizeTerminal("before\x1b[2J\x1b]0;title\x07after\r\u202E!"), "beforeafter!");
});

test("review prefixes every line of instruction, reason and match text", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint quoted "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output: string[] = [];
  t.mock.method(console, "log", (line: string) => output.push(line));
  const spoof = "Created: 99, pending: 0";
  assert.equal(await review(root, {
    id: "no-bad", message: "Avoid bad calls", severity: "error",
    documents: [{ id: "no-bad", language: "TypeScript", yaml: "id: no-bad\n" }],
    examples: { valid: ["good()", "ok()"], invalid: ["bad()", "bad(1)"] },
    existing: [{ file: "source.ts", line: 1, column: 1, endLine: 2, ruleId: "no-bad", severity: "error", message: "Reason\n" + spoof, text: "bad();\n\x1b[2J" + spoof }],
    filesScanned: 1, scanMs: 0, notes: ["AI reason\n" + spoof], fitFailed: true,
  }, { yes: true, allowExisting: true, importing: true, instruction: "Sentence\nContext\n" + spoof }), 3);
  const lines = output.join("\n").split("\n");
  assert.equal(lines.filter((line) => line === "  | " + spoof).length, 4);
  assert.ok(!output.join("\n").includes("\x1b"));
});

test("editor arguments preserve quoted Windows paths without shell interpretation", () => {
  assert.deepEqual(editorArgs('"C:\\Program Files\\Edit\\editor.exe" --wait "two words"'),
    ["C:\\Program Files\\Edit\\editor.exe", "--wait", "two words"]);
  assert.throws(() => editorArgs('editor "unterminated'));
});

test("declining to edit again after failed verification returns 5", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint edit test "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const editor = join(root, "editor.cjs");
  await writeFile(editor, 'require("node:fs").writeFileSync(process.argv[2], "invalid rule");');
  const visual = process.env.VISUAL;
  process.env.VISUAL = `"${process.execPath}" "${editor}"`;
  t.after(() => {
    if (visual === undefined) delete process.env.VISUAL;
    else process.env.VISUAL = visual;
  });
  for (const stream of [process.stdin, process.stdout]) {
    const original = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(stream, "isTTY", original);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  const errors: string[] = [];
  t.mock.method(console, "error", (message: string) => errors.push(message));
  const questions: string[] = [];
  t.mock.method(Interface.prototype, "question", async (question: string) => {
    questions.push(question);
    return questions.length === 1 ? "e" : "n";
  });
  assert.equal(await review(root, {
    id: "no-bad", message: "Avoid bad calls", severity: "error",
    documents: [{ id: "no-bad", language: "TypeScript", yaml: "id: no-bad\n" }],
    examples: { valid: ["good()", "ok()"], invalid: ["bad()", "bad(1)"] },
    existing: [], filesScanned: 0, scanMs: 0, notes: [],
  }, { yes: false, allowExisting: false }), 5);
  assert.match(questions[1] ?? "", /Edit again/);
  assert.ok(errors.length > 0);
  assert.ok(errors.every(message => message.split("\n").every(line => line.startsWith("  | "))));
});

test("accept re-verifies pending examples and installs the rule only after they pass", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { accept } = await import("../src/review.js");
  const { ensureLayout } = await import("../src/store.js");
  const root = await mkdtemp(join(tmpdir(), "scarlint review "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init");
  git("config", "--local", "user.name", "Fixture");
  git("config", "--local", "user.email", "fixture@example.invalid");
  git("config", "--local", "core.autocrlf", "false");

  await ensureLayout(root);
  const pending = join(root, ".scarlint/pending/no-bad.json");
  const documents = [{ yaml: "id: no-bad\nlanguage: TypeScript\nseverity: error\nmessage: Avoid bad calls\nrule: {pattern: bad()}\n" }];
  await writeFile(pending, JSON.stringify({ documents, examples: { valid: [], invalid: [] } }));
  assert.equal(await accept(root, "no-bad"), 5);
  await readFile(pending);
  await writeFile(pending, JSON.stringify({
    documents,
    examples: { valid: ["good()", "ok()"], invalid: ["bad();", "const result = bad();"] },
  }));
  assert.equal(await accept(root, "no-bad"), 0);
  await assert.rejects(readFile(pending), { code: "ENOENT" });
  assert.match(await readFile(join(root, ".scarlint/rules/no-bad.yml"), "utf8"), /verified: examples/);
});

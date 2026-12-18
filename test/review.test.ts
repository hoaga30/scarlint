import assert from "node:assert/strict";
import { test } from "node:test";
import { editorArgs, sanitizeTerminal } from "../src/review.js";

test("terminal controls cannot change the displayed review", () => {
  assert.equal(sanitizeTerminal("before\x1b[2J\x1b]0;title\x07after\r\u202E!"), "beforeafter!");
});

test("editor arguments preserve quoted Windows paths without shell interpretation", () => {
  assert.deepEqual(editorArgs('"C:\\Program Files\\Edit\\editor.exe" --wait "two words"'),
    ["C:\\Program Files\\Edit\\editor.exe", "--wait", "two words"]);
  assert.throws(() => editorArgs('editor "unterminated'));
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

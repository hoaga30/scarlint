import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureLayout, listRules, recordHits, saveRule } from "../src/store.js";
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

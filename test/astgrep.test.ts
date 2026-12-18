import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { languageOf, runRuleTests, scan } from "../src/astgrep.js";
import { ScarlintError } from "../src/types.js";

const rule = "id: no-legacy\nlanguage: TypeScript\nseverity: error\nmessage: Avoid the legacy call.\nrule:\n  pattern: legacy($ARG)\n";

test("scan handles CRLF, dash-prefixed Unicode paths, and empty input", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint scan "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ruleFile = join(root, "sample.yml");
  const path = "- café file.ts";
  await writeFile(ruleFile, rule);
  await writeFile(join(root, path), "// first\r\nlegacy(1);\r\n");
  assert.deepEqual(await scan(root, { ruleFile }, []), []);
  assert.deepEqual(await scan(root, { ruleFile }, [path]), [{
    ruleId: "no-legacy", severity: "error", message: "Avoid the legacy call.",
    file: path, line: 2, column: 1, endLine: 2, text: "legacy(1)",
  }]);
  await assert.rejects(scan(root, { ruleFile }, ["missing.ts"]), /missing\.ts/);
  await writeFile(ruleFile, "bad YAML");
  await assert.rejects(scan(root, { ruleFile }, [path]), /ast-grep/i);
});

test("scan batches long argument lists", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint batch "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ruleFile = join(root, "sample.yml");
  await writeFile(ruleFile, rule);
  const paths = Array.from({ length: 210 }, (_, i) => `source ${i} ${"x".repeat(160)}.ts`);
  await Promise.all(paths.map((path) => writeFile(join(root, path), "legacy(1);")));
  const matches = await scan(root, { ruleFile }, paths);
  assert.deepEqual(matches.map((match) => match.file).sort(), paths.sort());
});

test("scan reports invalid UTF-8 and files above both ast-grep size limits", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint unreadable "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ruleFile = join(root, "sample.yml");
  await writeFile(ruleFile, rule);
  await writeFile(join(root, "encoded.ts"), Buffer.from([0xff, 0xfe]));
  await writeFile(join(root, "large.ts"), "// 0123456789012345\n".repeat(200_001));
  await assert.rejects(scan(root, { ruleFile }, ["encoded.ts"]), {
    name: ScarlintError.name, message: /encoded\.ts.*UTF-8/,
  });
  await assert.rejects(scan(root, { ruleFile }, ["large.ts"]), {
    name: ScarlintError.name, message: /large\.ts.*3,000,000.*200,000/,
  });
  await writeFile(join(root, "long-line.ts"), "legacy(1);\n//" + "a".repeat(3_000_000));
  assert.equal((await scan(root, { ruleFile }, ["long-line.ts"])).length, 1);
});

test("runRuleTests reports real ast-grep pass and fail statuses", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "scarlint tests "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "sgconfig.yml");
  await writeFile(config, "ruleDirs: [rules]\ntestConfigs: [{testDir: cases}]\n");
  await mkdir(join(root, "rules"));
  await mkdir(join(root, "cases"));
  await writeFile(join(root, "rules", "sample.yml"), rule);
  const cases = join(root, "cases", "no-legacy-test.yml");
  await writeFile(cases, "id: no-legacy\nvalid: ['modern(1)']\ninvalid: ['legacy(1)']\n");
  assert.equal((await runRuleTests(config)).ok, true);
  await writeFile(cases, "id: no-legacy\nvalid: ['legacy(1)']\n");
  assert.equal((await runRuleTests(config)).ok, false);
});

test("languageOf uses the supported dialect extensions", () => {
  assert.deepEqual(["a.ts", "a.mts", "a.cts", "a.tsx", "a.js", "a.jsx", "a.mjs", "a.cjs", "a.py", "a.pyi", "a.txt"].map(languageOf), [
    "TypeScript", "TypeScript", "TypeScript", "Tsx", "JavaScript", "JavaScript", "JavaScript", "JavaScript", "Python", "Python", null,
  ]);
});

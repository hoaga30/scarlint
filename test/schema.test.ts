import assert from "node:assert/strict";
import test from "node:test";
import { checkRule } from "../src/schema.js";

const rule = "id: no-legacy\nlanguage: TypeScript\nseverity: error\nmessage: Avoid the legacy call.\nrule:\n  pattern: legacy($ARG)\n";

test("checkRule accepts a single rule and reports independent shape failures", () => {
  assert.deepEqual(checkRule(rule).failures, []);
  const invalid = checkRule("id: X\nlanguage: Rust\nseverity: hint\nmessage: short\nrule: null\nfix: x\nurl: x\n");
  for (const field of ["id", "language", "severity", "message", "rule", "fix", "url"]) {
    assert.ok(invalid.failures.some((failure) => failure.includes(field)), field);
  }
});

test("checkRule rejects extra documents, duplicates, anchors, aliases and tags", () => {
  assert.match(checkRule(rule + "---\n" + rule).failures.join("\n"), /one.*document/i);
  assert.match(checkRule(rule + "id: other\n").failures.join("\n"), /unique|duplicate/i);
  assert.match(checkRule(rule.replace("rule:", "rule: &base") + "utils: { reuse: *base }\n").failures.join("\n"), /anchor.*alias/i);
  assert.match(checkRule(rule.replace("pattern: ", "pattern: !custom ")).failures.join("\n"), /tag/i);
});

test("unknown YAML keys are redacted before diagnostic serialization", () => {
  const secret = "samplePass12345";
  const result = checkRule(rule + "'password = \"" + secret + "\"': true\n");
  assert.match(result.failures.join("\n"), /Unexpected top-level rule key.*REDACTED/);
  assert.ok(!result.failures.join("\n").includes(secret));
});

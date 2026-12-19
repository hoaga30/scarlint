import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { git } from "../src/git.js";
import { learn, userReason } from "../src/learn.js";
import { ScarlintError, type Agent, type AgentReply, type LearnOptions } from "../src/types.js";

const candidate = {
  decision: "rule",
  reason: "The unsafe call is visible in the syntax.",
  candidate: {
    ruleYaml: "id: no-bad\nlanguage: TypeScript\nseverity: error\nmessage: Avoid calling bad\nrule: {pattern: bad()}\n",
    examples: { valid: ["good();", "bad(1);"], invalid: ["bad();", "const result = bad();"] },
  },
} satisfies AgentReply;

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "scarlint learn "));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, ["init"]);
  for (const [key, value] of Object.entries({
    "user.name": "Fixture", "user.email": "fixture@example.invalid", "core.autocrlf": "false",
  })) await git(root, ["config", "--local", key, value]);
  const logs: string[] = [];
  const opts: LearnOptions = {
    root, source: null, description: "Avoid bad()", agent: "custom", timeoutMs: 1000,
    created: "2026-01-01", log: (line) => logs.push(line),
  };
  return { root, opts, logs };
}

function fake(ask: (prompt: string) => string): Agent {
  return { name: "custom", ask: async (prompt) => ask(prompt) };
}

test("learn retains a verified rule after an AI retry fails", async (t) => {
  const { opts } = await fixture(t);
  let attempts = 0;
  const result = await learn({ ...opts, assess: async () => ["Fit objection"] }, {
    agent: fake(() => {
      if (++attempts === 1) return JSON.stringify(candidate);
      throw new Error("Agent timed out");
    }),
  });
  assert.equal(result.kind, "accepted");
  assert.equal(result.accepted.fitFailed, true);
  assert.match(result.accepted.notes.join("\n"), /AI retry failed:.*Agent timed out/);
  assert.equal(attempts, 2);
});

test("learn verifies a commit and redacts the diff, commit message and description before sending", async (t) => {
  const { root, opts, logs } = await fixture(t);
  const path = "-caf\u00e9 file.ts";
  const secret = (suffix: string) => "ghp_" + "a".repeat(35) + suffix;
  await writeFile(join(root, path), "bad();\r\n");
  await git(root, ["add", "--", path]);
  await git(root, ["commit", "-m", "before"]);
  await writeFile(join(root, path), `good(); // ${secret("b")}\r\n`);
  await git(root, ["add", "--", path]);
  await git(root, ["commit", "-m", `correct the call ${secret("c")}`]);
  const result = await learn({ ...opts, source: { kind: "auto" }, description: `extra context ${secret("d")}` }, {
    agent: fake((prompt) => {
      for (const suffix of ["b", "c", "d"]) assert.ok(!prompt.includes(secret(suffix)));
      assert.match(prompt, /\+good\(\); \/\/ REDACTED\r\n/);
      assert.match(prompt, /correct the call REDACTED/);
      assert.match(prompt, /extra context REDACTED/);
      return JSON.stringify(candidate);
    }),
  });
  assert.equal(result.kind, "accepted", JSON.stringify(result));
  assert.equal(result.change?.files[0]?.path, path);
  assert.equal(result.accepted.filesScanned, 1);
  assert.match(result.accepted.documents[0]!.yaml, /verified: diff/);
  assert.match(logs.join("\n"), /commit [a-f0-9]+/);
  assert.deepEqual((await readdir(root)).sort(), [path, ".git"].sort());
});

test("learn retries one parse error and one real ast-grep failure, then verifies on an unborn repo", async (t) => {
  const { opts, logs } = await fixture(t);
  const badExamples = {
    ...candidate,
    candidate: { ...candidate.candidate, examples: { ...candidate.candidate.examples, invalid: ["good(2);", "bad();"] } },
  };
  const badReply = JSON.stringify(badExamples);
  let attempts = 0;
  const result = await learn(opts, { agent: fake((prompt) => {
    attempts++;
    if (attempts === 1) return "unparseable agent reply";
    if (attempts === 2) {
      assert.match(prompt, /unparseable agent reply/);
      assert.match(prompt, /JSON object/);
      return badReply;
    }
    assert.ok(prompt.includes(badReply));
    assert.match(prompt, /invalid example 1, starting at line 1: expected a no-bad finding, but found none\./);
    return JSON.stringify(candidate);
  }) });
  assert.equal(result.kind, "accepted", JSON.stringify(result));
  assert.equal(result.change, undefined);
  assert.match(result.accepted.documents[0]!.yaml, /source: description/);
  assert.equal(attempts, 3);
  assert.ok(logs.includes("Attempt 1 rejected: the AI reply was not one valid JSON object"));
});

test("ast-grep rejection surfaces the deepest cause", () => {
  assert.equal(userReason("ast-grep test failed (exit 8)\nError: Cannot parse /tmp/scarlint-test/rule.yml\n  \u2570\u25bb Multiple AST nodes are detected in the pattern."), "Multiple AST nodes are detected in the pattern.");
});

test("learn stops after three attempts and returns the last failures", async (t) => {
  const { opts } = await fixture(t);
  let attempts = 0;
  const result = await learn(opts, { agent: fake(() => ++attempts < 3 ? "" : '{"decision":"rule"}') });
  assert.equal(attempts, 3);
  assert.equal(result.kind, "failed");
  assert.match(result.failures.join("\n"), /reason/);
});

test("learn redacts rejected examples before serializing retry feedback", async (t) => {
  const { opts } = await fixture(t);
  const secret = "some-long-password-123";
  const rejected = structuredClone(candidate);
  rejected.candidate.examples.valid[0] = `password = "${secret}";`;
  let attempts = 0;
  const result = await learn(opts, { agent: fake((prompt) => {
    if (++attempts === 1) return JSON.stringify(rejected);
    assert.ok(!prompt.includes(secret));
    assert.match(prompt, /REDACTED/);
    return JSON.stringify(candidate);
  }) });
  assert.equal(result.kind, "accepted");
  assert.equal(attempts, 2);
});

test("learn returns triage and propagates agent failures without retrying", async (t) => {
  const { root, opts } = await fixture(t);
  const fallback = { kind: "unit_test", suggestion: "Test concurrent writes." };
  let attempts = 0;
  const triage = await learn(opts, { agent: fake(() => {
    attempts++;
    return JSON.stringify({ decision: "not_expressible", reason: "It is a race", fallback });
  }) });
  assert.deepEqual(triage, { kind: "not_expressible", reason: "It is a race", fallback });
  const failure = new ScarlintError("Agent timed out.");
  await assert.rejects(learn(opts, { agent: fake(() => { attempts++; throw failure; }) }), (error) => error === failure);
  assert.equal(attempts, 2);
  assert.deepEqual(await readdir(root), [".git"]);
});

test("learn refuses empty input and reports a diff error before asking an agent in an unborn repo", async (t) => {
  const { opts } = await fixture(t);
  const deps = { agent: fake(() => assert.fail("agent should not be asked")) };
  await assert.rejects(learn({ ...opts, description: " " }, deps), /description/);
  await assert.rejects(learn({ ...opts, source: { kind: "auto" } }, deps), /HEAD/);
});

test("learn from a diff refuses a rule pinned to single files, unless the user described the mistake", async (t) => {
  const { root, opts } = await fixture(t);
  await writeFile(join(root, "a.ts"), "bad();\n");
  await git(root, ["add", "a.ts"]);
  await git(root, ["commit", "-m", "before"]);
  await writeFile(join(root, "a.ts"), "good();\n");
  const reply = (files: string) => JSON.stringify({
    ...candidate, candidate: { ...candidate.candidate, ruleYaml: `${candidate.candidate.ruleYaml}files: ["${files}"]\n` },
  });
  const prompts: string[] = [];
  const source = { kind: "worktree" } as const;
  const result = await learn({ ...opts, source, description: "" }, { agent: fake((prompt) => {
    prompts.push(prompt);
    return prompts.length === 1 ? reply("a.ts") : reply("**/*.ts");
  }) });
  assert.equal(result.kind, "accepted", JSON.stringify(result));
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /files names only single files/);
  const described = await learn({ ...opts, source }, { agent: fake(() => reply("a.ts")) });
  assert.equal(described.kind, "accepted", JSON.stringify(described));
});

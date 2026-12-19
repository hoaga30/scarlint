import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("CLI exposes version and an example per command and rejects conflicting flags", () => {
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args,
    ], { encoding: "utf8" });
    if (result.error) throw result.error;
    return result;
  };
  assert.match(cli("--version").stdout, /^\d+\.\d+\.\d+/);
  for (const name of ["learn", "import", "add", "init", "check", "test", "list", "accept", "remove", "prune", "hook"]) {
    const help = cli(name, "--help");
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, new RegExp(`Example.*scarlint ${name}`));
  }
  assert.match(cli("accept", "--help").stdout, /Accept a proposal from the waiting list/);
  assert.match(cli("learn", "--help").stdout, /Example: scarlint learn\r?\n.*uncommitted fix.*last commit/);
  assert.match(cli("learn", "--help").stdout, /--agent, --timeout and --yes do not change which diff learn uses/);
  assert.match(cli("import", "--help").stdout, /--again  Reconsider previously handled sentences/);
  assert.match(cli("doctor", "--help").stdout, /last line reports problems or commit protection/);
  assert.match(cli("check", "--help").stdout, /after the merge base.*up to HEAD.*Uncommitted changes are not included/);
  assert.match(cli("prune", "--help").stdout, /default age limit is 90 days/);
  assert.equal(cli("learn", "hint", "--no-diff", "--staged").status, 2);
  assert.equal(cli("learn", "--no-diff").status, 2);
  assert.equal(cli("prune", "--days", "2.5").status, 2);
  assert.equal(cli("unknown").status, 2);
});


test("description-only learn verifies a local agent reply and queues it for review", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "scarlint learn "));
  const agentDir = await mkdtemp(join(tmpdir(), "scarlint agent "));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init");
  git("config", "--local", "user.name", "Fixture");
  git("config", "--local", "user.email", "fixture@example.invalid");
  git("config", "--local", "core.autocrlf", "false");
  const agent = join(agentDir, "mock agent.cjs");
  const reply = {
    decision: "rule", reason: "The call is identifiable in a single file.",
    candidate: {
      ruleYaml: "id: no-bad\nlanguage: TypeScript\nseverity: error\nmessage: Avoid bad calls\nrule: {pattern: bad()}\n",
      examples: { valid: ["good()", "ok()"], invalid: ["bad();", "const result = bad();"] },
    },
  };
  await writeFile(agent,
    `let prompt = ""; process.stdin.setEncoding("utf8").on("data", (text) => { prompt += text; });` +
    `process.stdin.on("end", () => { if (!prompt.includes("Avoid bad calls")) process.exit(1); ` +
    `console.log(${JSON.stringify(JSON.stringify(reply))}); });\n`);
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)),
    "learn", "Avoid bad calls", "--no-diff", "--agent", "custom", "--timeout", "10",
  ], { cwd: root, encoding: "utf8", env: { ...process.env, SCARLINT_AGENT_CMD: JSON.stringify([process.execPath, agent]) } });
  if (result.error) throw result.error;
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stdout, /scarlint accept no-bad/);
  const pending = JSON.parse(await readFile(join(root, ".scarlint/pending/no-bad.json"), "utf8"));
  assert.match(pending.documents[0].yaml, /source: description/);
});

test("check JSON escapes C1 controls without changing decoded text", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ensureLayout } = await import("../src/store.js");
  const root = await mkdtemp(join(tmpdir(), "scarlint controls "));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  await ensureLayout(root);
  await writeFile(join(root, ".scarlint/rules/no-bad.yml"),
    "id: no-bad\nlanguage: TypeScript\nseverity: error\nmessage: Avoid bad calls\nrule: {pattern: 'bad($ARG)'}\n");
  const text = 'bad("\x7f\x85\x9b\x9f")';
  await writeFile(join(root, "source.ts"), text + ";");
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), "check", "--json", "source.ts",
  ], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stdout, /[\x7f-\x9f]/);
  assert.match(result.stdout, /\\u007f\\u0085\\u009b\\u009f/);
  assert.equal(JSON.parse(result.stdout)[0].text, text);
});

test("test passes right after init, but not when rules have no tests", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "scarlint empty "));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init"], { cwd: root, stdio: "pipe" });
  const run = (...args: string[]) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args,
  ], { cwd: root, encoding: "utf8" });
  assert.equal(run("init", "--no-pre-commit").status, 0);
  const empty = run("test");
  assert.equal(empty.status, 0, empty.stdout + empty.stderr);
  assert.match(empty.stdout, /No rules to test yet/);
  await writeFile(join(root, ".scarlint/rules/no-bad.yml"),
    "id: no-bad\nlanguage: TypeScript\nseverity: error\nmessage: Avoid bad calls\nrule: {pattern: bad()}\n");
  assert.equal(run("test").status, 1);
});

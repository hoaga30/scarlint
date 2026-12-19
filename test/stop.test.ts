import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { addWorktreeRulePaths } from "../src/guard-state.js";
import { hook } from "../src/hook.js";
import { reportStopFindings } from "../src/store.js";

const entry = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const ruleFile = ".scarlint/rules/no-bad.yml";
const stateFile = ".scarlint/state.json";
const rule = "id: no-bad\nlanguage: TypeScript\nseverity: error\nmessage: Avoid bad calls\nrule: {pattern: bad($$$ARGS)}\n";

async function fixture(t: TestContext, initialize = true) {
  const root = await mkdtemp(join(tmpdir(), "scarlint stop "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = (args: string[], payload?: object) => spawnSync(process.execPath, [entry, ...args], {
    cwd: root, encoding: "utf8", input: payload === undefined ? "" : JSON.stringify(payload),
  });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const write = (path: string, text: string) => writeFile(join(root, path), text);
  const read = (path: string) => readFile(join(root, path), "utf8");
  function runHook(code: number, agent: string, payload: object) {
    const result = cli(["hook", agent], payload);
    assert.equal(result.stdout, "");
    assert.equal(result.status, code, result.stderr || result.error?.message);
    if (code === 0) assert.equal(result.stderr, "");
    if (code === 1) assert.equal(result.stderr.trim().split(/\r?\n/).length, 1);
    return result.stderr;
  }
  const stop = (code: number, agent = "claude", active = false) => runHook(code, agent, {
    hook_event_name: "Stop", cwd: root, session_id: agent, stop_hook_active: active,
  });
  const commit = () => {
    git("add", "--all");
    git("-c", "core.hooksPath=.git/disabled-hooks", "commit", "-m", "baseline");
  };
  if (initialize) {
    git("init");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "core.autocrlf", "false");
    const init = cli(["init", "--no-pre-commit"]);
    assert.equal(init.status, 0, init.stderr);
    await write(ruleFile, rule);
  }
  return { root, cli, git, commit, write, read, runHook, stop };
}

test("Stop checks shell edits, staged lines, untracked files and suppressions", async t => {
  const { root, git, commit, write, runHook, stop, read } = await fixture(t);
  await write(".gitignore", "ignored.ts\n");
  await write("own.ts", "bad('existing');\ngood();\n");
  await write("staged.ts", "good();\n");
  commit();
  await write("own.ts", "bad('existing');\nbad('shell');\n");
  await write("staged.ts", "bad('staged');\n");
  git("add", "staged.ts");
  await write("new.ts", "bad('untracked');\n// ast-grep-ignore: no-bad\nbad('suppressed');\n");
  await write("ignored.ts", "bad('ignored');\n");
  stop(0, "codex", true);
  await assert.rejects(read(stateFile), { code: "ENOENT" });
  const report = stop(2, "codex");
  assert.match(report, /own\.ts:2:1  error  no-bad/);
  assert.doesNotMatch(report, /own\.ts:1:|ignored\.ts|new\.ts:3:/);
  assert.match(report, /staged\.ts:1:1  error  no-bad/);
  assert.match(report, /new\.ts:1:1  error  no-bad/);
  assert.match(report, /new\.ts:2:1  error  scarlint-suppression/);
  assert.match(report, /Fix these lines before you finish, or tell the user why they should stay\./);
  assert.equal(JSON.parse(await read(stateFile)).hits, undefined);
  runHook(2, "claude", { hook_event_name: "PostToolUse", cwd: root, tool_input: { file_path: "own.ts" } });
  runHook(2, "claude", { tool_input: { file_path: "own.ts" } });
  assert.equal(JSON.parse(await read(stateFile)).hits["no-bad"].count, 2);
  assert.match(stop(2), /own\.ts:2:1  error  no-bad/);
  stop(0, "codex");
  stop(0);
  await write("own.ts", "bad('existing');\n\nbad('shell');\nbad('new');\n");
  const next = stop(2);
  assert.match(next, /own\.ts:4:1  error  no-bad/);
  assert.doesNotMatch(next, /own\.ts:3:|staged\.ts|new\.ts/);
  await write("own.ts", "bad('existing');\n\nbad('shell');\n");
  stop(0);
  await write("own.ts", "bad('existing');\n\nbad('shell');\nbad('new');\n");
  assert.match(stop(2), /own\.ts:4:1  error  no-bad/);
  assert.equal(JSON.parse(await read(stateFile)).hits["no-bad"].count, 2);
});

test("Stop compares rules against HEAD and scans added lines with the old rules", async t => {
  const { root, git, commit, write, stop } = await fixture(t);
  const other = ".scarlint/rules/no-other.yml";
  const otherRule = rule.replaceAll("no-bad", "no-other").replace("bad($$$ARGS)", () => "other($$$ARGS)");
  await write(other, otherRule);
  await write("code.ts", "bad('old');\ngood();\n");
  await mkdir(join(root, "utils"));
  await mkdir(join(root, "more-rules"));
  await write("more-rules/.gitkeep", "");
  await write("utils/helper.yml", "id: helper\nlanguage: TypeScript\nrule: {pattern: good()}\n");
  await write("sgconfig.yml", "ruleDirs: [.scarlint/rules, more-rules]\nutilDirs: [utils]\n");
  commit();
  git("rm", ruleFile);
  await write(other, otherRule.replace("severity: error", "severity: warning"));
  await write(".scarlint/rules/new.yml", rule.replace("no-bad", "new-rule").replace("bad($$$ARGS)", "never()"));
  await write("utils/helper.yml", "id: helper\nlanguage: TypeScript\nrule: {pattern: another()}\n");
  await write("sgconfig.yml", "ruleDirs: [.scarlint/rules]\nutilDirs: [utils]\n");
  await write("code.ts", "bad('old');\nbad('new');\nother();\n");
  const report = stop(2);
  assert.match(report, /no-bad: removed\./);
  assert.match(report, /no-other: severity error -> warning\./);
  assert.match(report, /utility rules changed/);
  assert.match(report, /scan settings changed/);
  assert.match(report, /code\.ts:2:1  error  no-bad\n.*rule as it was before/);
  assert.match(report, /code\.ts:3:1  warning  no-other/);
  assert.doesNotMatch(report, /not staged|new-rule|code\.ts:1:/);
  assert.match(report, /scarlint rules were removed or changed\. If the user did not ask for this, restore them; otherwise tell the user what changed\./);
  stop(0);
  await write(other, otherRule + "files: ['src/**']\n");
  assert.match(stop(2), /no-other: scope changed\./);
  await write(other, otherRule.replace("other($$$ARGS)", "different()"));
  assert.match(stop(2), /no-other: rule changed\./);
  git("add", other);
  await write(other, otherRule);
  stop(0);
});

test("Stop handles an unborn repo, damaged state, capped output and findings that return after a clean check", async t => {
  const { git, commit, write, stop, read } = await fixture(t);
  await write(stateFile, "{bad json");
  git("check-ignore", stateFile);
  await write("fresh.ts", Array.from({ length: 22 }, (_, n) => `bad(${n});\n`).join(""));
  git("add", "fresh.ts");
  const report = stop(2);
  assert.equal(report.match(/error  no-bad/g)?.length, 20);
  assert.match(report, /\.\.\. and 2 more\. Run npx scarlint check --staged after git add\./);
  assert.equal(JSON.parse(await read(stateFile)).stopFindings.claude.length, 20);
  const remaining = stop(2);
  assert.equal(remaining.match(/error  no-bad/g)?.length, 2);
  assert.equal(new Set((report + remaining).match(/fresh\.ts:\d+:1/g)).size, 22);
  assert.equal(JSON.parse(await read(stateFile)).stopFindings.claude.length, 22);
  stop(0);
  commit();
  stop(0);
  assert.deepEqual(JSON.parse(await read(stateFile)).stopFindings.claude, []);
  git("rm", "fresh.ts");
  await write("fresh.ts", "bad(0);\nbad('new');\n");
  const recreated = stop(2);
  assert.match(recreated, /fresh\.ts:2:1  error  no-bad/);
  assert.doesNotMatch(recreated, /fresh\.ts:1:/);
});

test("Stop exits silently when active or clean and uses exit 1 for failures", async t => {
  const outside = await fixture(t, false);
  outside.stop(0, "claude", true);
  assert.match(outside.stop(1), /git/i);
  outside.git("init");
  assert.match(outside.stop(1), /Missing sgconfig/);
  const staged = outside.cli(["check", "--staged"]);
  assert.equal(staged.status, 1);
  assert.match(staged.stderr, /Missing sgconfig/);
  const { git, commit, write, stop } = await fixture(t);
  await write(ruleFile, rule.replace("TypeScript", "NonexistentLanguage"));
  commit();
  stop(0);
  git("config", "status.showUntrackedFiles", "no");
  await write("new.ts", "bad();\n");
  assert.match(stop(1), /ast-grep/i);
});

test("CLI init upgrades PostToolUse-only settings and doctor checks Stop", async t => {
  const { root, cli, write, read } = await fixture(t);
  const agents = [
    { name: "claude", path: ".claude/settings.json", matcher: "Edit|Write|MultiEdit" },
    { name: "codex", path: ".codex/hooks.json", matcher: "apply_patch" },
  ];
  const other = [{ hooks: [{ type: "command", command: "echo other" }] }];
  for (const { name, path, matcher } of agents) {
    await mkdir(join(root, `.${name}`));
    await write(path, JSON.stringify({ hooks: {
      PostToolUse: [{ matcher, hooks: [{ type: "command", command: `npx --no-install scarlint hook ${name}` }] }],
      SessionStart: other,
    } }));
  }
  const doctor = cli(["doctor"]);
  assert.equal(doctor.status, 1, doctor.stderr);
  for (const { name, path } of agents) {
    assert.ok(doctor.stdout.includes(`missing scarlint Stop hook in ${path} - npx scarlint init --agent ${name}`));
  }
  const args = ["init", "--agent", "claude,codex", "--no-pre-commit"];
  const upgrade = cli(args);
  assert.equal(upgrade.status, 0, upgrade.stderr);
  assert.match(upgrade.stdout, /\/hooks.*trust.*again/);
  const first = await Promise.all(agents.map(({ path }) => read(path)));
  for (const [index, { name, matcher }] of agents.entries()) {
    const command = { type: "command", command: `npx --no-install scarlint hook ${name}` };
    assert.deepEqual(JSON.parse(first[index]!).hooks, {
      PostToolUse: [{ matcher, hooks: [command] }], SessionStart: other, Stop: [{ hooks: [command] }],
    });
  }
  assert.equal(cli(args).status, 0);
  assert.deepEqual(await Promise.all(agents.map(({ path }) => read(path))), first);
  assert.doesNotMatch(cli(["doctor"]).stdout, /missing scarlint Stop hook/);
  for (const { path } of agents) {
    const settings = JSON.parse(await read(path));
    settings.hooks.Stop[0].matcher = "*";
    await write(path, JSON.stringify(settings));
  }
  const withMatchers = await Promise.all(agents.map(({ path }) => read(path)));
  assert.doesNotMatch(cli(["doctor"]).stdout, /missing scarlint Stop hook/);
  assert.equal(cli(args).status, 0);
  assert.deepEqual(await Promise.all(agents.map(({ path }) => read(path))), withMatchers);
});

for (const removed of ["sgconfig.yml", "rules", "rules/no-bad.yml"]) {
  test(`Stop and staged check use HEAD rules after removing ${removed}`, async t => {
    const { root, cli, git, commit, write, stop } = await fixture(t);
    await mkdir(join(root, "rules"));
    await write("rules/no-bad.yml", rule);
    await write("sgconfig.yml", "ruleDirs: [.scarlint/rules, rules]\n");
    await rm(join(root, ruleFile));
    await write("code.ts", "bad('old');\ngood();\n");
    commit();
    if (removed === "rules/no-bad.yml") git("rm", removed);
    else await rm(join(root, removed), { recursive: removed === "rules" });
    await write("code.ts", "bad('old');\nbad('new');\n");
    const report = stop(2);
    assert.match(report, /no-bad: removed\./);
    assert.match(report, /code\.ts:2:1  error  no-bad\n.*rule as it was before/);
    assert.doesNotMatch(report, /code\.ts:1:/);
    git("add", "-A");
    const staged = cli(["check", "--staged", "--json"]);
    assert.equal(staged.status, 0, staged.stderr);
    const findings = JSON.parse(staged.stdout);
    assert.ok(findings.some((f: { message: string }) => f.message === "no-bad: removed."));
    assert.deepEqual(findings.filter((f: { ruleId: string }) => f.ruleId === "no-bad")
      .map((f: { line: number; message: string }) => [f.line, f.message]), [[2, "Avoid bad calls (rule as it was before this change)"]]);
  });
}

test("Stop reports removal of a config with no rules", async t => {
  const { root, commit, write, stop } = await fixture(t);
  await rm(join(root, ruleFile));
  await write("sgconfig.yml", "ruleDirs: [.scarlint/rules]\n");
  commit();
  await rm(join(root, "sgconfig.yml"));
  assert.match(stop(2), /scan settings changed/);
});

test("Stop sees a staged rename into TypeScript as entirely added", async t => {
  const { git, commit, write, stop } = await fixture(t);
  await write("example.txt", "bad();\nbad(1);\n");
  commit();
  git("mv", "example.txt", "example.ts");
  assert.equal(stop(2).match(/example\.ts:[12]:1  error  no-bad/g)?.length, 2);
});

test("Stop counts identical lines and same-line matches and ignores whitespace in identity", async t => {
  const { write, stop } = await fixture(t);
  await write("code.ts", "bad();\nbad();\nbad(1); bad(1);\n");
  const report = stop(2);
  assert.equal(report.match(/error  no-bad/g)?.length, 4);
  assert.match(report, /code\.ts:3:1 /);
  assert.match(report, /code\.ts:3:9 /);
  await write("code.ts", "  bad();  \n\tbad();\n bad(1);    bad(1);\n");
  stop(0);
});

test("Stop tracks the same rule-change message separately in different files", async t => {
  const { commit, write, stop } = await fixture(t);
  const second = ".scarlint/rules/no-other.yml";
  const invalidYaml = "rule: [\n";
  const warning = "1:1  warning  scarlint-rule-change\nCannot read or validate rule configuration (including invalid UTF-8).";
  await write(second, rule.replace("id: no-bad", "id: no-other"));
  commit();
  await write(ruleFile, invalidYaml);
  assert.ok(stop(2).includes(`${ruleFile}:${warning}`));
  await write(second, invalidYaml);
  const report = stop(2);
  assert.ok(report.includes(`${second}:${warning}`));
  assert.ok(!report.includes(`${ruleFile}:`));
});

test("case-insensitive rule path aliases are read only once", () => {
  const entries = new Map([["rules/Rule.yml", "100644 blob"], ["utils/Util.yml", "100644 blob"]]);
  addWorktreeRulePaths(entries, ["rules/rule.yml", "utils/util.yml"], path => path.toLowerCase());
  assert.deepEqual([...entries.keys()], ["rules/Rule.yml", "utils/Util.yml"]);
});

test("Stop ignores case-only rule and utility renames", async t => {
  const { root, git, commit, write, stop } = await fixture(t);
  git("config", "core.ignorecase", "true");
  await mkdir(join(root, "utils"));
  await write("utils/helper.yml", "id: helper\nrule: {pattern: good()}\n");
  await write("sgconfig.yml", "ruleDirs: [.scarlint/rules]\nutilDirs: [utils]\n");
  commit();
  for (const [from, to] of [[ruleFile, ".scarlint/rules/No-Bad.yml"], ["utils/helper.yml", "utils/Helper.yml"]] as const) {
    git("mv", from, `${from}.tmp`);
    git("mv", `${from}.tmp`, to);
  }
  stop(0);
});

test("Stop waits for output and merges state written while reporting", async t => {
  const { root: temporaryRoot, write, read } = await fixture(t);
  const root = await realpath(temporaryRoot);
  await write("code.ts", "bad();\nbad(1);\n");
  let reported = 0;
  const code = await hook(root, root, "claude", JSON.stringify({ hook_event_name: "Stop" }), async message => {
    if (!message.includes("error  no-bad")) return;
    if (++reported === 2) throw new Error("Output failed");
    await assert.rejects(read(stateFile), { code: "ENOENT" });
    await reportStopFindings(root, "codex", ["other"], async (pending, written) => { written.push(...pending); });
    await hook(root, root, "claude", JSON.stringify({ tool_input: { file_path: "code.ts" } }), () => {});
  });
  assert.equal(code, 1);
  const state = JSON.parse(await read(stateFile));
  assert.equal(state.hits["no-bad"].count, 2);
  assert.deepEqual(state.stopFindings.codex, ["other"]);
  assert.equal(state.stopFindings.claude.length, 1);
});

test("Stop and hit recording neither follow nor replace non-regular state entries", async t => {
  const { root, write, read, stop, runHook } = await fixture(t);
  await write("code.ts", "bad();\n");
  const path = join(root, stateFile);
  const edit = () => runHook(2, "claude", { tool_input: { file_path: "code.ts" } });
  await mkdir(path);
  await write(`${stateFile}/marker`, "keep");
  stop(2);
  edit();
  assert.equal(await read(`${stateFile}/marker`), "keep");
  await rm(join(path, "marker"));
  await rm(path, { recursive: true });
  await mkdir(join(root, "target"));
  await write("target/marker", "keep");
  await symlink(join(root, "target"), path, "junction");
  stop(2);
  edit();
  assert.equal(await read(`${stateFile}/marker`), "keep");
});

test("hook failures redact secrets", async t => {
  const { write, stop } = await fixture(t);
  const secret = "sk-" + "a".repeat(24);
  await write("sgconfig.yml", `ruleDirs: [${secret}]\n`);
  const report = stop(1);
  assert.match(report, /Cannot resolve.*REDACTED/);
  assert.ok(!report.includes(secret));
});

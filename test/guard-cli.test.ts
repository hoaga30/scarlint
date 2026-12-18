import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Finding } from "../src/types.js";

const entry = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const ruleFile = "rules/no-bad.yml";
const config = "ruleDirs: [rules]\n";
const guardId = "scarlint-rule-change";
const oldFinding = "(rule as it was before this change)";
const ruleAdvice = "Rules were removed or changed. Restore them, or ask a person to approve the change.";

function rule(matcher = "pattern: bad()", id = "no-bad", message = "Avoid bad calls") {
  return `id: ${id}\nlanguage: TypeScript\nseverity: error\nmessage: ${message}\nrule: {${matcher}}\n`;
}

async function tempDir(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "scarlint guard cli "));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function initGit(root: string) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "--local", "user.name", "Fixture");
  git("config", "--local", "user.email", "fixture@example.invalid");
  git("config", "--local", "core.autocrlf", "false");
  git("config", "--local", "core.hooksPath", ".git/hooks");
  git("config", "--local", "commit.gpgsign", "false");
  return git;
}

function cli(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, ...args], { cwd: root, encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

async function repository(t: TestContext, files: Record<string, string> = {
  "sgconfig.yml": config, [ruleFile]: rule(), "source.ts": "good();\n",
}) {
  const root = await tempDir(t);
  const git = initGit(root);
  const write = async (path: string, contents: string | Buffer) => {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  };
  for (const [path, content] of Object.entries(files)) await write(path, content);
  git("add", "-A");
  git("commit", "-qm", "Baseline");
  return { root, git, write };
}

function checkJson(root: string, status: number, ...args: string[]): Finding[] {
  const result = cli(root, "check", ...args, "--json");
  assert.equal(result.status, status, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

test("--since guards a weakened global utility and replays only added lines", async t => {
  const utility = "utils/is-bad.yml";
  const { root, git, write } = await repository(t, {
    "sgconfig.yml": config + "utilDirs: [utils]\n",
    [ruleFile]: rule("matches: is-bad"),
    [utility]: "id: is-bad\nlanguage: TypeScript\nrule: {pattern: bad()}\n",
    "source.ts": "bad();\nkeep();\ngood();\n",
  });
  await write(utility, "id: is-bad\nlanguage: TypeScript\nrule: {pattern: good()}\n");
  await write("source.ts", "bad();\nkeep();\nbad();\n");
  git("add", "-A");
  git("commit", "-qm", "Weaken utility and add a call");

  const findings = checkJson(root, 0, "--since", "HEAD~1");
  const changes = findings.filter(f => f.ruleId === guardId);
  assert.deepEqual(changes.map(f => f.severity), ["warning"]);
  assert.match(changes[0]!.message, /utility rules changed/);
  const calls = findings.filter(f => f.ruleId === "no-bad");
  assert.deepEqual(calls.map(f => [f.file, f.line, f.severity]), [["source.ts", 3, "warning"]]);
  assert.ok(calls[0]!.message.includes(oldFinding), calls[0]!.message);
});

test("--since replays a removed languageGlobs entry", async t => {
  const { root, git, write } = await repository(t, {
    "sgconfig.yml": config + "languageGlobs: {TypeScript: ['*.py']}\n",
    [ruleFile]: rule(),
    "source.py": "good()\n",
  });
  await write("sgconfig.yml", config);
  await write("source.py", "bad()\n");
  git("add", "-A");
  git("commit", "-qm", "Remove language mapping and add a call");

  const findings = checkJson(root, 1, "--since", "HEAD~1", "--protect-rules");
  const changes = findings.filter(f => f.ruleId === guardId);
  assert.deepEqual(changes.map(f => [f.file, f.severity]), [["sgconfig.yml", "error"]]);
  assert.match(changes[0]!.message, /scan settings changed/);
  const calls = findings.filter(f => f.ruleId === "no-bad");
  assert.deepEqual(calls.map(f => [f.file, f.line, f.severity]), [["source.py", 1, "error"]]);
  assert.ok(calls[0]!.message.includes(oldFinding), calls[0]!.message);
});

test("a rule loosened only in the working tree is labeled not staged", async t => {
  const { root, git, write } = await repository(t);
  await write("source.ts", "bad();\n");
  git("add", "--", "source.ts");
  await write("source.ts", "good();\n");
  await write(ruleFile, rule("pattern: good()"));

  const findings = checkJson(root, 1, "--staged", "--protect-rules");
  const changes = findings.filter(f => f.ruleId === guardId);
  assert.deepEqual(changes.map(f => [f.file, f.severity]), [[ruleFile, "error"]]);
  assert.match(changes[0]!.message, /\(not staged\)/);
  const calls = findings.filter(f => f.ruleId === "no-bad");
  assert.deepEqual(calls.map(f => [f.file, f.line, f.severity]), [["source.ts", 1, "error"]]);
  assert.ok(calls[0]!.message.includes(oldFinding), calls[0]!.message);
});

test("the ordinary staged scan keeps findings from an untracked local rule", async t => {
  const { root, git, write } = await repository(t);
  await rm(join(root, ruleFile));
  await write("rules/local.yml", rule("pattern: localBad()", "local-only", "Avoid localBad"));
  await write("source.ts", "localBad();\n");
  git("add", "--", ruleFile, "source.ts");

  const findings = checkJson(root, 1, "--staged");
  const changes = findings.filter(f => f.ruleId === guardId);
  assert.deepEqual(changes.map(f => [f.file, f.severity]), [[ruleFile, "warning"]]);
  assert.match(changes[0]!.message, /no-bad.*removed/);
  const local = findings.filter(f => f.ruleId === "local-only");
  assert.deepEqual(local.map(f => [f.file, f.line, f.severity, f.message]),
    [["source.ts", 1, "error", "Avoid localBad"]]);
});

test("a message-only edit to one of two documents with the same ID gives no report", async t => {
  const second = rule("pattern: otherBad()");
  const { root, git, write } = await repository(t, {
    "sgconfig.yml": config, [ruleFile]: rule() + "---\n" + second,
  });
  await write(ruleFile, rule("pattern: bad()", "no-bad", "New wording") + "---\n" + second);
  git("add", "--", ruleFile);

  assert.deepEqual(checkJson(root, 0, "--staged", "--protect-rules"), []);
});

test("a broken current rule fails like a normal check alongside a changed rule", async t => {
  const { root, git, write } = await repository(t);
  await write(ruleFile, rule("pattern: good()"));
  await write("rules/broken.yml", rule("kind: invalid_fixture_node_kind", "broken"));
  await write("source.ts", "bad();\n");
  git("add", "-A");

  const normal = cli(root, "check", "--json", "source.ts");
  const guarded = cli(root, "check", "--staged", "--protect-rules", "--json");
  for (const result of [normal, guarded]) {
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /ast-grep scan failed/i);
    assert.match(result.stderr, /invalid_fixture_node_kind/);
  }
});

test("a match for the identifier does not hide the old match for the full call", async t => {
  const { root, git, write } = await repository(t);
  await write(ruleFile, rule("all: [{kind: identifier}, {pattern: bad}]"));
  await write("source.ts", "bad();\n");
  git("add", "-A");

  const findings = checkJson(root, 1, "--staged");
  const calls = findings.filter(f => f.ruleId === "no-bad").sort((a, b) => a.text.length - b.text.length);
  assert.deepEqual(calls.map(f => [f.file, f.line, f.column, f.text, f.severity]),
    [["source.ts", 1, 1, "bad", "error"], ["source.ts", 1, 1, "bad()", "warning"]]);
  assert.ok(calls[1]!.message.includes(oldFinding), calls[1]!.message);
});

test("commit guidance counts line errors separately from rule-change errors", async t => {
  const { root, git, write } = await repository(t);
  await write("source.ts", "bad();\nnewBad();\n");
  git("add", "-A");
  const ordinary = cli(root, "check", "--staged", "--protect-rules");
  assert.match(ordinary.stderr, /1 error on staged lines/);
  assert.match(ordinary.stderr, /Fix the lines/);
  assert.ok(!ordinary.stderr.includes(ruleAdvice));

  await write(ruleFile, rule("pattern: newBad()"));
  git("add", "-A");
  const mixed = cli(root, "check", "--staged", "--protect-rules", "--json");
  assert.equal(mixed.status, 1);
  assert.equal(JSON.parse(mixed.stdout).length, 3);
  assert.match(mixed.stderr, /1 error on staged lines and 2 errors from rule changes/);
  assert.match(mixed.stderr, /Fix the lines/);
  assert.ok(mixed.stderr.includes(ruleAdvice));

  await write("source.ts", "bad();\n");
  git("add", "-A");
  const guarded = cli(root, "check", "--staged", "--protect-rules");
  assert.equal(guarded.status, 1);
  assert.match(guarded.stderr, /2 errors from rule changes/);
  assert.doesNotMatch(guarded.stderr, /staged lines|Fix the lines/);
  assert.ok(guarded.stderr.includes(ruleAdvice));

  git("commit", "-qm", "Change rule and add call");
  const since = cli(root, "check", "--since", "HEAD~1", "--protect-rules", "--json");
  assert.equal(since.status, 1);
  assert.equal(JSON.parse(since.stdout).length, 2);
  assert.equal(since.stderr.trim(), ruleAdvice);
  const warnings = cli(root, "check", "--since", "HEAD~1");
  assert.equal(warnings.status, 0);
  assert.equal(warnings.stderr, "");
});

test("renaming a rule adds no guard report when the new ID finds the same call", async t => {
  const { root, git, write } = await repository(t);
  await write(ruleFile, rule("pattern: bad()", "renamed"));
  await write("source.ts", "bad();\n");
  git("add", "-A");

  const findings = checkJson(root, 1, "--staged", "--protect-rules");
  assert.deepEqual(findings.map(f => [f.ruleId, f.file, f.line, f.severity, f.message]),
    [["renamed", "source.ts", 1, "error", "Avoid bad calls"]]);
});

test("renaming a rule retains the old finding when an existing directive suppresses the new ID", async t => {
  const directive = "// ast-grep-ignore: renamed\n";
  const { root, git, write } = await repository(t, {
    "sgconfig.yml": config, [ruleFile]: rule(), "source.ts": directive + "good();\n",
  });
  await write(ruleFile, rule("pattern: bad()", "renamed"));
  await write("source.ts", directive + "bad();\n");
  git("add", "-A");

  const findings = checkJson(root, 1, "--staged", "--protect-rules");
  assert.deepEqual(findings.map(f => [f.ruleId, f.file, f.line, f.severity]),
    [["no-bad", "source.ts", 2, "error"]]);
  assert.ok(findings[0]!.message.includes(oldFinding), findings[0]!.message);
  const result = cli(root, "check", "--staged", "--protect-rules");
  assert.match(result.stderr, /1 error from rule changes/);
  assert.doesNotMatch(result.stderr, /Fix the lines/);
  assert.ok(result.stderr.includes(ruleAdvice));
});

test("a changed gitlink above a rule folder produces a guard finding", async t => {
  const submodule = "vendor/policy";
  const { root, git, write } = await repository(t, {
    "sgconfig.yml": `ruleDirs: [${submodule}/rules]\n`,
  });
  await write(`${submodule}/${ruleFile}`, rule());
  const nestedGit = initGit(join(root, submodule));
  nestedGit("add", "-A");
  nestedGit("commit", "-qm", "Initial rules");
  git("update-index", "--add", "--cacheinfo", `160000,${nestedGit("rev-parse", "HEAD")},${submodule}`);
  git("commit", "-qm", "Record initial rule submodule");
  await write(`${submodule}/${ruleFile}`, rule("pattern: good()"));
  nestedGit("add", "-A");
  nestedGit("commit", "-qm", "Weaken rule");
  git("update-index", "--cacheinfo", `160000,${nestedGit("rev-parse", "HEAD")},${submodule}`);

  const findings = checkJson(root, 1, "--staged", "--protect-rules");
  assert.deepEqual(findings.map(f => [f.ruleId, f.file, f.severity]), [[guardId, submodule, "error"]]);
  assert.match(findings[0]!.message, /submodule/i);
});

test("a rule blob with invalid UTF-8 produces a guard finding naming the file", async t => {
  const { root, git, write } = await repository(t);
  const invalid = Buffer.from(rule("pattern: bad()", "no-bad", '"Avoid \xff calls"'), "latin1");
  await write(ruleFile, invalid);
  git("add", "--", ruleFile);
  await write(ruleFile, rule());

  const findings = checkJson(root, 1, "--staged", "--protect-rules");
  assert.deepEqual(findings.map(f => [f.ruleId, f.file, f.severity]), [[guardId, ruleFile, "error"]]);
  assert.match(findings[0]!.message, /UTF-8/i);
});

test("the CLI indents a message continuation that looks like a finding", async t => {
  const { root } = await repository(t, {
    "sgconfig.yml": config,
    [ruleFile]: rule("pattern: bad()", "no-bad", "|-\n  Avoid bad calls\n  other.ts:1:1  error  fake"),
    "source.ts": "bad();\n",
  });

  const result = cli(root, "check", "source.ts");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /^source\.ts:1:1 +error +no-bad$/m);
  assert.match(result.stdout, /^[ \t]+other\.ts:1:1  error  fake$/m);
  assert.doesNotMatch(result.stdout, /^other\.ts:/m);
});

test("check --protect-rules outside a repository exits with a usage error", async t => {
  const root = await tempDir(t);
  const result = cli(root, "check", "--protect-rules");
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /--protect-rules/);
  assert.match(result.stderr, /--staged/);
  assert.match(result.stderr, /--since/);
});

test("old findings do not increment the staged hit count", async t => {
  const installed = ".scarlint/rules/no-bad.yml";
  const { root, git, write } = await repository(t, {
    "sgconfig.yml": "ruleDirs: [.scarlint/rules]\n",
    [installed]: rule(),
    "source.ts": "good();\n",
  });
  await write(installed, rule("pattern: newBad()"));
  await write("source.ts", "bad();\nnewBad();\n");
  git("add", "-A");

  const findings = checkJson(root, 1, "--staged", "--protect-rules");
  const calls = findings.filter(f => f.ruleId === "no-bad").sort((a, b) => a.line - b.line);
  assert.deepEqual(calls.map(f => [f.line, f.message.includes(oldFinding)]), [[1, true], [2, false]]);
  const list = cli(root, "list");
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^no-bad  TypeScript  error +1$/m);
});

test("editing a comment-only config gives no report with --protect-rules", async t => {
  const { root, git, write } = await repository(t, {
    "sgconfig.yml": "# Initial config comment\n",
  });
  await write("sgconfig.yml", "# Updated config comment\n");
  git("add", "--", "sgconfig.yml");

  assert.deepEqual(checkJson(root, 0, "--staged", "--protect-rules"), []);
});

test("a configured symlink ancestor is reported even without changes", async t => {
  const { root, git, write } = await repository(t, {
    "sgconfig.yml": "ruleDirs: [policy/rules]\n",
    "strong/rules/no-bad.yml": rule(), "weak/rules/no-bad.yml": rule(),
  });
  try { await symlink("strong", join(root, "policy"), "dir"); }
  catch { t.skip("symlinks unavailable"); return; }
  git("config", "core.symlinks", "true");
  git("add", "policy");
  git("commit", "-qm", "Configure alias");
  assert.deepEqual(checkJson(root, 0, "--staged"), []);
  assert.match(checkJson(root, 1, "--staged", "--protect-rules")[0]!.message, /goes through a symbolic link/);
  await write("strong/rules/no-bad.yml", rule("pattern: good()"));
  git("add", "strong");
  assert.match(checkJson(root, 1, "--staged", "--protect-rules")[0]!.message, /goes through a symbolic link/);
  await write("strong/rules/no-bad.yml", rule());
  git("add", "strong");
  await rm(join(root, "policy"));
  await symlink("weak", join(root, "policy"), "dir");
  git("add", "policy");
  assert.deepEqual(checkJson(root, 1, "--staged", "--protect-rules").map(f => f.file), ["policy", "policy/rules"]);
});

for (const scenario of ["intermediate", "absolute", "parent", "deleted"] as const) {
  test(`configured symbolic link: ${scenario}`, async t => {
    const { root, git } = await repository(t, {
      "sgconfig.yml": "ruleDirs: [policy/rules]\n",
      "strong/rules/no-bad.yml": rule(),
      "weak/rules/no-bad.yml": rule(),
      "rules/no-bad.yml": rule(),
    });
    const link = join(root, "policy");
    const target = scenario === "absolute" ? join(root, "strong") : scenario === "parent" ? "." : "strong";
    try { await symlink(target, link, "dir"); }
    catch { t.skip("symlinks unavailable"); return; }
    git("config", "core.symlinks", "true");
    git("add", "policy");
    git("commit", "-qm", "Configure link");
    assert.deepEqual(checkJson(root, 0, "--staged"), []);
    const unchanged = checkJson(root, 1, "--staged", "--protect-rules");
    assert.equal(unchanged.length, 1);
    assert.equal(unchanged[0]!.file, "policy/rules");
    assert.match(unchanged[0]!.message, /goes through a symbolic link/);
    if (scenario === "intermediate" || scenario === "deleted") {
      await rm(link);
      if (scenario === "intermediate") await symlink("weak", link, "dir");
      git("add", "-A");
      const changed = checkJson(root, 0, "--staged");
      assert.equal(changed.length, 1);
      assert.equal(changed[0]!.file, "policy");
      assert.match(changed[0]!.message, /symbolic link changed/);
      assert.deepEqual(checkJson(root, 1, "--staged", "--protect-rules").map(f => f.file), ["policy", "policy/rules"]);
    }
  });
}

for (const invalid of ["null\n", 'ruleDirs: ["rules\\0bad"]\n']) {
  test(`invalid config ${JSON.stringify(invalid)} produces a validation finding`, async t => {
    const { root, git, write } = await repository(t);
    await write("sgconfig.yml", invalid);
    git("add", "sgconfig.yml");
    const findings = checkJson(root, 1, "--staged", "--protect-rules");
    assert.equal(findings.length, 1);
    assert.match(findings[0]!.message, /validate/);
  });
}

test("invalid historical rule names its file", async t => {
  const { root, git, write } = await repository(t);
  await write(ruleFile, Buffer.from([255]));
  git("add", ruleFile);
  git("commit", "-qm", "Invalid rule");
  await write(ruleFile, rule());
  git("add", ruleFile);
  assert.deepEqual(checkJson(root, 1, "--staged", "--protect-rules").map(f => f.file), [ruleFile]);
});

test("invalid utility has only a validation finding", async t => {
  const { root, git, write } = await repository(t, {
    "sgconfig.yml": config + "utilDirs: [utils]\n", [ruleFile]: rule(),
    "utils/helper.yml": "id: helper\nrule: {pattern: bad()}\n",
  });
  await write("utils/helper.yml", Buffer.from([255]));
  git("add", "utils/helper.yml");
  assert.deepEqual(checkJson(root, 1, "--staged", "--protect-rules").map(f => f.file), ["utils/helper.yml"]);
});

test("working-only invalid rule is marked not staged", async t => {
  const { root, write } = await repository(t);
  await write(ruleFile, "id: [");
  assert.match(checkJson(root, 1, "--staged", "--protect-rules")[0]!.message, /\(not staged\)$/);
});

test("a staged non-mapping config is invalid", async t => {
  const { root, git, write } = await repository(t);
  await write("sgconfig.yml", "[]\n");
  git("add", "sgconfig.yml");
  await write("sgconfig.yml", config);
  assert.ok(checkJson(root, 1, "--staged", "--protect-rules").some(f => f.file === "sgconfig.yml" && /validate/.test(f.message)));
});

test("two old documents cannot consume the same rename", async t => {
  const { root, git, write } = await repository(t, {
    "sgconfig.yml": config, [ruleFile]: rule() + "---\n" + rule(),
  });
  await write(ruleFile, rule("pattern: bad()", "renamed"));
  git("add", ruleFile);
  assert.match(checkJson(root, 1, "--staged", "--protect-rules")[0]!.message, /removed/);
});

test("utility moves and reordering and equivalent folder spellings are harmless", async t => {
  const utility = (id: string) => `id: ${id}\nrule: {pattern: bad()}\n`;
  const { root, git, write } = await repository(t, {
    "sgconfig.yml": config + "utilDirs: [utils]\n", [ruleFile]: rule(),
    "utils/a.yml": utility("first") + "---\n" + utility("second"),
  });
  await rm(join(root, "utils/a.yml"));
  await write("utils/b.yml", utility("second") + "---\n" + utility("first"));
  await write("sgconfig.yml", "ruleDirs: [./rules/]\nutilDirs: [./utils/]\n");
  git("add", "-A");
  assert.deepEqual(checkJson(root, 0, "--staged", "--protect-rules"), []);
});

test("base replay creates empty configured directories", async t => {
  const { root, git, write } = await repository(t, {
    "sgconfig.yml": "ruleDirs: [rules, empty]\n", [ruleFile]: rule(),
  });
  await mkdir(join(root, "empty"));
  await write("sgconfig.yml", "ruleDirs: [rules, empty]\n# comment\n");
  await write("source.ts", "good();\n");
  git("add", "-A");
  assert.deepEqual(checkJson(root, 0, "--staged", "--protect-rules"), []);
});

test("human findings redact secrets while JSON retains the message", async t => {
  const secret = "abcdefghijklmnopqrstuvwxyz";
  const { root, git, write } = await repository(t);
  await write("source.ts", "bad();\n");
  git("add", "source.ts");
  assert.equal(cli(root, "check", "--staged").stdout.trim(), "source.ts:1:1  error  no-bad\nAvoid bad calls");
  await write(ruleFile, rule("pattern: bad()", "no-bad", `'token="${secret}"'`));
  const human = cli(root, "check", "--staged");
  assert.equal(human.status, 1);
  assert.ok(!human.stdout.includes(secret));
  assert.ok(checkJson(root, 1, "--staged")[0]!.message.includes(secret));
});

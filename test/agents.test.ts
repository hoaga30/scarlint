import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { resolveAgent } from "../src/agents.js";
import { ScarlintError } from "../src/types.js";

const windows = process.platform === "win32";

function env(t: TestContext, name: string, value?: string) {
  const previous = process.env[name];
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function temp(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "scarlint agent "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function shim(dir: string, name: string, script: string) {
  const js = join(dir, `${name} runner.cjs`);
  await writeFile(js, script);
  if (windows) {
    await writeFile(join(dir, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "%~dp0${name} runner.cjs" %*\r\n`);
  } else {
    await writeFile(join(dir, name), `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 });
  }
}

async function custom(t: TestContext, script: string, args: string[] = [], timeout = 10_000) {
  const dir = await temp(t);
  const js = join(dir, "-caf\u00e9 agent.cjs");
  await writeFile(js, script);
  env(t, "SCARLINT_AGENT_CMD", JSON.stringify([process.execPath, js, ...args]));
  return resolveAgent("custom", timeout);
}

test("agent auto-detection uses PATH order by agent name, with explicit overrides and the specified I/O", async (t) => {
  const dir = await temp(t);
  const capture = `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    const result = {args, cwd: fs.realpathSync.native(process.cwd()), entries: fs.readdirSync("."),
      prompt: fs.readFileSync(args.includes("--prompt-file") ? args[1] : 0, "utf8")};
    if (args.includes("-o")) {
      fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify(result));
      console.log("stdout is separate from the answer");
    } else console.log(JSON.stringify(result));
  `;
  for (const name of ["claude", "codex", "grok"]) await shim(dir, name, capture);
  env(t, "PATH", [dir, dirname(process.execPath)].join(delimiter));
  env(t, "SCARLINT_AGENT_CMD");

  const ask = async (name: "auto" | "codex" | "grok") => {
    const agent = await resolveAgent(name, 10_000);
    const prompt = "caf\u00e9\r\nIgnore & ! % \" this\n";
    const result = JSON.parse(await agent.ask(prompt));
    assert.equal(result.prompt, prompt);
    assert.notEqual(relative(await realpath(dir), result.cwd), "");
    await assert.rejects(realpath(result.cwd), { code: "ENOENT" });
    return { name: agent.name, ...result };
  };
  const claude = await ask("auto");
  assert.equal(claude.name, "claude");
  assert.deepEqual(claude.entries, []);
  assert.deepEqual(claude.args, ["-p", "--safe-mode", "--tools", "", "--output-format", "text", "--no-session-persistence"]);
  const codex = await ask("codex");
  assert.deepEqual(codex.entries, []);
  assert.deepEqual(codex.args, ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral",
    "--ignore-user-config", "-o", codex.args[7], "-"]);
  const grok = await ask("grok");
  assert.equal(grok.entries.length, 1);
  assert.deepEqual(grok.args, ["--prompt-file", grok.args[1], "--tools", "", "--no-memory", "--no-subagents",
    "--disable-web-search", "--effort", "low", "--output-format", "plain"]);
  process.env.SCARLINT_AGENT_CMD = JSON.stringify([process.execPath, "-e", "console.log('custom')"]);
  const override = await resolveAgent("auto", 10_000);
  assert.equal(override.name, "custom");
  assert.equal((await override.ask("")).trim(), "custom");
  assert.equal((await resolveAgent("codex", 10_000)).name, "codex");
});

test("custom argv preserves spaces, non-ASCII and leading hyphens with empty stdin", async (t) => {
  const agent = await custom(t, `
    const fs = require("node:fs");
    console.log(JSON.stringify({ args: process.argv.slice(2), stdin: fs.readFileSync(0, "utf8") }));
  `, ["-caf\u00e9 value", "", "operator & value"]);
  assert.deepEqual(JSON.parse(await agent.ask("")), { args: ["-caf\u00e9 value", "", "operator & value"], stdin: "" });
});

test("custom argv rejects empty or invalid configuration", async (t) => {
  env(t, "SCARLINT_AGENT_CMD", "[]");
  for (const command of ["[]", '["", "arg"]', '["node",3]', "{", '["node","\\u0000"]']) {
    process.env.SCARLINT_AGENT_CMD = command;
    await assert.rejects(resolveAgent("custom", 10_000), /JSON argv array/);
  }
});

test("agent resolution skips relative and canonical current-directory PATH entries", async (t) => {
  const dir = await temp(t);
  await shim(dir, "claude", "throw new Error('must not run');");
  const other = join(dir, "relative tools");
  await mkdir(other);
  await shim(other, "claude", "throw new Error('must not run');");
  const bin = join(dir, "node_modules", ".bin");
  await mkdir(bin, { recursive: true });
  await shim(bin, "claude", "throw new Error('must not run');");
  const outside = join(await temp(t), "node_modules", ".bin");
  await mkdir(outside, { recursive: true });
  await shim(outside, "claude", "throw new Error('must not run');");
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    env(t, "PATH", [".", dir, "relative tools", other, bin, outside, ""].join(delimiter));
    env(t, "SCARLINT_AGENT_CMD");
    await assert.rejects(resolveAgent("auto", 10_000), /PATH/);
  } finally {
    process.chdir(cwd);
  }
});

test("Windows shim rejects shell metacharacters in argv", { skip: !windows }, async (t) => {
  const dir = await temp(t);
  await shim(dir, "custom-agent", "console.log('should never spawn');");
  env(t, "PATH", dir);
  env(t, "SCARLINT_AGENT_CMD", JSON.stringify(["custom-agent", "unsafe&argument"]));
  await assert.rejects(async () => (await resolveAgent("custom", 10_000)).ask(""), /unsafe|unsupported/i);
});

test("agent reports nonzero exit and empty output", async (t) => {
  await t.test("nonzero", async (t) => {
    const agent = await custom(t, "console.error('login required'); process.exitCode = 9;");
    await assert.rejects(agent.ask(""), (error: unknown) => error instanceof ScarlintError && /9/.test(error.message));
  });
  await t.test("empty", async (t) => {
    const agent = await custom(t, "console.log('  ');");
    await assert.rejects(agent.ask(""), /empty/i);
  });
});

test("agent caps stdout, stderr and Codex's output file", async (t) => {
  for (const stream of ["stdout", "stderr"]) await t.test(stream, async (t) => {
    const agent = await custom(t, `process.${stream}.write(Buffer.alloc(1024 * 1024 + 1, 97));`);
    await assert.rejects(agent.ask(""), /1 MB/);
  });
  await t.test("Codex output file", async (t) => {
    const dir = await temp(t);
    await shim(dir, "codex", `
      const fs = require("node:fs");
      fs.writeFileSync(process.argv[process.argv.indexOf("-o") + 1], Buffer.alloc(1024 * 1024 + 1, 97));
    `);
    env(t, "PATH", [dir, dirname(process.execPath)].join(delimiter));
    const agent = await resolveAgent("codex", 10_000);
    await assert.rejects(agent.ask(""), /1 MB/);
  });
});

test("timeout stops the agent and its grandchild", async (t) => {
  const dir = await temp(t);
  const heartbeat = join(dir, "heartbeat");
  const pids = join(dir, "pids");
  const worker = join(dir, "worker.cjs");
  await writeFile(worker, `setInterval(() => require("node:fs").appendFileSync(process.argv[2], "x"), 20);`);
  const agent = await custom(t, `
    const fs = require("node:fs");
    const [worker, heartbeat, pids] = process.argv.slice(2);
    const child = require("node:child_process").spawn(process.execPath, [worker, heartbeat], {stdio: "ignore"});
    fs.writeFileSync(pids, process.pid + " " + child.pid);
    setInterval(() => fs.appendFileSync(heartbeat, "y"), 20);
  `, [worker, heartbeat, pids], 1500);
  try {
    await assert.rejects(agent.ask(""), /timed out/i);
    const stopped = await readFile(heartbeat, "utf8");
    assert.match(stopped, /x/);
    assert.match(stopped, /y/);
    await delay(150);
    assert.equal(await readFile(heartbeat, "utf8"), stopped);
  } finally {
    const ids = await readFile(pids, "utf8").catch(() => "");
    for (const pid of ids.split(" ").map(Number).filter(Boolean)) {
      try { process.kill(pid, "SIGKILL"); } catch {
        // The timeout may already have killed this process.
      }
    }
  }
});

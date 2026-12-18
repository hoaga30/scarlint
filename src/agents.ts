import { spawn, type ChildProcess } from "node:child_process";
import { constants, createReadStream } from "node:fs";
import { access, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, extname, isAbsolute, join, relative } from "node:path";
import { redact } from "./redact.js";
import { ScarlintError, type Agent, type AgentName, type ResolveAgent } from "./types.js";

const windows = process.platform === "win32";
const limit = 1024 * 1024;
const names = ["claude", "codex", "grok"] as const;
const windowsExtensions = [".exe", ".cmd", ".com"];
/** npx puts the repo's node_modules/.bin first on PATH; a cloned repo must not supply the agent. */
function fromProject(cwd: string, dir: string): boolean {
  const path = relative(cwd, dir);
  const inside = !isAbsolute(path) && path.split(/[\\/]/)[0] !== "..";
  return inside || /[\\/]node_modules[\\/]\.bin$/i.test(dir);
}

const absolute = (path: string) => isAbsolute(path) && (!windows || /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path));

async function executable(path: string): Promise<string | undefined> {
  const extension = extname(path).toLowerCase();
  const extensions = !windows ? [""] : windowsExtensions.includes(extension) ? [""]
    : (process.env.PATHEXT ?? ".COM;.EXE;.CMD").toLowerCase().split(";")
      .filter((suffix) => windowsExtensions.includes(suffix));
  for (const suffix of extensions) {
    const file = path + suffix;
    try {
      if (!(await stat(file)).isFile()) continue;
      await access(file, windows ? constants.F_OK : constants.X_OK);
      return file;
    } catch {
      // An unavailable candidate must not stop the search for an executable.
    }
  }
}

async function locate(program: string): Promise<string | undefined> {
  if (absolute(program)) return executable(program);
  if (basename(program) !== program || program === "." || program === "..") return;
  const cwd = await realpath(process.cwd());
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    const dir = windows ? entry.replace(/^"(.*)"$/, "$1") : entry;
    if (!absolute(dir)) continue;
    const resolved = await realpath(dir).catch(() => undefined);
    if (!resolved || fromProject(cwd, resolved)) continue;
    const file = await executable(join(resolved, program));
    if (file) return file;
  }
}

function customCommand(input: string | undefined): [string, ...string[]] {
  let value: unknown;
  try {
    value = JSON.parse(input ?? "");
    if (Array.isArray(value) && typeof value[0] === "string" && value[0].trim() &&
        value.every((arg: unknown) => typeof arg === "string" && !arg.includes("\0"))) {
      return value as [string, ...string[]];
    }
  } catch {
    // Invalid JSON gets the same actionable configuration error as invalid argv.
  }
  throw new ScarlintError("SCARLINT_AGENT_CMD must be a JSON argv array with a program and string arguments.",
    'Example: ["node","C:/tools/agent.cjs"]');
}

function systemProgram(name: string): string {
  const root = process.env.SystemRoot;
  if (!root || !absolute(root)) throw new ScarlintError("Cannot locate Windows system tools. Set SystemRoot to the Windows directory.");
  return join(root, "System32", name);
}

async function killTree(child: ChildProcess, taskkill: string | undefined) {
  if (!child.pid) return;
  if (taskkill) {
    const killed = await new Promise<boolean>((resolve) => {
      const killer = spawn(taskkill, ["/pid", String(child.pid), "/t", "/f"], {
        shell: false, windowsHide: true, stdio: "ignore",
      });
      killer.on("error", () => resolve(false));
      killer.on("close", (code) => resolve(code === 0));
    });
    if (killed) return;
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // If killing the process group fails, try killing the child directly.
    }
  }
  child.kill("SIGKILL");
}

function command(program: string, args: string[]) {
  if (!windows || extname(program).toLowerCase() !== ".cmd") {
    return { program, args, verbatim: false };
  }
  const argv = [program, ...args];
  if (argv.some((arg) => /["%!^&|<>\r\n]/.test(arg))) {
    throw new ScarlintError("Unsafe character in a Windows .cmd argument or path.",
      "Use an executable directly or move the shim to a path without shell metacharacters.");
  }
  const quoted = argv.map((arg) => `"${arg}"`).join(" ");
  return { program: systemProgram("cmd.exe"), args: ["/d", "/s", "/c", `"${quoted}"`], verbatim: true };
}

function capError(name: AgentName) {
  return new ScarlintError(`The ${name} agent exceeded the 1 MB output cap.`, "Ask the agent to return only the JSON reply.");
}

async function readAnswerFile(file: string, remaining: number, name: AgentName): Promise<string> {
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a file");
    if (info.size > remaining) throw capError(name);
    const chunks: Buffer[] = [];
    for await (const chunk of createReadStream(file, { end: remaining })) {
      remaining -= chunk.length;
      if (remaining < 0) throw capError(name);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch (error) {
    if (error instanceof ScarlintError) throw error;
    throw new ScarlintError(`The ${name} agent did not provide a readable answer file.`, "Check that the agent is working and signed in.");
  }
}

function run(name: AgentName, program: string, args: string[], cwd: string, prompt: string, timeoutMs: number,
  answerFile: string | undefined): Promise<string> {
  const invocation = command(program, args);
  const taskkill = windows ? systemProgram("taskkill.exe") : undefined;
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.program, invocation.args, {
      cwd, shell: false, detached: !windows, windowsHide: true, windowsVerbatimArguments: invocation.verbatim,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let fileBytes = 0;
    let failure: ScarlintError | undefined;
    let termination: Promise<void> | undefined;
    let closed = false;
    const stop = (error: ScarlintError) => {
      if (failure) return;
      failure = error;
      termination = killTree(child, taskkill).finally(() => {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      });
    };
    const timer = setTimeout(() => stop(new ScarlintError(`The ${name} agent timed out.`, "Increase --timeout if the agent needs longer.")), timeoutMs);
    const monitor = answerFile ? setInterval(() => {
      void stat(answerFile).then(({ size }) => {
        if (closed) return;
        fileBytes = size;
        if (bytes + fileBytes > limit) stop(capError(name));
      }, () => {});
    }, 100) : undefined;

    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      if (failure) return;
      bytes += chunk.length;
      if (bytes + fileBytes > limit) stop(capError(name));
      else chunks.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.stdin.on("error", () => {});
    child.on("error", (error: NodeJS.ErrnoException) => {
      failure ??= new ScarlintError(`Could not start the ${name} agent (${error.code ?? "unknown error"}).`, "Check the agent installation.");
    });
    child.on("close", (code, signal) => {
      closed = true;
      clearTimeout(timer);
      clearInterval(monitor);
      void (async () => {
        await termination;
        if (failure) throw failure;
        if (code !== 0) {
          const detail = redact(Buffer.concat(stderr).toString("utf8")).text.trim().split(/\r?\n/)[0]?.slice(0, 300);
          throw new ScarlintError(`The ${name} agent failed (${code === null ? signal : `exit ${code}`}).`,
            detail || "Check that the agent is working and signed in.");
        }
        const result = answerFile ? await readAnswerFile(answerFile, limit - bytes, name) : Buffer.concat(stdout).toString("utf8");
        if (!result.trim()) throw new ScarlintError(`The ${name} agent returned empty output.`, "Check that the agent is working and signed in.");
        return result;
      })().then(resolve, reject);
    });
    child.stdin.end(prompt);
  });
}

function agent(name: AgentName, program: string, customArgs: string[], timeoutMs: number): Agent {
  return {
    name,
    async ask(prompt) {
      const cwd = await mkdtemp(join(tmpdir(), "scarlint-agent-"));
      try {
        let args = customArgs;
        let input = prompt;
        let answerFile;
        switch (name) {
          case "claude":
            args = ["-p", "--safe-mode", "--tools", "", "--output-format", "text", "--no-session-persistence"];
            break;
          case "codex":
            answerFile = join(cwd, "answer.json");
            args = ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "-o", answerFile, "-"];
            break;
          case "grok": {
            const promptFile = join(cwd, "prompt.txt");
            await writeFile(promptFile, prompt, { mode: 0o600 });
            args = ["--prompt-file", promptFile, "--tools", "", "--no-memory", "--no-subagents", "--disable-web-search", "--effort", "low", "--output-format", "plain"];
            input = "";
            break;
          }
        }
        return await run(name, program, args, cwd, input, timeoutMs, answerFile);
      } finally {
        await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    },
  };
}

export const resolveAgent: ResolveAgent = async (name, timeoutMs) => {
  const override = process.env.SCARLINT_AGENT_CMD;
  if (name === "custom" || (name === "auto" && override !== undefined)) {
    const [program, ...args] = customCommand(override);
    const file = await locate(program);
    if (!file) throw new ScarlintError("Could not find the SCARLINT_AGENT_CMD program.", "Use an absolute path or a program on PATH.");
    return agent("custom", file, args, timeoutMs);
  }
  for (const choice of name === "auto" ? names : [name]) {
    const file = await locate(choice);
    if (file) return agent(choice, file, [], timeoutMs);
  }
  throw new ScarlintError(name === "auto" ? "No supported agent was found on PATH." : `The ${name} agent was not found on PATH.`,
    "Put the agent on PATH or set SCARLINT_AGENT_CMD to a JSON argv array.");
};

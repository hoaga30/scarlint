import { redact } from "./redact.js";
import { isUtf8 } from "node:buffer";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname, join, relative, resolve } from "node:path";
import { ScarlintError, type Finding, type Language, type LanguageOf, type RunRuleTests, type Scan } from "./types.js";

const extensions = new Map<string, Language>([
  [".ts", "TypeScript"], [".mts", "TypeScript"], [".cts", "TypeScript"],
  [".tsx", "Tsx"],
  [".js", "JavaScript"], [".jsx", "JavaScript"], [".mjs", "JavaScript"], [".cjs", "JavaScript"],
  [".py", "Python"], [".pyi", "Python"],
]);

export const languageOf: LanguageOf = (path) => extensions.get(extname(path)) ?? null;

function binary(): string {
  const { arch, platform } = process;
  const require = createRequire(import.meta.url);
  const cli = "@ast-grep/cli";
  let cliDir: string;
  try {
    cliDir = dirname(require.resolve(`${cli}/package.json`));
  } catch {
    throw new ScarlintError("The @ast-grep/cli package could not be located.");
  }
  const fromCli = createRequire(join(cliDir, "package.json"));
  const packages = [];
  if (platform === "win32") packages.push(`${cli}-win32-${arch}-msvc`);
  if (platform === "darwin") packages.push(`${cli}-darwin-${arch}`);
  if (platform === "linux") {
    const { header } = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
    const variants = header.glibcVersionRuntime ? ["gnu", "musl"] : ["musl", "gnu"];
    packages.push(...variants.map((variant) => `${cli}-linux-${arch}-${variant}`));
  }
  for (const name of [...packages, cli]) {
    let dir: string;
    try {
      dir = dirname(fromCli.resolve(`${name}/package.json`));
    } catch {
      continue;
    }
    const path = join(dir, platform === "win32" ? "ast-grep.exe" : "ast-grep");
    if (existsSync(path)) return path;
  }
  throw new ScarlintError("The ast-grep binary could not be located.");
}

function run(cwd: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(binary(), args, { cwd, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => reject(new ScarlintError(`Could not run ast-grep: ${error.message}`)));
    child.on("close", (code) => resolveRun({ code, stdout, stderr }));
  });
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function coordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseFinding(cwd: string, line: string, number: number, redactMatch: boolean): Finding {
  const error = new ScarlintError(`Invalid ast-grep JSON finding on output line ${number}.`);
  let match;
  try {
    match = object(JSON.parse(line));
  } catch {
    throw error;
  }
  const range = object(match?.range);
  const start = object(range?.start);
  const end = object(range?.end);
  if (!match || typeof match.file !== "string" || !match.file ||
      typeof match.ruleId !== "string" || typeof match.message !== "string" ||
      typeof match.severity !== "string" || typeof match.text !== "string" ||
      !coordinate(start?.line) || !coordinate(start.column) ||
      !coordinate(end?.line) || !coordinate(end.column) ||
      end.line < start.line || (end.line === start.line && end.column < start.column)) throw error;
  const file = relative(cwd, resolve(cwd, match.file)).split(process.platform === "win32" ? "\\" : "/").join("/");
  let text = match.text;
  if (redactMatch) {
    // Use the source lines from the same scan, even if the file changes afterwards.
    text = typeof match.lines !== "string" || redact(match.lines).text !== match.lines
      ? "[redacted]" : redact(text).text;
  }
  return Object.defineProperty({
    ruleId: match.ruleId, severity: match.severity, message: match.message,
    file, line: start.line + 1, column: start.column + 1, endLine: end.line + 1, text,
  }, "endColumn", { value: end.column + 1 });
}

export async function readScanFile(cwd: string, path: string): Promise<Buffer | undefined> {
  if (!path) throw new ScarlintError("Cannot scan an empty path.");
  const file = resolve(cwd, path);
  let bytes;
  try {
    if (!(await stat(file)).isFile()) return;
    bytes = await readFile(file);
  } catch (error) {
    throw new ScarlintError(`Cannot scan path ${JSON.stringify(path)}: ${(error as NodeJS.ErrnoException).code ?? "inaccessible"}.`);
  }
  if (!isUtf8(bytes)) throw new ScarlintError(`Cannot scan ${JSON.stringify(path)}: invalid UTF-8.`);
  if (bytes.length > 3_000_000) {
    let lines = bytes.at(-1) === 10 ? 0 : 1;
    for (const byte of bytes) {
      if (byte === 10 && ++lines > 200_000) {
        throw new ScarlintError(`Cannot scan ${JSON.stringify(path)}: exceeds 3,000,000 bytes and 200,000 lines.`);
      }
    }
  }
  return bytes;
}

type Target = Parameters<Scan>[1] & { config?: string };

export async function scan(cwd: string, target: Target, paths: string[]): Promise<Finding[]> {
  const unique = [...new Set(paths)];
  for (let offset = 0; offset < unique.length; offset += 16) {
    await Promise.all(unique.slice(offset, offset + 16).map((path) => readScanFile(cwd, path)));
  }
  return scanPrepared(cwd, target, unique);
}

/** Scan files already validated for verification. */
export async function scanPrepared(cwd: string, target: Target, paths: string[], redactMatches = false): Promise<Finding[]> {
  if (!paths.length) return [];
  const args = [
    "scan", "--json=stream", "--color", "never", "--custom-languages", "ignore",
    ...("ruleFile" in target ? ["--rule", resolve(cwd, target.ruleFile)] : []),
    ...(target.config ? ["--config", resolve(cwd, target.config)] : []),
    "--",
  ];
  const findings: Finding[] = [];
  const overhead = 1024 + args.join(" ").length * 2;
  let batch: string[] = [];
  let size = overhead;
  async function scanBatch() {
    const { code, stdout, stderr } = await run(cwd, [...args, ...batch]);
    const diagnostic = stderr.split(/\r?\n/).find((line) => /^\s*ERROR:/.test(line));
    if ((code !== 0 && code !== 1) || diagnostic) {
      const reason = diagnostic ?? stderr.trim().split(/\r?\n/)[0];
      const causes = stderr.split(/\r?\n/).filter((line) => /^\s*\u2570\u25BB\s*/.test(line)).join("\n");
      throw new ScarlintError(`ast-grep scan failed (exit ${code ?? "unknown"})${reason ? `: ${reason}` : "."}`, causes || undefined);
    }
    const lines = stdout.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    lines.forEach((line, i) => {
      const finding = parseFinding(cwd, line, i + 1, redactMatches);
      if (finding.ruleId !== "unused-suppression" || finding.severity !== "hint") findings.push(finding);
    });
  }
  for (const path of paths) {
    const length = path.length * 2 + 3;
    if (batch.length && size + length > 30_000) {
      await scanBatch();
      batch = [];
      size = overhead;
    }
    batch.push(path);
    size += length;
  }
  await scanBatch();
  return findings;
}

export const runRuleTests: RunRuleTests = async (configFile) => {
  const config = resolve(configFile);
  const { code, stdout, stderr } = await run(dirname(config), [
    "test", "--skip-snapshot-tests", "--color", "never", "--custom-languages", "ignore", "--config", config,
  ]);
  const output = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
  if (code !== 0 && code !== 4) {
    throw new ScarlintError(`ast-grep test failed (exit ${code ?? "unknown"})`, output || undefined);
  }
  return { ok: code === 0, output };
};

export async function astGrepVersion(root: string): Promise<boolean> {
  return (await run(root, ["--version"])).code === 0;
}


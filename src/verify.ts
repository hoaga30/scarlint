import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, win32 } from "node:path";
import { stringify } from "yaml";
import { languageOf, readScanFile, runRuleTests, scan, scanPrepared } from "./astgrep.js";
import { projectFiles } from "./git.js";
import { hasSecret, redact } from "./redact.js";
import { checkRule } from "./schema.js";
import { ScarlintError, type ChangedFile, type Examples, type Finding, type Hunk, type Language, type RuleDocument, type Touches, type Verify } from "./types.js";

export const touches: Touches = (finding, hunks, side) => hunks.some((hunk) => {
  const range = hunk[side];
  if (!range.count) {
    return side === "old" && hunk.new.count > 0 &&
      finding.endLine >= Math.max(1, range.start) && finding.line <= range.start + 1;
  }
  return finding.endLine >= range.start && finding.line < range.start + range.count;
});

function safePath(path: string): boolean {
  if (!path || path.includes("\0") || isAbsolute(path) || win32.parse(path).root) return false;
  if (path.split(/[\\/]/).some((part) => part === ".." || part === "." || !part)) return false;
  return process.platform !== "win32" || path.split(/[\\/]/).every((part) =>
    !/[:*?"<>|]|[ .]$|^(?:con|prn|aux|nul|com[1-9\u00B9\u00B2\u00B3]|lpt[1-9\u00B9\u00B2\u00B3])(?:\.|$)/i.test(part));
}

const collapse = (text: string) => text.trim().replace(/\s+/g, " ");
const exampleKinds = ["valid", "invalid"] as const;
export const DEFAULT_MAX_EXISTING = 10;

function hasDecodedSecret(value: unknown): boolean {
  if (typeof value === "string") return hasSecret(value);
  return Boolean(value && typeof value === "object" && Object.values(value).some(hasDecodedSecret));
}

function removedGroups(diff: string): Set<string> {
  const groups = new Set<string>();
  let inHunk = false;
  let lines: string[] = [];
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) inHunk = false;
    if (line.startsWith("@@ ")) inHunk = true;
    if (inHunk && line.startsWith("-")) {
      lines.push(line.slice(1));
    } else if (lines.length && line !== "\\ No newline at end of file") {
      groups.add(collapse(lines.join("\n")));
      lines = [];
    }
  }
  if (lines.length) groups.add(collapse(lines.join("\n")));
  return groups;
}

function checkExamples(examples: Examples, diff: string | undefined, failures: string[]): boolean {
  let runnable = true;
  const seen = new Map<string, string>();
  for (const kind of exampleKinds) {
    if (!Array.isArray(examples?.[kind])) {
      failures.push(`Provide at least 2 ${kind} examples as strings.`);
      runnable = false;
      continue;
    }
    if (examples[kind].length < 2) failures.push(`Provide at least 2 ${kind} examples; received ${examples[kind].length}.`);
    for (const [i, text] of examples[kind].entries()) {
      const label = `${kind} example ${i + 1}`;
      if (typeof text !== "string") {
        failures.push(`${label} must be a string.`);
        runnable = false;
        continue;
      }
      if (text.length > 2000) failures.push(`${label} is ${text.length} characters; expected at most 2000.`);
      if (hasSecret(text)) {
        failures.push(`${label} contains a likely secret; replace it with a placeholder.`);
        runnable = false;
      }
      const original = seen.get(text);
      if (original) failures.push(`${label} duplicates ${original}; provide a distinct example.`);
      else seen.set(text, label);
    }
  }
  if (diff !== undefined && Array.isArray(examples?.invalid)) {
    const groups = removedGroups(diff);
    if (!examples.invalid.some((text) => typeof text === "string" && !groups.has(collapse(text)))) {
      failures.push("At least one invalid example must differ from every removed line group after whitespace is collapsed.");
    }
  }
  return runnable;
}

const dialects = [
  { language: "TypeScript", suffix: "ts" },
  { language: "Tsx", suffix: "tsx" },
  { language: "JavaScript", suffix: "js" },
] as const;

function testFailure(error: unknown): string {
  if (error instanceof ScarlintError && error.hint) {
    return `${error.message}\n${error.hint}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export async function parseableExamples(work: string, language: Language, examples: Examples): Promise<Examples> {
  const root = join(work, language);
  await mkdir(root, { recursive: true });
  const suffix = dialects.find((dialect) => dialect.language === language)?.suffix ?? "py";
  const ruleFile = join(root, "errors.yml");
  await writeFile(ruleFile, stringify({ id: "syntax-error", language, severity: "warning", message: "Syntax error", rule: { kind: "ERROR" } }));
  const paths = exampleKinds.flatMap((kind) => examples[kind].map((_, i) => `${kind}-${i}.${suffix}`));
  await Promise.all(exampleKinds.flatMap((kind) => examples[kind].map((code, i) => writeFile(join(root, `${kind}-${i}.${suffix}`), code))));
  const config = join(root, "sgconfig.yml");
  await writeFile(config, "ruleDirs: []\n");
  const errors = new Set((await scan(root, { ruleFile, config }, paths)).map((finding) => finding.file));
  return {
    valid: examples.valid.filter((_, i) => !errors.has(`valid-${i}.${suffix}`)),
    invalid: examples.invalid.filter((_, i) => !errors.has(`invalid-${i}.${suffix}`)),
  };
}

async function testDocument(work: string, document: RuleDocument, examples: Examples): Promise<string[]> {
  const { id, language, yaml } = document;
  const root = join(work, id);
  await mkdir(join(root, "rules"), { recursive: true });
  await mkdir(join(root, "cases"));
  await writeFile(join(root, "rules", `${id}.yml`), yaml);
  await writeFile(join(root, "cases", `${id}-test.yml`), stringify({ id, ...examples }));
  const config = join(root, "sgconfig.yml");
  await writeFile(config, "ruleDirs: [rules]\ntestConfigs: [{testDir: cases}]\n");
  const tests = await runRuleTests(config);
  if (tests.ok) return [];

  const parsed = checkRule(yaml).rule;
  if (!parsed) return [tests.output || "ast-grep reported a failing example."];
  delete parsed.files;
  delete parsed.ignores;
  const ruleFile = join(root, "diagnostic-rule.yml");
  await writeFile(ruleFile, stringify(parsed));
  const suffix = dialects.find((dialect) => dialect.language === language)?.suffix ?? "py";
  const failures: string[] = [];
  for (const kind of exampleKinds) {
    const paths = examples[kind].map((_text, i) => `${kind}-${i + 1}.${suffix}`);
    await Promise.all(paths.map((path, i) => writeFile(join(root, path), examples[kind][i]!)));
    const findings = await scan(root, { ruleFile, config }, paths);
    for (const [i, path] of paths.entries()) {
      const found = findings.find((finding) => finding.file === path);
      const label = `${kind} example ${i + 1}`;
      if (kind === "valid" && found) {
        failures.push(`${label}, line ${found.line}: expected no finding, but ${id} matched ${JSON.stringify(redact(found.text).text)}.`);
      }
      if (kind === "invalid" && !found) {
        failures.push(`${label}, starting at line 1: expected a ${id} finding, but found none.`);
      }
    }
  }
  return failures.length ? failures : [tests.output || "ast-grep reported a failing example."];
}

async function isolatedConfig(root: string, rules: string): Promise<string> {
  const config = join(root, `scarlint-${randomUUID()}.yml`);
  await writeFile(config, stringify({ ruleDirs: [rules] }), { flag: "wx" });
  return config;
}

async function writeSide(root: string, files: ChangedFile[], side: "before" | "after"): Promise<string[]> {
  await mkdir(root);
  const paths = [];
  for (const file of files) {
    const path = side === "before" ? file.oldPath : file.path;
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file[side], { flag: "wx" });
    paths.push(path);
  }
  return paths;
}

async function checkDiff(work: string, files: ChangedFile[], rules: string, failures: string[]) {
  const beforeRoot = join(work, "before");
  const afterRoot = join(work, "after");
  const beforePaths = await writeSide(beforeRoot, files, "before");
  const afterPaths = await writeSide(afterRoot, files, "after");
  const before = await scan(beforeRoot, { config: await isolatedConfig(beforeRoot, rules) }, beforePaths.filter(languageOf));
  const after = await scan(afterRoot, { config: await isolatedConfig(afterRoot, rules) }, afterPaths.filter(languageOf));
  let foundBefore = false;
  const insertionMatches: string[] = [];
  for (const file of files) {
    const afterMatches = after.filter((finding) => finding.file === file.path);
    for (const finding of before.filter((match) => match.file === file.oldPath)) {
      if (touches(finding, file.hunks.filter((hunk) => hunk.old.count > 0), "old")) {
        foundBefore = true;
      } else if (touches(finding, file.hunks, "old")) {
        const remaining = afterMatches.find((match) => match.text === finding.text);
        if (remaining) {
          insertionMatches.push(`${file.oldPath}:${finding.line} before the insertion still matches at ${file.path}:${remaining.line} after it; expected the match to vanish.`);
        } else {
          foundBefore = true;
        }
      }
    }
    for (const finding of afterMatches) {
      if (touches(finding, file.hunks, "new")) {
        failures.push(`${file.path}:${finding.line} after the change: expected no finding on changed lines, but ${finding.ruleId} matched.`);
      }
    }
  }
  if (!foundBefore) {
    const ranges = files.flatMap((file) => file.hunks.map(({ old }) => {
      const start = old.count ? old.start : Math.max(1, old.start);
      const end = old.count ? old.start + old.count - 1 : old.start + 1;
      return `${file.oldPath}:${start}${end > start ? `-${end}` : ""}`;
    }));
    failures.push(`Expected at least one before finding touching a changed old range${ranges.length ? ` (${ranges.join(", ")})` : ""}.`);
    failures.push(...insertionMatches);
  }
}

async function liveFiles(root: string, paths: string[], dest: string | undefined, notes: string[], onRead: (path: string, bytes: Buffer) => void): Promise<string[]> {
  const canonicalRoot = await realpath(root);
  const files: string[] = [];
  const directories = new Map<string, Promise<unknown>>();
  async function copy(path: string) {
    if (!safePath(path) || !languageOf(path)) return;
    const target = join(root, path);
    let bytes;
    try {
      if (!(await lstat(target)).isFile()) return;
      const local = relative(canonicalRoot, await realpath(target));
      if (!safePath(local)) return;
      bytes = await readScanFile(root, path);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        return { note: `Skipped ${JSON.stringify(redact(path).text)} in the worktree scan: unable to scan file.` };
      }
      return;
    }
    if (!bytes) return;
    if (!dest) return { path, bytes };
    const file = join(dest, path);
    const directory = dirname(file);
    let ready = directories.get(directory);
    if (!ready) {
      ready = mkdir(directory, { recursive: true });
      directories.set(directory, ready);
    }
    await ready;
    await writeFile(file, bytes, { flag: "wx" });
    return { path, bytes };
  }
  for (let index = 0; index < paths.length; index += 32) {
    const batch = await Promise.allSettled(paths.slice(index, index + 32).map(copy));
    for (const result of batch) {
      if (result.status === "rejected") throw result.reason;
      const entry = result.value;
      if (entry?.note) notes.push(entry.note);
      if (entry?.bytes) {
        onRead(entry.path, entry.bytes);
        files.push(entry.path);
      }
    }
  }
  return files;
}

type Rule = NonNullable<ReturnType<typeof checkRule>["rule"]>;

async function coverage(work: string, project: string[], rule: Rule, language: Language): Promise<boolean> {
  const paths = project.filter((path) => languageOf(path) === language);
  if (!rule.files && !rule.ignores) return paths.length > 0;
  const root = join(work, "coverage", language);
  await mkdir(root, { recursive: true });
  const directory = join(root, ".rules");
  await mkdir(directory);
  const ruleFile = join(directory, "coverage.yml");
  await writeFile(ruleFile, stringify({
    id: "scarlint-coverage", language, severity: "warning", message: "Coverage",
    rule: { kind: language === "Python" ? "module" : "program" }, files: rule.files, ignores: rule.ignores,
  }));
  const config = join(root, "sgconfig.yml");
  await writeFile(config, "ruleDirs: [.rules]\n");
  for (let i = 0; i < paths.length; i += 500) {
    const batch = paths.slice(i, i + 500);
    for (const path of batch) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), language === "Python" ? "pass\n" : ";\n");
    }
    if ((await scanPrepared(root, { config }, batch)).length) return true;
    await Promise.all(batch.map((path) => rm(join(root, path))));
  }
  return false;
}

// Only exclude a dialect when every inclusion glob has an incompatible literal suffix.
function excludesLanguage(rule: Rule, language: Language): boolean {
  return Array.isArray(rule.files) && rule.files.length > 0 && rule.files.every((glob) => {
    if (typeof glob !== "string" || /[\\{}]/.test(glob)) return false;
    const suffix = /\.[a-zA-Z0-9]+$/.exec(glob)?.[0];
    return suffix !== undefined && languageOf(`file${suffix}`) !== language;
  });
}

function rulePatterns(value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, field]) => {
    if (key === "pattern") {
      if (typeof field === "string") return [field];
      if (field && typeof field.context === "string") return [field.context];
    }
    return rulePatterns(field);
  });
}

function dialectRuleError(message: string): boolean {
  return /^\s*╰▻\s*Rule contains invalid (?:kind|pattern) matcher\./m.test(message);
}

async function requiresTypeScript(work: string, doc: RuleDocument, rule: Rule): Promise<boolean> {
  const root = join(work, "js-portability");
  await mkdir(root);
  const ruleFile = join(root, "rule.yml");
  const config = join(root, "sgconfig.yml");
  await writeFile(ruleFile, doc.yaml);
  await writeFile(config, "ruleDirs: []\n");
  await writeFile(join(root, "probe.js"), ";");
  try {
    await scan(root, { ruleFile, config }, ["probe.js"]);
  } catch (error) {
    if (error instanceof ScarlintError && dialectRuleError(error.hint ?? "")) return true;
    throw error;
  }
  const patterns = rulePatterns([rule.rule, rule.constraints, rule.utils]);
  const parsed = await parseableExamples(root, "JavaScript", { valid: [], invalid: patterns });
  return parsed.invalid.length < patterns.length;
}

async function verifyVariants(work: string, rules: string, project: string[], rule: Rule, examples: Examples,
  runnable: boolean, allLanguageVariants: boolean, created: string, source: string, hasChange: boolean,
  documents: RuleDocument[], failures: string[], notes: string[]): Promise<void> {
  const languages = new Set(project.map(languageOf));
  const variants: { id: string; language: Language }[] = [{ id: rule.id, language: rule.language }];
  if (rule.language !== "Python") {
    for (const { language, suffix } of dialects) {
      if (language !== rule.language && (allLanguageVariants || languages.has(language))) variants.push({ id: `${rule.id}-${suffix}`, language });
    }
  }
  const currentMetadata = rule.metadata;
  const metadata = {
    ...(currentMetadata && typeof currentMetadata === "object" && !Array.isArray(currentMetadata) ? currentMetadata : {}),
    scarlint: { created, source, verified: hasChange ? "diff" : "examples" },
  };
  for (const variant of variants) {
    if (variant.id !== rule.id && excludesLanguage(rule, variant.language)) continue;
    const doc = { ...variant, yaml: stringify({ ...rule, ...variant, metadata }), examples };
    let testErrors: string[] = [];
    if (runnable) {
      try {
        const parsedExamples = await parseableExamples(join(work, "syntax"), doc.language, examples);
        if (doc.id === rule.id) {
          for (const kind of exampleKinds) {
            if (parsedExamples[kind].length !== examples[kind].length) {
              testErrors.push(`Some ${kind} examples do not parse in ${doc.language}.`);
            }
          }
        } else {
          doc.examples = parsedExamples;
          if (!doc.examples.invalid.length) {
            const reason = `No ${doc.language} version: no invalid example parses in that dialect.`;
            if (await coverage(work, project, rule, doc.language) &&
                (doc.language !== "JavaScript" || !await requiresTypeScript(work, doc, rule))) {
              failures.push(`${reason} ${doc.language === "JavaScript" ? "Provide at least one invalid example without TypeScript-only syntax." : "Provide examples that parse in both TypeScript and Tsx."}`);
            } else notes.push(reason);
            continue;
          }
          if (!doc.examples.valid.length) {
            throw new ScarlintError("No valid example parses in this dialect. Provide examples that parse in both TypeScript and Tsx.");
          }
        }
        testErrors.push(...await testDocument(join(work, "tests"), doc, doc.examples));
      } catch (error) {
        testErrors = [testFailure(error)];
      }
    }
    if (testErrors.length) {
      if (doc.id !== rule.id) {
        if (doc.language === "JavaScript" && testErrors.some(dialectRuleError)) {
          notes.push("No JavaScript version: the rule uses syntax that JavaScript does not have.");
          continue;
        }
        const reason = `No ${doc.language} version: ${testErrors.join("\n")}${doc.language === "JavaScript" ? "" : "\nProvide examples that parse in both TypeScript and Tsx."}`;
        if (await coverage(work, project, rule, doc.language)) failures.push(reason);
        else notes.push(reason);
        continue;
      }
      failures.push(...testErrors.map((error) => `${doc.id} (${doc.language}): ${error}`));
      return;
    }
    await writeFile(join(rules, `${doc.id}.yml`), doc.yaml);
    documents.push(doc);
  }
}

export const verify: Verify = async ({ root, candidate, change, source, created, maxExisting = DEFAULT_MAX_EXISTING, allLanguageVariants = false }) => {
  const { rule, failures } = checkRule(candidate.ruleYaml);
  const secretRule = hasSecret(candidate.ruleYaml) || hasDecodedSecret(rule);
  if (secretRule) failures.push("Rule YAML contains a likely secret; replace it with a placeholder.");
  const runnable = checkExamples(candidate.examples, change?.diff, failures);
  const unsafe = new Set(change?.files.flatMap(({ path, oldPath }) => [path, oldPath]).filter((path) => !safePath(path)));
  for (const path of unsafe) failures.push(`Unsafe change path ${JSON.stringify(redact(path).text)}; expected a relative path without traversal.`);
  if (!rule || secretRule) return { ok: false, failures };

  const started = Date.now();
  const work = await mkdtemp(join(tmpdir(), "scarlint-verify-"));
  const documents: RuleDocument[] = [];
  const notes: string[] = [];
  let existing: Finding[] = [];
  let filesScanned = 0;
  try {
    const rules = join(work, "rules");
    await mkdir(rules);
    // Full check skips dot-prefixed directories, including vendored code in .yarn.
    const project = (await projectFiles(root)).filter((path) => safePath(path) && !path.split("/").some((part) => part.startsWith(".")));
    await verifyVariants(work, rules, project, rule, candidate.examples, runnable, allLanguageVariants, created, source, Boolean(change), documents, failures, notes);
    if (change && !unsafe.size) {
      try {
        await checkDiff(work, change.files, rules, failures);
      } catch (error) {
        failures.push(`Could not verify the diff: ${testFailure(error)}`);
      }
    }
    try {
      const scannedLanguages = new Set(documents.map(({ language }) => language));
      const snapshot = change || rule.files || rule.ignores ? join(work, "worktree") : undefined;
      if (snapshot) await mkdir(snapshot);
      const hunks = new Map<string, Hunk[]>();
      const changed = new Map(change?.files.map((file) => [file.path, file]));
      const eligible = project.filter((path) => scannedLanguages.has(languageOf(path)!));
      const paths = await liveFiles(root, eligible, snapshot, notes, (path, bytes) => {
        const file = changed.get(path);
        if (file && bytes.toString("utf8").replace(/\r\n/g, "\n") === file.after.replace(/\r\n/g, "\n")) {
          hunks.set(path, file.hunks);
        }
      });
      const scanPaths = paths;
      filesScanned = scanPaths.length;
      existing = (await scanPrepared(snapshot ?? root, { config: await isolatedConfig(snapshot ?? work, rules) }, scanPaths, true)).filter((finding) =>
        !touches(finding, hunks.get(finding.file) ?? [], "new"),
      ).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
      if (existing.length > maxExisting) {
        const samples = existing.slice(0, 10).map((finding) => `${finding.file}:${finding.line}:${finding.column}`);
        failures.push(`Rule is too broad: ${existing.length} existing findings outside changed lines; expected at most ${maxExisting}. Samples: ${samples.join(", ")}.`);
      }
    } catch (error) {
      failures.push(`Could not scan the worktree: ${testFailure(error)}`);
    }
  } catch (error) {
    failures.push(`Could not verify the rule: ${testFailure(error)}`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  if (failures.length) return { ok: false, failures };
  return {
    ok: true,
    accepted: {
      id: rule.id, message: rule.message, severity: rule.severity, documents, examples: candidate.examples,
      existing, filesScanned, scanMs: Date.now() - started, notes,
    },
  };
};

export type Snippet = string | { code: string; path?: string };

function snippetPathSafe(path: string): boolean {
  if (path.length > 200) return false;
  if (process.platform === "win32") return safePath(path) && !/[\x00-\x1f]/.test(path);
  return Boolean(path) && !path.includes("\0") && !isAbsolute(path) && !/^(?:[a-z]:[\\/]|\\)/i.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..");
}

function neutralPath(document: RuleDocument): string {
  const suffix = dialects.find((entry) => entry.language === document.language)?.suffix ?? "py";
  const files = checkRule(document.yaml).rule?.files;
  for (const glob of Array.isArray(files) ? files : []) {
    if (typeof glob !== "string") continue;
    const folder = glob.split("/").slice(0, -1).filter((part) => part !== "**")
      .map((part) => part.replace(/\*/g, "snippet").replace(/\?/g, "x")).join("/");
    const path = `${folder ? folder + "/" : ""}snippet.${suffix}`;
    if (snippetPathSafe(path)) return path;
  }
  return `snippet.${suffix}`;
}

async function scanSnippet(documents: RuleDocument[], snippet: Snippet) {
  const code = typeof snippet === "string" ? snippet : snippet.code;
  const requested = typeof snippet === "string" ? undefined : snippet.path;
  const path = requested && snippetPathSafe(requested) ? (process.platform === "win32" ? requested.replace(/\\/g, "/") : requested) : neutralPath(documents[0]!);
  const document = documents.find((entry) => entry.language === languageOf(path));
  if (!document) return { path, code, covered: false, parsed: true, matched: false };
  const work = await mkdtemp(join(tmpdir(), "scarlint-snippet-"));
  try {
    const parsed = await parseableExamples(work, document.language, { valid: [code], invalid: [] });
    if (!parsed.valid.length) return { path, code, covered: true, parsed: false, matched: false };
    const root = join(work, "source");
    const rules = join(work, "rules");
    await mkdir(rules);
    await writeFile(join(rules, "rule.yml"), document.yaml);
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, code, { flag: "wx" });
    const config = await isolatedConfig(root, rules);
    const matched = (await scan(root, { config }, [path])).length > 0;
    return { path, code, covered: true, parsed: true, matched };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function independentCheck(documents: RuleDocument[], examples: Record<"valid" | "invalid", Snippet[]>): Promise<string[]> {
  const failures: string[] = [];
  for (const kind of exampleKinds) {
    let parseable = 0;
    for (const snippet of examples[kind]) {
      const result = await scanSnippet(documents, snippet);
      if (!result.parsed) continue;
      parseable++;
      const label = ` (${result.path}): ${JSON.stringify(redact(result.code).text.slice(0, 300))}`;
      if (!result.covered && kind === "invalid") failures.push("Violates but language is not covered" + label);
      else if (result.matched !== (kind === "invalid")) failures.push((kind === "invalid" ? "Violates but unmatched" : "Obeys but matched") + label);
    }
    if (parseable < 2) failures.push("Too few parseable " + kind + " snippets.");
  }
  return failures;
}

export async function checkFitClaim(documents: RuleDocument[], code: string, flagsAllowed: boolean, path?: string): Promise<"confirmed" | "refuted" | "unevaluable"> {
  if (hasSecret(code) || (path !== undefined && !snippetPathSafe(path))) return "unevaluable";
  try {
    const result = await scanSnippet(documents, path === undefined ? code : { code, path });
    if (!result.parsed || !result.covered) return "unevaluable";
    return result.matched === flagsAllowed ? "confirmed" : "refuted";
  } catch {
    return "unevaluable";
  }
}

import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { runRuleTests } from "./astgrep.js";
import { trackedFiles } from "./git.js";
import { ask, sanitizeTerminal } from "./review.js";
import { atomicWrite, configuredRuleFiles, forgetHits, isLanguageVariant, listRules, loadDocuments, missing, object, readOptional, requireId, safePath } from "./store.js";
import { ScarlintError } from "./types.js";

async function testsPass(yaml: string, tests: string | undefined): Promise<boolean> {
  if (tests === undefined) return false;
  const root = await mkdtemp(join(tmpdir(), "scarlint-prune-"));
  try {
    await mkdir(join(root, "rules"));
    await mkdir(join(root, "tests"));
    const config = join(root, "sgconfig.yml");
    await atomicWrite(config, stringify({ ruleDirs: ["rules"], testConfigs: [{ testDir: "tests" }] }));
    await atomicWrite(join(root, "rules/rule.yml"), yaml);
    await atomicWrite(join(root, "tests/rule-test.yml"), tests);
    try {
      return (await runRuleTests(config)).ok;
    } catch (error) {
      if (error instanceof ScarlintError && error.message === "ast-grep test failed (exit 8)") return false;
      throw error;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function fileGlob(glob: string): RegExp {
  let expression = "^";
  let braces = 0;
  for (const token of glob.match(/\*\*\/|\*\*|\[[^\]]+\]|\\.|./gs) ?? []) {
    switch (token) {
      case "**/": expression += "(?:.*/)?"; break;
      case "**": expression += ".*"; break;
      case "*": expression += "[^/]*"; break;
      case "?": expression += "[^/]"; break;
      case "{": expression += "(?:"; braces++; break;
      case "}": expression += braces ? ")" : "\\}"; if (braces) braces--; break;
      case ",": expression += braces ? "|" : ","; break;
      default:
        expression += token.startsWith("[") && token.endsWith("]")
          ? token.replace(/^\[!/, "[^")
          : token.replace(/^\\(?=.)/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(expression + ")".repeat(braces) + "$");
}

export const defaultPruneDays = 90;

async function removal(root: string, file: string, documents: Awaited<ReturnType<typeof loadDocuments>>, ids: Set<string>) {
  const kept = documents.filter(doc => {
    const id = doc.get("id");
    return doc.errors.length || typeof id !== "string" || !ids.has(id);
  });
  const content = kept.map(doc => doc.toString().replace(/^---\r?\n/, "")).join("---\n");
  const tests = await Promise.all([...ids].map(async id => {
    requireId(id);
    const file = `.scarlint/tests/${id}-test.yml`;
    const path = await safePath(root, file);
    const stat = await lstat(path).catch(error => { if (!missing(error)) throw error; });
    if (stat && !stat.isFile()) throw new ScarlintError(`Expected a regular file at ${file}.`);
    return file;
  }));
  return async () => {
    const path = await safePath(root, file);
    if (kept.length) {
      await atomicWrite(path, content);
      console.log(sanitizeTerminal(`Changed ${file}`));
    } else {
      await rm(path);
      console.log(sanitizeTerminal(`Deleted ${file}`));
    }
    await forgetHits(root, ids);
    for (const test of tests) {
      try {
        await rm(await safePath(root, test));
        console.log(sanitizeTerminal(`Deleted ${test}`));
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
  };
}

export async function removeRules(root: string, ids: string[]): Promise<void> {
  const rules = await listRules(root);
  const existing = new Set(rules.map(rule => rule.id));
  if (ids.some(id => !existing.has(id))) {
    const external = new Map<string, string>();
    for (const file of await configuredRuleFiles(root)) {
      for (const doc of await loadDocuments(root, file)) {
        const id = doc.get("id");
        if (!doc.errors.length && typeof id === "string") external.set(id, file);
      }
    }
    const available = [...new Set([...existing, ...external.keys()])].sort().join(", ");
    const errors = [...new Set(ids)].filter(id => !existing.has(id)).map(id => {
      const file = external.get(id);
      return file ? `Rule ${id} is in ${file} and must be edited by hand.`
        : `Unknown rule ${JSON.stringify(id)}. Saved rule IDs: ${available || "(none)"}.`;
    });
    throw new ScarlintError(errors.join(" "));
  }
  const selected = new Map<string, Set<string>>();
  for (const rule of rules) {
    if (!ids.includes(rule.id) && !rules.some(base => ids.includes(base.id) && isLanguageVariant(rule, base))) continue;
    const inFile = selected.get(rule.file) ?? new Set<string>();
    inFile.add(rule.id);
    selected.set(rule.file, inFile);
  }
  const changes = [];
  for (const [file, ids] of selected) changes.push(await removal(root, file, await loadDocuments(root, file), ids));
  for (const apply of changes) await apply();
  console.log("Commit this change so that everyone gets it.");
}

export async function prune(root: string, options: { days: number; apply: boolean; yes: boolean }): Promise<void> {
  if (options.apply && !options.yes && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new ScarlintError("Non-interactive prune --apply requires --yes.", undefined, 2);
  }
  const tracked = await trackedFiles(root);
  const rules = await listRules(root);
  const cutoff = Date.now() - options.days * 86_400_000;
  let listed = 0;
  for (const file of new Set(rules.map((rule) => rule.file))) {
    const documents = await loadDocuments(root, file);
    const removed = new Set<string>();
    for (const doc of documents) {
      if (doc.errors.length) continue;
      const id: unknown = doc.get("id");
      const rule = rules.find((rule) => rule.file === file && rule.id === id);
      const meta = object(object(doc.toJS()?.metadata)?.scarlint);
      if (!rule || !meta || !/^[a-z][a-z0-9-]*$/.test(rule.id)) continue;
      const testFile = await safePath(root, `.scarlint/tests/${rule.id}-test.yml`);
      const reasons = [];
      if (!await testsPass(doc.toString(), await readOptional(testFile))) reasons.push("tests fail");
      const globs = rule.files.map(fileGlob);
      if (globs.length && !tracked.some((path) => globs.some((glob) => glob.test(path)))) {
        reasons.push("files globs match no tracked file");
      }
      if (rule.created && Date.parse(rule.created) < cutoff && rule.hits === 0) {
        reasons.push(`created ${rule.created}, never triggered on this machine (limit ${options.days} days)`);
      }
      if (reasons.length) listed++;
      if (reasons.length) console.log(sanitizeTerminal(`${rule.id}  ${reasons.join(", ")}`));
      if (reasons.length && options.apply && (options.yes || /^y$/i.test((await ask(`Remove ${rule.id}? [y/N] `)).trim()))) {
        removed.add(rule.id);
      }
    }
    if (removed.size) await (await removal(root, file, documents, removed))();
  }
  if (!listed) console.log(`Nothing to prune. Age limit: ${options.days} days (change it with --days).`);
  else if (!options.apply) console.log("Nothing was removed. Add --apply to remove these rules.");
}

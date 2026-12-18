import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { runRuleTests } from "./astgrep.js";
import { trackedFiles } from "./git.js";
import { ask, sanitizeTerminal } from "./review.js";
import { atomicWrite, listRules, loadDocuments, object, readOptional, safePath } from "./store.js";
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
    const removed: string[] = [];
    const kept = [];
    for (const doc of documents) {
      const id: unknown = doc.get("id");
      const rule = rules.find((rule) => rule.file === file && rule.id === id);
      const meta = object(object(doc.toJS()?.metadata)?.scarlint);
      if (!rule || !meta || !/^[a-z][a-z0-9-]*$/.test(rule.id)) {
        kept.push(doc);
        continue;
      }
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
        removed.push(testFile);
      } else {
        kept.push(doc);
      }
    }
    if (!removed.length) continue;
    const path = await safePath(root, file);
    if (kept.length) await atomicWrite(path, kept.map((doc) => doc.toString().replace(/^---\r?\n/, "")).join("---\n"));
    else await rm(path);
    for (const testFile of removed) await rm(testFile, { force: true });
  }
  if (!listed) console.log("Nothing to prune.");
  else if (!options.apply) console.log("Nothing was removed. Add --apply to remove these rules.");
}

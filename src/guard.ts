import { isDeepStrictEqual } from "node:util";
import { resolve } from "node:path";
import { stringify } from "yaml";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { Finding } from "./types.js";
import { ignoreCase, normalizeDir, scanDirectories } from "./guard-inputs.js";
import { state, guardFinding, type State, type InstalledRule } from "./guard-state.js";

export { guardTriggered } from "./guard-inputs.js";
export { guardFinding } from "./guard-state.js";
export type { InstalledRule } from "./guard-state.js";

const severity = ["off", "hint", "info", "warning", "error"];
const fields = ["rule", "constraints", "utils", "language"];
const relevant = (rule: InstalledRule) => Object.fromEntries([...fields, "severity", "files", "ignores"].map(key => [key, rule.document[key]]));
const equal = isDeepStrictEqual;

function compare(before: State, after: State) {
  const warnings: Finding[] = [];
  const changes: InstalledRule[] = [];
  const renames = new Map<string, string[]>();
  if (after.invalid.has("sgconfig.yml")) return { warnings, changes, renames };
  const remaining = [...after.rules];
  const unmatched = before.rules.filter(old => {
    const index = remaining.findIndex(rule => rule.id === old.id && equal(relevant(old), relevant(rule)));
    if (index < 0) return true;
    remaining.splice(index, 1);
    return false;
  });
  for (const old of unmatched) {
    const index = remaining.findIndex(rule => rule.id === old.id);
    const next = index < 0 ? undefined : remaining.splice(index, 1)[0];
    const messages: string[] = [];
    if (!next) {
      if (after.invalid.has(old.file)) continue;
      const renamed = remaining.findIndex(rule => !before.rules.some(prev => prev.id === rule.id) && equal(relevant(old), relevant(rule)));
      if (renamed >= 0) {
        const [rule] = remaining.splice(renamed, 1);
        renames.set(old.id, [...new Set([...(renames.get(old.id) ?? []), rule!.id])]);
        continue;
      }
      messages.push("removed");
    } else {
      const a = old.document, b = next.document;
      if (severity.indexOf(String(b.severity ?? "hint")) < severity.indexOf(String(a.severity ?? "hint"))) messages.push(`severity ${a.severity ?? "hint"} -> ${b.severity ?? "hint"}`);
      if ((b.files !== undefined && !equal(a.files, b.files)) ||
          (Array.isArray(b.ignores) && b.ignores.some(ignore => !Array.isArray(a.ignores) || !a.ignores.includes(ignore)))) messages.push("scope changed");
      if (fields.some(key => !equal(a[key], b[key]))) messages.push("rule changed");
    }
    if (messages.length) {
      changes.push(old);
      for (const message of messages) warnings.push(guardFinding(next?.file ?? old.file, `${old.id}: ${message}.`));
    }
  }
  const utilities = [...after.utils].filter(([file]) => !before.invalid.has(file)).flatMap(([, docs]) => docs as unknown[]);
  const sameUtilities = [...before.utils].filter(([file]) => !after.invalid.has(file)).flatMap(([, docs]) => docs as unknown[]).every(doc => {
    const index = utilities.findIndex(next => equal(doc, next));
    if (index < 0) return false;
    utilities.splice(index, 1);
    return true;
  });
  if (!sameUtilities || utilities.length) warnings.push(guardFinding("sgconfig.yml", "utility rules changed"));
  if (!after.present || !equal(before.config.languageGlobs, after.config.languageGlobs) || ["ruleDirs", "utilDirs"].some(key => {
    const a = before.config[key], b = after.config[key];
    return Array.isArray(a) && a.some(dir => !Array.isArray(b) || !b.some(next => normalizeDir(next) === normalizeDir(dir)));
  })) warnings.push(guardFinding("sgconfig.yml", "scan settings changed"));
  for (const file of new Set([...before.links.keys(), ...after.links.keys()])) {
    if (before.links.get(file) !== after.links.get(file)) warnings.push(guardFinding(file, "Rule input submodule or symbolic link changed."));
  }
  return { warnings, changes, renames };
}

export async function ruleChanges(root: string, base: string, head?: string, baseFolder?: string, untracked?: string[]) {
  const temp = await mkdtemp(resolve(tmpdir(), "scarlint-guard-"));
  try {
    const warnings: Finding[] = [], stagedWarnings: Finding[] = [], currentWarnings: Finding[] = [];
    const folder = baseFolder ?? resolve(temp, "base");
    const results = await Promise.allSettled([
      state(root, base, warnings, folder),
      untracked ? Promise.resolve(undefined) : state(root, head, stagedWarnings, resolve(temp, "after")),
      head ? Promise.resolve(undefined) : state(root, undefined, currentWarnings, root, untracked ? { base, untracked } : true),
    ] as const);
    const [beforeResult, afterResult, workingResult] = results;
    if (beforeResult.status === "rejected") throw beforeResult.reason;
    if (afterResult.status === "rejected") throw afterResult.reason;
    if (workingResult.status === "rejected") throw workingResult.reason;
    const { value: before } = beforeResult;
    const { value: after } = afterResult;
    const { value: working } = workingResult;
    if (!before.present) return { present: false, warnings: [], renames: new Map<string, string[]>(), blocked: new Set<string>() };
    if (before.invalid.size) return { present: false, warnings, renames: new Map<string, string[]>(), blocked: new Set<string>() };
    const blocked = new Set([...before.blocked, ...(after?.blocked ?? []), ...(working?.blocked ?? [])]);
    const insensitive = await ignoreCase(root);
    const fold = (value: string) => insensitive ? value.toLowerCase() : value;
    for (const snapshot of [before, after, working].filter(s => s !== undefined)) {
      const excluded = (file: string) => [...blocked].some(dir => dir === "." || fold(file) === fold(dir) || fold(file).startsWith(fold(dir) + "/"));
      snapshot.rules = snapshot.rules.filter(rule => !excluded(rule.file));
      for (const file of snapshot.utils.keys()) if (excluded(file)) snapshot.utils.delete(file);
    }
    if (blocked.size) {
      await writeFile(resolve(folder, "sgconfig.yml"), stringify(scanDirectories(before.config, blocked, fold)));
    }
    if (!after && working) {
      const current = compare(before, working);
      return { ...current, present: true, warnings: [...warnings, ...currentWarnings, ...current.warnings], blocked, before, after: working };
    }
    if (!after) throw new Error("Missing rule comparison snapshot.");
    const staged = compare(before, after);
    staged.warnings.unshift(...stagedWarnings);
    const current = working ? compare(before, working) : staged;
    for (const finding of [...currentWarnings, ...current.warnings]) {
      if (!staged.warnings.some(f => equal(f, finding))) staged.warnings.push({ ...finding, message: finding.message + " (not staged)" });
    }
    return { ...staged, present: true, warnings: [...warnings, ...staged.warnings], blocked, before, after, renames: current.renames };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

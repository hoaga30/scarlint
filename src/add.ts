import { parseDocument } from "yaml";
import { languageOf } from "./astgrep.js";
import { projectFiles } from "./git.js";
import { sanitizeTerminal } from "./review.js";
import { starterRules, type StarterRule } from "./starter.js";
import { listRules, saveRule } from "./store.js";
import { ScarlintError, type Language } from "./types.js";
import { DEFAULT_MAX_EXISTING, verify } from "./verify.js";

export function fields(rule: StarterRule) {
  const doc = parseDocument(rule.candidate.ruleYaml);
  const id = doc.get("id");
  const message = doc.get("message");
  if (typeof id !== "string" || typeof message !== "string") {
    throw new ScarlintError("Starter rule is missing an id or message.");
  }
  return { ...rule, id, message };
}

function matchesGroup(group: StarterRule["group"], languages: ReadonlySet<Language | null>): boolean {
  if (group === "python") return languages.has("Python");
  return languages.has("TypeScript") || languages.has("Tsx") || languages.has("JavaScript");
}

export async function addRules(root: string, ids: string[], all: boolean, created: string): Promise<number> {
  const rules = starterRules.map(fields);
  if (!all && !ids.length) {
    console.log("ID  GROUP  MESSAGE");
    for (const { id, group, message } of rules) {
      console.log(sanitizeTerminal(`${id}  ${group}  ${message}`));
    }
    console.log("Add one rule with npx scarlint add <id>, or add every rule for detected languages with npx scarlint add --all.");
    return 0;
  }
  const catalog = new Set(rules.map(({ id }) => id));
  const unknown = ids.filter((id) => !catalog.has(id));
  if (unknown.length) {
    throw new ScarlintError(`Unknown starter rule ${unknown.map((id) => JSON.stringify(id)).join(", ")}.`,
      "Run npx scarlint add to list starter rules.", 2);
  }
  const languages = new Set(all ? (await projectFiles(root)).map(languageOf) : []);
  const wanted = new Set(ids);
  const selected = rules.filter(({ id, group }) => all ? matchesGroup(group, languages) : wanted.has(id));
  if (!selected.length) {
    console.log("No TypeScript, JavaScript or Python files were found. Run npx scarlint add <id> to add a rule anyway.");
    return 0;
  }
  const installed = new Set((await listRules(root)).map((rule) => rule.id));
  const verified = [];
  for (let index = 0; index < selected.length; index += 4) {
    verified.push(...await Promise.allSettled(selected.slice(index, index + 4).map(({ id, candidate }) =>
      installed.has(id) ? undefined : verifyStarter(root, candidate, created),
    )));
  }
  let exitCode = 0;
  let saved = false;
  for (const [index, { id }] of selected.entries()) {
    try {
      const verification = verified[index]!;
      if (verification.status === "rejected") throw verification.reason;
      const result = verification.value;
      if (!result) {
        console.log(sanitizeTerminal(`${id} is already installed.`));
        continue;
      }
      if (!result.ok) {
        console.error(sanitizeTerminal([id, ...result.failures].join("\n")));
        exitCode = 5;
        continue;
      }
      const count = result.accepted.existing.length;
      if (all && count > DEFAULT_MAX_EXISTING) {
        console.log(sanitizeTerminal(`${id}: ${count} existing matches. Run npx scarlint add ${id} to add it anyway.`));
        continue;
      }
      await saveRule(root, result.accepted, { exactId: true });
      console.log(sanitizeTerminal(`added ${id}${count > 0 ? `, ${count} existing match${count === 1 ? "" : "es"}` : ""}`));
      saved = true;
    } catch (error) {
      console.error(sanitizeTerminal(`${id}: ${error instanceof Error ? error.message : String(error)}`));
      if (!exitCode) exitCode = 1;
    }
  }
  if (saved) console.log("Rules saved in .scarlint/rules.");
  return exitCode;
}

export function verifyStarter(root: string, candidate: StarterRule["candidate"], created: string, source = "starter") {
  return verify({ root, candidate, source, created, maxExisting: Infinity, allLanguageVariants: true });
}
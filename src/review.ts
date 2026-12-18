import { redact } from "./redact.js";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseDocument } from "yaml";
import { atomicWrite, ensureLayout, object, readOptional, requireId, safePath, saveRule } from "./store.js";
import { ScarlintError, type AcceptedCandidate, type ChangeSet } from "./types.js";
import { DEFAULT_MAX_EXISTING, verify } from "./verify.js";

export function sanitizeTerminal(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function editorArgs(command: string): string[] {
  const args: string[] = [];
  let quote = "";
  let arg = "";
  let started = false;
  for (let index = 0; index < command.length; index++) {
    const char = command.charAt(index);
    const next = command.charAt(index + 1);
    if (char === "\\" && next && (next === quote || (!quote && /[\s'"]/.test(next)))) {
      arg += next;
      index++;
    } else if (quote === char) {
      quote = "";
    } else if (!quote && (char === "'" || char === '"')) {
      quote = char;
    } else if (!quote && /\s/.test(char)) {
      if (started) args.push(arg);
      started = false;
      arg = "";
      continue;
    } else {
      arg += char;
    }
    started = true;
  }
  if (started) args.push(arg);
  if (quote || !args[0]) throw new ScarlintError("Invalid editor command.", "Check VISUAL or EDITOR.");
  return args;
}

async function edit(yaml: string): Promise<string> {
  const [program, ...args] = editorArgs(process.env.VISUAL || process.env.EDITOR || (process.platform === "win32" ? "notepad" : "vi"));
  if (!program) throw new ScarlintError("Missing editor program.");
  const temp = await mkdtemp(join(tmpdir(), "scarlint-edit-"));
  const file = join(temp, "rule.yml");
  try {
    await writeFile(file, yaml);
    await new Promise<void>((resolve, reject) => {
      const process = spawn(program, [...args, file], { cwd: temp, stdio: "inherit", shell: false });
      process.once("error", reject);
      process.once("close", (code) => code === 0 ? resolve() : reject(new ScarlintError("Editor failed.")));
    });
    return await readFile(file, "utf8");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export function ask(question: string): Promise<string> {
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  return reader.question(question).finally(() => reader.close());
}

export const quoteReviewText = (text: string) => sanitizeTerminal(redact(text).text.replace(/\r\n?/g, "\n")).split(/[\n\u2028\u2029]/).map(line => "  | " + line).join("\n");

function show(accepted: AcceptedCandidate): void {
  const lines = [
    ...accepted.notes.map(quoteReviewText),
    quoteReviewText(accepted.message),
    ...accepted.documents.map((doc) => quoteReviewText(doc.yaml)),
    `Scanned ${accepted.filesScanned} files in ${accepted.scanMs} ms. Existing matches: ${accepted.existing.length}`,
    ...accepted.existing.slice(0, 10).map((f) => quoteReviewText(`${f.file}:${f.line}:${f.column}  ${f.ruleId}  ${f.message}\n${f.text}`)),
    ...(accepted.existing.length > 10 ? [`... and ${accepted.existing.length - 10} more`] : []),
  ];
  console.log(sanitizeTerminal(lines.join("\n")));
}

function provenance(yaml: string) {
  const document = parseDocument(yaml);
  const created = document.getIn(["metadata", "scarlint", "created"]);
  const source = document.getIn(["metadata", "scarlint", "source"]);
  return {
    created: typeof created === "string" && /^\d{4}-\d{2}-\d{2}$/.test(created)
      ? created : new Date().toISOString().slice(0, 10),
    source: typeof source === "string" && /^(?:commit [a-f0-9]+|worktree|staged|description|starter|import)$/.test(source)
      ? source : "description",
  };
}

/** The diff is gone by accept time; keep the fact that it was checked when the rule was learned. */
function keepVerified(accepted: AcceptedCandidate, original: string): AcceptedCandidate {
  const path = ["metadata", "scarlint", "verified"];
  if (parseDocument(original).getIn(path) !== "diff") return accepted;
  return {
    ...accepted,
    documents: accepted.documents.map((entry) => {
      const document = parseDocument(entry.yaml);
      document.setIn(path, "diff");
      return { ...entry, yaml: document.toString() };
    }),
  };
}

async function pending(root: string, accepted: AcceptedCandidate, exactId = false): Promise<number> {
  requireId(accepted.id);
  await ensureLayout(root);
  for (let index = 1; ; index++) {
    const id = index === 1 ? accepted.id : `${accepted.id}-${index}`;
    try {
      await atomicWrite(await safePath(root, `.scarlint/pending/${id}.json`), JSON.stringify({ ...accepted, exactId }, (_, value) => typeof value === "string" ? redact(value).text : value, 2) + "\n", true);
      console.log(`Not installed yet. Review the rule above, then run: npx scarlint accept ${id}`);
      return 3;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

export async function review(
  root: string, initial: AcceptedCandidate, options: { yes: boolean; allowExisting: boolean; change?: ChangeSet; importing?: boolean; instruction?: string; exactId?: boolean; onSave?: (id: string) => void },
): Promise<number> {
  let accepted = initial;
  for (;;) {
    if (options.instruction) console.log(quoteReviewText(options.instruction));
    show(accepted);
    if (options.yes) {
      if (options.importing && (accepted.independentFailed || accepted.fitFailed || accepted.existing.length > DEFAULT_MAX_EXISTING)) return pending(root, accepted, options.exactId);
      if (accepted.existing.length && !options.allowExisting) {
        throw new ScarlintError("Existing matches require --allow-existing with --yes.");
      }
      break;
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) return pending(root, accepted, options.exactId);
    const answer = (await ask("Save, discard, or edit? [y/n/e] ")).trim().toLowerCase();
    if (answer === "n" || !answer) return 0;
    if (answer === "y") break;
    if (answer !== "e") continue;
    const original = accepted.documents[0]?.yaml;
    if (!original) throw new ScarlintError("Missing rule document.");
    let edited = original;
    for (;;) {
      edited = await edit(edited);
      const result = await verify({
        root, ...provenance(original), ...(options.importing ? { maxExisting: Infinity } : {}), ...(options.change ? { change: options.change } : {}),
        candidate: { ruleYaml: edited, examples: accepted.documents[0]?.examples ?? accepted.examples },
      });
      if (result.ok) {
        accepted = result.accepted;
        break;
      }
      console.error(sanitizeTerminal(result.failures.join("\n")));
      const retry = (await ask("Edit again? [y/N] ")).trim().toLowerCase();
      if (retry !== "y") return 5;
    }
  }
  const files = await saveRule(root, accepted, options.exactId ? { exactId: true } : undefined);
  for (const file of files) console.log(sanitizeTerminal(file));
  options.onSave?.(files[0]!.split("/").pop()!.replace(/\.yml$/, ""));
  return 0;
}

export async function accept(root: string, id?: string): Promise<number> {
  const dir = await safePath(root, ".scarlint/pending");
  if (id === undefined) {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isFile() && /^[a-z][a-z0-9-]*\.json$/.test(entry.name)) console.log(entry.name.slice(0, -5));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return 0;
  }
  requireId(id);
  const file = await safePath(root, `.scarlint/pending/${id}.json`);
  const source = await readOptional(file);
  if (source === undefined) throw new ScarlintError(`No pending candidate named ${id}.`);
  let value: Record<string, unknown> | undefined;
  try {
    value = object(JSON.parse(source));
  } catch {
    throw new ScarlintError("Invalid pending candidate JSON.");
  }
  const yaml = Array.isArray(value?.documents) ? object(value.documents[0])?.yaml : undefined;
  const primary = Array.isArray(value?.documents) ? object(value.documents[0]) : undefined;
  const examples = object(primary?.examples ?? value?.examples);
  const strings = (input: unknown): input is string[] =>
    Array.isArray(input) && input.every((entry) => typeof entry === "string");
  if (typeof yaml !== "string" || !strings(examples?.valid) || !strings(examples?.invalid)) {
    throw new ScarlintError("Invalid pending candidate.");
  }
  const result = await verify({
    root, ...provenance(yaml), allLanguageVariants: value?.exactId === true, ...(provenance(yaml).source === "import" ? { maxExisting: Infinity } : {}),
    candidate: { ruleYaml: yaml, examples: { valid: examples.valid, invalid: examples.invalid } },
  });
  if (!result.ok) {
    console.error(sanitizeTerminal(result.failures.join("\n")));
    return 5;
  }
  if (value?.exactId === true && Array.isArray(value.documents)) {
    const expected = value.documents.map((entry) => object(entry)?.id);
    if (expected.some((id) => !result.accepted.documents.some((doc) => doc.id === id))) {
      console.error("A queued starter variant no longer verifies.");
      return 5;
    }
    result.accepted.documents = result.accepted.documents.filter((doc) => expected.includes(doc.id));
  }
  await review(root, keepVerified(result.accepted, yaml), { yes: true, allowExisting: true, exactId: value?.exactId === true });
  await rm(file);
  return 0;
}

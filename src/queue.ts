import { lstat, readdir, rm } from "node:fs/promises";
import { atomicWrite, missing, object, readOptional, requireId, safePath } from "./store.js";
import { checkRule } from "./schema.js";
import { parseDocument } from "yaml";
import { redact } from "./redact.js";
import { ScarlintError, type AcceptedCandidate } from "./types.js";

export interface Instruction {
  file: string;
  line: number;
  sentence: string;
  description: string;
  heading?: string;
  context?: string;
}
export type Queued = AcceptedCandidate & { exactId?: boolean; instruction?: Instruction };
type Decision = Omit<Instruction, "line" | "context"> & { date: string };
export const normalize = (text: string) => redact(text.trim().replace(/\s+/g, " ")).text;

export async function pendingIds(root: string): Promise<string[]> {
  try {
    return (await readdir(await safePath(root, ".scarlint/pending")))
      .filter(name => name.endsWith(".json")).map(name => name.slice(0, -5)).sort();
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

export async function pendingFile(root: string, id: string): Promise<string> {
  requireId(id);
  return safePath(root, `.scarlint/pending/${id}.json`);
}

export const sentenceKey = (entry: Pick<Instruction, "file" | "heading" | "sentence">) =>
  JSON.stringify([redact(entry.file).text, normalize(entry.heading ?? ""), normalize(entry.sentence)]);

async function regularSource(file: string): Promise<string | undefined> {
  const stat = await lstat(file).catch(error => {
    if (!missing(error)) throw error;
  });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error("Expected a regular file.");
  return readOptional(file);
}

const strings = (value: unknown) => Array.isArray(value) && value.every(entry => typeof entry === "string");
const examples = (value: unknown) => strings(object(value)?.valid) && strings(object(value)?.invalid);
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value);
const fields = (value: unknown, keys: string[]) => keys.every(key => typeof object(value)?.[key] === "string");

export async function loadPending(root: string, id: string, expected?: string): Promise<Queued & { source: string }> {
  const file = await pendingFile(root, id);
  let source: string | undefined;
  try {
    source = await regularSource(file);
  } catch {
    throw new ScarlintError(`Pending candidate ${id} cannot be read.`);
  }
  if (source === undefined) throw new ScarlintError(`No pending candidate named ${id}.`);
  if (expected !== undefined && source !== expected) throw new ScarlintError(`Pending candidate ${id} changed since review.`);
  try {
    const v = object(JSON.parse(source));
    if (!v || !Array.isArray(v.documents) || !v.documents.length) throw new Error();
    let base: NonNullable<ReturnType<typeof checkRule>["rule"]> | undefined;
    const documents = v.documents.map(raw => {
      const doc = object(raw);
      if (!doc || typeof doc.yaml !== "string" || !examples(doc.examples ?? v.examples)) throw new Error();
      const { rule } = checkRule(doc.yaml, base);
      if (!rule || (doc.id !== undefined && doc.id !== rule.id) ||
          (doc.language !== undefined && doc.language !== rule.language)) throw new Error();
      base ??= rule;
      return { ...doc, id: rule.id, language: rule.language, yaml: doc.yaml };
    });
    if (!documents.every(doc => fields(doc, ["id", "language", "yaml"]))) throw new Error();
    const primary = parseDocument(documents[0]!.yaml);
    const candidate = {
      id: primary.get("id"), message: primary.get("message"), severity: primary.get("severity"),
      existing: [], notes: [], filesScanned: 0, scanMs: 0,
      examples: object(v.documents[0])?.examples ?? v.examples, ...v, documents, source,
    };
    if (!fields(candidate, ["id", "message", "severity"]) || !examples(candidate.examples) ||
        !strings(candidate.notes) || !number(candidate.filesScanned) || !number(candidate.scanMs) ||
        !Array.isArray(candidate.existing) || !candidate.existing.every(f =>
          fields(f, ["file", "ruleId", "message", "severity", "text"]) &&
          ["line", "column", "endLine"].every(key => number(object(f)?.[key])))) throw new Error();
    for (const key of ["exactId", "independentFailed", "fitFailed"])
      if (v[key] !== undefined && typeof v[key] !== "boolean") throw new Error();
    if (v.instruction !== undefined) {
      const i = object(v.instruction);
      if (!i || !fields(i, ["file", "sentence", "description"]) || !number(i.line) ||
          ["heading", "context"].some(key => i[key] !== undefined && typeof i[key] !== "string")) throw new Error();
    }
    return candidate as unknown as Queued & { source: string };
  } catch {
    throw new ScarlintError(`Pending candidate ${id} cannot be read.`);
  }
}

export async function decisions(root: string): Promise<Decision[]> {
  const file = await safePath(root, ".scarlint/discarded.json");
  try {
    const source = await regularSource(file);
    if (source === undefined) return [];
    const values: unknown = JSON.parse(source);
    if (!Array.isArray(values) || !values.every(v => v && ["file", "sentence", "description", "date"].every(k => typeof v[k] === "string") && (v.heading === undefined || typeof v.heading === "string") && /^\d{4}-\d{2}-\d{2}$/.test(v.date))) throw new Error();
    return values.map(({file, heading, sentence, description, date}) => ({file, heading: heading ?? "", sentence, description, date}));
  } catch {
    throw new ScarlintError("Cannot read .scarlint/discarded.json.");
  }
}

export async function discard(root: string, ids: string[], expected?: string): Promise<number> {
  const entries = await Promise.all(ids.map(id => loadPending(root, id, expected)));
  const file = await safePath(root, ".scarlint/discarded.json");
  const previous = await decisions(root);
  const next = new Map<string, Decision>();
  for (const entry of previous) {
    const clean = { file: redact(entry.file).text, heading: normalize(entry.heading ?? ""),
      sentence: normalize(entry.sentence), description: redact(entry.description).text, date: redact(entry.date).text };
    if (!next.has(sentenceKey(clean))) next.set(sentenceKey(clean), clean);
  }
  for (const { instruction } of entries) {
    if (!instruction) continue;
    const entry = { file: redact(instruction.file).text,
      heading: normalize(instruction.heading ?? ""), sentence: normalize(instruction.sentence), description: redact(instruction.description).text,
      date: new Date().toISOString().slice(0, 10) };
    if (!next.has(sentenceKey(entry))) next.set(sentenceKey(entry), entry);
  }
  const sorted = [...next.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, entry]) => entry);
  const serialized = JSON.stringify(sorted, null, 2) + "\n";
  const original = await readOptional(file);
  if ((sorted.length || original !== undefined) && serialized !== original) {
    await atomicWrite(file, serialized);
  }
  for (const id of new Set(ids)) await rm(await pendingFile(root, id), { force: true });
  return 0;
}

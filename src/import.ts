import { decisions, loadPending, normalize, pendingIds, sentenceKey } from "./queue.js";
import { independentCheck, checkFitClaim } from "./verify.js";
import { readFile, readdir, lstat, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fields, verifyStarter } from "./add.js";
import { resolveAgent } from "./agents.js";
import { languageOf } from "./astgrep.js";
import { inside } from "./check.js";
import { projectFiles } from "./git.js";
import { learn } from "./learn.js";
import { redact } from "./redact.js";
import { ask, quoteReviewText, review, sanitizeTerminal } from "./review.js";
import { starterRules } from "./starter.js";
import { listRules, missing, safePath } from "./store.js";
import { cleanSentence, fitPrompt, parseFit, independentPrompt, parseIndependent, parseTriage, triagePrompt, type InstructionFile, type Item } from "./triage.js";
import { ScarlintError, type AcceptedCandidate, type Agent, type LearnOptions, type LearnResult } from "./types.js";

async function unresolvedLink(root: string, file: string): Promise<boolean> {
  let path = root;
  for (const part of file.split("/")) {
    path = resolve(path, part);
    const stat = await lstat(path).catch((error) => {
      if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) return undefined;
      throw new ScarlintError(redact(String(error)).text);
    });
    if (stat?.isSymbolicLink() && !await realpath(path).catch((error) => {
      if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) return undefined;
      throw new ScarlintError(redact(String(error)).text);
    })) return true;
    if (!stat) return false;
  }
  return false;
}

async function defaults(root: string): Promise<string[]> {
  const paths = ["CLAUDE.md", "AGENTS.md", "GEMINI.md", ".cursorrules", ".github/copilot-instructions.md"];
  try {
    const directory = await realpath(resolve(root, ".cursor/rules"));
    if (inside(await realpath(root), directory) === undefined) {
      log("Skipping .cursor/rules: points outside the repository.");
      return paths;
    }
    const entries = await readdir(directory, { withFileTypes: true });
    paths.push(...entries
      .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".mdc"))
      .map((entry) => `.cursor/rules/${entry.name}`).sort());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP" ||
        (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "") && await unresolvedLink(root, ".cursor/rules"))) {
      log("Skipping .cursor/rules: unresolved symlink.");
    } else if (!missing(error) && (error as NodeJS.ErrnoException).code !== "ENOTDIR") {
      throw new ScarlintError(redact(String(error)).text, undefined, error instanceof ScarlintError ? error.exitCode : 1);
    }
  }
  return paths;
}

export async function readInstructions(root: string, cwd: string, paths: string[]): Promise<InstructionFile[]> {
  const explicit = paths.length > 0;
  const canonicalRoot = await realpath(root);
  const files: InstructionFile[] = [];
  const seen = new Set<string>();
  const realFiles = new Set<string>();
  let size = 0;
  for (const path of explicit ? paths : await defaults(root)) {
    const file = inside(root, resolve(explicit ? cwd : root, path));
    if (!file) throw new ScarlintError("Import paths must be inside the repository.", undefined, 2);

    const display = redact(file).text;
    if (/^(?:sgconfig\.yml$|\.scarlint(?:\/|$))/i.test(file)) {
      throw new ScarlintError("Reserved instruction file: " + display, undefined, 2);
    }
    let bytes: Buffer;
    try {
      const target = explicit ? await safePath(root, file, 2) : await realpath(resolve(root, file));
      if (inside(canonicalRoot, await realpath(target)) === undefined) {
        log(`Skipping ${display}: points outside the repository.`);
        continue;
      }
      const local = inside(canonicalRoot, await realpath(target))!;
      if (/^(?:sgconfig\.yml$|\.scarlint(?:\/|$))/i.test(local)) {
        throw new ScarlintError("Reserved instruction file: " + display, undefined, 2);
      }
      if (realFiles.has(target)) continue;
      const stat = await lstat(target);
      if (!stat.isFile()) {
        if (!explicit) {
          log(`Skipping ${display}: not a regular instruction file.`);
          continue;
        }
        throw new ScarlintError(`Not a regular instruction file: ${display}`, undefined, 2);
      }
      if (stat.size > 200 * 1024) throw new ScarlintError("Instruction file exceeds 200 KB: " + display, undefined, 2);
      bytes = await readFile(target);
      realFiles.add(target);
    } catch (error) {
      if (!explicit && ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        if ((error as NodeJS.ErrnoException).code === "ELOOP" || await unresolvedLink(root, file)) log("Skipping " + display + ": unresolved symlink.");
        continue;
      }
      throw new ScarlintError(redact(String(error)).text, undefined, error instanceof ScarlintError ? error.exitCode : 1);
    }
    const content = bytes.toString("utf8");
    const key = JSON.stringify([dirname(file), content]);
    if (seen.has(key)) continue;
    seen.add(key);
    size += bytes.length;
    if (size > 200 * 1024) throw new ScarlintError(`Instruction files exceed 200 KB: ${[...files.map((entry) => entry.file), display].join(", ")}`, undefined, 2);
    files.push({ file: display, lines: redact(content).text.split(/\r\n|\n|\r/) });
  }
  if (!files.length) throw new ScarlintError("No instruction files found.", "Run scarlint import <file>.", 2);
  return files;
}

const log = (line: string) => console.log(sanitizeTerminal(redact(line).text.replace(/[\r\n\u2028\u2029]+/g, " ")));
type ImportOptions = Omit<LearnOptions, "source" | "description" | "log"> & { cwd: string; paths: string[]; yes: boolean; verbose?: boolean; again?: boolean };

async function checkIndependent(accepted: AcceptedCandidate, snippets: Promise<ReturnType<typeof parseIndependent>>): Promise<string[]> {
  try {
    const reply = await snippets;
    if (reply.mismatch !== undefined) return ["Description mismatch: " + reply.mismatch];
    const examples = reply.examples!;
    if ([...examples.valid, ...examples.invalid].some((code) => redact(typeof code === "string" ? code : code.code).count > 0)) {
      throw new Error("Independent check snippets contain a likely secret.");
    }
    return await independentCheck(accepted.documents, examples);
  } catch (error) {
    return ["Independent check could not run: " + (error instanceof Error ? error.message : String(error))];
  }
}

async function checkFit(item: Item, accepted: AcceptedCandidate, agent: Agent, lastAttempt = false, kept: NonNullable<ReturnType<typeof parseFit>>[] = []): Promise<string[]> {
  try {
    const failures: string[] = [];
    for (const previous of kept) {
      if (await checkFitClaim(accepted.documents, previous.code, true, previous.path) !== "refuted") {
        failures.push(redact("Fit review: " + previous.reason).text);
      }
    }
    if (failures.length) return failures;
    const objection = parseFit(await agent.ask(redact(fitPrompt(item, accepted)).text));
    if (!objection) return [];
    const status = objection.claim === "unstated_name" ? "confirmed" : await checkFitClaim(accepted.documents, objection.code, objection.claim === "flags_allowed", objection.path);
    if (status === "refuted") return [];
    if (status === "confirmed" && objection.claim === "flags_allowed") kept.push(objection);
    if (lastAttempt && objection.claim === "misses_violation" && status === "confirmed") {
      accepted.notes.push(redact("May miss: " + objection.reason).text);
      return [];
    }
    return [redact("Fit review: " + objection.reason).text];
  } catch (error) {
    return [redact("Fit review could not run: " + (error instanceof Error ? error.message : String(error))).text];
  }
}

async function createItem(item: Item, opts: ImportOptions, agent: Agent, report: (line: string) => void): Promise<LearnResult> {
  if (item.verdict === "rule") {
    const kept: NonNullable<ReturnType<typeof parseFit>>[] = [];
    let snippets: Promise<ReturnType<typeof parseIndependent>> | undefined;
    return learn({
      ...opts, source: null, description: item.description! + "\nContext (instruction file):\n" + item.context, importing: true,
      log: report,
      assess: async (accepted, lastAttempt) => {
        snippets ??= agent.ask(redact(independentPrompt(item, accepted.documents[0]!.language)).text).then(parseIndependent);
        const independent = await checkIndependent(accepted, snippets);
        if (independent.length) {
          accepted.independentFailed = true;
          return independent;
        }
        const fit = await checkFit(item, accepted, agent, lastAttempt, kept);
        if (fit.length) accepted.fitFailed = true;
        return fit;
      },
    }, { agent });
  }
  const starter = starterRules.map(fields).find(({ id }) => id === item.id)!;
  const result = await verifyStarter(opts.root, starter.candidate, opts.created, "import");
  if (!result.ok) return { kind: "failed", failures: result.failures };
  const failures = await checkFit(item, result.accepted, agent);
  if (failures.length) {
    result.accepted.fitFailed = true;
    result.accepted.notes.push(...failures);
  }
  return { kind: "accepted", accepted: result.accepted };
}

async function planImport(opts: ImportOptions, agent: Agent, files: InstructionFile[], handled: Map<string, string>) {

  const installed = (await listRules(opts.root)).map(({ id, message, language }) => ({
    id, message: redact(message).text, languages: [language],
  }));

  const languages = [...new Set((await projectFiles(opts.root)).map(languageOf).filter((lang) => lang !== null))];

  const starters = starterRules.map(fields)
    .filter(({ group }) => group === "python"
      ? languages.includes("Python")
      : languages.some((language) => language !== "Python"))
    .map(({ id, message, group }) => ({
      id, message, languages: group === "python" ? ["Python"]
        : id === "no-as-any" ? ["TypeScript", "Tsx"] : ["TypeScript", "Tsx", "JavaScript"],
    }));
  let plan;
  for (let attempt = 0; attempt < 2; attempt++) {
    const raw = await agent.ask(triagePrompt(files, languages, installed, starters, attempt > 0));
    try {
      plan = parseTriage(raw, files, installed, starters);
      break;
    } catch (error) {
      if (attempt) throw new ScarlintError("Invalid triage JSON after two attempts.", undefined, 5);
    }
  }
  const { dropped } = plan!;
  const items = plan!.items.filter(item => {
    const status = handled.get(sentenceKey({ ...item, sentence: item.sentence ?? item.quote }));
    if (status) { log(location(item) + " [" + status + "]"); console.log(quoteReviewText(item.quote)); }
    return !status;
  });
  const covered = new Set(installed.map(({ id }) => id));
  const planned = new Set<string>();
  const todo = items.filter((item) => {
    if (item.verdict === "rule") return true;
    if (item.verdict !== "starter" || covered.has(item.id!) || planned.has(item.id!)) return false;
    planned.add(item.id!);
    return true;
  });
  return { items, dropped, covered, todo, references: plan!.references, capped: plan!.capped };
}

type Plan = Awaited<ReturnType<typeof planImport>>;

function location(item: Pick<Item, "file" | "line" | "quote">): string {
  const text = item.quote.replace(/\s+/g, " ").trim();
  const quote = text.length <= 100 ? text
    : text.slice(0, 101).replace(/\s*\S*$/, "").trimEnd() + "...";
  return `${item.file}:${item.line}  ${quote}`;
}

function printPlan({ items, dropped, todo }: Plan, verbose: boolean): void {
  for (const item of items.filter((item) => item.verdict === "rule")) {
    log(location(item));
    console.log(quoteReviewText(item.description!));
    if (verbose) console.log(quoteReviewText(item.reason));
  }
  for (const item of items.filter((item) => item.verdict === "starter" || item.verdict === "covered")) {
    log(`${location(item)}  [${item.verdict}: ${item.id}]`);
    if (verbose) console.log(quoteReviewText(item.reason));
  }
  const unchecked = items.filter((item) => item.verdict === "not_checkable");
  log(`${unchecked.length} sentence${unchecked.length === 1 ? "" : "s"} cannot be checked by syntax`);
  for (const item of unchecked) {
    log(location(item));
    const reason = item.reason.replace(/\s+/g, " ").trim();
    console.log(quoteReviewText(reason.length > 200 ? reason.slice(0, 200) + "..." : reason));
  }
  if (dropped) log(`${dropped} invalid or duplicate items dropped.`);
  const calls = todo.reduce((total, item) => total + (item.verdict === "rule" ? 7 : 1), 0);
  log(`${todo.length} rule${todo.length === 1 ? "" : "s"} to create, up to ${calls} AI call${calls === 1 ? "" : "s"} (at most ${todo.some(item => item.verdict === "rule") ? 7 : 1} per rule).`);
}

function printOtherLines(files: InstructionFile[], plan: Plan, handled: Map<string, string>, verbose: boolean): void {
  const other: { file: string; line: number; quote: string }[] = [];
  for (const { file, lines } of files) {
    const referenced = new Set(plan.references.filter(item => item.file === file).map(item => item.line));
    let fence = "";
    let comment = false;
    let frontMatter = /^\s*---\s*$/.test(lines[0] ?? "") && lines.slice(1).some(line => /^\s*(---|\.\.\.)\s*$/.test(line));
    let group: { file: string; line: number; quote: string } | undefined;
    let covered = false;
    let heading = "";
    const flush = () => {
      if (group && !covered) other.push(group);
      group = undefined;
      covered = false;
    };
    for (const [index, raw] of lines.entries()) {
      if (frontMatter) {
        if (index && /^\s*(---|\.\.\.)\s*$/.test(raw)) frontMatter = false;
        continue;
      }
      const marker = /^\s*(`{3,}|~{3,})/.exec(raw)?.[1];
      if (!comment && (fence || marker)) {
        flush();
        if (!fence) fence = marker!;
        else if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = "";
        continue;
      }
      const text = (comment ? "<!--" + raw : raw).replace(/<!--[\s\S]*?(?:-->|$)/g, match => {
        comment = !match.endsWith("-->");
        return "";
      }).trim();
      const isHeading = /^#{1,6}(?:\s|$)/.test(text);
      if (isHeading) heading = raw;
      if (!text || isHeading || /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/.test(text) || /^\|?\s*=+\s*$/.test(text)) {
        flush();
        continue;
      }
      if (/^(?:[-*+]\s|\d+[.)]\s|\|)/.test(text)) flush();
      const line = index + 1;
      if (!group) group = { file, line, quote: text };
      else group.quote += " " + text;
      const sentence = cleanSentence(raw);
      covered ||= referenced.has(line) || handled.has(sentenceKey({ file, heading, sentence }))
        || [...new Intl.Segmenter("en", { granularity: "sentence" }).segment(sentence)]
          .some(part => handled.has(sentenceKey({ file, heading, sentence: cleanSentence(part.segment) })));
    }
    flush();
  }
  const count = other.length;
  log(`The AI found no code convention in ${count} other line${count === 1 ? "" : "s"}.`);
  if (count <= 5 || verbose) for (const item of other) log(location(item));
  else log("Use --verbose to list them.");
  if (plan.capped) log('The file may contain more conventions. Run "import <file>" on a smaller file or run import again after saving to find the rest.');
}

async function createRules({ items, covered, todo }: Plan, opts: ImportOptions, agent: Agent): Promise<number> {
  let created = 0;
  let pending = 0;
  let failed = 0;
  let declined = 0;
  let unchecked = items.filter((item) => item.verdict === "not_checkable").length;
  for (let i = 0; i < todo.length; i += 3) {
    const batch = todo.slice(i, i + 3);
    const results = await Promise.allSettled(batch.map(async (item) => {
      log(`Starting ${location(item)}`);
      const lines: string[] = [];
      try {
        return await createItem(item, opts, agent, line => lines.push(line));
      } finally {
        log(location(item));
        for (const line of lines) log(line);
        log(`Finished checking ${location(item)}`);
      }
    }));
    for (const [index, result] of results.entries()) {
      const item = batch[index]!;
      log(`${item.file}:${item.line}`);
      try {
        if (result.status === "rejected") throw result.reason;
        const value = result.value;
        if (value.kind === "not_expressible") {
          unchecked++;
          console.log(quoteReviewText(`Not checkable: ${value.reason}`));
          continue;
        }
        if (value.kind === "failed") throw new Error(value.failures.join("\n"));
        const before = created;
        const code = await review(opts.root, value.accepted, {
          yes: opts.yes,
          origin: { file: item.file, line: item.line, sentence: item.sentence ?? item.quote, heading: item.heading ?? "", context: item.context, description: item.description ?? value.accepted.message },
          instruction: item.quote + "\nContext:\n" + item.context,
          allowExisting: true,
          importing: true,
          exactId: item.verdict === "starter",
          onSave: (id) => {
            created++;
            const sentences = item.verdict === "starter"
              ? items.filter((entry) => entry.verdict === "starter" && entry.id === item.id)
              : [item];
            for (const sentence of sentences) log(`${location(sentence)} is now checked by ${id}.`);
          },
        });
        if (code === 3) pending++;
        else if (code === 5) failed++;
        else if (created === before) declined++;
      } catch (error) {
        failed++;
        log(String(error));
      }
    }
  }
  const alreadyCovered = items.filter((item) =>
    item.verdict === "covered" || item.verdict === "starter" && covered.has(item.id!)).length;
  log(`Created: ${created}, pending: ${pending}, already covered: ${alreadyCovered}, not checkable: ${unchecked}, failed: ${failed}, declined: ${declined}.`);
  if (created) log("Read the rules before you remove sentences from the instruction files.");
  return failed ? 5 : pending ? 3 : 0;
}

export async function importRules(opts: ImportOptions, deps?: { agent?: Agent }): Promise<number> {
  const files = await readInstructions(opts.root, opts.cwd, opts.paths);
  const original = files.map(file => ({ ...file }));
  const handled = new Map<string, string>();
  if (!opts.again) {
    for (const entry of await decisions(opts.root)) handled.set(sentenceKey(entry), "discarded earlier");
    for (const id of await pendingIds(opts.root)) {
      const entry = await loadPending(opts.root, id).catch(() => undefined);
      if (entry?.instruction) handled.set(sentenceKey(entry.instruction), "waiting for review");
    }
    for (const file of files) {
      file.lines = file.lines.map((line, index) => {
        const sentence = normalize(cleanSentence(line));
        const heading = file.lines.slice(0, index).reverse().find(text => /^\s*#{1,6}\s+/.test(text));
        const status = handled.get(sentenceKey({ file: file.file, heading: heading ?? "", sentence }));
        if (!status) return line;
        log(`${file.file}:${index + 1} [${status}]`);
        console.log(quoteReviewText(line));
        return "";
      });
    }
    if (files.every(file => file.lines.every(line => !line.trim()))) return 0;
  }
  const agent = deps?.agent ?? await resolveAgent(opts.agent, opts.timeoutMs);
  const plan = await planImport(opts, agent, files, handled);
  printPlan(plan, opts.verbose ?? false);
  printOtherLines(original, plan, handled, opts.verbose ?? false);
  if (!plan.todo.length) return 0;
  if (!opts.yes) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      log("Run scarlint import --yes to create them. The AI plans again, so the list can differ.");
      return 0;
    }
    if ((await ask("Create them? [y/N] ")).trim().toLowerCase() !== "y") return 0;
  }
  return createRules(plan, opts, agent);
}


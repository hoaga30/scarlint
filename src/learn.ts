import { languageOf } from "./astgrep.js";
import { resolveAgent } from "./agents.js";
import { collectChange, trackedFiles } from "./git.js";
import { buildPrompt, parseReply } from "./prompt.js";
import { redact } from "./redact.js";
import { checkRule } from "./schema.js";
import { ScarlintError, type AgentReply, type BuildPrompt, type Language, type Learn } from "./types.js";
import { verify } from "./verify.js";

const safe = (text: string) => redact(text).text;

export function userReason(failure: string): string {
  if (failure === "Return exactly one valid JSON object with a decision and the required fields.") {
    return "the AI reply was not one valid JSON object";
  }
  const causes = failure.split(/\r?\n/).map(line => line.trim());
  const useful = causes.filter(line => /^(?:\u2570\u25bb|\u2570\u25ba|\u2570\u25b6)/i.test(line)).at(-1);
  if (/ast-grep (?:test|scan) failed/.test(failure) && useful) return useful.replace(/^\S+\s*/, "");
  return failure;
}

/** A rule pinned to the files that were just fixed can never catch the mistake again elsewhere. */
function pinnedToFiles(ruleYaml: string): boolean {
  const files = checkRule(ruleYaml).rule?.files;
  return Array.isArray(files) && files.length > 0 && files.every((file) => typeof file === "string" && !/[*?[{]/.test(file));
}

export const learn: Learn = async ({ root, source, description, agent: name, timeoutMs, created, log, importing, assess }, deps) => {
  if (!source && !description.trim()) {
    throw new ScarlintError("Provide a description when learning without a diff.", undefined, 2);
  }
  const change = source ? await collectChange(root, source) : undefined;
  const label = change?.source ?? "description";
  log(`Learning from ${label}.`);

  const paths = change ? change.files.map(({ path }) => path) : await trackedFiles(root);
  const languages = [...new Set(paths.map(languageOf).filter((language): language is Language => language !== null))];
  const input = {
    diff: safe(change?.diff ?? ""),
    commitMessage: safe(change?.message ?? ""),
    description: safe(description),
    languages,
  };
  const agent = deps?.agent ?? await resolveAgent(name, timeoutMs);
  let previous: Parameters<BuildPrompt>[0]["previous"];
  let failures: string[] = [];
  let lastVerified: Extract<Awaited<ReturnType<Learn>>, { kind: "accepted" }> | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    log(`Asking ${agent.name} for a rule (attempt ${attempt + 1} of 3, waiting up to ${Math.round(timeoutMs / 1000)} s)...`);
    let raw: string;
    try {
      raw = await agent.ask(buildPrompt({ ...input, ...(previous ? { previous } : {}) }));
    } catch (error) {
      if (!lastVerified) throw error;
      lastVerified.accepted.fitFailed = true;
      lastVerified.accepted.notes.push(safe("AI retry failed: " + String(error)));
      return lastVerified;
    }
    let reply: AgentReply | undefined;
    try {
      reply = parseReply(raw);
    } catch (error) {
      if (!(error instanceof ScarlintError)) throw error;
      failures = [error.message];
    }
    if (reply?.decision === "not_expressible") {
      if (lastVerified) return lastVerified;
      return { kind: "not_expressible", reason: reply.reason, fallback: reply.fallback };
    }
    if (reply && change && !description.trim() && pinnedToFiles(reply.candidate.ruleYaml)) {
      failures = ["files names only single files. Use folder globs if the mistake can recur elsewhere, otherwise return not_expressible."];
    } else if (reply) {
      const result = await verify({ root, candidate: reply.candidate, ...(change ? { change } : {}), source: importing ? "import" : label, created, ...(importing ? { maxExisting: Infinity } : {}) });
      if (result.ok) {
        lastVerified = { kind: "accepted", accepted: result.accepted, ...(change ? { change } : {}) };
        failures = (await assess?.(result.accepted, attempt === 2) ?? []).map(safe);
        if (!failures.length) return lastVerified;
        result.accepted.notes.push(...failures);
      } else failures = result.failures;
    }
    const reason = failures.map(userReason).map(safe).join("; ").replace(/\s+/g, " ").trim();
    log(`Attempt ${attempt + 1} rejected: ${reason.length > 300 ? reason.slice(0, 301).replace(/\s+\S*$/, "") + "..." : reason}`);
    previous = { reply: reply ? JSON.stringify(reply, (_, value) => typeof value === "string" ? safe(value) : value) : safe(raw.replace(/\\(["'`])/g, "$1")), failures: failures.map(safe) };
  }
  return lastVerified ?? { kind: "failed", failures: failures.map(userReason) };
};

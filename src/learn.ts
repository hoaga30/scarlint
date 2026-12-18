import { languageOf } from "./astgrep.js";
import { resolveAgent } from "./agents.js";
import { collectChange, trackedFiles } from "./git.js";
import { buildPrompt, parseReply } from "./prompt.js";
import { redact } from "./redact.js";
import { ScarlintError, type AgentReply, type BuildPrompt, type Language, type Learn } from "./types.js";
import { verify } from "./verify.js";

const safe = (text: string) => redact(text).text;

export const learn: Learn = async ({ root, source, description, agent: name, timeoutMs, created, log }, deps) => {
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
  for (let attempt = 0; attempt < 3; attempt++) {
    log(`Asking ${agent.name} for a rule (attempt ${attempt + 1} of 3, waiting up to ${Math.round(timeoutMs / 1000)} s)...`);
    const raw = await agent.ask(buildPrompt({ ...input, ...(previous ? { previous } : {}) }));
    let reply: AgentReply | undefined;
    try {
      reply = parseReply(raw);
    } catch (error) {
      if (!(error instanceof ScarlintError)) throw error;
      failures = [error.message];
    }
    if (reply?.decision === "not_expressible") {
      return { kind: "not_expressible", reason: reply.reason, fallback: reply.fallback };
    }
    if (reply) {
      const result = await verify({ root, candidate: reply.candidate, ...(change ? { change } : {}), source: label, created });
      if (result.ok) return { kind: "accepted", accepted: result.accepted, ...(change ? { change } : {}) };
      failures = result.failures;
    }
    log(`Attempt ${attempt + 1} rejected by ${failures.length === 1 ? "1 check" : `${failures.length} checks`}.`);
    previous = { reply: safe(raw), failures: failures.map(safe) };
  }
  return { kind: "failed", failures };
};

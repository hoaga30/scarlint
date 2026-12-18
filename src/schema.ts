import { isAlias, isMap, isNode, isScalar, parseAllDocuments, visit } from "yaml";
import { redact } from "./redact.js";
import type { Language } from "./types.js";

const allowed = new Set(["id", "language", "severity", "message", "note", "rule", "constraints", "utils", "files", "ignores", "metadata"]);
const languages = new Set<unknown>(["TypeScript", "Tsx", "JavaScript", "Python"]);

export const dialects = [
  { language: "TypeScript", suffix: "ts" },
  { language: "Tsx", suffix: "tsx" },
  { language: "JavaScript", suffix: "js" },
] as const;

interface Rule {
  id: string;
  language: Language;
  severity: "error" | "warning";
  message: string;
  [key: string]: unknown;
}

export function checkRule(yaml: string, base?: Rule): { rule?: Rule; failures: string[] } {
  const failures: string[] = [];
  const documents = parseAllDocuments(yaml);
  if (documents.length !== 1) failures.push("Rule YAML must contain exactly one document.");
  let anchorsOrAliases = false;
  let customTags = false;
  for (const doc of documents) {
    for (const error of doc.errors) failures.push(`Invalid rule YAML: ${error.message.split("\n")[0]}`);
    visit(doc, (_key, node) => {
      if (isAlias(node) || (isNode(node) && "anchor" in node && node.anchor)) anchorsOrAliases = true;
      if (isNode(node) && node.tag && !node.tag.startsWith("tag:yaml.org,2002:")) customTags = true;
    });
    if (doc.warnings.some((warning) => warning.code === "TAG_RESOLVE_FAILED")) customTags = true;
  }
  if (anchorsOrAliases) failures.push("Rule YAML cannot contain anchors or aliases.");
  if (customTags) failures.push("Rule YAML cannot contain custom tags.");
  const doc = documents[0];
  if (!doc || !isMap(doc.contents)) {
    return { failures: [...failures, "Rule YAML must be a mapping with id, language, severity, message and rule."] };
  }
  for (const { key } of doc.contents.items) {
    if (!isScalar(key) || typeof key.value !== "string" || !allowed.has(key.value)) {
      failures.push(`Unexpected top-level rule key ${isScalar(key) ? JSON.stringify(typeof key.value === "string" ? redact(key.value).text : key.value) : "(non-string key)"}.`);
    }
  }
  const id = doc.get("id");
  const language = doc.get("language");
  const severity = doc.get("severity");
  const message = doc.get("message");
  const suffix = dialects.find(dialect => dialect.language === language)?.suffix;
  const generated = base && base.language !== "Python" && base.language !== language && suffix && id === `${base.id}-${suffix}`;
  if (typeof id !== "string" || (!/^[a-z][a-z0-9-]{2,59}$/.test(id) && !generated)) {
    failures.push("Rule id must start with a lowercase letter and contain 3-60 lowercase letters, digits or hyphens.");
  }
  if (!languages.has(language)) failures.push("Rule language must be TypeScript, Tsx, JavaScript or Python.");
  if (severity !== "error" && severity !== "warning") failures.push("Rule severity must be error or warning.");
  if (typeof message !== "string" || message.length < 10 || message.length > 300) {
    failures.push("Rule message must contain 10-300 characters.");
  }
  if (!isMap(doc.get("rule", true))) failures.push("The rule field must be a mapping.");
  if (failures.length) return { failures };
  return { rule: doc.toJS() as Rule, failures };
}

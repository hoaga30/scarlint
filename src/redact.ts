import type { HasSecret, Redact } from "./types.js";

const tokenPatterns = [
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/,
  /(?<!\w)sk-(?:(?:ant-|proj-|svcacct-)[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20,})(?![\w-])/,
  /(?<!\w)(?:xox[baprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,})(?![\w-])/,
  /(?<!\w)AIza[A-Za-z0-9_-]{35}(?![\w-])/,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /(?<!\w)eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![\w-])/,
];
const tokens = new RegExp(tokenPatterns.map((pattern) => pattern.source).join("|"), "g");
const privateKey = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g;
const assignment = /(\b(?:(?:[\w.-]*)(?:password|passwd|secret(?:[_-]?(?:access[_-]?)?key)?|token|api[_-]?key))["']?[ \t]*[:=][ \t]*)(["'`])([^\s"'\\`]{12,})\2/gi;
// Without quotes the value may be ordinary code, so ask for a long run with several digits.
const bareAssignment = /(\b[\w.-]*(?:password|passwd|secret(?:[_-]?(?:access[_-]?)?key)?|token|api[_-]?key)[ \t]*[:=][ \t]*)(?=(?:[A-Za-z+/=_-]*\d){3})(?=[\d+/=_-]*[A-Za-z])[\w+/=-]{16,}(?![\w.(\[])/gi;

export const redact: Redact = (input) => {
  let count = 0;
  const text = input
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+(@)/gi, (_match, prefix: string, at: string) => {
      count++;
      return prefix + "REDACTED" + at;
    })
    .replace(privateKey, (match: string) => {
      count++;
      return "REDACTED" + (match.match(/\\?(?:\r\n|\r|\n)/g) ?? []).join("");
    })
    .replace(assignment, (_match: string, prefix: string, quote: string) => {
      count++;
      return prefix + quote + "REDACTED" + quote;
    })
    .replace(bareAssignment, (_match: string, prefix: string) => {
      count++;
      return prefix + "REDACTED";
    })
    .replace(tokens, () => {
      count++;
      return "REDACTED";
    });
  return { text, count };
};

export const hasSecret: HasSecret = (text) => redact(text).count > 0;

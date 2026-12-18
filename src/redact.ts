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
const assignment = /(\b(?:(?:[\w.-]*)(?:password|passwd|secret(?:[_-]?key)?|token|api[_-]?key))["']?[ \t]*[:=][ \t]*)(["'`])([^\s"'\\`]{12,})\2/gi;

export const redact: Redact = (input) => {
  let count = 0;
  const text = input
    .replace(privateKey, (match: string) => {
      count++;
      return "REDACTED" + (match.match(/\\?(?:\r\n|\r|\n)/g) ?? []).join("");
    })
    .replace(assignment, (_match: string, prefix: string, quote: string) => {
      count++;
      return prefix + quote + "REDACTED" + quote;
    })
    .replace(tokens, () => {
      count++;
      return "REDACTED";
    });
  return { text, count };
};

export const hasSecret: HasSecret = (text) => redact(text).count > 0;

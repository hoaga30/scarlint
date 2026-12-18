import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, resolve } from "node:path";
import { stringify } from "yaml";
import { scan } from "./astgrep.js";
import type { Finding } from "./types.js";

export async function suppressions(root: string, files: string[], edited = false): Promise<Finding[]> {
  const word = "ast-grep-ignore";
  const marker = "ast-grep-hidden";
  const sources = new Map<string, string>();
  for (const file of files) {
    const source = await readFile(resolve(root, file), "utf8");
    if (source.includes(word)) sources.set(file, source);
  }
  if (!sources.size) return [];
  const temp = await mkdtemp(resolve(tmpdir(), "scarlint-suppression-"));
  try {
    const paths = new Map<string, string>();
    for (const [file, source] of sources) {
      const name = String(paths.size) + extname(file);
      paths.set(name, file);
      await writeFile(resolve(temp, name), source.replaceAll(word, marker));
    }
    const rules = ["TypeScript", "Tsx", "JavaScript", "Python"].map(language => stringify({
      id: "scarlint-suppression", language, severity: "error", message: "Suppression",
      rule: { kind: "comment", regex: "^(//|/\\*|#)[\\s*]*" + marker },
    }));
    await writeFile(resolve(temp, "rules.yml"), rules.join("---\n"));
    const findings = await scan(temp, { ruleFile: "rules.yml" }, [...paths.keys()]);
    return findings.map(finding => {
      // ast-grep 0.51.4 crates/config/src/combined.rs: parse_suppression_set
      const directive = finding.text.slice(finding.text.indexOf(marker) + marker.length).replace(/\*\/$/, "").trim();
      const scoped = directive.startsWith(":") && directive.slice(1).trim()
        .split(/(?:^|\s+)--(?:\s|$)/, 1)[0]!.split(",").some(id => id.trim().length > 0);
      return {
        ...finding, file: paths.get(finding.file)!, text: finding.text.replaceAll(marker, word),
        severity: edited || !scoped ? "error" : "warning",
        message: edited ? "Fix the code or ask the user before suppressing a rule."
          : scoped ? "Prefer fixing the code. Keep this suppression only if intentional."
          : `Fix the code or write ${finding.text.startsWith("#") ? "#" : "//"} ast-grep-ignore: rule-id -- reason`,
      };
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

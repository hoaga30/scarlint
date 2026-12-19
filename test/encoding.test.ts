import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

async function checkAscii(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await checkAscii(path);
    } else if (entry.isFile()) {
      const lines = (await readFile(path)).toString("latin1").split(/\r\n|\n|\r/);
      for (const [index, line] of lines.entries()) {
        assert.ok(!/[^\x00-\x7F]/.test(line), `${path}:${index + 1}: non-ASCII byte or byte order mark`);
      }
    }
  }
}

test("source files contain only ASCII bytes", async () => {
  await checkAscii("src");
});

test("user guides cover starter setup, rule exceptions, and removal", async () => {
  for (const name of ["README.md", "README.vi.md"]) {
    const readme = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(name));
    assert.match(readme, /"not yet covered by allowScripts"/, name);
    assert.match(readme, /add --all[^\n]*(already|\u0111\u00e3 c\u00f3)[^\n]*(empty|tr\u1ed1ng)[^\n]*scarlint-demo\.ts/, name);
    assert.match(readme, /## (Keep the rule set small|Gi\u1eef b\u1ed9 quy t\u1eafc g\u1ecdn)[\s\S]*scarlint remove <id>/, name);
    assert.match(readme, /`ignores`[^\n]*`files`[^\n]*ast-grep-ignore: rule-id -- reason/, name);
  }
  const reference = await readFile("docs/reference.md", "utf8");
  assert.match(reference, /remove <id\.\.\.>[^\n]*changed or deleted file/);
  assert.match(reference, /prune \[--days[^\n]*age limit[^\n]*deleted or changed files/);
  assert.match(reference, /doctor[^\n]*language variants[^\n]*proposals waiting for review/);
  assert.match(reference, /Import focuses triage on code conventions[^\n]*reasons[^\n]*other lines[^\n]*AI found no code convention[^\n]*--verbose[^\n]*failed check/);
  const release = (await readFile("CHANGELOG.md", "utf8")).split(/^## 0\.5\.0/m)[0]!;
  assert.match(release, /import[^\n]*reasons[^\n]*other instruction lines[^\n]*AI found no code convention[^\n]*failed checks/);
});

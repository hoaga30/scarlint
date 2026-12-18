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

// Puts the failing tests of a saved test log on the GitHub run page, where they can be read without signing in.
import { readFileSync } from "node:fs";

const log = readFileSync(process.argv[2], "utf8").replace(/\u001b\[[0-9;]*m/g, "").replace(/\r/g, "");
const start = log.lastIndexOf("failing tests:");
const text = start < 0 ? log.slice(-9000) : log.slice(start, start + 27000);
for (let i = 0; i < text.length; i += 3000) {
  const part = text.slice(i, i + 3000).replace(/%/g, "%25").replace(/\n/g, "%0A");
  console.log(`::error title=Failing tests ${i / 3000 + 1}::${part}`);
}

import assert from "node:assert/strict";
import test from "node:test";
import { hasSecret, redact } from "../src/redact.js";

test("redact detects token families without breaking quoted strings", () => {
  const values = [
    "AKIA" + "A".repeat(16),
    "ghp_" + "a".repeat(36),
    "github_pat_" + "A".repeat(82),
    "sk-proj-" + "a-".repeat(24) + "a",
    "sk-ant-api03-" + "a".repeat(80),
    "xoxb-" + "1234567890-example",
    "AIza" + "a".repeat(35),
    "rk_live_" + "a".repeat(24),
    "npm_" + "a".repeat(36),
    ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxIn0", "a".repeat(32)].join("."),
  ];
  for (const value of values) {
    const input = JSON.stringify({ value });
    assert.equal(hasSecret(input), true, value.slice(0, 4));
    const result = redact(input);
    assert.equal(result.count, 1);
    assert.equal(typeof JSON.parse(result.text).value, "string");
    assert.equal(hasSecret(result.text), false);
    assert.deepEqual(redact("-" + value), { text: "-REDACTED", count: 1 });
  }
});

test("redact preserves delimiters, CRLF, and multiline private-key line counts", () => {
  const pem = ["-----BEGIN PRIVATE KEY-----", "synthetic-key", "-----END PRIVATE KEY-----"].join("\r\n");
  const input = "const apiKey = 'example000000';\r\n" +
    '"db_password": "example000000", "secret": "has spaces here", token = "short";\r\n' +
    "const key = `" + pem + "`;";
  const result = redact(input);
  assert.equal(result.count, 3);
  assert.equal(hasSecret(result.text), false);
  assert.equal(result.text.split("\r\n").length, input.split("\r\n").length);
  assert.match(result.text, /apiKey = '[^']+';/);
  assert.match(result.text, /"db_password": "[^"]+", "secret": "has spaces here"/);
  assert.deepEqual(redact(""), { text: "", count: 0 });
});

test("redact covers secret_access_key and bare values but leaves ordinary code alone", () => {
  for (const text of ['AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMIbPxRfiCYEXAMPLE"', "password=Zxcvbnm123456789"]) {
    assert.equal(redact(text).count, 1, text);
  }
  for (const text of ["token = getTokenFromHeader2024(request)", "const token = response.data.accessToken", "password = previousPasswordValue"]) {
    assert.equal(redact(text).count, 0, text);
  }
});

test("redact keeps URL usernames and hosts", () => {
  assert.deepEqual(redact("postgres://alice:short@localhost/db https://bob:p%40ss@example.com"), {
    text: "postgres://alice:REDACTED@localhost/db https://bob:REDACTED@example.com", count: 2,
  });
});

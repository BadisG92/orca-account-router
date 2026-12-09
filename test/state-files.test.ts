import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readJsonl } from "../src/store.ts";

test("readJsonl skips a corrupt line instead of failing the whole log", () => {
  const f = join(mkdtempSync(join(tmpdir(), "acr-")), "log.jsonl");
  writeFileSync(f, '{"a":1}\n{"a":2,"b"\n\n{"a":3}\n');
  assert.deepEqual(readJsonl(f), [{ a: 1 }, { a: 3 }]);
});

test("readJsonl of a missing file is empty", () => {
  assert.deepEqual(readJsonl("/nonexistent/acr.jsonl"), []);
});

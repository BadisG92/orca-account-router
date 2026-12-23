import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readSessions } from "../src/store.ts";

test("readSessions: an agent moved to another account is one session, on its newest account", () => {
  const dir = mkdtempSync(join(tmpdir(), "acr-sessions-"));
  try {
    const file = join(dir, "sessions.jsonl");
    const lines = [
      { id: "a", ts: 100, account: "hub", reason: "week resets soonest" },
      { id: "b", ts: 200, account: "ink", reason: "" },
      { id: "a", ts: 300, account: "badis", reason: "moved from hub" },
    ];
    writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
    assert.deepEqual(
      readSessions(file).map((s) => [s.id, s.ts, s.account, s.reason]),
      [
        ["a", 100, "badis", "moved from hub"],
        ["b", 200, "ink", ""],
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

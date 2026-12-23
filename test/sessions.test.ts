import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { accountStates, readSessions } from "../src/store.ts";
import type { Config, Session } from "../src/types.ts";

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

test("an agent just moved counts in flight on its new account, however long ago it was launched", () => {
  const now = Math.floor(Date.now() / 1000);
  const account = { id: "badis", label: "badis", configDir: "/nowhere", role: "worker" as const, models: ["*"], projects: ["*"] };
  const cfg: Config = { version: 1, accounts: [account], pins: {}, thresholds: { fiveHourMax: 90, sevenDayMax: 95 }, trustedRoots: [] };
  const s = { id: "a", ts: now - 6 * 3600, account: "badis", size: "l", movedAt: now - 10 } as Session;
  assert.deepEqual(accountStates(cfg, [s], () => true)[0].inFlight, ["l"]);
  assert.deepEqual(accountStates(cfg, [{ ...s, movedAt: undefined }], () => true)[0].inFlight, []);
});

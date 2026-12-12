import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// The cache lives in ACR_HOME, read when store.ts loads: set it before importing.
process.env.ACR_HOME = mkdtempSync(join(tmpdir(), "acr-status-"));
const { claudeStatus, knownDegraded, STATUS_TTL } = await import("../src/status.ts");

test("status.claude.com is read at most every 2 minutes, a failed read included", () => {
  let calls = 0;
  let answer: { name: string; status: string }[] | null = null; // unreadable first
  const fetch = () => {
    calls++;
    return answer;
  };
  const t = 2_000_000_000;
  assert.equal(claudeStatus(t, fetch).ok, null);
  answer = [{ name: "Claude Code", status: "major_outage" }];
  assert.equal(claudeStatus(t + STATUS_TTL - 1, fetch).ok, null); // cached: no new call
  assert.equal(calls, 1);
  assert.equal(claudeStatus(t + STATUS_TTL, fetch).ok, false);
  assert.equal(calls, 2);
  assert.equal(knownDegraded(t + STATUS_TTL + 60)?.since, t + STATUS_TTL); // read from the cache only
});

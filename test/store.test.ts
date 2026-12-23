// Usage readings merged per window (pure, no files).
import assert from "node:assert/strict";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { effectivePct } from "../src/pick.ts";
import { currentReadings, manualResetAt, mergeReadings, readUsage } from "../src/store.ts";

// 2026-12-10: a `claude -p` automation on the support account reported no 5-hour window and
// overwrote the 17 % an agent's session had reported: support showed « 5h None% ».
test("mergeReadings: a reading without the 5-hour window does not hide the one another session reported", () => {
  const now = 10_000;
  const agent = {
    rate_limits: { five_hour: { used_percentage: 17, resets_at: now + 3000 }, seven_day: { used_percentage: 92, resets_at: now + 9000 } },
    ts: now - 600,
  };
  const automation = { rate_limits: { seven_day: { used_percentage: 83, resets_at: now + 9000 } }, ts: now - 60 };
  assert.deepEqual(mergeReadings([agent, automation], now), {
    fiveHour: { usedPct: 17, resetsAt: now + 3000 },
    sevenDay: { usedPct: 92, resetsAt: now + 9000 }, // the highest use of the same week
    ts: now - 60,
  });
});

// 2026-12-12: contact's idle Fable session kept showing its 10 December figures (week 39 %, no
// 5-hour window) while its other sessions had reported 74 %: contact looked half empty.
test("mergeReadings: a stale lower weekly figure never hides a higher one of the same week, however old", () => {
  const now = 100_000;
  const opus = {
    rate_limits: {
      five_hour: { used_percentage: 100, resets_at: now - 25_000 },
      seven_day: { used_percentage: 74, resets_at: now + 86400 },
    },
    ts: now - 30_000,
  };
  const idleFable = { rate_limits: { seven_day: { used_percentage: 39, resets_at: now + 86400 } }, ts: now - 10 };
  const u = mergeReadings([opus, idleFable], now);
  assert.deepEqual(u?.sevenDay, { usedPct: 74, resetsAt: now + 86400 });
  assert.equal(u?.ts, now - 10);
  // A week that has reset is gone.
  assert.equal(
    mergeReadings([{ rate_limits: { seven_day: { used_percentage: 99, resets_at: now - 1 } }, ts: now - 100 }], now)?.sevenDay,
    undefined,
  );
  assert.equal(mergeReadings([], now), undefined);
});

test("mergeReadings: a 5-hour window past its reset is known and empty, not unknown", () => {
  const now = 100_000;
  const old = { rate_limits: { five_hour: { used_percentage: 100, resets_at: now - 25_000 } }, ts: now - 30_000 };
  const older = { rate_limits: { five_hour: { used_percentage: 60, resets_at: now - 40_000 } }, ts: now - 45_000 };
  const five = mergeReadings([older, old], now)?.fiveHour;
  assert.deepEqual(five, { usedPct: 100, resetsAt: now - 25_000 }); // the last window, expired
  assert.equal(effectivePct(five, now), 0);
  // A live window wins over an expired one.
  const live = { rate_limits: { five_hour: { used_percentage: 12, resets_at: now + 600 } }, ts: now - 60 };
  assert.deepEqual(mergeReadings([old, live], now)?.fiveHour, { usedPct: 12, resetsAt: now + 600 });
  // No 5-hour reading at all stays unknown.
  assert.equal(
    mergeReadings([{ rate_limits: { seven_day: { used_percentage: 10, resets_at: now + 9 } }, ts: now }], now)?.fiveHour,
    undefined,
  );
});

test("readUsage: an idle session's redrawn reading dates from when its figures last changed", () => {
  const dir = mkdtempSync(join(tmpdir(), "acr-usage-"));
  const sid = "49155ba9-651c-4bdf-aa84-46164c7bf38b";
  const rl = { seven_day: { used_percentage: 39, resets_at: 2_000_000_000 } };
  const snap = join(dir, ".acr-usage.json");
  writeFileSync(snap, JSON.stringify({ rate_limits: rl, model: "claude-fable-5-2", session_id: sid, ts: 1_900_000_000 }));
  writeFileSync(`${snap}.${sid}.last`, JSON.stringify(rl));
  utimesSync(`${snap}.${sid}.last`, 1_899_000_000, 1_899_000_000);
  assert.equal(readUsage(dir, 1_900_000_100)?.ts, 1_899_000_000);
  // Figures that differ from the key file (it lags): the redraw time is kept.
  writeFileSync(`${snap}.${sid}.last`, JSON.stringify({ seven_day: { used_percentage: 38, resets_at: 2_000_000_000 } }));
  assert.equal(readUsage(dir, 1_900_000_100)?.ts, 1_900_000_000);
});

test("manualResetAt: a big weekly drop with the same reset date is a used reset, small or old ones are not", () => {
  const seven = (pct: number, resets_at = 9_000_000) => ({ used_percentage: pct, resets_at });
  const week = (ts: number, pct: number, resets_at?: number) => ({
    ts,
    rate_limits: { five_hour: { used_percentage: 0, resets_at: ts + 600 }, seven_day: seven(pct, resets_at) },
  });
  assert.equal(manualResetAt([week(100, 97), week(200, 100), week(300, 0)]), 300);
  assert.equal(manualResetAt([week(300, 0), week(200, 100), week(400, 3)]), 300); // whatever the order in the file
  assert.equal(manualResetAt([week(100, 40), week(200, 38), week(300, 41)]), undefined); // answers out of order
  assert.equal(manualResetAt([week(100, 100), week(200, 0, 9_600_000)]), undefined); // the usual weekly reset
  assert.equal(manualResetAt([week(100, 30), { ts: 200, rate_limits: { seven_day: seven(14) } }]), undefined); // an idle session whose 5-hour window ended
  assert.equal(manualResetAt([]), undefined);
});

// 2026-12-22, support: the reset used by hand at 09:40 (100 to 0 %) had left the trimmed log when
// session 70899af2, idle since 20 December, redrew its 92 % of that day. Real shapes and dates.
test("readUsage: an idle session's figures from before a reset by hand never win, even once the log is trimmed", () => {
  const dir = mkdtempSync(join(tmpdir(), "acr-usage-"));
  const now = 1_797_998_712; // 23 Dec 05:05:12
  const week = 1_798_142_400; // 24 Dec 21:00, the same before and after the reset
  const idle = "70899af2-651c-4bdf-aa84-46164c7bf38b";
  const rl = { seven_day: { used_percentage: 92, resets_at: week } };
  const snap = join(dir, ".acr-usage.json");
  const redraw = (session_id: string, rate_limits: object, changed: number) => {
    writeFileSync(snap, JSON.stringify({ rate_limits, model: "claude-opus-5-6", session_id, ts: now }));
    writeFileSync(`${snap}.${session_id}.last`, JSON.stringify(rate_limits));
    utimesSync(`${snap}.${session_id}.last`, changed, changed);
  };
  const live = (pct: number, five: number) => ({
    five_hour: { used_percentage: five, resets_at: 1_798_007_400 },
    seven_day: { used_percentage: pct, resets_at: week },
  });
  const line = (ts: number, pct: number, five: number) =>
    JSON.stringify({ rate_limits: live(pct, five), model: "claude-opus-5-6", session_id: "2f5b1652-0", ts });
  writeFileSync(`${snap}l`, `${line(now - 800, 20, 12)}\n${line(now - 67, 20, 13)}\n`);
  redraw(idle, rl, 1_797_792_001); // 20 Dec 19:40:01
  assert.deepEqual(readUsage(dir, now), {
    fiveHour: { usedPct: 13, resetsAt: 1_798_007_400 },
    sevenDay: { usedPct: 20, resetsAt: week },
    ts: now - 67,
  });
  // A real rise, drawn before its log line is written, is seen at once.
  redraw("2f5b1652-0", live(35, 40), now);
  assert.equal(readUsage(dir, now)?.sevenDay?.usedPct, 35);
});

test("currentReadings: the line written when an idle session's 5-hour window ends does not bring back a week from before the reset", () => {
  const seven_day = (used_percentage: number) => ({ used_percentage, resets_at: 9_000_000 });
  const live = (session_id: string, ts: number, pct: number) => ({
    session_id,
    ts,
    rate_limits: { five_hour: { used_percentage: 5, resets_at: 5000 }, seven_day: seven_day(pct) },
  });
  const log = [
    live("a", 100, 99),
    live("b", 200, 0),
    live("b", 300, 2),
    { session_id: "a", ts: 5000, rate_limits: { seven_day: seven_day(99) } },
  ];
  assert.equal(mergeReadings(currentReadings(undefined, log), 5001)?.sevenDay?.usedPct, 2);
  // Nor does its redraw in the same second.
  assert.equal(mergeReadings(currentReadings(log[3], log), 5001)?.sevenDay?.usedPct, 2);
  // Without the 5-hour window but with a new figure (a `claude -p` automation), it counts.
  const rise = { session_id: "b", ts: 5000, rate_limits: { seven_day: seven_day(9) } };
  assert.equal(mergeReadings(currentReadings(undefined, [...log, rise]), 5001)?.sevenDay?.usedPct, 9);
});

test("mergeReadings: of two windows still open, the one that resets later is the current one", () => {
  const five = (used_percentage: number, resets_at: number, ts: number) => ({
    ts,
    rate_limits: { five_hour: { used_percentage, resets_at } },
  });
  const readings = [five(100, 8000, 100), five(3, 12_000, 200)];
  for (const r of [readings, readings.toReversed()]) assert.deepEqual(mergeReadings(r, 1000)?.fiveHour, { usedPct: 3, resetsAt: 12_000 });
});

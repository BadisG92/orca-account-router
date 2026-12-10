// Admission control: pure rules and the queue file (temporary files, no Orca, no launch).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  admission,
  liveItems,
  loadQueue,
  nextToStart,
  type Queued,
  replayArgs,
  replayEnv,
  START_GAP,
  SWAP_LIMIT,
  updateQueue,
} from "../src/admission.ts";
import { pressureOf, swapOf } from "../src/system.ts";

const GB = 2 ** 30;

test("admission: CPU idle under 20 % or critical memory queues the launch", () => {
  assert.deepEqual(admission({ cpuIdle: 45, pressure: "normal", swap: 4 * GB }), { ok: true });
  // 2026-12-10 15:00: load 900, 0 % idle.
  assert.deepEqual(admission({ cpuIdle: 0, pressure: "normal", swap: 0 }), { ok: false, reason: "CPU libre 0 % (moins de 20 %)" });
  assert.equal(admission({ cpuIdle: 19.6, pressure: "normal", swap: 0 }).ok, false);
  assert.equal(admission({ cpuIdle: 20, pressure: "normal", swap: 0 }).ok, true);
  assert.deepEqual(admission({ cpuIdle: 80, pressure: "critical", swap: 0 }), { ok: false, reason: "mémoire critique" });
  // Warning pressure alone is not enough; with a lot of swap it is.
  assert.equal(admission({ cpuIdle: 80, pressure: "warn", swap: SWAP_LIMIT - 1 }).ok, true);
  assert.deepEqual(admission({ cpuIdle: 80, pressure: "warn", swap: 42 * GB }), { ok: false, reason: "mémoire sous tension, swap 42 Go" });
});

test("replayArgs: the prompt becomes the saved copy, --force and --json are dropped", () => {
  assert.deepEqual(replayArgs(["launch", "--project", "/p", "--task", "T", "--prompt", "fais X", "--json", "--model", "opus"], "/q/1.md"), [
    "launch",
    "--project",
    "/p",
    "--task",
    "T",
    "--model",
    "opus",
    "--prompt-file",
    "/q/1.md",
  ]);
  assert.deepEqual(replayArgs(["launch", "--prompt-file=/tmp/b.md", "--force", "--extra-args=--x"], "/q/2.md"), [
    "launch",
    "--extra-args=--x",
    "--prompt-file",
    "/q/2.md",
  ]);
});

test("replayEnv: keeps the launcher's roles and Orca terminal, nothing else", () => {
  assert.deepEqual(
    replayEnv({ ACR_ROLE: "orchestrator", ACR_SCOPE: "/p", ORCA_TERMINAL_HANDLE: "term_1", HOME: "/Users/x", PATH: "/bin" }),
    {
      ACR_ROLE: "orchestrator",
      ACR_SCOPE: "/p",
      ORCA_TERMINAL_HANDLE: "term_1",
    },
  );
});

const item = (id: string, extra: Partial<Queued> = {}): Queued => ({
  id,
  ts: 1000,
  mode: "terminal",
  project: "/p",
  task: id,
  model: "opus",
  argv: ["launch"],
  env: {},
  reason: "CPU libre 5 %",
  ...extra,
});

test("nextToStart: first in first out, a gap between starts, a waiting headless run is not passed", () => {
  const t = 10_000;
  assert.equal(nextToStart({ items: [], lastStart: 0 }, t), undefined);
  assert.equal(nextToStart({ items: [item("a"), item("b")], lastStart: 0 }, t)?.id, "a");
  assert.equal(nextToStart({ items: [item("a")], lastStart: t - START_GAP + 1 }, t), undefined);
  assert.equal(nextToStart({ items: [item("h", { mode: "headless", pid: 42 }), item("b")], lastStart: 0 }, t), undefined);
});

test("liveItems: a headless run whose process is gone leaves the queue", () => {
  const items = [item("a"), item("h", { pid: 1 }), item("dead", { pid: 2 })];
  assert.deepEqual(
    liveItems(items, (pid) => pid === 1).map((x) => x.id),
    ["a", "h"],
  );
});

test("queue file: kept in order under its lock", () => {
  const file = join(mkdtempSync(join(tmpdir(), "acr-queue-")), "queue.json");
  assert.deepEqual(loadQueue(file), []);
  updateQueue((q) => {
    q.items.push(item("a"), item("b"));
  }, file);
  const head = updateQueue((q) => {
    const h = q.items.shift();
    q.lastStart = 5;
    return h;
  }, file);
  assert.equal(head?.id, "a");
  assert.deepEqual(
    loadQueue(file).map((x) => x.id),
    ["b"],
  );
});

test("memory readings: pressure level and swap in any unit", () => {
  assert.equal(pressureOf("1\n"), "normal");
  assert.equal(pressureOf("2"), "warn");
  assert.equal(pressureOf("4"), "critical");
  assert.equal(pressureOf(""), undefined); // sysctl failed: unknown, not "normal"
  assert.equal(swapOf("total = 5120.00M  used = 4256.38M  free = 863.62M  (encrypted)"), Math.round(4256.38 * 2 ** 20));
  assert.equal(swapOf("total = 44.00G  used = 42.50G  free = 1.50G"), Math.round(42.5 * GB));
  assert.equal(swapOf(""), undefined);
});

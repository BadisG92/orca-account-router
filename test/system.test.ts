import assert from "node:assert/strict";
import { test } from "node:test";
import { appMemory, appName, cpuBetween, parseSize, simulatorsOf } from "../src/system.ts";

test("parses top memory sizes", () => {
  assert.equal(parseSize("50G"), 50 * 2 ** 30);
  assert.equal(parseSize("687M+"), 687 * 2 ** 20);
  assert.equal(parseSize("12K-"), 12 * 2 ** 10);
});

test("groups processes under readable app names", () => {
  assert.equal(
    appName("/Applications/Orca.app/Contents/Frameworks/Orca Helper (Renderer).app/Contents/MacOS/Orca Helper (Renderer)"),
    "Orca",
  );
  assert.equal(appName("claude"), "Claude Code");
  assert.equal(appName("/usr/libexec/trustd"), "macOS");
  assert.equal(appName("/Users/u/Projects/media-forge/env/bin/python", "/Users/u"), "python · media-forge");
});

test("CPU % is the busy share between two readings", () => {
  assert.equal(cpuBetween({ busy: 1000, total: 10_000 }, { busy: 1250, total: 11_000 }), 25);
  assert.equal(cpuBetween({ busy: 1000, total: 10_000 }, { busy: 1000, total: 10_000 }), undefined); // no time passed
  assert.equal(cpuBetween({ busy: 9000, total: 90_000 }, { busy: 10, total: 100 }), undefined); // counters restarted (reboot)
});

test("sums top footprints per app, biggest first, the rest under Autres", () => {
  const top = ["Processes: 12 total", "CPU usage: 3.0% user, 2.0% sys, 95.0% idle", "", "PID  MEM", "1    10M", "2    2G+", "3    512M-"]
    .concat(Array.from({ length: 9 }, (_, i) => `${10 + i}  ${i + 1}K`))
    .join("\n");
  const ps = ["    1 /sbin/launchd", "    2 /Applications/Orca.app/Contents/MacOS/Orca", "    3 claude", "    4 /usr/libexec/gone"]
    .concat(Array.from({ length: 9 }, (_, i) => `   ${10 + i} /opt/tool${i}`))
    .join("\n");
  const m = appMemory(top, ps);
  assert.equal(m.claudeProcs, 1);
  assert.deepEqual(m.apps.slice(0, 3), [
    { name: "Orca", bytes: 2 * 2 ** 30, procs: 1 },
    { name: "Claude Code", bytes: 512 * 2 ** 20, procs: 1 },
    { name: "macOS", bytes: 10 * 2 ** 20, procs: 2 }, // pid 4 has no footprint: counted, 0 bytes
  ]);
  assert.equal(m.apps.length, 9);
  assert.deepEqual(m.apps[8], { name: "Autres", bytes: (1 + 2 + 3 + 4) * 2 ** 10, procs: 4 });
});

test("counts booted simulators from simctl JSON", () => {
  const json = JSON.stringify({
    devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
        { name: "iPhone 17e", state: "Booted", udid: "A" },
        { name: "ryze-audit", state: "Booted", udid: "B" },
      ],
      "com.apple.CoreSimulator.SimRuntime.watchOS-26-0": [],
    },
  });
  assert.deepEqual(simulatorsOf(json), { booted: 2, names: ["iPhone 17e", "ryze-audit"] });
  assert.deepEqual(simulatorsOf(JSON.stringify({ devices: {} })), { booted: 0, names: [] });
  assert.throws(() => simulatorsOf("not json"));
});

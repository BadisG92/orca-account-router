// The state shown for agents and orchestrators: Orca's "working" checked against the transcript.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkStates } from "../src/agent-state.ts";

const line = (o: unknown) => `${JSON.stringify(o)}\n`;

function file(name: string, entries: unknown[]): string {
  const f = join(mkdtempSync(join(tmpdir(), "acr-state-")), `${name}.jsonl`);
  writeFileSync(f, entries.map(line).join(""));
  return f;
}

// revery-silk 20261210-d05c51: its turn closed at 11:07, Orca never sent "done".
test("checkStates: a working agent whose transcript closed its turn is done; a running one stays working", () => {
  const ended = file("ended", [
    { type: "user", message: { content: "Mission" } },
    { type: "assistant", message: { content: [{ type: "text", text: "Fait. Questions : 1) …" }] } },
    { type: "system", subtype: "turn_duration" },
  ]);
  const running = file("running", [
    { type: "user", message: { content: "Mission" } },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: {} }] } },
  ]);
  const files: Record<string, string> = { a: ended, b: running, orch: ended };
  const looked: string[] = [];
  const snap = checkStates(
    {
      agents: [
        { id: "a", state: "working" },
        { id: "b", state: "working" },
        { id: "c", state: "working" }, // no transcript found: Orca's state is kept
        { id: "d", state: "waiting" },
      ],
      orchestrators: [
        { project: "orch", running: true, state: "working" },
        { project: "off", running: false, state: "stopped" },
      ],
    },
    (id) => {
      looked.push(id);
      return files[id];
    },
    (name) => files[name],
  );
  assert.deepEqual(
    snap.agents.map((a) => a.state),
    ["done", "working", "working", "waiting"],
  );
  assert.deepEqual(
    snap.orchestrators.map((o) => o.state),
    ["done", "stopped"],
  );
  assert.deepEqual(looked, ["a", "b", "c"]); // only agents shown working are looked up
});

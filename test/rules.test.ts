// Badis's rules that code can guarantee (AGENTS.md, « Règles de Badis »).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { envPrefix } from "../src/orchestrator.ts";

const ROOT = join(import.meta.dirname, "..");
const sources = ["src", "plugin"].flatMap((dir) =>
  readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((f) => /\.(ts|js|mjs)$/.test(f) && !f.includes("node_modules"))
    .map((f) => ({ file: `${dir}/${f}`, text: readFileSync(join(ROOT, dir, f), "utf8") })),
);

// Nothing leaves the Mac except Tailscale (no URL), APNs and the public status page.
const ALLOWED_HOSTS = new Set([
  "www.apple.com", // plist DOCTYPE only, never fetched
  "hub", // URL parsing base for incoming requests, never fetched
  "status.claude.com",
  "api.push.apple.com",
  "api.sandbox.push.apple.com",
  "localhost",
  "127.0.0.1",
]);

test("no network host outside the allowed exceptions", () => {
  for (const { file, text } of sources) {
    for (const m of text.matchAll(/(?:https?|wss?):\/\/([a-z0-9.-]+)/gi)) {
      assert.ok(ALLOWED_HOSTS.has(m[1].toLowerCase()), `${file}: ${m[0]}`);
    }
    assert.doesNotMatch(text, /anthropic\.com/, `${file} names an Anthropic server`);
  }
});

test("Claude Code credentials are only checked for existence, never read", () => {
  const store = sources.find((s) => s.file === "src/store.ts")?.text ?? "";
  const lookup = store.split("\n").find((l) => l.includes("const keychainLookup")) ?? "";
  assert.notEqual(lookup, "", "keychainLookup not found in src/store.ts");
  assert.doesNotMatch(lookup, /"-w"|"-g"/);
  assert.throws(() => envPrefix({ X: "keychain:Claude Code-credentials-abcd1234" }));
});

test("acr never kills or relaunches Orca", () => {
  for (const { file, text } of sources) {
    assert.doesNotMatch(text, /\b(pkill|killall)\b|open\s+-a\s+Orca|"open",\s*\["-a",\s*"Orca"/i, file);
  }
});

test("node_modules is never committed", () => {
  const tracked = execFileSync("git", ["ls-files", "--", "node_modules", "**/node_modules/**"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(tracked.trim(), "");
});

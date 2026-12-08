import assert from "node:assert/strict";
import { test } from "node:test";
import { appName, parseSize } from "../src/system.ts";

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

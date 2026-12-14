// Le Hub « Media »: the pure rules of src/media.ts, on transcript lines in their real shapes.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  disposition,
  hitsOfLine,
  type IndexedItem,
  isSecretPath,
  kindOf,
  linkId,
  mayHoldMedia,
  mediaId,
  mediaPage,
  mediaProjects,
  mergeItems,
  mimeOf,
  parseMediaQuery,
  publishedLink,
  shortTitle,
  transcriptOwner,
  workspaceRepo,
} from "../src/media.ts";

const HOME = "/Users/b";

// Lines as Claude Code writes them (trimmed to the fields that matter).
const sendLine = JSON.stringify({
  type: "assistant",
  timestamp: "2026-12-09T00:50:18.979Z",
  cwd: "/Users/b/orca/workspaces/le-hub/widgets",
  sessionId: "fa0e7233-1814-4630-9f90-22f6cad1ca2d",
  message: {
    content: [
      { type: "text", text: "Voici l'écran." },
      {
        type: "tool_use",
        id: "toolu_016nj",
        name: "SendUserFile",
        input: {
          files: ["/Users/b/shots/widgets.png", "relative.png", "/Users/b/doc/plan.pdf"],
          caption: "Le Hub — widgets",
          status: "proactive",
        },
      },
    ],
  },
});
const publishLine = JSON.stringify({
  type: "assistant",
  timestamp: "2026-12-09T00:45:50.000Z",
  message: {
    content: [
      {
        type: "tool_use",
        id: "toolu_pub1",
        name: "mcp__claude-artifacts__publish_files",
        input: { files: [{ as: "index.html", path: "/x/directions.html" }], title: "Le Hub, refonte" },
      },
    ],
  },
});
const resultJson = {
  slug: "bb0a374e-01dd-4435-8d8f-a5800b3d2d89",
  title: "Le Hub, refonte",
  updated_at: "2026-12-09T00:45:54Z",
  url: "https://claude.ai/artifact/Q6baPW96Zw9eoLGs3zVf5S",
};
const resultLine = (id: string) =>
  JSON.stringify({
    type: "user",
    timestamp: "2026-12-09T00:45:54.500Z",
    message: { content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: JSON.stringify(resultJson) }] }] },
  });
// A system line listing tools also names SendUserFile and the publish tools: not media.
const systemLine = JSON.stringify({
  type: "system",
  timestamp: "2026-12-09T00:40:00.000Z",
  message: { content: [{ type: "tool_use", id: "x", name: "SendUserFile", input: { files: ["/Users/b/nope.png"] } }] },
});

test("hitsOfLine: SendUserFile files (absolute only) with the caption and the line's time", () => {
  const hits = hitsOfLine(sendLine, {});
  assert.deepEqual(hits, [
    { type: "file", path: "/Users/b/shots/widgets.png", at: 1796777418, caption: "Le Hub — widgets" },
    { type: "file", path: "/Users/b/doc/plan.pdf", at: 1796777418, caption: "Le Hub — widgets" },
  ]);
  assert.deepEqual(hitsOfLine(systemLine, {}), []);
  assert.deepEqual(hitsOfLine("{broken", {}), []);
});

test("hitsOfLine: a publish call's result, even read by a later refresh, is one link", () => {
  const pending: Record<string, number> = {};
  assert.deepEqual(hitsOfLine(publishLine, pending), []);
  assert.deepEqual(Object.keys(pending), ["toolu_pub1"]);
  // the result of another tool (get_artifact returns the same JSON) is not media
  assert.deepEqual(hitsOfLine(resultLine("toolu_other"), pending), []);
  assert.deepEqual(hitsOfLine(resultLine("toolu_pub1"), pending), [
    { type: "link", url: resultJson.url, title: "Le Hub, refonte", at: 1796777154 },
  ]);
  assert.deepEqual(pending, {});
});

test("publishedLink: claude.ai urls only; an error text is not a link", () => {
  assert.equal(publishedLink([{ type: "text", text: "Error: conflict" }]), undefined);
  assert.equal(publishedLink(JSON.stringify({ url: "https://evil.example/x" })), undefined);
  assert.deepEqual(publishedLink(JSON.stringify({ url: "https://claude.ai/artifact/a", title: 3 })), {
    url: "https://claude.ai/artifact/a",
    title: "",
  });
});

test("mayHoldMedia: cheap filter before parsing", () => {
  assert.equal(mayHoldMedia(sendLine, false), true);
  assert.equal(mayHoldMedia(publishLine, false), true);
  assert.equal(mayHoldMedia(resultLine("toolu_pub1"), false), false);
  assert.equal(mayHoldMedia(resultLine("toolu_pub1"), true), true);
});

test("kind and mime from the extension; SVG is a file", () => {
  assert.equal(kindOf("/a/B.JPEG"), "image");
  assert.equal(kindOf("/a/x.heic"), "image");
  assert.equal(kindOf("/a/x.m4v"), "video");
  assert.equal(kindOf("/a/x.svg"), "file");
  assert.equal(mimeOf("/a/x.svg"), "image/svg+xml");
  assert.equal(mimeOf("/a/x.md"), "text/markdown");
  assert.equal(mimeOf("/a/x.mov"), "video/quicktime");
  assert.equal(mimeOf("/a/x.bin"), "application/octet-stream");
});

test("secret files are never indexed", () => {
  for (const p of [
    "/Users/b/p/.env",
    "/Users/b/p/.env.local",
    "/Users/b/keys/AuthKey_X.p8",
    "/Users/b/c/cert.pem",
    "/Users/b/c/server.key",
    "/Users/b/c/id.p12",
    "/Users/b/x/id_rsa.pub",
    "/Users/b/x/id_ed25519",
    "/Users/b/.ssh/config",
    "/Users/b/Library/Keychains/login.keychain-db",
  ])
    assert.equal(isSecretPath(p, HOME), true, p);
  for (const p of ["/Users/b/p/env.md", "/Users/b/shots/keyboard.png", "/Users/b/doc/plan.pdf"])
    assert.equal(isSecretPath(p, HOME), false, p);
});

test("ids: stable, by path and size; one per artifact url", () => {
  assert.match(mediaId("/a.png", 10), /^[0-9a-f]{32}$/);
  assert.equal(mediaId("/a.png", 10), mediaId("/a.png", 10));
  assert.notEqual(mediaId("/a.png", 10), mediaId("/a.png", 11));
  assert.equal(linkId("https://claude.ai/artifact/a"), linkId("https://claude.ai/artifact/a"));
});

test("owner: orchestrator session, acr agent, worktree repo, Jarvis's home", () => {
  const orchs = [
    { name: "jarvis", project: HOME, sessionId: "s-jarvis" },
    { name: "le-hub", project: `${HOME}/Projects/le-hub`, sessionId: "s-hub" },
  ];
  assert.deepEqual(transcriptOwner({ sessionId: "s-hub", cwd: `${HOME}/orca/workspaces/le-hub/x` }, orchs, HOME), {
    project: "le-hub",
    sourceId: "orch:le-hub",
  });
  assert.deepEqual(
    transcriptOwner({ sessionId: "s1", cwd: "/tmp/x", agent: { id: "20261214-abc", project: `${HOME}/Projects/ink-slayer` } }, orchs, HOME),
    { project: "ink-slayer", sourceId: "20261214-abc" },
  );
  assert.deepEqual(
    transcriptOwner({ sessionId: "s2", cwd: `${HOME}/orca/workspaces/le-hub/w`, repo: `${HOME}/Projects/le-hub` }, orchs, HOME),
    { project: "le-hub", sourceId: "s2" },
  );
  assert.deepEqual(transcriptOwner({ sessionId: "s3", cwd: HOME }, orchs, HOME), { project: "jarvis", sourceId: "s3" });
  assert.equal(workspaceRepo(`${HOME}/orca/workspaces/ink-slayer/build-ios/src`, HOME), `${HOME}/Projects/ink-slayer`);
  assert.equal(workspaceRepo(`${HOME}/Projects/x`, HOME), undefined);
});

const item = (id: string, at: number, over: Partial<IndexedItem> = {}): IndexedItem => ({
  id,
  kind: "image",
  name: `${id}.png`,
  at,
  project: "p",
  source: { type: "message", id: "s", title: "" },
  width: null,
  height: null,
  size: 1,
  duration: null,
  poster: null,
  mime: "image/png",
  url: null,
  ...over,
});

test("mergeItems: the same file twice is one item at its newest time and source; facts kept", () => {
  const merged = mergeItems([
    item("a", 10, { width: 100, height: 50, source: { type: "question", id: "q-1", title: "Q" } }),
    item("a", 20, { source: { type: "message", id: "orch:p", title: "re-sent" } }),
    item("b", 15),
  ]);
  assert.deepEqual(
    merged.map((i) => [i.id, i.at, i.source.id, i.width]),
    [
      ["a", 20, "orch:p", 100],
      ["b", 15, "s", null],
    ],
  );
});

test("mergeItems: an artifact republished without a title keeps its last title", () => {
  const src = (title: string) => ({ type: "message" as const, id: "s", title });
  const [l] = mergeItems([
    item("l", 10, { kind: "link", name: "Banc", source: src("Banc") }),
    item("l", 20, { kind: "link", name: "https://claude.ai/artifact/x", source: src("") }),
  ]);
  assert.deepEqual([l.at, l.name, l.source.title], [20, "Banc", "Banc"]);
});

test("mediaPage: newest first, by kind, before, next; a group of one time never split", () => {
  const items = [
    item("a", 50),
    item("b", 40),
    item("c", 40),
    item("d", 30),
    item("l", 45, { kind: "link" }),
    item("z", 60, { project: "q" }),
  ];
  const p1 = mediaPage(items, { project: "p", limit: 2 });
  assert.deepEqual(
    p1.items.map((i) => i.id),
    ["a", "l"],
  );
  assert.equal(p1.next, 45);
  // limit 2 would cut b|c (both at 40): the page stops before them
  const p2 = mediaPage(items, { project: "p", limit: 2, before: 45 });
  assert.deepEqual(
    p2.items.map((i) => i.id),
    ["b", "c"],
  );
  assert.equal(p2.next, 40);
  const p3 = mediaPage(items, { project: "p", limit: 2, before: 41 });
  assert.equal(p3.items.length, 2);
  const cut = mediaPage(items, { project: "p", limit: 3 });
  assert.deepEqual(
    cut.items.map((i) => i.id),
    ["a", "l"],
  );
  const one = mediaPage(items, { project: "p", limit: 1, before: 45 }); // the group alone is bigger than the page
  assert.deepEqual(
    one.items.map((i) => i.id),
    ["b", "c"],
  );
  const last = mediaPage(items, { project: "p", limit: 10, before: 40 });
  assert.deepEqual(
    last.items.map((i) => i.id),
    ["d"],
  );
  assert.equal(last.next, null);
  assert.deepEqual(
    mediaPage(items, { project: "p", kind: "link", limit: 60 }).items.map((i) => i.id),
    ["l"],
  );
  assert.equal("project" in p1.items[0], false);
});

test("parseMediaQuery: project required, known kind, limit 1-200", () => {
  const q = (s: string) => parseMediaQuery(new URLSearchParams(s));
  assert.deepEqual(q("project=ryze"), { project: "ryze", kind: undefined, before: undefined, limit: 60 });
  assert.deepEqual(q("project=ryze&kind=video&before=12.5&limit=200"), { project: "ryze", kind: "video", before: 12.5, limit: 200 });
  for (const bad of ["", "project=ryze&kind=gif", "project=ryze&limit=0", "project=ryze&limit=201", "project=ryze&before=x"])
    assert.throws(() => q(bad), /./, bad);
});

test("mediaProjects: counts, newest first, cover = newest picture or video poster", () => {
  const list = mediaProjects([
    item("v", 90, { project: "a", kind: "video", poster: { id: "pv" } }),
    item("i", 80, { project: "a" }),
    item("f", 70, { project: "a", kind: "file" }),
    item("l", 95, { project: "b", kind: "link" }),
  ]);
  assert.deepEqual(list, [
    { project: "b", images: 0, videos: 0, files: 0, links: 1, latestAt: 95, cover: null },
    { project: "a", images: 1, videos: 1, files: 1, links: 0, latestAt: 90, cover: { id: "pv" } },
  ]);
});

test("titles and content-disposition", () => {
  assert.equal(shortTitle("a\n b"), "a b");
  assert.equal(shortTitle("x".repeat(300)).length, 200);
  assert.equal(disposition("plan.pdf"), 'inline; filename="plan.pdf"');
  assert.equal(disposition('Écran "1".png'), `inline; filename="_cran _1_.png"; filename*=UTF-8''%C3%89cran%20%221%22.png`);
});

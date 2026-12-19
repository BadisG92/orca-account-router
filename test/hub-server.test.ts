// The Le Hub HTTP server with fake effects on 127.0.0.1: no terminal, keychain or ~/.acr is touched.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import { HubError, type HubSnapshot, orchestratorGuard, type PairState, type Peer } from "../src/hub.ts";
import { createHubServer, type Journal } from "../src/hub-server.ts";
import type { HudResult } from "../src/hud.ts";

const TOKEN = "test-token-123";
const PDF_ID = "a".repeat(32);
const WEBP_ID = "b".repeat(32);
const mediaItem = (id: string, kind: "image" | "file", name: string, at: number) => ({
  id,
  kind,
  name,
  at,
  project: "le-hub",
  source: { type: "message" as const, id: "orch:le-hub", title: "" },
  width: null,
  height: null,
  size: 1000,
  duration: null,
  poster: null,
  mime: null,
  url: null,
});
const MEDIA = {
  items: [mediaItem(PDF_ID, "file", "plan.pdf", 200), mediaItem(WEBP_ID, "image", "shot.webp", 100)],
  files: {
    [PDF_ID]: { path: "/x/plan.pdf", size: 1000, mime: "application/pdf", kind: "file" as const },
    [WEBP_ID]: { path: "/x/shot.webp", size: 1000, mime: "image/webp", kind: "image" as const },
    ["c".repeat(32)]: { path: "/x/changed.pdf", size: 5, mime: "application/pdf", kind: "file" as const },
  },
};
const auth = { authorization: `Bearer ${TOKEN}` };
let base = "";
let peer: Peer | undefined;
let pairing: PairState = { claimed: false, allowed: ["iphone-13-pro"] };
const hud: HudResult[] = [];
const typed: string[] = [];
const answered: string[] = [];
const logs = new Map<string, number>();
const uploads = new Map<string, { ext: string; size: number }>();
const savedTexts: string[] = [];
let journalData: Journal = { actions: [], entries: [], proposals: [] };
const devices: unknown[] = [];
const activityTokens: unknown[] = [];
const orchState: Record<string, { running: boolean; idle: boolean }> = {
  busy: { running: true, idle: false },
  calm: { running: true, idle: true },
  off: { running: false, idle: false },
};

const snap = {
  ts: 1,
  accounts: [],
  orchestrators: [],
  approvals: [],
  hud: [],
  jarvis: true,
  agents: [],
  history: [],
} as unknown as HubSnapshot;

const VIDEO = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));
const pressed: string[] = [];
const server = createHubServer({
  token: TOKEN,
  selfUser: () => 7,
  whois: async () => peer,
  loadPairing: () => pairing,
  savePairing: (p) => {
    pairing = p;
  },
  snapshot: async () => snap,
  agent: async (id) =>
    id === "orch:ryze"
      ? {
          id,
          title: "Orchestrateur ryze",
          project: "ryze",
          account: "perso",
          model: "opus",
          state: "waiting",
          messages: [{ role: "assistant" as const, text: "Les planches", at: 1, images: ["/x/board-B.png", "/x/gone.png"] }],
          pending: {
            kind: "question" as const,
            id: "toolu_q1",
            at: 1,
            header: "Couleur",
            question: "Quelle couleur ?",
            options: [
              { label: "Rouge", description: "" },
              { label: "Bleu", description: "" },
            ],
            answerable: true,
          },
        }
      : id === "20261219-a1b2c3"
        ? {
            id,
            title: "Audit Gemini",
            project: "le-hub",
            account: "gemini-marketing",
            model: "gemini-4-neon-high",
            provider: "gemini" as const,
            state: "waiting",
            messages: [
              { role: "user" as const, text: "Vérifie le badge", at: 10 },
              { role: "assistant" as const, text: "Badge vérifié.", at: 20 },
            ],
            pending: {
              kind: "question" as const,
              id: "step:6:0",
              at: 25,
              header: "",
              question: "Couleur ?",
              options: [
                { label: "Rouge", description: "" },
                { label: "Bleu", description: "" },
              ],
              answerable: true,
            },
          }
        : undefined,
  journal: async () => journalData,
  markRead: (id) => {
    if (id === "q-ffffff") throw new HubError(404, "message inconnu");
    if (id === "q-abc123") throw new HubError(409, "question");
    return `${id} lu`;
  },
  answer: (id, text) => {
    if (id === "q-000000") throw new HubError(409, "déjà répondu");
    if (id !== "q-abc123") throw new HubError(404, "inconnue");
    answered.push(`${id}: ${text}`);
    return "réponse transmise à ryze";
  },
  mission: (target, text) => {
    if (target === "nobody") throw new HubError(404, "orchestrateur nobody inconnu");
    typed.push(`${target}: ${text}`);
    return `mission transmise à ${target}`;
  },
  choose: (id, p, choice) => {
    pressed.push(`${id}:${p.id}:${choice}`);
    return "répondu";
  },
  orchestrator: (name, action) => {
    const s = orchState[name];
    if (!s) throw new HubError(404, "inconnu");
    const refused = orchestratorGuard(action, s);
    if (refused) throw refused;
    return `${name} ${action}`;
  },
  addDevice: (d) => void devices.push(d),
  addActivityToken: (kind, t) => {
    activityTokens.push({ kind, ...t });
    return kind === "start" ? "jeton de démarrage enregistré" : "jeton de mise à jour enregistré";
  },
  fileSize: (p) => (p === "/x/clip.mp4" ? VIDEO.length : p === "/x/plan.pdf" || p === "/x/shot.webp" ? 1000 : undefined),
  fileStream: (_p, start, end) => Readable.from([VIDEO.subarray(start, end + 1)]),
  readFile: (p) => (p === "/x/board-B.png" ? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]) : undefined),
  saveUpload: (id, ext, data) => void uploads.set(id, { ext, size: data.length }),
  saveLog: (id, data) => {
    logs.set(id, data.length);
    return `/logs/${id}.json`;
  },
  uploadPath: (id) => (uploads.has(id) ? `/up/${id}.${uploads.get(id)?.ext}` : undefined),
  saveText: (text) => {
    savedTexts.push(text);
    return `/up/long-${savedTexts.length}.md`;
  },
  media: async () => MEDIA,
  hudLog: () => hud,
  logHud: (r) => void hud.push(r),
  log: () => {},
  now: () => 1000,
  pollMs: 50,
  pingMs: 50,
});

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = auth) => {
  const r = await fetch(base + path, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: r.status, json: (await r.json()) as Record<string, unknown> };
};

test("auth: every route but pair needs the bearer token", async () => {
  for (const [m, p] of [
    ["GET", "/v1/health"],
    ["GET", "/v1/snapshot"],
    ["GET", "/v1/events"],
    ["GET", "/v1/journal"],
    ["GET", "/v1/agents/orch%3Aryze"],
    ["POST", "/v1/missions"],
    ["POST", "/v1/devices"],
    ["POST", "/v1/activities"],
    ["GET", "/nope"],
  ]) {
    assert.equal((await call(m, p, undefined, {})).status, 401, p);
    assert.equal((await call(m, p, undefined, { authorization: "Bearer wrong" })).status, 401, p);
  }
  assert.deepEqual((await call("GET", "/v1/health")).json, { ok: true, version: 1 });
  assert.equal((await call("GET", "/nope")).status, 404);
});

test("pairing: token only to the allowed node while open", async () => {
  peer = { name: "tablet", user: 7, tagged: false, shared: false };
  assert.equal((await call("POST", "/v1/pair", undefined, {})).status, 403);
  peer = { name: "iphone-13-pro", user: 7, tagged: false, shared: false };
  const ok = await call("POST", "/v1/pair", undefined, {});
  assert.deepEqual(ok, { status: 200, json: { token: TOKEN } });
  assert.equal(pairing.claimed, true);
  const again = await call("POST", "/v1/pair", undefined, {});
  assert.equal(again.status, 403);
  assert.match(String(again.json.error), /acr hub pair/);
  pairing = { ...pairing, openUntil: 2000 }; // acr hub pair
  assert.equal((await call("POST", "/v1/pair", undefined, {})).status, 200);
  assert.equal(pairing.openUntil, undefined); // closes again once used
});

test("reads: snapshot, agent, journal", async () => {
  assert.equal((await call("GET", "/v1/snapshot")).json.jarvis, true);
  assert.equal((await call("GET", "/v1/agents/orch%3Aryze")).json.title, "Orchestrateur ryze");
  assert.equal((await call("GET", "/v1/agents/20261208-abcdef")).status, 404);
  assert.equal((await call("GET", "/v1/agents/..%2F..%2Fetc")).status, 400);
  assert.equal((await call("GET", "/v1/agents/%E0%A4%A")).status, 400);
  assert.deepEqual((await call("GET", "/v1/journal")).json, { actions: [], entries: [], proposals: [] });
});

test("validation: malformed, oversized and invalid bodies", async () => {
  assert.equal((await call("POST", "/v1/approvals/q-abc123/answer", "{not json")).status, 400);
  assert.equal((await call("POST", "/v1/approvals/q-abc123/answer", { answer: "" })).status, 400);
  assert.equal((await call("POST", "/v1/approvals/bad;id/answer", { answer: "oui" })).status, 400);
  assert.equal((await call("POST", "/v1/missions", { requestId: "x", target: "ryze", text: "a" })).status, 400);
  assert.equal((await call("POST", "/v1/missions", { text: "x".repeat(300_000) })).status, 413);
  assert.equal((await call("POST", "/v1/orchestrators/a%20b/stop")).status, 400);
  assert.equal((await call("POST", "/v1/devices", { token: "nothex", environment: "sandbox" })).status, 400);
  const d = await call("POST", "/v1/devices", { token: "ab".repeat(32), environment: "production" });
  assert.equal(d.status, 200);
  assert.equal(devices.length, 1);
});

test("activities: keeps a valid token, refuses bad bodies, not in the HUD log", async () => {
  const before = hud.length;
  for (const bad of [
    { kind: "stop", token: "ab".repeat(32), environment: "sandbox" },
    { kind: "start", token: "nothex", environment: "sandbox" },
    { kind: "update", token: "ab".repeat(32), environment: "dev" },
    { kind: "update", environment: "sandbox" },
  ]) {
    assert.equal((await call("POST", "/v1/activities", bad)).status, 400, JSON.stringify(bad));
  }
  const r = await call("POST", "/v1/activities", { kind: "start", token: "CD".repeat(32), environment: "production" });
  assert.deepEqual(r, { status: 200, json: { ok: true, note: "jeton de démarrage enregistré" } });
  assert.deepEqual(activityTokens, [{ kind: "start", token: "cd".repeat(32), environment: "production", at: 1000 }]);
  assert.equal(hud.length, before);
});

test("answers: ok, 404, 409, logged in the HUD log", async () => {
  assert.deepEqual((await call("POST", "/v1/approvals/q-abc123/answer", { answer: "oui" })).json, {
    ok: true,
    note: "réponse transmise à ryze",
  });
  assert.equal((await call("POST", "/v1/approvals/q-ffffff/answer", { answer: "oui" })).status, 404);
  assert.equal((await call("POST", "/v1/approvals/q-000000/answer", { answer: "oui" })).status, 409);
  const answers = hud.filter((r) => r.kind === "answer");
  assert.deepEqual(
    answers.map((r) => [r.target, r.ok]),
    [
      ["q-abc123", true],
      ["q-ffffff", false],
      ["q-000000", false],
    ],
  );
});

test("missions: a repeated requestId is applied once", async () => {
  const body = { requestId: "0e0f2b3c-1111-4222-8333-944455556666", target: "ryze", text: "Lance les tests" };
  const first = await call("POST", "/v1/missions", body);
  assert.deepEqual(first.json, { ok: true, note: "mission transmise à ryze" });
  const second = await call("POST", "/v1/missions", body);
  assert.equal(second.status, 200);
  assert.match(String(second.json.note), /déjà appliquée/);
  assert.deepEqual(typed, ["ryze: Lance les tests"]);
  assert.equal(hud.filter((r) => r.id === body.requestId).length, 1);
  assert.equal(
    (await call("POST", "/v1/missions", { ...body, requestId: "0e0f2b3c-1111-4222-8333-000000000000", target: "nobody" })).status,
    404,
  );
});

test("sent images: paths become ids the app can fetch, nothing else is served", async () => {
  const a = await call("GET", "/v1/agents/orch%3Aryze");
  const msg = (a.json.messages as { text: string; images: { id: string; name: string }[] }[])[0];
  assert.equal(JSON.stringify(a.json).includes("/x/"), false);
  assert.deepEqual(
    msg.images.map((i) => i.name),
    ["board-B.png", "gone.png"],
  );
  const r = await fetch(`${base}/v1/images/${msg.images[0].id}`, { headers: auth });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "image/png");
  assert.equal((await r.arrayBuffer()).byteLength, 9);
  assert.equal((await fetch(`${base}/v1/images/${msg.images[0].id}`)).status, 401);
  assert.equal((await fetch(`${base}/v1/images/${msg.images[1].id}`, { headers: auth })).status, 404);
  assert.equal((await fetch(`${base}/v1/images/${"0".repeat(32)}`, { headers: auth })).status, 404);
});

test("a question's pictures reach the app as ids, never as paths", async () => {
  const saved = snap.approvals;
  (snap as { approvals: unknown[] }).approvals = [
    {
      id: "q-abc123",
      project: "ink-slayer",
      question: "Variante 1 ou 2 ?",
      options: [],
      critical: false,
      at: 1,
      images: ["/x/board-B.png"],
    },
  ];
  try {
    const r = await call("GET", "/v1/snapshot");
    assert.equal(JSON.stringify(r.json).includes("/x/"), false);
    const img = (r.json.approvals as { images: { id: string; name: string }[] }[])[0].images[0];
    assert.equal(img.name, "board-B.png");
    assert.equal((await fetch(`${base}/v1/images/${img.id}`, { headers: auth })).status, 200);
  } finally {
    (snap as { approvals: unknown[] }).approvals = saved;
  }
});

test("a question's videos: ids with their facts and poster, played by byte ranges", async () => {
  const saved = snap.approvals;
  (snap as { approvals: unknown[] }).approvals = [
    {
      id: "q-abc123",
      project: "ink-slayer",
      question: "Ce rendu ?",
      options: [],
      critical: false,
      at: 1,
      videos: [{ path: "/x/clip.mp4", size: 1000, duration: 4.2, width: 1080, height: 1920, poster: "/x/board-B.png" }],
    },
  ];
  try {
    const r = await call("GET", "/v1/snapshot");
    assert.equal(JSON.stringify(r.json).includes("/x/"), false);
    const v = (r.json.approvals as { videos: Record<string, unknown>[] }[])[0].videos[0] as {
      id: string;
      poster: { id: string };
    } & Record<string, unknown>;
    assert.deepEqual(
      { name: v.name, size: v.size, duration: v.duration, width: v.width, height: v.height },
      { name: "clip.mp4", size: 1000, duration: 4.2, width: 1080, height: 1920 },
    );
    assert.equal((await fetch(`${base}/v1/images/${v.poster.id}`, { headers: auth })).status, 200);
    const whole = await fetch(`${base}/v1/videos/${v.id}`, { headers: auth });
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get("accept-ranges"), "bytes");
    assert.equal(whole.headers.get("content-type"), "video/mp4");
    assert.deepEqual(Buffer.from(await whole.arrayBuffer()), VIDEO);
    // AVPlayer's first probe, then a middle range, then the tail.
    const probe = await fetch(`${base}/v1/videos/${v.id}`, { headers: { ...auth, range: "bytes=0-1" } });
    assert.equal(probe.status, 206);
    assert.equal(probe.headers.get("content-range"), "bytes 0-1/1000");
    assert.deepEqual(Buffer.from(await probe.arrayBuffer()), VIDEO.subarray(0, 2));
    const mid = await fetch(`${base}/v1/videos/${v.id}`, { headers: { ...auth, range: "bytes=500-" } });
    assert.equal(mid.headers.get("content-length"), "500");
    assert.deepEqual(Buffer.from(await mid.arrayBuffer()), VIDEO.subarray(500));
    const tail = await fetch(`${base}/v1/videos/${v.id}`, { headers: { ...auth, range: "bytes=-10" } });
    assert.equal(tail.headers.get("content-range"), "bytes 990-999/1000");
    const head = await fetch(`${base}/v1/videos/${v.id}`, { method: "HEAD", headers: auth });
    assert.equal(head.headers.get("content-length"), "1000");
    assert.equal((await fetch(`${base}/v1/videos/${v.id}`, { headers: { ...auth, range: "bytes=1000-" } })).status, 416);
    assert.equal((await fetch(`${base}/v1/videos/${v.id}`)).status, 401);
    assert.equal((await fetch(`${base}/v1/videos/${"0".repeat(32)}`, { headers: auth })).status, 404);
  } finally {
    (snap as { approvals: unknown[] }).approvals = saved;
  }
});

test("uploads: JPEG/PNG only, by uuid, then attached to a mission", async () => {
  const id = "11111111-2222-4333-8444-555566667777";
  const put = async (path: string, body: Uint8Array<ArrayBuffer>) => {
    const r = await fetch(base + path, { method: "PUT", headers: auth, body });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  };
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  assert.equal((await fetch(`${base}/v1/uploads/${id}`, { method: "PUT", body: jpeg })).status, 401);
  assert.equal((await put("/v1/uploads/not-a-uuid", jpeg)).status, 400);
  assert.equal((await put(`/v1/uploads/${id}`, new TextEncoder().encode("GIF89a"))).status, 415);
  assert.deepEqual((await put(`/v1/uploads/${id.toUpperCase()}`, jpeg)).json, { ok: true, id });
  assert.deepEqual(uploads.get(id), { ext: "jpg", size: 7 });
  assert.equal((await put(`/v1/uploads/${id}`, new Uint8Array(10 * 1024 * 1024 + 1))).status, 413);

  const body = { requestId: "0e0f2b3c-1111-4222-8333-aaaaaaaaaaaa", target: "ryze", text: "Regarde", attachments: [id] };
  assert.equal((await call("POST", "/v1/missions", body)).status, 200);
  assert.equal(typed.at(-1), `ryze: Regarde [Images jointes : /up/${id}.jpg]`);
  const photoOnly = { requestId: "0e0f2b3c-1111-4222-8333-bbbbbbbbbbbb", target: "ryze", attachments: [id] };
  assert.equal((await call("POST", "/v1/missions", photoOnly)).status, 200);
  assert.equal(typed.at(-1), `ryze: [Images jointes : /up/${id}.jpg]`);
  const unknown = { ...body, requestId: "0e0f2b3c-1111-4222-8333-cccccccccccc", attachments: ["99999999-2222-4333-8444-555566667777"] };
  assert.equal((await call("POST", "/v1/missions", unknown)).status, 400);
  const tooMany = { ...body, requestId: "0e0f2b3c-1111-4222-8333-dddddddddddd", attachments: Array(5).fill(id) };
  assert.equal((await call("POST", "/v1/missions", tooMany)).status, 400);
  assert.equal((await call("POST", "/v1/missions", { ...photoOnly, attachments: [] })).status, 400);

  // An answer carries photos the same way.
  assert.equal((await call("POST", "/v1/approvals/q-abc123/answer", { answer: "Celle-ci", attachments: [id] })).status, 200);
  assert.equal(answered.at(-1), `q-abc123: Celle-ci [Images jointes : /up/${id}.jpg]`);
  assert.equal((await call("POST", "/v1/approvals/q-abc123/answer", { attachments: [id] })).status, 200);
  assert.equal(answered.at(-1), `q-abc123: [Images jointes : /up/${id}.jpg]`);
  assert.equal((await call("POST", "/v1/approvals/q-abc123/answer", { answer: "x", attachments: unknown.attachments })).status, 400);
});

test("logs: JSON by uuid, kept on the Mac, its path returned", async () => {
  const id = "21111111-2222-4333-8444-555566667777";
  const put = async (path: string, body: string) => {
    const r = await fetch(base + path, { method: "PUT", headers: auth, body });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  };
  assert.equal((await fetch(`${base}/v1/logs/${id}`, { method: "PUT", body: "{}" })).status, 401);
  assert.equal((await put("/v1/logs/not-a-uuid", "{}")).status, 400);
  assert.equal((await put(`/v1/logs/${id}`, "pas du json")).status, 415);
  assert.deepEqual((await put(`/v1/logs/${id.toUpperCase()}`, '{"lines":[]}')).json, { ok: true, id, path: `/logs/${id}.json` });
  assert.equal(logs.get(id), 12);
});

test("orchestrators: stop/restart only when idle (restart also when stopped)", async () => {
  assert.equal((await call("POST", "/v1/orchestrators/busy/stop")).status, 409);
  assert.equal((await call("POST", "/v1/orchestrators/busy/restart")).status, 409);
  assert.equal((await call("POST", "/v1/orchestrators/calm/stop")).status, 200);
  assert.equal((await call("POST", "/v1/orchestrators/off/stop")).status, 409);
  assert.equal((await call("POST", "/v1/orchestrators/off/restart")).status, 200);
  assert.equal((await call("POST", "/v1/orchestrators/ghost/restart")).status, 404);
});

test("events: SSE sends the snapshot at once", async () => {
  const ctl = new AbortController();
  const r = await fetch(`${base}/v1/events`, { headers: auth, signal: ctl.signal });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = r.body?.getReader();
  let text = "";
  while (reader && !text.includes(": ping")) text += new TextDecoder().decode((await reader.read()).value);
  assert.match(text, /^event: snapshot\ndata: \{.*"jarvis":true/);
  ctl.abort();
});

test("choose: answers the dialog the conversation shows, nothing else", async () => {
  const path = "/v1/agents/orch%3Aryze/choose";
  assert.equal((await call("POST", path, { pending: "toolu_q1", choice: 2 })).status, 200);
  assert.deepEqual(pressed, ["orch:ryze:toolu_q1:2"]);
  assert.equal((await call("POST", path, { pending: "toolu_old", choice: 1 })).status, 409);
  assert.equal((await call("POST", path, { pending: "toolu_q1", choice: 3 })).status, 400);
  assert.equal((await call("POST", path, { pending: "toolu_q1", choice: 1.5 })).status, 400);
  assert.equal((await call("POST", "/v1/agents/nope/choose", { pending: "toolu_q1", choice: 1 })).status, 404);
  assert.equal(pressed.length, 1);
});

test("Badis's long messages: up to 50 000 characters, typed as a beginning and the file holding the whole text", async () => {
  // Dictated: several paragraphs, accents, line breaks; 12 000 characters.
  const para = "Bon alors Jarvis, voilà ce que je veux pour la suite du projet, écoute bien.\n\n";
  const long = para.repeat(Math.ceil(12_000 / para.length));
  const body = { requestId: "0e0f2b3c-1111-4222-8333-944455550001", target: "jarvis", text: long };
  assert.equal((await call("POST", "/v1/missions", body)).status, 200);
  assert.equal(savedTexts.at(-1), long); // whole and untouched
  const line = typed.at(-1) ?? "";
  assert.match(
    line,
    /^jarvis: Bon alors Jarvis, voilà ce que je veux pour la suite du projet, écoute bien\. Bon alors .*… \[Message complet de Badis : \/up\/long-\d+\.md\]$/,
  );
  assert.ok(line.length < 400);
  // A short mission is typed as is, without a file.
  const before = savedTexts.length;
  await call("POST", "/v1/missions", { ...body, requestId: "0e0f2b3c-1111-4222-8333-944455550002", text: "x".repeat(3000) });
  assert.equal(savedTexts.length, before);
  assert.equal(typed.at(-1), `jarvis: ${"x".repeat(3000)}`);
  // An answer the same way; the limits are 50 000 characters.
  assert.equal((await call("POST", "/v1/approvals/q-abc123/answer", { answer: long })).status, 200);
  assert.match(answered.at(-1) ?? "", /^q-abc123: Bon alors .*… \[Message complet de Badis : \/up\/long-\d+\.md\]$/);
  assert.equal(
    (await call("POST", "/v1/missions", { ...body, requestId: "0e0f2b3c-1111-4222-8333-944455550003", text: "é".repeat(50_000) })).status,
    200,
  );
  assert.equal(
    (await call("POST", "/v1/missions", { ...body, requestId: "0e0f2b3c-1111-4222-8333-944455550004", text: "x".repeat(50_001) })).status,
    400,
  );
});

test("journal: an ETag, and 304 without a body while it has not changed", async () => {
  journalData = {
    actions: [],
    entries: [{ project: "ryze", date: "2026-12-12", markdown: "x".repeat(5000) }],
    proposals: [],
  } as unknown as Journal;
  const first = await fetch(`${base}/v1/journal`, { headers: { ...auth, "accept-encoding": "gzip" } });
  const tag = first.headers.get("etag") ?? "";
  assert.equal(first.status, 200);
  assert.match(tag, /^"[\w-]{27}"$/);
  assert.equal(first.headers.get("cache-control"), "no-cache");
  await first.arrayBuffer();
  const same = await fetch(`${base}/v1/journal`, { headers: { ...auth, "if-none-match": tag } });
  assert.equal(same.status, 304);
  assert.equal(same.headers.get("etag"), tag);
  assert.equal((await same.arrayBuffer()).byteLength, 0);
  assert.equal((await fetch(`${base}/v1/journal`, { headers: { ...auth, "if-none-match": `W/${tag}` } })).status, 304);
  // Changed: 200 with the new body and a new tag.
  journalData = {
    ...journalData,
    entries: [...journalData.entries, { project: "nuagi", date: "2026-12-13", markdown: "y" }],
  } as unknown as Journal;
  const changed = await fetch(`${base}/v1/journal`, { headers: { ...auth, "if-none-match": tag } });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get("etag"), tag);
  assert.equal(((await changed.json()) as { entries: unknown[] }).entries.length, 2);
  // Still behind the token.
  assert.equal((await fetch(`${base}/v1/journal`, { headers: { "if-none-match": tag } })).status, 401);
  journalData = { actions: [], entries: [], proposals: [] };
});

test("media: projects, pages with ETag, files by indexed id only, with ranges", async () => {
  const projects = await call("GET", "/v1/media/projects");
  assert.equal(projects.status, 200);
  assert.deepEqual(projects.json.projects, [
    { project: "le-hub", images: 1, videos: 0, files: 1, links: 0, latestAt: 200, cover: { id: WEBP_ID } },
  ]);
  const page = await fetch(`${base}/v1/media?project=le-hub&limit=1`, { headers: auth });
  const body = (await page.json()) as { items: { id: string; project?: string }[]; next: number | null };
  assert.deepEqual(
    body.items.map((i) => i.id),
    [PDF_ID],
  );
  assert.equal(body.items[0].project, undefined); // the project is the query's
  assert.equal(body.next, 200);
  const tag = page.headers.get("etag") ?? "";
  const again = await fetch(`${base}/v1/media?project=le-hub&limit=1`, { headers: { ...auth, "if-none-match": tag } });
  assert.equal(again.status, 304);
  assert.equal((await call("GET", "/v1/media?project=le-hub&before=200")).json.next, null);
  assert.equal((await call("GET", "/v1/media")).status, 400);
  assert.equal((await call("GET", "/v1/media?project=x&kind=gif")).status, 400);
  assert.equal((await call("GET", "/v1/media?project=x&limit=500")).status, 400);

  const pdf = await fetch(`${base}/v1/files/${PDF_ID}`, { headers: { ...auth, range: "bytes=0-9" } });
  assert.equal(pdf.status, 206);
  assert.equal(pdf.headers.get("content-type"), "application/pdf");
  assert.equal(pdf.headers.get("content-disposition"), 'inline; filename="plan.pdf"');
  assert.equal(pdf.headers.get("content-range"), "bytes 0-9/1000");
  assert.equal((await pdf.arrayBuffer()).byteLength, 10);
  assert.equal((await fetch(`${base}/v1/files/${PDF_ID}`, { method: "HEAD", headers: auth })).status, 200);
  assert.equal((await fetch(`${base}/v1/files/${"c".repeat(32)}`, { headers: auth })).status, 404); // gone
  assert.equal((await fetch(`${base}/v1/files/${"d".repeat(32)}`, { headers: auth })).status, 404); // never indexed
  assert.equal((await fetch(`${base}/v1/files/..%2Fetc%2Fpasswd`, { headers: auth })).status, 404);
  const webp = await fetch(`${base}/v1/images/${WEBP_ID}`, { headers: auth });
  assert.equal(webp.status, 200);
  assert.equal(webp.headers.get("content-type"), "image/webp");
  assert.equal((await fetch(`${base}/v1/videos/${PDF_ID}`, { headers: auth })).status, 404); // not a video
});

test("read: an information opened on the phone; 400 bad id, 404 unknown, 409 a question", async () => {
  assert.deepEqual((await call("POST", "/v1/approvals/q-444444/read")).json, { ok: true, note: "q-444444 lu" });
  assert.equal((await call("POST", "/v1/approvals/nope/read")).status, 400);
  assert.equal((await call("POST", "/v1/approvals/q-ffffff/read")).status, 404);
  assert.equal((await call("POST", "/v1/approvals/q-abc123/read")).status, 409);
});

test("gemini worker parity: GET /v1/agents/{id}, POST /v1/missions to session id, and POST /choose", async () => {
  const detail = await call("GET", "/v1/agents/20261219-a1b2c3");
  assert.equal(detail.status, 200);
  assert.equal(detail.json.provider, "gemini");
  assert.equal(detail.json.model, "gemini-4-neon-high");
  assert.equal((detail.json.messages as unknown[]).length, 2);
  assert.equal((detail.json.pending as { id: string }).id, "step:6:0");

  const sent = await call("POST", "/v1/missions", {
    requestId: "0e0f2b3c-1111-4222-8333-944455559999",
    target: "20261219-a1b2c3",
    text: "Continue avec Bleu",
  });
  assert.equal(sent.status, 200);
  assert.equal(typed.at(-1), "20261219-a1b2c3: Continue avec Bleu");

  const chosen = await call("POST", "/v1/agents/20261219-a1b2c3/choose", { pending: "step:6:0", choice: 2 });
  assert.equal(chosen.status, 200);
  assert.equal(pressed.at(-1), "20261219-a1b2c3:step:6:0:2");
});

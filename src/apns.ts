// Apple Push Notification service client for Le Hub: token-based auth (an ES256 JWT signed
// with the .p8 key) over HTTP/2, node built-ins only. The key lives in the macOS keychain
// (hub-cli.ts); it is held in memory only while signing. This is the server's only outbound
// connection besides Tailscale (allowed by the owner, see AGENTS.md).

import { createPrivateKey, sign } from "node:crypto";
import { connect } from "node:http2";

export interface ApnsConfig {
  keyId: string;
  teamId: string;
  topic: string;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** Provider token: ES256 JWT {iss: team, iat} with the key id in the header. */
export function apnsJwt(cfg: ApnsConfig, pem: string, now: number): string {
  const head = b64url(JSON.stringify({ alg: "ES256", kid: cfg.keyId }));
  const claims = b64url(JSON.stringify({ iss: cfg.teamId, iat: now }));
  const input = `${head}.${claims}`;
  const sig = sign("sha256", Buffer.from(input), { key: createPrivateKey(pem), dsaEncoding: "ieee-p1363" });
  return `${input}.${b64url(sig)}`;
}

/** The PEM of a .p8 file as one base64 line (what goes into the keychain), and back. */
export function pemToLine(pem: string): string {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/=]{40,}$/.test(body)) throw new Error("not a .p8 private key (PEM)");
  createPrivateKey(lineToPem(body)); // refuse anything that is not a usable key
  return body;
}

export function lineToPem(line: string): string {
  return `-----BEGIN PRIVATE KEY-----\n${line.match(/.{1,64}/g)?.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

export interface ApnsResult {
  status: number;
  reason?: string;
}

/** Send one notification. Never throws: network errors come back as status 0.
 * `opts`: a Live Activity push is `{pushType: "liveactivity", priority: 5 | 10}` with its own topic (cfg). */
export function sendApns(
  jwt: string,
  cfg: ApnsConfig,
  device: { token: string; environment: "sandbox" | "production" },
  payload: unknown,
  opts: { pushType?: "alert" | "liveactivity"; priority?: 5 | 10 } = {},
): Promise<ApnsResult> {
  const host = device.environment === "production" ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com";
  return new Promise((resolve) => {
    const session = connect(host);
    const done = (r: ApnsResult) => {
      session.close();
      resolve(r);
    };
    session.setTimeout(15_000, () => {
      session.destroy();
      resolve({ status: 0, reason: "timeout" });
    });
    session.on("error", (e) => done({ status: 0, reason: e.message }));
    const req = session.request({
      ":method": "POST",
      ":path": `/3/device/${device.token}`,
      authorization: `bearer ${jwt}`,
      "apns-topic": cfg.topic,
      "apns-push-type": opts.pushType ?? "alert",
      "apns-priority": String(opts.priority ?? 10),
      "content-type": "application/json",
    });
    let status = 0;
    let body = "";
    req.on("response", (h) => {
      status = Number(h[":status"]);
    });
    req.setEncoding("utf8");
    req.on("data", (c: string) => {
      body += c;
    });
    req.on("end", () => {
      let reason: string | undefined;
      try {
        reason = body ? (JSON.parse(body) as { reason?: string }).reason : undefined;
      } catch {
        reason = undefined;
      }
      done({ status, reason });
    });
    req.on("error", (e) => done({ status: 0, reason: e.message }));
    req.end(JSON.stringify(payload));
  });
}

import { Hono } from "hono";
import { PATHS } from "../../config";
import type { Env } from "../../env";
import { verifyHmacSha256Hex } from "../../lib/crypto";
import {
  countDelivery,
  countItem,
  installationChange,
  newItem,
  observe,
  recordInstallations,
} from "../../lib/gate";
import { GitHubError } from "../../lib/github";
import { isolateCache } from "../../lib/github-app";
import { utcDay } from "../../lib/time";

export const gateWebhook = new Hono<{ Bindings: Env }>();

/** Deliveries above this are refused unread (plan 3.8). PCE's events are about 10 KB (F85). */
export const MAX_BODY_BYTES = 1024 * 1024;
const SIGNATURE_PREFIX = "sha256=";

/** The body, or null as soon as it passes `max` bytes, by its declared length or as it streams in. */
async function readCapped(req: Request, max: number): Promise<Uint8Array | null> {
  if (Number(req.headers.get("content-length") ?? 0) > max) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body?.getReader();
  for (;;) {
    const read = await reader?.read();
    if (read === undefined || read.done) break;
    size += read.value.byteLength;
    if (size > max) {
      await reader?.cancel();
      return null;
    }
    chunks.push(read.value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

/**
 * PyCal Gate's events (plan 3.19 a). Checks run cheapest first and nothing is parsed
 * before the signature holds. Only new items and installation changes touch D1 or
 * GitHub; every other event is answered 204 at once. Observing never writes to GitHub.
 */
gateWebhook.all(PATHS.gateWebhook, async (c) => {
  if (c.req.method !== "POST") return c.body(null, 405, { allow: "POST" });
  const body = await readCapped(c.req.raw, MAX_BODY_BYTES);
  if (body === null) return c.body(null, 413);
  const secret = c.env.GATE_WEBHOOK_SECRET;
  // An empty secret would accept anything signed with an empty key.
  if (!secret) throw new Error("PyCal Gate isn't set up: set GATE_WEBHOOK_SECRET");
  const signature = c.req.header("x-hub-signature-256") ?? "";
  if (
    !signature.startsWith(SIGNATURE_PREFIX) ||
    !(await verifyHmacSha256Hex(secret, body, signature.slice(SIGNATURE_PREFIX.length)))
  ) {
    return c.body(null, 401);
  }
  const event = c.req.header("x-github-event") ?? "";
  const payload = JSON.parse(new TextDecoder().decode(body));
  const item = newItem(event, payload);
  const install = item === null ? installationChange(event, payload) : null;
  if (item === null && install === null) return c.body(null, 204);

  const db = c.env.DB;
  const now = new Date();
  const ts = now.toISOString();
  const day = utcDay(ts);
  const delivery = countDelivery(db, day, body.byteLength);
  if (item !== null) {
    // GitHub shows a failed delivery and can send it again, so nothing is counted on a failure.
    const outcome = await observe(c.env, item, { now, cache: isolateCache });
    await db.batch(outcome === null ? [delivery] : [countItem(db, day, item, outcome), delivery]);
  } else if (install !== null) {
    // Counted in the same write as the change, so a redelivery never records it twice.
    if (!(await recordInstallations(db, ts, "github", () => [install], [delivery]))) {
      await delivery.run();
    }
  }
  return c.body(null, 204);
});

gateWebhook.onError((err, c) => {
  if (!(err instanceof GitHubError)) throw err;
  return c.body(null, 502);
});

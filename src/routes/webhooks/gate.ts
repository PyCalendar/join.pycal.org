import { Hono } from "hono";
import { PATHS } from "../../config";
import type { Env } from "../../env";
import { GITHUB_ACTOR } from "../../lib/audit";
import { verifyHmacSha256Hex } from "../../lib/crypto";
import { sendQueued } from "../../lib/enforce";
import {
  type Delivery,
  deliveryStatements,
  handleNew,
  handleReopened,
  installationChange,
  isAlreadyHandled,
  itemEvent,
  recordInstallations,
} from "../../lib/gate";
import { GitHubError } from "../../lib/github";
import { clockAt } from "../../lib/github-app";
import { sendAlertsNow } from "../../lib/matrix";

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
 * PyCal Gate's events (plan 3.19 a, 3.22). Checks run cheapest first and nothing is
 * parsed before the signature holds. Only new and reopened items and installation
 * changes touch D1 or GitHub; every other event is answered 204 at once. Each delivery
 * is handled once, by its GUID. A close is sent after the response, so GitHub's 10
 * second limit holds, and the cron retries it if that fails.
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
  const items = itemEvent(event, payload);
  const install = items === null ? installationChange(event, payload) : null;
  if (items === null && install === null) return c.body(null, 204);
  const id = c.req.header("x-github-delivery");
  if (!id) return c.body(null, 400);

  const db = c.env.DB;
  const now = new Date();
  const d: Delivery = { id, ts: now.toISOString(), bytes: body.byteLength };
  const clock = clockAt(now);
  try {
    if (items !== null) {
      // GitHub shows a failed delivery and can send it again, so nothing is written on a failure.
      const { action, alerts } =
        items.type === "new"
          ? await handleNew(c.env, items.item, d, clock)
          : await handleReopened(c.env, items.item, items.sender, d, clock);
      if (action !== null) c.executionCtx.waitUntil(sendQueued(c.env, action, clock));
      c.executionCtx.waitUntil(sendAlertsNow(c.env, alerts));
    } else if (install !== null) {
      // Recorded in the same write as the change, so a redelivery never records it twice.
      const record = deliveryStatements(db, d);
      const alerts = await recordInstallations(db, d.ts, GITHUB_ACTOR, () => [install], record);
      c.executionCtx.waitUntil(sendAlertsNow(c.env, alerts));
    }
  } catch (err) {
    if (!isAlreadyHandled(err)) throw err;
  }
  return c.body(null, 204);
});

gateWebhook.onError((err, c) => {
  if (!(err instanceof GitHubError)) throw err;
  return c.body(null, 502);
});

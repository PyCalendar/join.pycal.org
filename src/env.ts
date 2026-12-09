/**
 * Settings that aren't secret. In production the deploy passes each one with `--var`
 * from the `production` environment's variables; locally they come from `.dev.vars`.
 */
export interface Vars {
  PUBLIC_ORIGIN: string;
  /** PyCal Sign-in, the public App people sign in with. */
  SIGN_IN_CLIENT_ID: string;
  /** PyCal Join, the private App that reads org membership and the document sources. */
  JOIN_APP_CLIENT_ID: string;
  JOIN_INSTALLATION_ID: string;
  /** PyCal Gate, the private App that closes new items. Its installation ids come with its events. */
  GATE_APP_CLIENT_ID: string;
  /** The Matrix server admin alerts go through. Alerts are off while any Matrix setting is unset. */
  MATRIX_HOMESERVER: string;
}

/** Worker secrets, set by hand with `wrangler secret put`; locally they come from `.dev.vars`. */
export interface Secrets {
  SIGN_IN_CLIENT_SECRET: string;
  /** PKCS#8 PEM. GitHub hands out PKCS#1; convert with `openssl pkcs8 -topk8 -nocrypt`. */
  JOIN_APP_PRIVATE_KEY: string;
  /** Signs PyCal Gate's webhook deliveries. */
  GATE_WEBHOOK_SECRET: string;
  /** PKCS#8 PEM, converted like JOIN_APP_PRIVATE_KEY. */
  GATE_APP_PRIVATE_KEY: string;
  /** The room alerts go to. A secret only so the public deploy logs don't show it. */
  MATRIX_ROOM_ID: string;
  /** The alert bot's access token, from a session nobody logs out (plan 3.11). */
  MATRIX_TOKEN: string;
}

export interface Env extends Vars, Secrets {
  DB: D1Database;
}

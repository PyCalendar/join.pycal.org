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
  /** The alert bot's own Matrix id, for the room check (plan 3.25). The check is skipped while it's unset. */
  MATRIX_BOT_USER: string;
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
  /**
   * The org owners' numeric GitHub ids, comma separated, for the hourly owner check (plan
   * 3.25). A secret because some owners keep their place in the org private.
   */
  EXPECTED_OWNER_IDS: string;
  /** Everyone who should be in the alert room, the bot included: Matrix ids, comma separated. */
  MATRIX_EXPECTED_MEMBERS: string;
  /**
   * Keys the hashes the security checks store in place of GitHub ids, which are small
   * numbers anyone could try in turn (plan 3.25). Any long random string. Changing it
   * makes every repo's baseline differ, so each repo alerts until an admin accepts it
   * again, and the owner and invitation checks alert once if anything is pending there.
   */
  CHECKS_HASH_KEY: string;
  /**
   * Keys the fingerprints suspensions and bans are kept under, in place of GitHub ids
   * (plan 3.31, 2.6). At least thirty-two random characters; keep a copy in the owners'
   * password manager, because Cloudflare can't show it again. Bans can't be proposed, and
   * none applies, while it's unset.
   */
  BAN_PEPPER: string;
  /** The previous BAN_PEPPER while bans are moved to a new one; unset otherwise. */
  BAN_PEPPER_PREVIOUS?: string;
}

export interface Env extends Vars, Secrets {
  DB: D1Database;
}

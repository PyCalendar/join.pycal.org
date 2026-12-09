export interface Env {
  DB: D1Database;
  PUBLIC_ORIGIN: string;
  /** PyCal Sign-in, the public App people sign in with. */
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  /** Comma-separated GitHub ids allowed to run the admin pages, if GitHub also says they own ORG. */
  ADMIN_GITHUB_IDS: string;
  /** PyCal Join, the private App that reads org membership and the document sources. */
  JOIN_APP_CLIENT_ID: string;
  JOIN_INSTALLATION_ID: string;
  /** PKCS#8 PEM. GitHub hands out PKCS#1; convert with `openssl pkcs8 -topk8 -nocrypt`. */
  JOIN_APP_PRIVATE_KEY: string;
}

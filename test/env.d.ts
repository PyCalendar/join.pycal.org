import type { D1Migration } from "@cloudflare/vitest-plugin";
import type { Env as WorkerEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      TEST_MIGRATIONS: D1Migration[];
      TEST_JOIN_APP_PUBLIC_KEY: string;
      TEST_GATE_APP_PUBLIC_KEY: string;
    }
    interface GlobalProps {
      mainModule: typeof import("../src/index");
    }
  }
}

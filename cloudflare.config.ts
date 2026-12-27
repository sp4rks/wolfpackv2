import { bindings, defineConfig, triggers, exports as workerExports } from 'cf/config'

import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "wolfpack",
    compatibilityDate: "2026-11-23",
    entrypoint,
    domains: ["wolfpack.sprks.me"],
    workersDev: false,
    previewUrls: false,
    assets: { runWorkerFirst: ["/api/*"] },
    triggers: [triggers.scheduled({ schedule: '0 * * * *' })],
    env: {
      FAILURES: bindings.d1({ id: 'af3a6ef4-7b50-4f06-aa88-99f972984062', name: 'wolfpack-failures' }),
      ANALYTICS: bindings.analyticsEngineDataset({ name: 'wolfpack_analytics' }),
      VERSION: bindings.versionMetadata(),
      PLAYER_STATS_LIMIT: bindings.rateLimit({ namespace: "634105714", simple: { limit: 20, period: 60 } }),
      DIAGNOSTICS_LIMIT: bindings.rateLimit({ namespace: "634105715", simple: { limit: 30, period: 60 } }),
      HEALTH_LIMIT: bindings.rateLimit({ namespace: '634105716', simple: { limit: 30, period: 60 } }),
      REFERENCE: bindings.d1({ id: "366ef216-0345-47c0-a432-561f2c40e7a8", name: "wolfpack-reference" }),
      SQUADS: bindings.durableObject({ worker: "wolfpack", exportName: "SquadRoom" }),
    },
    exports: {
      SquadRoom: workerExports.durableObject({ storage: "sqlite" }),
    },
    observability: {
      enabled: true,
      logs: { enabled: true, invocationLogs: false },
      // Automatic fetch spans would include the nickname in the provider URL.
      traces: { enabled: false },
    },
  },
});

import "dotenv/config";
import { createApp } from "./app.js";
import { config, validateStartupConfig } from "./config.js";
import { lineproofClient } from "./contracts/lineproofClient.js";
import { EventIndexer } from "./services/eventIndexer.js";
import {
  createRedisEventBridgeFromConfig,
  type RedisEventBridge,
} from "./services/redisEventBridge.js";
import { redactRedisUrl } from "./services/redisPubSub.js";

validateStartupConfig(config);
const app = createApp();
console.log(
  lineproofClient
    ? `[contracts] configured mode (${lineproofClient.canWrite ? "read/write" : "read-only; OPERATOR_SECRET_KEY absent"})`
    : "[contracts] mock mode (no contract IDs configured)",
);

// Multi-instance SSE event fan-out via Redis Pub/Sub (issue #292).
// Runs only when REDIS_URL is configured; single-instance dev/tests stay in-process.
const redisEventBridge: RedisEventBridge | undefined =
  createRedisEventBridgeFromConfig(config);
if (redisEventBridge && config.redisUrl) {
  const target = redactRedisUrl(config.redisUrl);
  void redisEventBridge
    .start()
    .then(() => {
      console.log(
        `[events] Redis Pub/Sub fan-out active on ${target} (channel=${redisEventBridge.channel}, instance=${redisEventBridge.instanceId})`,
      );
    })
    .catch((err) => {
      console.error(
        `[events] Failed to connect Redis Pub/Sub fan-out (${target}): ${err instanceof Error ? err.message : String(err)}`,
      );
    });
}

// Contract event indexer (issue #31). Runs only when contract IDs are
// configured; the poll loop is a no-op until the SDK Soroban RPC read path
// lands. The interval is unref'd so it never blocks process exit.
let eventIndexer: EventIndexer | undefined;
if (config.contractsConfigured) {
  eventIndexer = new EventIndexer({
    contractIds: Object.values(config.contractIds).filter((id): id is string =>
      Boolean(id),
    ),
  });
  eventIndexer.start();
}

const port = config.port;
app.listen(port, () => {
  console.log(`LineProof backend listening on :${port} [${config.nodeEnv}]`);
});

export { app, eventIndexer, redisEventBridge };

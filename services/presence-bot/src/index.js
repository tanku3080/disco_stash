import { loadConfig, assertProductionConfig } from './config.js';
import { createLogger } from './logger.js';
import { createMatrixClient, createBackendClient } from './matrix-client.js';
import { StateStore } from './state-store.js';
import { runBot } from './bot.js';

const logger = createLogger('presence-bot');
const cfg = loadConfig();
assertProductionConfig(cfg);

const state = new StateStore({ filePath: cfg.stateFile, logger });
await state.load();

const controller = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    logger.info('shutting down', { signal });
    controller.abort();
    // /sync long-poll may take a while to notice; force-exit after grace.
    setTimeout(() => process.exit(0), 5000).unref();
  });
}

await runBot({
  cfg,
  matrix: createMatrixClient(cfg, { logger }),
  backend: createBackendClient(cfg),
  state,
  logger,
  signal: controller.signal,
});
await state.save();

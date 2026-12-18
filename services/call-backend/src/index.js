import { loadConfig, assertProductionConfig } from './config.js';
import { createLogger } from './logger.js';
import { createMatrixClient } from './matrix.js';
import { createSkywayClient } from './skyway.js';
import { PresenceStore } from './presence-store.js';
import { createApp, startReconciler } from './server.js';

const logger = createLogger('call-backend');
const cfg = loadConfig();
assertProductionConfig(cfg);
if (!cfg.skywayWebhookSigningSecret) {
  logger.warn('SKYWAY_WEBHOOK_SIGNING_SECRET is not set; webhook signatures will not be verified');
}

const presence = new PresenceStore({ filePath: cfg.presenceStateFile, logger });
await presence.load();

const deps = {
  matrix: createMatrixClient(cfg, { logger }),
  skyway: createSkywayClient(cfg, { logger }),
  presence,
  logger,
};
const { server } = createApp(cfg, deps);
const stopReconciler = startReconciler(cfg, deps, logger);

server.listen(cfg.port, cfg.host, () => {
  logger.info('listening', { host: cfg.host, port: cfg.port });
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutting down', { signal });
  stopReconciler();
  server.close(async () => {
    await presence.save();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

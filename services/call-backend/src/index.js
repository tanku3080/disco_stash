import { loadConfig, missingRequiredConfig } from './config.js';
import { createLogger } from './logger.js';
import { createMatrixClient } from './matrix.js';
import { createSkywayClient } from './skyway.js';
import { PresenceStore } from './presence-store.js';
import { createApp, createDisabledApp, startReconciler } from './server.js';

const logger = createLogger('call-backend');
const cfg = loadConfig();
const missing = missingRequiredConfig(cfg);
if (!cfg.skywayWebhookSigningSecret) {
  logger.warn('SKYWAY_WEBHOOK_SIGNING_SECRET is not set; webhook endpoint will return 503');
}

let server;
let stopReconciler = () => {};
let presence = null;
if (missing.length) {
  // Keys not provisioned yet (e.g. SkyWay app not registered): stay up in
  // standby so supervisord does not restart-loop, and make "bundled but
  // not enabled" distinguishable via /healthz (callEnabled:false).
  ({ server } = createDisabledApp(missing, logger));
} else {
  presence = new PresenceStore({ filePath: cfg.presenceStateFile, logger });
  await presence.load();
  const deps = {
    matrix: createMatrixClient(cfg, { logger }),
    skyway: createSkywayClient(cfg, { logger }),
    presence,
    logger,
  };
  ({ server } = createApp(cfg, deps));
  stopReconciler = startReconciler(cfg, deps, logger);
}

server.listen(cfg.port, cfg.host, () => {
  logger.info('listening', { host: cfg.host, port: cfg.port, callEnabled: !missing.length });
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutting down', { signal });
  stopReconciler();
  server.close(async () => {
    await presence?.save();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

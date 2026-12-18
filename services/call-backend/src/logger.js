// Structured JSON logging. Callers must never pass secrets/tokens as fields.
export function createLogger(scope = 'call-backend') {
  const write = (level, msg, fields = {}) => {
    const line = JSON.stringify({
      ts: new Date().toISOString(), level, scope, msg, ...fields,
    });
    if (level === 'error') process.stderr.write(line + '\n');
    else process.stdout.write(line + '\n');
  };
  return {
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
  };
}
export const silentLogger = { info() {}, warn() {}, error() {} };

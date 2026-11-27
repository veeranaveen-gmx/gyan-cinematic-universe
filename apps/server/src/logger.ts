import pino from 'pino';

/** Structured JSON logs to stdout. Secrets are redacted by path wherever they could appear. */
export function createLogger(nodeEnv: string) {
  return pino({
    level: nodeEnv === 'production' ? 'info' : 'debug',
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie', '*.apiKey', '*.password', '*.secret', 'databaseUrl'],
      censor: '[redacted]',
    },
  });
}

export type Logger = ReturnType<typeof createLogger>;

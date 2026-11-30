import { z } from 'zod';

/** Empty values in .env (`S3_BUCKET=`) mean "not set". */
const optional = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().trim().min(1).optional(),
);

const SECURE_SSL_MODES = new Set(['require', 'verify-ca', 'verify-full']);

function parsePostgresUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === 'postgresql:' || url.protocol === 'postgres:' ? url : null;
  } catch {
    return null;
  }
}

export const BONUS_TRACK_IDS = ['look', 'voice'] as const;
export type BonusTrack = (typeof BONUS_TRACK_IDS)[number];

/** The variables in .env.example; nothing else configures the app. */
export const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    DATABASE_URL: z
      .string()
      .min(1, 'is required')
      .refine(
        (v) => parsePostgresUrl(v) !== null,
        'must be a postgresql:// URL (URL-encode special characters in the password)',
      ),
    APP_SECRET: z
      .string()
      .min(1, 'is required')
      .refine((v) => /^[A-Za-z0-9+/]+={0,2}$/.test(v) && Buffer.from(v, 'base64').length === 32, {
        message: 'must be 32 random bytes in base64; generate it with: openssl rand -base64 32',
      }),
    S3_BUCKET: optional,
    S3_REGION: optional,
    AWS_ACCESS_KEY_ID: optional,
    AWS_SECRET_ACCESS_KEY: optional,
    /** Which steps after the locked plan are switched on: `look,voice` (default), `look`, or `off`. */
    BONUS_TRACKS: z
      .string()
      .trim()
      .default('look,voice')
      .transform((v) => (['', 'off', 'none'].includes(v.toLowerCase()) ? [] : v.toLowerCase().split(/\s*,\s*/)))
      .refine((list) => list.every((t) => (BONUS_TRACK_IDS as readonly string[]).includes(t)), {
        message: 'must be off, or a comma-separated list of: look, voice',
      }),
  })
  .superRefine((env, ctx) => {
    const s3 = [env.S3_BUCKET, env.S3_REGION, env.AWS_ACCESS_KEY_ID, env.AWS_SECRET_ACCESS_KEY];
    const setCount = s3.filter(Boolean).length;
    if (setCount > 0 && setCount < s3.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['S3_BUCKET'],
        message: 'S3 is partly configured: set all four S3 variables, or none',
      });
    }
    if (env.NODE_ENV === 'production') {
      const sslMode = parsePostgresUrl(env.DATABASE_URL)?.searchParams.get('sslmode') ?? '';
      if (!SECURE_SSL_MODES.has(sslMode)) {
        ctx.addIssue({
          code: 'custom',
          path: ['DATABASE_URL'],
          message: 'must use sslmode=require (or verify-ca / verify-full) in production',
        });
      }
      if (setCount === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['S3_BUCKET'],
          message: 'S3 is required in production (uploads and PDFs are stored there)',
        });
      }
    }
  });

export interface StorageConfig {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  databaseUrl: string;
  /** 32-byte key that encrypts AI provider keys saved in Settings. */
  appSecret: Buffer;
  /** Null until the S3 variables are set; file features report "storage not configured". */
  storage: StorageConfig | null;
  /** Steps after the locked plan that are switched on. Off means the product is the Story & Shot Planner only. */
  tracks: Record<BonusTrack, boolean>;
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/** Validates the environment. Error messages name variables, never their values. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.') || 'environment'} ${i.message}`));
  }
  const e = parsed.data;
  return {
    nodeEnv: e.NODE_ENV,
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    appSecret: Buffer.from(e.APP_SECRET, 'base64'),
    storage:
      e.S3_BUCKET && e.S3_REGION && e.AWS_ACCESS_KEY_ID && e.AWS_SECRET_ACCESS_KEY
        ? {
            bucket: e.S3_BUCKET,
            region: e.S3_REGION,
            accessKeyId: e.AWS_ACCESS_KEY_ID,
            secretAccessKey: e.AWS_SECRET_ACCESS_KEY,
          }
        : null,
    tracks: { look: e.BONUS_TRACKS.includes('look'), voice: e.BONUS_TRACKS.includes('voice') },
  };
}

/** A database URL that is safe to log: the password is replaced. */
export function redactDatabaseUrl(databaseUrl: string): string {
  const url = parsePostgresUrl(databaseUrl);
  if (!url) return '<invalid url>';
  if (url.password) url.password = '****';
  return url.toString();
}

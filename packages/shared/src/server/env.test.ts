import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, redactDatabaseUrl } from './env.js';

const SECRET = Buffer.alloc(32, 7).toString('base64');
const base = { DATABASE_URL: 'postgresql://app:p%40ss@db.example:5432/gcu_app?sslmode=require', APP_SECRET: SECRET };

describe('loadConfig', () => {
  it('parses a minimal development environment', () => {
    const config = loadConfig({ ...base });
    expect(config).toMatchObject({ nodeEnv: 'development', port: 8080, storage: null });
    expect(config.appSecret).toHaveLength(32);
  });

  it('switches the bonus tracks with BONUS_TRACKS: all on by default, off for the planner only', () => {
    expect(loadConfig({ ...base }).tracks).toEqual({ look: true, voice: true });
    expect(loadConfig({ ...base, BONUS_TRACKS: 'off' }).tracks).toEqual({ look: false, voice: false });
    expect(loadConfig({ ...base, BONUS_TRACKS: '' }).tracks).toEqual({ look: false, voice: false });
    expect(loadConfig({ ...base, BONUS_TRACKS: 'Look' }).tracks).toEqual({ look: true, voice: false });
    expect(() => loadConfig({ ...base, BONUS_TRACKS: 'look,video' })).toThrow(ConfigError);
  });

  it('treats empty S3 values as not set and builds storage when all four are present', () => {
    expect(loadConfig({ ...base, S3_BUCKET: '', S3_REGION: '' }).storage).toBeNull();
    const config = loadConfig({
      ...base,
      S3_BUCKET: 'b',
      S3_REGION: 'ap-south-1',
      AWS_ACCESS_KEY_ID: 'id',
      AWS_SECRET_ACCESS_KEY: 'sk',
    });
    expect(config.storage).toEqual({ bucket: 'b', region: 'ap-south-1', accessKeyId: 'id', secretAccessKey: 'sk' });
  });

  it('lists every problem by variable name without echoing values', () => {
    try {
      loadConfig({ DATABASE_URL: 'mysql://root:hunter2@x/db', APP_SECRET: 'too-short-secret' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const message = (err as ConfigError).message;
      expect(message).toContain('DATABASE_URL');
      expect(message).toContain('APP_SECRET');
      expect(message).not.toContain('hunter2');
      expect(message).not.toContain('too-short-secret');
    }
  });

  it('rejects a partial S3 setup', () => {
    expect(() => loadConfig({ ...base, S3_BUCKET: 'b' })).toThrow(/S3 is partly configured/);
  });

  it('requires TLS and S3 in production', () => {
    const problems = () => {
      try {
        loadConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgresql://a:b@h/db', APP_SECRET: SECRET });
        return [];
      } catch (err) {
        return (err as ConfigError).problems;
      }
    };
    expect(problems().join('\n')).toMatch(/sslmode=require/);
    expect(problems().join('\n')).toMatch(/S3 is required in production/);
  });
});

describe('redactDatabaseUrl', () => {
  it('hides the password', () => {
    expect(redactDatabaseUrl(base.DATABASE_URL)).toBe('postgresql://app:****@db.example:5432/gcu_app?sslmode=require');
  });
});

import { PROJECT_EVENT_TYPES, type ProjectEvent, type ProjectEventType } from '@gcu/shared';
import pg from 'pg';
import type { Logger } from '../logger.js';
import { pgOptions } from '../pg-options.js';

export const EVENTS_CHANNEL = 'gcu_project_events';

/** Anything that can run `SELECT pg_notify(...)`: the Prisma client or an interactive transaction. */
export interface Notifier {
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
}

/**
 * Publishes a project event through Postgres. Inside a transaction, the notification is delivered only if the
 * transaction commits, so a browser never hears about a change that was rolled back. Payloads carry IDs and small
 * facts only (NOTIFY payloads are limited to 8 kB); browsers refetch what changed.
 */
export async function publish(
  db: Notifier,
  projectId: string,
  type: ProjectEventType,
  data: Record<string, unknown> = {},
): Promise<void> {
  const event: ProjectEvent = { type, projectId, at: new Date().toISOString(), data };
  await db.$executeRaw`SELECT pg_notify(${EVENTS_CHANNEL}, ${JSON.stringify(event)})`;
}

type Listener = (event: ProjectEvent) => void;

/**
 * One LISTEN connection per web process, fanned out to every open SSE stream in the process. Reconnects with
 * backoff; streams stay open meanwhile and browsers refetch on reconnect.
 */
export class EventHub {
  readonly #listeners = new Map<string, Set<Listener>>();
  #client: pg.Client | null = null;
  /** Clients already handed to a reconnect; 'error' and 'end' both fire for one failure and must reconnect once. */
  readonly #retired = new WeakSet<pg.Client>();
  #stopped = false;
  #retryMs = 500;

  constructor(
    private readonly databaseUrl: string,
    private readonly logger: Logger,
  ) {}

  async start(): Promise<void> {
    await this.#connect();
  }

  async #connect(): Promise<void> {
    if (this.#stopped) return;
    const client = new pg.Client(pgOptions(this.databaseUrl));
    client.on('notification', (msg) => this.#dispatch(msg.payload));
    client.on('error', (err) => {
      this.logger.warn({ err }, 'event listener connection lost');
      this.#reconnect(client);
    });
    client.on('end', () => this.#reconnect(client));
    try {
      await client.connect();
      await client.query(`LISTEN ${EVENTS_CHANNEL}`);
      this.#client = client;
      this.#retryMs = 500;
    } catch (err) {
      this.logger.warn({ err }, 'event listener could not connect');
      this.#reconnect(client);
    }
  }

  #reconnect(client: pg.Client): void {
    if (this.#stopped || this.#retired.has(client)) return;
    this.#retired.add(client);
    if (this.#client === client) this.#client = null;
    void client.end().catch(() => undefined);
    const wait = this.#retryMs;
    this.#retryMs = Math.min(this.#retryMs * 2, 15_000);
    setTimeout(() => void this.#connect(), wait).unref();
  }

  #dispatch(payload: string | undefined): void {
    if (!payload) return;
    let event: ProjectEvent;
    try {
      event = JSON.parse(payload) as ProjectEvent;
    } catch {
      return;
    }
    if (!(PROJECT_EVENT_TYPES as readonly string[]).includes(event.type)) return;
    for (const listener of this.#listeners.get(event.projectId) ?? []) listener(event);
  }

  subscribe(projectId: string, listener: Listener): () => void {
    const set = this.#listeners.get(projectId) ?? new Set();
    set.add(listener);
    this.#listeners.set(projectId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.#listeners.delete(projectId);
    };
  }

  get subscriberCount(): number {
    let n = 0;
    for (const set of this.#listeners.values()) n += set.size;
    return n;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    await this.#client?.end().catch(() => undefined);
    this.#client = null;
  }
}

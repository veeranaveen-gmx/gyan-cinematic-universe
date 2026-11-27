import { PROJECT_EVENT_TYPES, type ProjectEvent } from '@gcu/shared';
import { backoffDelay } from './client';

export type StreamStatus = 'connecting' | 'open' | 'reconnecting' | 'paused';

export interface ProjectStreamHandlers {
  onEvent: (event: ProjectEvent) => void;
  /** Called on every (re)connect: events may have been missed, so the caller refetches. */
  onOpen?: () => void;
  onStatus?: (status: StreamStatus) => void;
}

/** A hidden tab gives its connection back after this long, so idle tabs don't hold server sockets. */
const HIDDEN_GRACE_MS = 60_000;
const MAX_RECONNECT_MS = 30_000;

function parseEvent(raw: unknown): ProjectEvent | null {
  if (typeof raw !== 'string') return null;
  try {
    const e = JSON.parse(raw) as Partial<ProjectEvent>;
    if (typeof e.type !== 'string' || !(PROJECT_EVENT_TYPES as readonly string[]).includes(e.type)) return null;
    return {
      type: e.type,
      projectId: String(e.projectId ?? ''),
      at: String(e.at ?? ''),
      data: typeof e.data === 'object' && e.data !== null ? e.data : {},
    };
  } catch {
    return null;
  }
}

/**
 * Subscribes to GET /v1/projects/:id/events. Reconnects with jittered back-off when the browser gives up
 * (EventSource stops retrying after a non-200 answer), and pauses while the tab is hidden. Returns `close`.
 */
export function subscribeProjectEvents(projectId: string, handlers: ProjectStreamHandlers): () => void {
  const url = `/v1/projects/${encodeURIComponent(projectId)}/events`;
  let source: EventSource | null = null;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const setStatus = (s: StreamStatus) => handlers.onStatus?.(s);

  const onMessage = (ev: Event) => {
    if (!(ev instanceof MessageEvent)) return;
    const parsed = parseEvent(ev.data);
    if (parsed) handlers.onEvent(parsed);
  };

  function open() {
    if (closed || source) return;
    setStatus(attempt === 0 ? 'connecting' : 'reconnecting');
    const es = new EventSource(url);
    source = es;
    es.onopen = () => {
      attempt = 0;
      setStatus('open');
      handlers.onOpen?.();
    };
    // The server's own `event: error` arrives as a MessageEvent with data; connection failures are plain Events.
    es.addEventListener('error', (ev) => {
      if (ev instanceof MessageEvent && typeof ev.data === 'string') {
        onMessage(ev);
        return;
      }
      if (es.readyState === EventSource.CLOSED) {
        dispose();
        scheduleReconnect();
      } else {
        setStatus('reconnecting');
      }
    });
    for (const type of PROJECT_EVENT_TYPES) if (type !== 'error') es.addEventListener(type, onMessage);
    es.addEventListener('message', onMessage);
  }

  function dispose() {
    source?.close();
    source = null;
  }

  function scheduleReconnect() {
    if (closed) return;
    clearTimeout(reconnectTimer);
    setStatus('reconnecting');
    reconnectTimer = setTimeout(open, backoffDelay(attempt++, 1_000, MAX_RECONNECT_MS));
  }

  function onVisibility() {
    if (document.visibilityState === 'hidden') {
      hiddenTimer = setTimeout(() => {
        clearTimeout(reconnectTimer);
        dispose();
        setStatus('paused');
      }, HIDDEN_GRACE_MS);
    } else {
      clearTimeout(hiddenTimer);
      if (!source) {
        attempt = 0;
        open();
      }
    }
  }

  document.addEventListener('visibilitychange', onVisibility);
  open();

  return () => {
    closed = true;
    clearTimeout(reconnectTimer);
    clearTimeout(hiddenTimer);
    document.removeEventListener('visibilitychange', onVisibility);
    dispose();
  };
}

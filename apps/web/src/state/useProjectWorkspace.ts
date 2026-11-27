import type {
  BriefView,
  ConversationView,
  DocumentView,
  Flow,
  PlanView,
  ProjectEvent,
  ProjectView,
  StoryView,
  UsageReport,
} from '@gcu/shared';
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { conversationsApi, exportApi, intentApi, planApi, projectsApi, storyApi } from '../api/endpoints';
import { ApiError, isAbortError } from '../api/problem';
import { subscribeProjectEvents, type StreamStatus } from '../api/sse';

export type Part = 'project' | 'story' | 'brief' | 'conversation' | 'plan' | 'document' | 'usage';

/** Which screen the workspace serves; each loads only the parts it shows. */
export type WorkspaceView = Flow | 'plan' | 'export';

const PARTS: Record<WorkspaceView, Part[]> = {
  story: ['project', 'story', 'conversation'],
  intent: ['project', 'brief', 'conversation'],
  plan: ['project', 'plan'],
  export: ['project', 'plan', 'document', 'usage'],
};

export interface Slot<T> {
  data: T | undefined;
  error: unknown;
}

export interface Workspace {
  view: WorkspaceView;
  /** The chat flow for the story and intent screens; null elsewhere. */
  flow: Flow | null;
  project: Slot<ProjectView>;
  /** Story screens only. `null` while the story doesn't exist yet (still drafting or reading). */
  story: Slot<StoryView | null>;
  /** Intent screens only. */
  brief: Slot<BriefView>;
  conversation: Slot<ConversationView>;
  /** `null` before the first build (404 `no_plan`). */
  plan: Slot<PlanView | null>;
  /** `null` while the PDF is rendering (404 `no_document`). */
  document: Slot<DocumentView | null>;
  usage: Slot<UsageReport>;
  /** Live scene progress from SSE `scene.progress`, used between plan refetches. */
  progress: { done: number; total: number } | null;
  /** The server is writing this flow's next chat turn (SSE `turn.typing`). */
  remoteTyping: boolean;
  stream: StreamStatus;
  refresh: (parts?: Part[]) => void;
  /** Applies a write's response; it wins over any read that started before it. */
  apply: (next: {
    project?: ProjectView;
    story?: StoryView | null;
    brief?: BriefView;
    conversation?: ConversationView;
    plan?: PlanView | null;
    document?: DocumentView | null;
  }) => void;
  onBudgetAlert: (fn: (event: ProjectEvent) => void) => void;
}

/** Many events often arrive together (turn.created + story.version); one refetch covers them. */
const REFRESH_COALESCE_MS = 150;
/** If the live stream is down, check for background progress this often. */
const FALLBACK_POLL_MS = 10_000;
const TYPING_TIMEOUT_MS = 45_000;

const notFoundIsEmpty = <T>(p: Promise<T>): Promise<T | null> =>
  p.catch((e) => {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  });

/**
 * One project's live state for a chat screen: the project, the flow's document (story or brief) and the flow's
 * conversation, kept current from the SSE stream. Events trigger refetches, never state patches, and a sequence
 * number per part makes sure a slow, older read can't overwrite a newer read or a write's response.
 */
export function useProjectWorkspace(projectId: string, view: WorkspaceView): Workspace {
  const flow: Flow | null = view === 'story' || view === 'intent' ? view : null;
  const doc: Part = view === 'story' ? 'story' : view === 'intent' ? 'brief' : 'plan';
  const all = useRef<Part[]>(PARTS[view]).current;
  const [project, setProject] = useState<Slot<ProjectView>>({ data: undefined, error: undefined });
  const [story, setStory] = useState<Slot<StoryView | null>>({ data: undefined, error: undefined });
  const [brief, setBrief] = useState<Slot<BriefView>>({ data: undefined, error: undefined });
  const [conversation, setConversation] = useState<Slot<ConversationView>>({ data: undefined, error: undefined });
  const [plan, setPlan] = useState<Slot<PlanView | null>>({ data: undefined, error: undefined });
  const [document, setDocument] = useState<Slot<DocumentView | null>>({ data: undefined, error: undefined });
  const [usage, setUsage] = useState<Slot<UsageReport>>({ data: undefined, error: undefined });
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [remoteTyping, setRemoteTyping] = useState(false);
  const [stream, setStream] = useState<StreamStatus>('connecting');

  const seq = useRef(0);
  const applied = useRef<Record<Part, number>>({
    project: 0,
    story: 0,
    brief: 0,
    conversation: 0,
    plan: 0,
    document: 0,
    usage: 0,
  });
  const pending = useRef(new Set<Part>());
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const typingTimer = useRef<ReturnType<typeof setTimeout>>();
  const controller = useRef(new AbortController());
  const budgetAlert = useRef<((e: ProjectEvent) => void) | null>(null);

  const accept = useCallback((part: Part, n: number) => {
    if (n <= applied.current[part]) return false;
    applied.current[part] = n;
    return true;
  }, []);

  const load = useCallback(
    (part: Part) => {
      const n = ++seq.current;
      const signal = controller.current.signal;
      function settle<T>(promise: Promise<T>, set: Dispatch<SetStateAction<Slot<T>>>) {
        promise.then(
          (data) => accept(part, n) && set({ data, error: undefined }),
          (error: unknown) => {
            if (isAbortError(error) || signal.aborted || !accept(part, n)) return;
            set((prev) => ({ data: prev.data, error }));
          },
        );
      }
      if (part === 'project') settle(projectsApi.get(projectId, { signal }), setProject);
      else if (part === 'story') settle(notFoundIsEmpty(storyApi.get(projectId, { signal })), setStory);
      else if (part === 'brief') settle(intentApi.brief(projectId, { signal }), setBrief);
      else if (part === 'plan') settle(notFoundIsEmpty(planApi.get(projectId, { signal })), setPlan);
      else if (part === 'document') settle(notFoundIsEmpty(exportApi.document(projectId, { signal })), setDocument);
      else if (part === 'usage') settle(exportApi.usage(projectId, { signal }), setUsage);
      else if (flow) settle(conversationsApi.get(projectId, flow, { signal }), setConversation);
    },
    [projectId, flow, accept],
  );

  const refresh = useCallback(
    (parts: Part[] = all) => {
      parts.forEach((p) => pending.current.add(p));
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        const due = [...pending.current];
        pending.current.clear();
        due.forEach(load);
      }, REFRESH_COALESCE_MS);
    },
    [load, all],
  );

  const apply = useCallback<Workspace['apply']>(
    (next) => {
      const n = ++seq.current;
      if (next.project && accept('project', n)) setProject({ data: next.project, error: undefined });
      if (next.story !== undefined && accept('story', n)) setStory({ data: next.story, error: undefined });
      if (next.brief && accept('brief', n)) setBrief({ data: next.brief, error: undefined });
      if (next.plan !== undefined && accept('plan', n)) setPlan({ data: next.plan, error: undefined });
      if (next.document !== undefined && accept('document', n)) setDocument({ data: next.document, error: undefined });
      if (next.conversation && accept('conversation', n)) {
        setConversation({ data: next.conversation, error: undefined });
        setRemoteTyping(false);
      }
    },
    [accept],
  );

  // First load.
  useEffect(() => {
    const c = new AbortController();
    controller.current = c;
    all.forEach(load);
    return () => {
      c.abort();
      clearTimeout(timer.current);
      clearTimeout(typingTimer.current);
    };
  }, [load, all]);

  // Live events: each one names what to refetch. Subscribe only once the project is known to exist, so a
  // missing or forbidden project doesn't keep a reconnect loop running.
  const exists = project.data !== undefined;
  useEffect(() => {
    if (!exists) return;
    const mine = (e: ProjectEvent) => flow !== null && (e.data.flow === undefined || e.data.flow === flow);
    const has = (p: Part) => all.includes(p);
    const onEvent = (e: ProjectEvent) => {
      switch (e.type) {
        case 'stage.changed':
        case 'activity.changed':
          refresh(all);
          break;
        case 'flow.changed':
          refresh(mine(e) ? all : ['project']);
          break;
        case 'turn.typing':
          if (mine(e)) {
            setRemoteTyping(true);
            clearTimeout(typingTimer.current);
            typingTimer.current = setTimeout(() => setRemoteTyping(false), TYPING_TIMEOUT_MS);
          }
          break;
        case 'turn.created':
          if (mine(e) && flow) {
            setRemoteTyping(false);
            refresh(['conversation', doc]);
          }
          break;
        case 'story.version':
          // A story edit can rewind intent answers or mark the plan for rebuild, so every screen refetches.
          refresh(all);
          break;
        case 'scene.progress': {
          const done = Number(e.data.done);
          const total = Number(e.data.total);
          if (Number.isFinite(done) && Number.isFinite(total)) setProgress({ done, total });
          if (has('plan')) refresh(['plan']);
          break;
        }
        case 'scene.failed':
        case 'plan.ready':
        case 'plan.locked':
          refresh(all);
          break;
        case 'pdf.ready':
          refresh(all.filter((p) => p !== 'plan'));
          break;
        case 'budget.alert':
          budgetAlert.current?.(e);
          refresh(['project']);
          break;
        case 'error':
          setRemoteTyping(false);
          refresh(['project']);
          break;
        case 'story.edit.proposed':
          break;
      }
    };
    let opened = false;
    return subscribeProjectEvents(projectId, {
      onEvent,
      onStatus: setStream,
      // After a reconnect, events may have been missed.
      onOpen: () => {
        if (opened) refresh(all);
        opened = true;
      },
    });
  }, [projectId, flow, doc, all, refresh, exists]);

  // Progress from events only bridges the gap until the next plan read.
  useEffect(() => {
    if (plan.data !== undefined) setProgress(null);
  }, [plan.data]);

  // Fallback when the stream is down: keep an eye on background work.
  useEffect(() => {
    if (!exists || stream === 'open' || stream === 'paused') return;
    const t = setInterval(() => refresh(['project']), FALLBACK_POLL_MS);
    return () => clearInterval(t);
  }, [stream, refresh, exists]);

  // When background work starts or ends (seen through SSE or the fallback poll), the document and chat may have moved.
  const activity = project.data?.activity ?? null;
  const stage = project.data?.stage ?? null;
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = stage === null;
      return;
    }
    refresh(all.filter((p) => p !== 'project'));
  }, [activity, stage, all, refresh]);

  const onBudgetAlert = useCallback((fn: (e: ProjectEvent) => void) => {
    budgetAlert.current = fn;
  }, []);

  return {
    view,
    flow,
    project,
    story,
    brief,
    conversation,
    plan,
    document,
    usage,
    progress,
    remoteTyping,
    stream,
    refresh,
    apply,
    onBudgetAlert,
  };
}

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Icon, type IconName } from './Icon';

interface ConfirmOptions {
  title: string;
  text: string;
  ok: string;
  icon?: IconName;
  /** Shows the mock's comment box; OK stays disabled until something is typed. */
  comment?: { placeholder: string; label: string };
}

interface OverlayApi {
  toast: (message: string) => void;
  /** The mock's modal: resolves true on OK, false on Cancel, Escape or a click outside. */
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  /** The mock's modal with a comment box: resolves the trimmed comment, or null when cancelled. */
  ask: (options: ConfirmOptions & { comment: { placeholder: string; label: string } }) => Promise<string | null>;
}

const OverlayContext = createContext<OverlayApi | null>(null);

export function useOverlays(): OverlayApi {
  const ctx = useContext(OverlayContext);
  if (!ctx) throw new Error('useOverlays must be used inside <OverlayProvider>');
  return ctx;
}

const TOAST_MS = 2600;

export function OverlayProvider({ children }: { children: ReactNode }) {
  const [toastText, setToastText] = useState('');
  const [toastShown, setToastShown] = useState(false);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>();
  const [dialog, setDialog] = useState<(ConfirmOptions & { resolve: (result: string | null) => void }) | null>(null);

  const toast = useCallback((message: string) => {
    setToastText(message);
    setToastShown(true);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastShown(false), TOAST_MS);
  }, []);

  const confirm = useCallback(
    (options: ConfirmOptions) =>
      new Promise<boolean>((resolve) => setDialog({ ...options, resolve: (r) => resolve(r !== null) })),
    [],
  );

  const ask = useCallback<OverlayApi['ask']>(
    (options) => new Promise<string | null>((resolve) => setDialog({ ...options, resolve })),
    [],
  );

  useEffect(() => () => clearTimeout(toastTimer.current), []);

  const close = (result: string | null) => {
    dialog?.resolve(result);
    setDialog(null);
  };

  return (
    <OverlayContext.Provider value={{ toast, confirm, ask }}>
      {children}
      <div className={`scrim${dialog ? ' open' : ''}`} onClick={() => close(null)} aria-hidden="true" />
      {dialog && <ConfirmDialog options={dialog} onClose={close} />}
      <div className={`toast${toastShown ? ' show' : ''}`} role="status" aria-live="polite">
        <Icon name="check" size={16} />
        <span>{toastText}</span>
      </div>
    </OverlayContext.Provider>
  );
}

function ConfirmDialog({
  options,
  onClose,
}: {
  options: ConfirmOptions;
  /** A string (the comment, or '' without a comment box) for OK; null for Cancel. */
  onClose: (result: string | null) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const [comment, setComment] = useState('');
  const okRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    (options.comment ? commentRef.current : okRef.current)?.focus();
    return () => previous?.focus?.();
  }, []);

  // A small focus trap: Tab cycles between the dialog's buttons; Escape cancels.
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose(null);
      return;
    }
    if (e.key !== 'Tab' || !ref.current) return;
    const focusable = [...ref.current.querySelectorAll<HTMLElement>('button:not(:disabled), textarea')];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last?.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first?.focus();
    }
  };

  return (
    <div
      ref={ref}
      className="modal open"
      role="dialog"
      aria-modal="true"
      aria-labelledby="m-title"
      aria-describedby="m-text"
      onKeyDown={onKeyDown}
    >
      <div className="modal-body">
        <div className="m-ic">
          <Icon name={options.icon ?? 'info'} size={22} />
        </div>
        <h2 id="m-title">{options.title}</h2>
        <p id="m-text">{options.text}</p>
        {options.comment && (
          <textarea
            ref={commentRef}
            className="textarea"
            id="m-comment"
            rows={3}
            maxLength={1000}
            value={comment}
            placeholder={options.comment.placeholder}
            aria-label={options.comment.label}
            onChange={(e) => setComment(e.target.value)}
          />
        )}
      </div>
      <div className="modal-foot">
        <button type="button" className="btn" onClick={() => onClose(null)}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-primary"
          ref={okRef}
          disabled={!!options.comment && !comment.trim()}
          onClick={() => onClose(options.comment ? comment.trim() : '')}
        >
          {options.ok}
        </button>
      </div>
    </div>
  );
}

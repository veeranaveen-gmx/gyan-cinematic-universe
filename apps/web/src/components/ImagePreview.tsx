import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';
import '../styles/preview.css';

/**
 * Click any image to see it full size, step through every image on the page, and download it. Images are found from
 * the page itself (elements marked `data-preview-url`), so any screen gets this by marking its images.
 */

export interface PreviewItem {
  url: string;
  name: string;
  caption: string;
}

function itemsOnPage(): PreviewItem[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-preview-url]')).map((el) => ({
    url: el.dataset.previewUrl!,
    name: el.dataset.previewName ?? 'image.png',
    caption: el.dataset.previewCaption ?? '',
  }));
}

/**
 * Saves an image under a readable name. Signed storage links live on another origin, where a link's `download` name
 * is ignored, so the bytes are fetched first; if the bucket does not allow that, the image opens in a new tab.
 */
export async function downloadImage(url: string, name: string): Promise<void> {
  try {
    // no-store: the page's <img> already cached this file without CORS headers (storage only sends them when asked
    // with an Origin), and reusing that copy would fail the cross-origin read.
    const res = await fetch(url, { mode: 'cors', cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    const blob = await res.blob();
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10_000);
  } catch {
    window.open(url, '_blank', 'noopener');
  }
}

export function DownloadButton({ url, name, className = '' }: { url: string; name: string; className?: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className={`img-action ${className}`}
      aria-label={`Download ${name}`}
      title="Download"
      disabled={busy}
      onClick={(e) => {
        e.stopPropagation();
        setBusy(true);
        void downloadImage(url, name).finally(() => setBusy(false));
      }}
    >
      <Icon name="download" size={15} />
    </button>
  );
}

export function useImagePreview(): { open: (url: string) => void; element: JSX.Element | null } {
  const [state, setState] = useState<{ items: PreviewItem[]; index: number } | null>(null);
  const open = useCallback((url: string) => {
    const items = itemsOnPage();
    const index = Math.max(
      0,
      items.findIndex((i) => i.url === url),
    );
    setState({ items: items.length ? items : [{ url, name: 'image.png', caption: '' }], index });
  }, []);
  const element = state ? (
    <Lightbox
      items={state.items}
      index={state.index}
      onIndex={(index) => setState((s) => (s ? { ...s, index } : s))}
      onClose={() => setState(null)}
    />
  ) : null;
  return { open, element };
}

const PreviewContext = createContext<((url: string) => void) | null>(null);

/** One preview for a whole screen; images inside it open it with `usePreview()`. */
export function ImagePreviewProvider({ children }: { children: ReactNode }) {
  const { open, element } = useImagePreview();
  return (
    <PreviewContext.Provider value={open}>
      {children}
      {element}
    </PreviewContext.Provider>
  );
}

export function usePreview(): ((url: string) => void) | null {
  return useContext(PreviewContext);
}

function Lightbox({
  items,
  index,
  onIndex,
  onClose,
}: {
  items: PreviewItem[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
}) {
  const item = items[index]!;
  const go = useCallback((d: number) => onIndex((index + d + items.length) % items.length), [index, items, onIndex]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') go(1);
      else if (e.key === 'ArrowLeft') go(-1);
    };
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [go, onClose]);

  return createPortal(
    <div
      className="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={item.caption || 'Image preview'}
      onClick={onClose}
    >
      <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
        <span className="lightbox-caption">
          {item.caption}
          {items.length > 1 && (
            <span className="lightbox-count">
              {index + 1} of {items.length}
            </span>
          )}
        </span>
        <DownloadButton url={item.url} name={item.name} className="lightbox-btn" />
        <button type="button" className="img-action lightbox-btn" aria-label="Close" autoFocus onClick={onClose}>
          <Icon name="x" size={16} />
        </button>
      </div>
      <img className="lightbox-img" src={item.url} alt={item.caption} onClick={(e) => e.stopPropagation()} />
      {items.length > 1 && (
        <>
          <button
            type="button"
            className="lightbox-nav prev"
            aria-label="Previous image"
            onClick={(e) => {
              e.stopPropagation();
              go(-1);
            }}
          >
            <Icon name="prev" size={20} />
          </button>
          <button
            type="button"
            className="lightbox-nav next"
            aria-label="Next image"
            onClick={(e) => {
              e.stopPropagation();
              go(1);
            }}
          >
            <Icon name="next" size={20} />
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}

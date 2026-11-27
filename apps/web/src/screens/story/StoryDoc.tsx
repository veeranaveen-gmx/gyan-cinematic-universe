import type { StoryView } from '@gcu/shared';
import { Fragment, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { DiffText } from '../../components/DiffText';
import { selectionWithin, type TextSelection } from '../../lib/selection';

export interface DocMarks {
  /** Paragraphs the last answer or edit changed (green highlight). */
  changed: ReadonlySet<string>;
  /** Changed by a write in this visit: they flash in. */
  fresh: ReadonlySet<string>;
  /** Rewritten with an inline edit (blue edge). */
  edited: ReadonlySet<string>;
  /** Paragraphs the open question would change (dashed preview). */
  preview: ReadonlySet<string>;
}

export const paraDomId = (paraId: string) => `para-${paraId}`;

/** The story canvas: scenes and paragraphs, each paragraph opening the inline AI editor on click or selection. */
export function StoryDoc({
  story,
  marks,
  activeParaId,
  diff,
  editBox,
  canEdit,
  onOpenEdit,
}: {
  story: StoryView;
  marks: DocMarks;
  activeParaId: string | null;
  /** While reviewing a proposal, the active paragraph shows its word diff. */
  diff: Parameters<typeof DiffText>[0]['ops'] | null;
  editBox: ReactNode;
  canEdit: boolean;
  onOpenEdit: (paraId: string, sceneNo: number, selection: TextSelection | null) => void;
}) {
  const open = (
    e: MouseEvent<HTMLParagraphElement> | KeyboardEvent<HTMLParagraphElement>,
    paraId: string,
    sceneNo: number,
  ) => {
    if (!canEdit) return;
    onOpenEdit(paraId, sceneNo, selectionWithin(e.currentTarget));
  };

  return (
    <article className="story-body" id="doc-body">
      {story.scenes.map((scene) => (
        <section className="scene-sec" key={scene.sceneNo}>
          <div className="scene-label">
            Scene {scene.sceneNo} · {scene.title}
          </div>
          {scene.paragraphs.map((p) => {
            const active = p.paraId === activeParaId;
            const cls = [
              active ? 'p-active' : '',
              marks.edited.has(p.paraId) ? 'p-edited' : '',
              marks.fresh.has(p.paraId) ? 'flash-in' : '',
            ]
              .filter(Boolean)
              .join(' ');
            let inner: ReactNode = p.text;
            if (active && diff) inner = <DiffText ops={diff} />;
            else if (marks.changed.has(p.paraId)) inner = <mark className="m-acc">{p.text}</mark>;
            else if (marks.preview.has(p.paraId)) {
              inner = (
                <span className="m-prev" title="Suggested change: answer in the chat">
                  {p.text}
                </span>
              );
            }
            return (
              <Fragment key={p.paraId}>
                <p
                  data-para={p.paraId}
                  id={paraDomId(p.paraId)}
                  className={cls || undefined}
                  title={canEdit ? 'Click to edit with AI' : undefined}
                  tabIndex={canEdit ? 0 : undefined}
                  onClick={(e) => open(e, p.paraId, scene.sceneNo)}
                  onKeyDown={(e) => {
                    if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault();
                      open(e, p.paraId, scene.sceneNo);
                    }
                  }}
                >
                  {inner}
                </p>
                {active && editBox}
              </Fragment>
            );
          })}
        </section>
      ))}
    </article>
  );
}

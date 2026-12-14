import { useEffect, useRef } from 'react';
import { create } from 'zustand';

interface Request {
  message: string;
  confirmLabel: string;
  /** A third choice between Cancel and confirm (e.g. "Don't save"); choosing it resolves 'alt'. */
  altLabel?: string;
  resolve(ok: boolean | 'alt'): void;
}
const useConfirm = create<{ req: Request | null }>(() => ({ req: null }));

/** In-app replacement for window.confirm. Resolves false on Cancel, Escape or a second request. */
export function confirmDialog(message: string, confirmLabel = 'Confirm'): Promise<boolean> {
  useConfirm.getState().req?.resolve(false);
  return new Promise((resolve) => useConfirm.setState({ req: { message, confirmLabel, resolve: (v) => resolve(v === true) } }));
}

/** Three-way version: resolves true (confirm), 'alt' (the middle choice) or false (Cancel / Escape). */
export function choiceDialog(message: string, confirmLabel: string, altLabel: string): Promise<boolean | 'alt'> {
  useConfirm.getState().req?.resolve(false);
  return new Promise((resolve) => useConfirm.setState({ req: { message, confirmLabel, altLabel, resolve } }));
}

export function ConfirmHost() {
  const req = useConfirm((s) => s.req);
  const box = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!req) return;
    opener.current = document.activeElement as HTMLElement | null;
    box.current?.querySelector<HTMLButtonElement>('button[data-cancel]')?.focus();
    const done = (ok: boolean | 'alt') => {
      useConfirm.setState({ req: null });
      req.resolve(ok);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        done(false);
      } else if (e.key === 'Tab') {
        const els = [...(box.current?.querySelectorAll<HTMLElement>('button') ?? [])];
        if (!els.length) return;
        const first = els[0]!;
        const last = els[els.length - 1]!;
        if (e.shiftKey && document.activeElement === first) (e.preventDefault(), last.focus());
        else if (!e.shiftKey && document.activeElement === last) (e.preventDefault(), first.focus());
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      opener.current?.focus?.();
    };
  }, [req]);

  if (!req) return null;
  const done = (ok: boolean | 'alt') => {
    useConfirm.setState({ req: null });
    req.resolve(ok);
  };
  return (
    <div className="confirm-backdrop" onPointerDown={(e) => e.target === e.currentTarget && done(false)}>
      <div ref={box} className="confirm" role="alertdialog" aria-modal="true" aria-labelledby="confirm-msg">
        <p id="confirm-msg">{req.message}</p>
        <div className="confirm-actions">
          <button type="button" className="button" data-cancel onClick={() => done(false)}>
            Cancel
          </button>
          {req.altLabel ? (
            <button type="button" className="button" onClick={() => done('alt')}>
              {req.altLabel}
            </button>
          ) : null}
          <button type="button" className="button primary" onClick={() => done(true)}>
            {req.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

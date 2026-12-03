// Shared dictation UI: the live level meter, and the download-progress / error notes shown under a dictation button.
// Used by both the task composer and the notepad so they look and behave the same.
import { useEffect, useRef } from 'react';
import type { Dictation } from './dictation';

/** Live microphone bars; one canvas redrawn each frame from a ref, so React never re-renders for audio. */
export function VoiceWave({ level }: { level: { current: number } }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    const g = c?.getContext('2d');
    if (!c || !g) return;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const N = 28;
    const hist = new Array<number>(N).fill(0);
    let raf = 0;
    let last = 0;
    const draw = (t: number) => {
      raf = requestAnimationFrame(draw);
      if (t - last < 45) return; // ~22 fps is plenty for a level meter
      last = t;
      const w = c.clientWidth;
      const h = c.clientHeight;
      if (c.width !== w * 2) { c.width = w * 2; c.height = h * 2; }
      hist.push(level.current);
      hist.shift();
      g.clearRect(0, 0, c.width, c.height);
      g.fillStyle = getComputedStyle(c).color;
      const step = c.width / N;
      for (let i = 0; i < N; i++) {
        const v = still ? 0.15 : hist[i]!;
        const bh = Math.max(8, v * c.height);
        g.globalAlpha = 0.35 + 0.65 * (i / N);
        g.beginPath();
        g.roundRect(i * step + step * 0.15, (c.height - bh) / 2, step * 0.7, bh, step * 0.35);
        g.fill();
      }
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [level]);
  return <canvas ref={ref} className="voice-wave" aria-hidden="true" />;
}

/** Model-download progress (with Cancel) and the latest dictation error (with Retry after a failed download). */
export function DictationNotes({ dictation }: { dictation: Dictation }) {
  const pct = dictation.download ? Math.round((dictation.download.received / (dictation.download.total || 1)) * 100) : 0;
  return (
    <>
      {dictation.download && (
        <div className="composer-note dl-progress" role="group" aria-label="Downloading speech models">
          <progress max={dictation.download.total || 1} value={dictation.download.received} aria-valuetext={`${pct} percent`} />
          <span className="muted small">
            {pct}% · {(dictation.download.received / 1e6).toFixed(1)} / {(dictation.download.total / 1e6).toFixed(0)} MB
            {dictation.download.file ? ` · ${dictation.download.file}` : ''}
          </span>
          <button type="button" className="btn small" disabled={dictation.download.cancelling} onClick={dictation.cancelDownload}>
            {dictation.download.cancelling ? 'Cancelling…' : 'Cancel'}
          </button>
        </div>
      )}
      {dictation.error && (
        <p className="composer-note" role="alert">
          {dictation.error}{' '}
          {dictation.failed && (
            <button type="button" className="btn small" onClick={dictation.toggle}>
              Retry
            </button>
          )}
        </p>
      )}
    </>
  );
}

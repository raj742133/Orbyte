// On-screen pointer overlay: a ring around one of Orbyte's own UI elements plus an arrow pointing at it, for about three
// seconds. Driven by the command bar's answers (POINT_EVENT) and by the agent's point_at tool / `[[point:id]]` marker
// (`ui:point`, validated in main; drawn only when it is for the project on screen). Labels are plain text. With
// prefers-reduced-motion the ring is static (CSS). It never takes focus and lets every click through.
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { POINT_TARGETS } from '../../shared/schemas/point';
import { POINT_EVENT, POINT_MS, POINTER_BOX_ATTR, arrowPlacement, isPointTarget, resolveTarget, type Box, type PointRequest, type Side } from './point-registry';
import { useProjects } from './projects-context';

const ANGLE: Record<Side, number> = { right: 0, left: 180, bottom: 90, top: -90 };

export function Pointer() {
  const projects = useProjects();
  const current = projects?.current ?? null;
  const currentRef = useRef(current);
  currentRef.current = current;
  const [req, setReq] = useState<(PointRequest & { n: number }) | null>(null);
  const [box, setBox] = useState<Box | null>(null);
  const [missing, setMissing] = useState(false);
  const n = useRef(0);

  useEffect(() => {
    const show = (r: PointRequest) => setReq({ ...r, label: r.label?.slice(0, 80), n: ++n.current });
    const onLocal = (e: Event) => {
      const d = (e as CustomEvent<PointRequest>).detail;
      if (d && typeof d.target === 'string') show(d);
    };
    window.addEventListener(POINT_EVENT, onLocal);
    const off = window.orbyte?.events?.on('ui:point', (p) => {
      if (p && p.projectId === currentRef.current && isPointTarget(p.target)) show({ target: p.target, ...(p.label ? { label: p.label } : {}) });
    });
    return () => {
      window.removeEventListener(POINT_EVENT, onLocal);
      off?.();
    };
  }, []);

  // Follow the element while the ring is up (panes resize, a side pane opens); hide after POINT_MS.
  useEffect(() => {
    if (!req) return;
    let raf = 0;
    const until = performance.now() + POINT_MS;
    const tick = () => {
      const el = resolveTarget(req.target);
      if (el) {
        const r = el.getBoundingClientRect();
        setBox((b) => (b && b.left === r.left && b.top === r.top && b.width === r.width && b.height === r.height ? b : { left: r.left, top: r.top, width: r.width, height: r.height }));
        setMissing(false);
      } else {
        setBox(null);
        setMissing(true);
      }
      if (performance.now() < until) raf = requestAnimationFrame(tick);
      else setReq(null);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [req]);

  if (!req) return null;
  const what = isPointTarget(req.target) ? POINT_TARGETS[req.target].split(':')[0] : 'This chat';
  const said = <span className="visually-hidden" role="status">{missing ? `${what} is not on screen right now.` : `Pointing at ${what}${req.label ? `: ${req.label}` : ''}.`}</span>;
  if (!box) return <div className="pointer-layer">{said}</div>;
  const pad = 4;
  const ring: Box = { left: box.left - pad, top: box.top - pad, width: box.width + pad * 2, height: box.height + pad * 2 };
  const a = arrowPlacement(ring, { width: window.innerWidth, height: window.innerHeight });
  return (
    <div className="pointer-layer" data-testid="pointer" data-target={req.target} key={req.n} {...{ [POINTER_BOX_ATTR]: `${Math.round(ring.left)},${Math.round(ring.top)},${Math.round(ring.width)},${Math.round(ring.height)}` }}>
      <div className="pointer-ring" data-pointer-part="ring" style={{ left: ring.left, top: ring.top, width: ring.width, height: ring.height }} />
      <div className="pointer-arrow" data-pointer-part="arrow" data-side={a.side} style={{ left: a.tipX, top: a.tipY, '--pointer-angle': `${ANGLE[a.side]}deg` } as CSSProperties}>
        <svg width="56" height="24" viewBox="0 0 56 24" aria-hidden="true">
          <path d="M2 12 L16 3 L16 9 L54 9 L54 15 L16 15 L16 21 Z" />
        </svg>
      </div>
      {req.label ? (
        <div className="pointer-label" data-pointer-part="label" data-side={a.side} style={{ left: a.tipX, top: a.tipY }}>
          {req.label}
        </div>
      ) : null}
      {said}
    </div>
  );
}

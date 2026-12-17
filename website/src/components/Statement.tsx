// The statement. Wide screens load React Bits ScrollReveal (GSAP); phones get the same words, static.
import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { useRich } from './rich';

const TEXT = 'Orbyte is a Windows workspace where you bring your own agents and set the rules: every agent change waits for you. Every edit is a patch you approve, every run is recorded, Proof Mode runs your own checks, and the editor, terminal, preview and boards sit in one window.';

export default function Statement() {
  const rich = useRich();
  const [Reveal, setReveal] = useState<ComponentType<Record<string, unknown> & { children: ReactNode }> | null>(null);
  useEffect(() => {
    if (rich && !Reveal) import('../rb/ScrollReveal').then((m) => setReveal(() => m.default as ComponentType<Record<string, unknown> & { children: ReactNode }>));
  }, [rich, Reveal]);
  if (rich && Reveal) {
    return (
      <Reveal baseOpacity={0.12} enableBlur blurStrength={6} baseRotation={2} textClassName="statement-text">
        {TEXT}
      </Reveal>
    );
  }
  return <h2 className="statement-text statement-static">{TEXT}</h2>;
}

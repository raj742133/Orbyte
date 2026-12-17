// The hero: the Orbyte mark as a living ring. Wide screens load React Bits Orb (WebGL); phones get a CSS ring.
import { useEffect, useState, type ComponentType } from 'react';
import BlurText from '../rb/BlurText/BlurText';
import StarBorder from '../rb/StarBorder';
import ShinyText from '../rb/ShinyText';
import { useRich } from './rich';

const NOTE = 'Windows 10 or 11, 64-bit. Not code-signed yet. Bring your own Claude Code or Antigravity sign-in.';

export default function Hero({ download }: { download: string }) {
  const rich = useRich();
  const [Orb, setOrb] = useState<ComponentType<Record<string, unknown>> | null>(null);
  useEffect(() => {
    if (rich && !Orb) import('../rb/Orb').then((m) => setOrb(() => m.default as ComponentType<Record<string, unknown>>));
  }, [rich, Orb]);

  return (
    <div className="hero-in">
      <div className="hero-orb" aria-hidden="true">
        <div className="ring-lite" />
        {rich && Orb ? (
          <div className="orb-fade">
            <Orb colors={['#2a6bff', '#9ab8ff', '#ffb27a']} backgroundColor="#04060c" size={1} glow={1.15} hoverIntensity={0.9} dpr={1} intro={false} />
          </div>
        ) : null}
      </div>
      <div className="hero-copy">
        <div className="hero-brand" aria-hidden="true">
          <img src="/icon.png" width="40" height="40" alt="" />
          <span>Orbyte</span>
        </div>
        <h1 className="sr-only">Your agents. Your rules. One Windows workspace.</h1>
        <div className="h-display" aria-hidden="true">
          <BlurText text="Your agents. Your rules." className="h-line" delay={70} animateBy="words" direction="bottom" />
          <BlurText text="One Windows workspace." className="h-line dawn" delay={90} animateBy="words" direction="bottom" />
        </div>
        <div className="hero-actions">
          <StarBorder as="a" href={download} color="#ffb27a" trailColor="#2a6bff" duration={5} thickness={2} radius={999} backgroundColor="#0a1020" textColor="#ffffff" className="hero-cta">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" width="20" height="20">
              <path d="M12 4v11" />
              <path d="m7 11 5 5 5-5" />
              <path d="M5 20h14" />
            </svg>
            Download for Windows
          </StarBorder>
          <a className="hero-more" href="/features/">See what it does</a>
        </div>
        <p className="hero-note">{rich ? <ShinyText text={NOTE} color="#9aa6c8" shineColor="#ffffff" speed={4} /> : NOTE}</p>
      </div>
    </div>
  );
}

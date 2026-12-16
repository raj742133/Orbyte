// The hero: React Bits Orb (the Orbyte mark as a living ring), BlurText headline, StarBorder action, ShinyText note.
import Orb from '../rb/Orb';
import BlurText from '../rb/BlurText/BlurText';
import StarBorder from '../rb/StarBorder';
import ShinyText from '../rb/ShinyText';

export default function Hero({ download }: { download: string }) {
  return (
    <div className="hero-in">
      <div className="hero-orb" aria-hidden="true">
        <Orb colors={['#2a6bff', '#9ab8ff', '#ff8fb1']} backgroundColor="#04060c" size={1} glow={1.15} hoverIntensity={0.9} dpr={1} intro={false} />
      </div>
      <div className="hero-copy">
        <h1 className="sr-only">Agents propose. You decide.</h1>
        <div className="h-display" aria-hidden="true">
          <BlurText text="Agents propose." className="h-line" delay={70} animateBy="words" direction="bottom" />
          <BlurText text="You decide." className="h-line dawn" delay={90} animateBy="words" direction="bottom" />
        </div>
        <div className="hero-actions">
          <StarBorder as="a" href={download} color="#ff8fb1" trailColor="#2a6bff" duration={5} thickness={2} radius={999} backgroundColor="#0a1020" textColor="#ffffff" className="hero-cta">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" width="20" height="20">
              <path d="M12 4v11" />
              <path d="m7 11 5 5 5-5" />
              <path d="M5 20h14" />
            </svg>
            Download for Windows
          </StarBorder>
          <a className="hero-more" href="/features/">See what it does</a>
        </div>
        <p className="hero-note">
          <ShinyText text="Windows 10 or 11, 64-bit. Not code-signed yet. Bring your own Claude Code or Antigravity sign-in." color="#9aa6c8" shineColor="#ffffff" speed={4} />
        </p>
      </div>
    </div>
  );
}

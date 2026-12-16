// The dawn at the end of the page. Wide screens load React Bits LightRays (WebGL); phones get a CSS glow.
import { useEffect, useState, type ComponentType } from 'react';
import StarBorder from '../rb/StarBorder';
import Magnet from '../rb/Magnet/Magnet';
import { useRich } from './rich';

export default function Dawn({ download }: { download: string }) {
  const rich = useRich();
  const [Rays, setRays] = useState<ComponentType<Record<string, unknown>> | null>(null);
  useEffect(() => {
    if (rich && !Rays) import('../rb/LightRays').then((m) => setRays(() => m.default as ComponentType<Record<string, unknown>>));
  }, [rich, Rays]);

  return (
    <div className="dawn-wrap">
      <div className="dawn-rays" aria-hidden="true">
        {rich && Rays ? (
          <Rays raysOrigin="bottom-center" raysColor="#ffb27a" atmosphere={0} followMouse mouseInfluence={0.15} intensity={1.5} glow={1.5} haze={0.25} rayLength={1.7} lightSpread={1.1} />
        ) : null}
      </div>
      <div className="dawn-copy">
        <h2>Download Orbyte</h2>
        <p className="lede">A 31 MB installer for Windows 10 and 11. It installs for your user, with no admin prompt.</p>
        <div className="dawn-actions">
          <Magnet padding={90} magnetStrength={3} disabled={!rich}>
            <StarBorder as="a" href={download} color="#185bc5" trailColor="#ffb27a" duration={5} thickness={2} radius={999} backgroundColor="#0a0f1c" textColor="#ffffff" className="hero-cta">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" width="20" height="20">
                <path d="M12 4v11" />
                <path d="m7 11 5 5 5-5" />
                <path d="M5 20h14" />
              </svg>
              Download for Windows
            </StarBorder>
          </Magnet>
          <a className="ghost-link" href="/download/">Checksum and install notes</a>
        </div>
        <p className="dawn-note">Not code-signed yet, so Windows SmartScreen may ask: choose <strong>More info</strong>, then <strong>Run anyway</strong>.</p>
      </div>
    </div>
  );
}

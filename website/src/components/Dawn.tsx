// The dawn at the end of the page: React Bits LightRays behind the download action, Magnet on the button.
import LightRays from '../rb/LightRays';
import StarBorder from '../rb/StarBorder';
import Magnet from '../rb/Magnet/Magnet';

export default function Dawn({ download }: { download: string }) {
  return (
    <div className="dawn-wrap">
      <div className="dawn-rays" aria-hidden="true">
        <LightRays raysOrigin="bottom-center" raysColor="#ff9ab8" atmosphere={0} followMouse mouseInfluence={0.15} intensity={1.5} glow={1.5} haze={0.25} rayLength={1.7} lightSpread={1.1} />
      </div>
      <div className="dawn-copy">
        <h2>Download Orbyte</h2>
        <p className="lede">A 31 MB installer for Windows 10 and 11. It installs for your user, with no admin prompt.</p>
        <div className="dawn-actions">
          <Magnet padding={90} magnetStrength={3}>
            <StarBorder as="a" href={download} color="#185bc5" trailColor="#ff8fb1" duration={5} thickness={2} radius={999} backgroundColor="#0a0f1c" textColor="#ffffff" className="hero-cta">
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

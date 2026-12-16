// The download action used across the site: React Bits StarBorder.
import StarBorder from '../rb/StarBorder';

export default function Cta({ download, label = 'Download for Windows', dark = true }: { download: string; label?: string; dark?: boolean }) {
  return (
    <StarBorder as="a" href={download} color={dark ? '#ffb27a' : '#185bc5'} trailColor={dark ? '#2a6bff' : '#ffb27a'} duration={5} thickness={2} radius={999} backgroundColor={dark ? '#0a1020' : '#0a0f1c'} textColor="#ffffff" className="hero-cta">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" width="20" height="20">
        <path d="M12 4v11" />
        <path d="m7 11 5 5 5-5" />
        <path d="M5 20h14" />
      </svg>
      {label}
    </StarBorder>
  );
}

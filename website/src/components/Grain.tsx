// A film-grain layer over every page: React Bits Noise, low and slow so it reads as texture, not motion.
// Skipped on phones and touch screens, where an animated full-screen canvas costs more than it adds.
import { useEffect, useState } from 'react';
import Noise from '../rb/Noise';

export default function Grain() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const q = matchMedia('(min-width: 901px) and (pointer: fine) and (prefers-reduced-motion: no-preference)');
    setOn(q.matches);
    const h = () => setOn(q.matches);
    q.addEventListener('change', h);
    return () => q.removeEventListener('change', h);
  }, []);
  return on ? <Noise fixed opacity={0.035} fps={8} blendMode="overlay" size={1} zIndex={40} /> : null;
}

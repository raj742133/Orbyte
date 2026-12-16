// "Rich" visuals (WebGL, GSAP scroll effects) only on wide screens with a mouse and no reduced-motion setting.
// Phones and touch screens get lightweight CSS versions and never download the heavy code.
import { useEffect, useState } from 'react';

export function useRich(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const q = matchMedia('(min-width: 901px) and (pointer: fine) and (prefers-reduced-motion: no-preference)');
    setOn(q.matches);
    const h = () => setOn(q.matches);
    q.addEventListener('change', h);
    return () => q.removeEventListener('change', h);
  }, []);
  return on;
}

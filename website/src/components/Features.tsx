// The feature sequence: React Bits ScrollStack. Each card is a real, zoomed screenshot of the running app.
import { useEffect, useState } from 'react';
import ScrollStack, { ScrollStackItem } from '../rb/ScrollStack';

const looks = [
  { id: 'light-blue', label: 'Light · blue', dot: '#2a6fe0' },
  { id: 'light-teal', label: 'Light · teal', dot: '#1fb7a6' },
  { id: 'dark-purple', label: 'Dark · purple', dot: '#8b5cf6' },
  { id: 'dark-amber', label: 'Dark · amber', dot: '#f0b429' },
  { id: 'dark-pink', label: 'Dark · pink', dot: '#ec5b8f' },
  { id: 'dark-blue', label: 'Dark · blue', dot: '#4d8dff' },
];

function Look() {
  const [i, setI] = useState(0);
  return (
    <div className="feat-media">
      <div className="slab look-slab">
        {looks.map((l, k) => (
          <img key={l.id} src={`/img/theme-${l.id}.webp?v=2`} width={1400} height={875} loading="lazy" className={k === i ? 'on' : ''} aria-hidden={k === i ? 'false' : 'true'} alt={`Orbyte in the ${l.label.replace(' · ', ' theme, ')} accent`} />
        ))}
      </div>
      <div className="swatches" role="group" aria-label="Theme and accent">
        {looks.map((l, k) => (
          <button key={l.id} type="button" className="sw" aria-pressed={k === i} onClick={() => setI(k)}>
            <i style={{ background: l.dot }} />
            {l.label}
          </button>
        ))}
      </div>
    </div>
  );
}

type Card = { id: string; title: string; lede: React.ReactNode; body: string; href: string; more: string; img?: { src: string; w: number; h: number; alt: string; cap: string } };

const cards: Card[] = [
  {
    id: 'agents', title: 'Bring the agent you already use',
    lede: 'Orbyte runs the Claude Code and Antigravity command-line tools on your PC, with their own sign-in. It never sees your password or token, and each run uses the plan or key that tool is signed in with.',
    body: 'Pick the agent, model and effort for each chat. Fork a chat from any answer, or ask a quick question in a side chat without losing your place.',
    href: '/features/#agents', more: 'About agents',
    img: { src: 'crop-assistant', w: 745, h: 540, alt: 'The Assistant explaining its change in the sidebar, beside cart.ts in the editor', cap: 'The agent explains its change beside the file. Detail from a demo project; the reply is scripted.' },
  },
  {
    id: 'patches', title: 'Approve it change by change',
    lede: 'Every edit opens as a side-by-side diff with a checkbox for each change. Keep what you want, then Approve. Reject throws the patch away.',
    body: 'Files are checked again before anything is written, so an edit you made meanwhile is never overwritten. Approving a diff approves that diff only: not a command, not network access, not a push.',
    href: '/features/#patches', more: 'About patches',
    img: { src: 'crop-review', w: 750, h: 640, alt: 'A proposed edit to src/cart.ts: three changes, each with a checkbox, and Approve and Reject buttons', cap: 'Three changes to cart.ts, each one yours to keep or drop.' },
  },
  {
    id: 'preview', title: 'See it run, safely',
    lede: 'Live Preview starts your dev server and opens the page in its own private window, one that cannot reach Orbyte or its data.',
    body: 'DevTools dock underneath, console errors are collected for the agent, and closing the window stops the server. There is also a built-in browser with real tabs.',
    href: '/features/#preview', more: 'About preview',
    img: { src: 'crop-preview', w: 900, h: 750, alt: 'A demo shop in the Orbyte Preview window with DevTools docked below', cap: 'The demo shop in Live Preview, DevTools docked below. Detail of the window.' },
  },
  {
    id: 'boards', title: 'Ask it to draw the flow',
    lede: 'Boards are Excalidraw diagrams saved as files in your project, so they travel with your code and your Git history.',
    body: 'Agents can draw a flow on a board for you to edit. Next to them sit notes, a Today list and a to-do list for each project.',
    href: '/features/#voice', more: 'About boards and notes',
    img: { src: 'crop-board', w: 1280, h: 300, alt: 'A checkout flow on a Board: Browse, Add to cart, Over $100, 10% off or Full price, Checkout', cap: 'A checkout flow on a Board, saved in the project’s drawings folder.' },
  },
  {
    id: 'keys', title: 'Everything by name, or by voice',
    lede: (
      <>
        <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> runs any command. <kbd>Alt</kbd>+<kbd>Space</kbd> takes plain words. Hold <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>Space</kbd>, say what you want, let go.
      </>
    ),
    body: 'Voice runs on your PC with the Parakeet model. No audio leaves the computer.',
    href: '/features/#voice', more: 'About voice',
    img: { src: 'crop-palette', w: 800, h: 620, alt: 'The command palette listing File, View, Go to and Search commands with their shortcuts', cap: 'The command palette, filtered as you type.' },
  },
  {
    id: 'look', title: 'Light, dark, and your colour',
    lede: 'Two layouts, light or dark or system, eight accent colours, a background image, and a see-through window on Windows 11.',
    body: 'Pick one below: these are real screenshots.',
    href: '/features/#yours', more: 'About themes',
  },
];

function CardBody({ c }: { c: Card }) {
  return (
    <>
      <div className="feat-copy" id={c.id}>
        <h3>{c.title}</h3>
        <p className="lede">{c.lede}</p>
        <p>{c.body}</p>
        <a className="more" href={c.href}>
          {c.more}
          <svg className="ar" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 12h14" />
            <path d="m13 6 6 6-6 6" />
          </svg>
        </a>
      </div>
      {c.img ? (
        <figure className="feat-media">
          <div className="slab">
            <img src={`/img/${c.img.src}.webp?v=2`} width={c.img.w} height={c.img.h} loading="lazy" alt={c.img.alt} />
          </div>
          <figcaption>{c.img.cap}</figcaption>
        </figure>
      ) : (
        <Look />
      )}
    </>
  );
}

// Wide screens pin and stack the cards (React Bits ScrollStack). On phones the cards are taller than the screen, so
// they sit one after another instead: nothing is ever covered before it can be read.
export default function Features() {
  const [pinned, setPinned] = useState(true);
  useEffect(() => {
    const q = matchMedia('(min-width: 901px)');
    setPinned(q.matches);
    const h = () => setPinned(q.matches);
    q.addEventListener('change', h);
    return () => q.removeEventListener('change', h);
  }, []);
  if (!pinned) {
    return (
      <div className="plain-stack">
        {cards.map((c) => (
          <div key={c.id} className="scroll-stack-card feat-card">
            <CardBody c={c} />
          </div>
        ))}
      </div>
    );
  }
  return (
    <ScrollStack useWindowScroll itemDistance={170} itemStackDistance={22} stackPosition="12%" itemScale={0.025} baseScale={0.92} dimAmount={0.28} holdDistance={340}>
      {cards.map((c) => (
        <ScrollStackItem key={c.id} itemClassName="feat-card">
          <CardBody c={c} />
        </ScrollStackItem>
      ))}
    </ScrollStack>
  );
}

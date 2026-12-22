// Excalidraw drawing board for `.excalidraw` files. Loaded lazily (it is a large bundle), so it costs nothing until a diagram is opened.
// The scene text lives in the workspace store like any other file: edits become the draft, Save writes it to disk.
// Everything runs from the app itself: fonts are served from /excalidraw-assets, and no network host is contacted.
import './excalidraw-assets';
import '@excalidraw/excalidraw/index.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Excalidraw, MainMenu, getSceneVersion, restore, serializeAsJSON, useHandleLibrary } from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI, LibraryItems } from '@excalidraw/excalidraw/types';
import { parseScene } from './excalidraw-scene';
import { fitBoard, prefersReducedMotion, revealFrame, revealOrder, revealTiming, type RevealEl } from './board-reveal';

const LIBRARY_KEY = 'orbyte.excalidraw.library';
const libraryAdapter = {
  async load(): Promise<{ libraryItems: LibraryItems } | null> {
    try {
      const raw = localStorage.getItem(LIBRARY_KEY);
      return raw ? { libraryItems: JSON.parse(raw) as LibraryItems } : null;
    } catch {
      return null;
    }
  },
  async save({ libraryItems }: { libraryItems: LibraryItems }): Promise<void> {
    try {
      localStorage.setItem(LIBRARY_KEY, JSON.stringify(libraryItems));
    } catch {
      /* a full or blocked store only means the library is not remembered */
    }
  },
};

interface Props {
  /** The file's current text (the draft). */
  text: string;
  onChange(text: string): void;
  onSave(): void;
  /** The Draw tab: the full Excalidraw menu (Open, command palette) instead of the trimmed one used inside the editor. */
  standalone?: boolean;
  /** An agent just drew this board: start empty and draw its elements in one by one (see board-reveal.ts). */
  reveal?: boolean;
}

export default function ExcalidrawEditor({ text, onChange, onSave, standalone = false, reveal = false }: Props) {
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'));
  // The text this editor last produced or loaded, and the scene version it belongs to. Only a real change in the drawing is reported.
  // A board to reveal starts from nothing, so the effect below draws the whole file in.
  const lastText = useRef(reveal ? '' : text);
  const lastVersion = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const frame = useRef(0);
  const drawGen = useRef(0);
  /** True while elements are being drawn in: the scene on screen is not the file, so nothing is reported or flushed. */
  const revealing = useRef(false);
  /** The user moved the view or edited since the last auto-fit: a panel resize then keeps their view. */
  const userMoved = useRef(false);
  const host = useRef<HTMLDivElement>(null);
  const initial = useRef(parseScene(text));
  useHandleLibrary({ excalidrawAPI: api as ExcalidrawImperativeAPI, adapter: libraryAdapter });

  useEffect(() => {
    const obs = new MutationObserver(() => setTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);
  useEffect(() => () => {
    clearTimeout(timer.current);
    cancelAnimationFrame(frame.current);
    drawGen.current++;
  }, []);
  // Panel resized: keep the whole drawing in view, until the user pans, zooms or edits (then their view is kept).
  useEffect(() => {
    const h = host.current;
    if (!api || !h || typeof ResizeObserver === 'undefined') return;
    let t: ReturnType<typeof setTimeout> | undefined;
    let first = true;
    const obs = new ResizeObserver(() => {
      if (first) {
        first = false; // the initial callback is the mount, not a resize
        return;
      }
      clearTimeout(t);
      t = setTimeout(() => {
        if (!userMoved.current && !revealing.current && fitBoard(api as never)) h.dataset['fits'] = String(Number(h.dataset['fits'] ?? 0) + 1);
      }, 150);
    });
    obs.observe(h);
    return () => {
      clearTimeout(t);
      obs.disconnect();
    };
  }, [api]);

  // On opening, show the whole board with a margin: the editor's own first scroll centres it at 100%, which can hide the
  // top of a tall board behind the toolbar.
  useEffect(() => {
    if (!api || reveal) return;
    const id = requestAnimationFrame(() => {
      if (!userMoved.current && !revealing.current) fitBoard(api as never, true);
    });
    return () => cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the editor first becomes ready
  }, [api]);

  // The file changed from outside (an agent wrote the diagram, or it was reloaded): show the new text without remounting.
  // The user's viewport (scroll and zoom) is kept; only a board that was empty is fitted to its new content. Elements the
  // agent added are drawn in one by one (board-reveal.ts: shapes, then their text, then arrows once both ends exist);
  // with reduced motion they appear at once. Every frame records its scene version first and the last frame is the
  // untouched element list from the file, so the animation is never reported back as an edit and never saved.
  useEffect(() => {
    if (!api || text === lastText.current) return;
    const p = parseScene(text);
    if (!p.ok) return;
    lastText.current = text;
    const r = restore({ elements: p.scene.elements, appState: p.scene.appState, files: p.scene.files } as never, null, null, { refreshDimensions: true });
    const before = api.getSceneElements();
    const had = new Set(before.filter((e) => !e.isDeleted).map((e) => e.id));
    api.addFiles(Object.values(r.files ?? {}) as never);
    const gen = ++drawGen.current; // a newer outside update supersedes this one (a user edit does not)
    cancelAnimationFrame(frame.current);
    const mark = (shown: number, on: boolean) => {
      const h = host.current;
      if (!h) return;
      h.dataset['shown'] = String(shown);
      if (on) h.dataset['revealing'] = '';
      else delete h.dataset['revealing'];
    };
    const show = (els: readonly unknown[]) => {
      lastVersion.current = getSceneVersion(els as never);
      api.updateScene({ elements: els as never, captureUpdate: 'NEVER' as never });
    };
    const finish = () => {
      show(r.elements);
      mark(r.elements.filter((e) => !e.isDeleted).length, false);
      // The agent's drawing is complete: bring all of it into view (view only; the file is not changed).
      userMoved.current = false;
      if (fitBoard(api as never) && host.current) host.current.dataset['fits'] = String(Number(host.current.dataset['fits'] ?? 0) + 1);
      if (!revealing.current) return;
      // Change callbacks of the last frames can still be on their way: stop ignoring them only after they have landed,
      // then take the final scene's version as the baseline for real edits.
      frame.current = requestAnimationFrame(() =>
        setTimeout(() => {
          if (gen !== drawGen.current) return;
          revealing.current = false;
          lastVersion.current = getSceneVersion(api.getSceneElements());
        }, 0),
      );
    };
    if (had.size === 0 && r.elements.some((e) => !e.isDeleted)) fitBoard({ getSceneElements: () => r.elements, scrollToContent: (t, o) => api.scrollToContent(t as never, o) }, true);
    const els = r.elements as unknown as RevealEl[];
    const order = revealOrder(els, had);
    if (!order.length || prefersReducedMotion()) return finish();
    const timing = revealTiming(order.length);
    revealing.current = true;
    let start = -1;
    const step = (now: number) => {
      if (gen !== drawGen.current) return;
      if (start < 0) start = now;
      const f = revealFrame(els, order, now - start, timing);
      if (f.done) return finish();
      show(f.elements);
      mark(f.shown, true);
      frame.current = requestAnimationFrame(step);
    };
    frame.current = requestAnimationFrame(step);
  }, [text, api]);

  const handleChange = useCallback(
    (elements: readonly unknown[], appState: unknown, files: unknown) => {
      const version = getSceneVersion(elements as never);
      if (revealing.current) {
        lastVersion.current = version; // a frame of the drawing-in, not an edit
        return;
      }
      if (lastVersion.current === null) {
        lastVersion.current = version; // the first callback is the scene just loaded, not an edit
        return;
      }
      if (version === lastVersion.current) return;
      lastVersion.current = version;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        const out = serializeAsJSON(elements as never, appState as never, files as never, 'local');
        lastText.current = out;
        onChange(out);
      }, 250);
    },
    [onChange],
  );

  const init = initial.current;
  const initialData = init.ok
    ? (() => {
        const r = restore({ elements: init.scene.elements, appState: init.scene.appState, files: init.scene.files } as never, null, null, { refreshDimensions: true });
        return { elements: reveal ? [] : r.elements, appState: { ...r.appState, openSidebar: null }, files: r.files, scrollToContent: !reveal };
      })()
    : null;

  return (
    <div
      ref={host}
      className="excalidraw-host"
      data-testid="excalidraw-host"
      onPointerDownCapture={() => (userMoved.current = true)}
      onWheelCapture={() => (userMoved.current = true)}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
          e.preventDefault();
          clearTimeout(timer.current);
          // Flush any pending edit first so Save writes what is on screen (not while a drawing-in is under way: the
          // file already holds the finished board).
          if (api && !revealing.current) {
            const out = serializeAsJSON(api.getSceneElements(), api.getAppState(), api.getFiles(), 'local');
            if (out !== lastText.current) {
              lastText.current = out;
              onChange(out);
            }
          }
          setTimeout(onSave, 0);
        }
      }}
    >
      <Excalidraw
        excalidrawAPI={(a) => setApi(a)}
        initialData={initialData as never}
        onChange={handleChange as never}
        theme={theme}
        UIOptions={{ canvasActions: { loadScene: standalone, saveToActiveFile: false, export: { saveFileToDisk: true } } }}
        detectScroll={false}
        handleKeyboardGlobally={false}
        autoFocus={!reveal} // an agent-opened board must not take the keyboard from the composer
      >
        <MainMenu>
          {standalone && <MainMenu.DefaultItems.LoadScene />}
          <MainMenu.DefaultItems.SaveAsImage />
          <MainMenu.DefaultItems.Export />
          {standalone && <MainMenu.DefaultItems.CommandPalette />}
          <MainMenu.DefaultItems.SearchMenu />
          <MainMenu.DefaultItems.Help />
          <MainMenu.DefaultItems.ClearCanvas />
          <MainMenu.Separator />
          <MainMenu.DefaultItems.ToggleTheme />
          <MainMenu.DefaultItems.ChangeCanvasBackground />
        </MainMenu>
      </Excalidraw>
    </div>
  );
}

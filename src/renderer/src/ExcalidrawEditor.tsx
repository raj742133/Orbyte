// Excalidraw drawing board for `.excalidraw` files. Loaded lazily (it is a large bundle), so it costs nothing until a diagram is opened.
// The scene text lives in the workspace store like any other file: edits become the draft, Save writes it to disk.
// Everything runs from the app itself: fonts are served from /excalidraw-assets, and no network host is contacted.
import './excalidraw-assets';
import '@excalidraw/excalidraw/index.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Excalidraw, MainMenu, getSceneVersion, restore, serializeAsJSON, useHandleLibrary } from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI, LibraryItems } from '@excalidraw/excalidraw/types';
import { parseScene } from './excalidraw-scene';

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
}

export default function ExcalidrawEditor({ text, onChange, onSave, standalone = false }: Props) {
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'));
  // The text this editor last produced or loaded, and the scene version it belongs to. Only a real change in the drawing is reported.
  const lastText = useRef(text);
  const lastVersion = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const drawTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const drawGen = useRef(0);
  const initial = useRef(parseScene(text));
  useHandleLibrary({ excalidrawAPI: api as ExcalidrawImperativeAPI, adapter: libraryAdapter });

  useEffect(() => {
    const obs = new MutationObserver(() => setTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);
  useEffect(() => () => {
    clearTimeout(timer.current);
    clearTimeout(drawTimer.current);
  }, []);

  // The file changed from outside (an agent wrote the diagram, or it was reloaded): show the new text without remounting.
  // The user's viewport (scroll and zoom) is kept; only a board that was empty is fitted to its new content. Elements the
  // agent added appear in a few quick batches so the drawing is seen being made. Each step records its scene version
  // first, so these updates are never reported back as user edits.
  useEffect(() => {
    if (!api || text === lastText.current) return;
    const p = parseScene(text);
    if (!p.ok) return;
    lastText.current = text;
    const r = restore({ elements: p.scene.elements, appState: p.scene.appState, files: p.scene.files } as never, null, null, { refreshDimensions: true });
    const before = api.getSceneElements();
    const had = new Set(before.map((e) => e.id));
    const wasEmpty = before.every((e) => e.isDeleted);
    api.addFiles(Object.values(r.files ?? {}) as never);
    const show = (els: typeof r.elements) => {
      lastVersion.current = getSceneVersion(els);
      api.updateScene({ elements: els, captureUpdate: 'NEVER' as never });
    };
    const fresh = r.elements.filter((e) => !had.has(e.id) && !e.isDeleted);
    const steps = fresh.length > 4 ? Math.min(6, Math.ceil(fresh.length / 2)) : 1;
    const gen = ++drawGen.current; // a newer outside update supersedes this one (a user edit does not)
    const kept = r.elements.filter((e) => had.has(e.id) || e.isDeleted);
    let i = 1;
    const tick = () => {
      if (gen !== drawGen.current) return;
      if (i >= steps) {
        show(r.elements);
        if (wasEmpty) api.scrollToContent(r.elements, { fitToViewport: true, animate: false });
        return;
      }
      show([...kept, ...fresh.slice(0, Math.ceil((fresh.length * i) / steps))]);
      i++;
      drawTimer.current = setTimeout(tick, 90);
    };
    tick();
  }, [text, api]);

  const handleChange = useCallback(
    (elements: readonly unknown[], appState: unknown, files: unknown) => {
      const version = getSceneVersion(elements as never);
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
        return { elements: r.elements, appState: { ...r.appState, openSidebar: null }, files: r.files, scrollToContent: true };
      })()
    : null;

  return (
    <div
      className="excalidraw-host"
      data-testid="excalidraw-host"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
          e.preventDefault();
          clearTimeout(timer.current);
          // Flush any pending edit first so Save writes what is on screen.
          if (api) {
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
        autoFocus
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

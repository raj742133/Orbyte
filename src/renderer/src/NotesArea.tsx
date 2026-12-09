// The Notes area: four tabs over the project's own files. Notes (NOTES.md), Today (a daily planner), To-dos (TODO.md)
// and Notion (optional sync of TODO.md). The chosen tab is remembered on this computer.
import { useEffect, useState } from 'react';
import { NOTES_TAB_EVENT, NOTES_TAB_KEY } from './app-shortcuts';
import { Icon, type IconName } from './icons';
import { NotepadPanel } from './NotepadPanel';
import { NotionPanel } from './NotionSync';
import { TodoPanel } from './TodoPanel';
import { TodayPanel } from './TodayPanel';
import type { WorkspaceStore } from './workspace-store';

type Tab = 'notes' | 'today' | 'todo' | 'notion';
const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: 'notes', label: 'Notes', icon: 'fileText' },
  { id: 'today', label: 'Today', icon: 'calendar' },
  { id: 'todo', label: 'To-dos', icon: 'listChecks' },
  { id: 'notion', label: 'Notion', icon: 'book' },
];
const TAB_KEY = NOTES_TAB_KEY;
const loadTab = (): Tab => {
  try {
    const v = localStorage.getItem(TAB_KEY);
    return TABS.some((t) => t.id === v) ? (v as Tab) : 'notes';
  } catch {
    return 'notes';
  }
};

export function NotesArea({ useWs }: { useWs: WorkspaceStore }) {
  const [tab, setTabState] = useState<Tab>(loadTab);
  const setTab = (t: Tab) => {
    setTabState(t);
    try {
      localStorage.setItem(TAB_KEY, t);
    } catch {
      /* a convenience */
    }
  };
  // The command bar's "Open Notion settings" (and anything else) can switch the tab.
  useEffect(() => {
    const h = (e: Event) => {
      const t = (e as CustomEvent<{ tab?: unknown }>).detail?.tab;
      if (TABS.some((x) => x.id === t)) setTabState(t as Tab);
    };
    window.addEventListener(NOTES_TAB_EVENT, h);
    return () => window.removeEventListener(NOTES_TAB_EVENT, h);
  }, []);
  const project = useWs((s) => s.info?.name ?? null);
  return (
    <div className="notes-area">
      <header className="notes-header">
        <div className="notes-tabs" role="tablist" aria-label="Notes, today, to-dos and Notion">
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" id={`notes-tab-${t.id}`} aria-selected={tab === t.id} aria-controls="notes-tabpanel" className="notes-tab" onClick={() => setTab(t.id)}>
              <Icon name={t.icon} />
              {t.label}
            </button>
          ))}
        </div>
        <span className="notes-where small muted">
          <Icon name="folder" />
          {project ?? 'No folder open'}
        </span>
      </header>
      <div id="notes-tabpanel" role="tabpanel" aria-labelledby={`notes-tab-${tab}`} className="notes-body">
        {tab === 'notes' ? (
          <NotepadPanel useWs={useWs} />
        ) : tab === 'todo' ? (
          <TodoPanel useWs={useWs} />
        ) : tab === 'notion' ? (
          <NotionPanel useWs={useWs} />
        ) : (
          <TodayPanel onOpen={(t) => setTab(t)} />
        )}
      </div>
    </div>
  );
}

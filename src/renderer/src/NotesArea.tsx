// The Notes area holds two project files side by side as tabs: free-form notes (NOTES.md) and the to-do list (TODO.md).
import { useState } from 'react';
import { NotepadPanel } from './NotepadPanel';
import { TodoPanel } from './TodoPanel';
import type { WorkspaceStore } from './workspace-store';

type Tab = 'notes' | 'todo';
const TABS: { id: Tab; label: string }[] = [
  { id: 'notes', label: 'Notes' },
  { id: 'todo', label: 'To-do' },
];

export function NotesArea({ useWs }: { useWs: WorkspaceStore }) {
  const [tab, setTab] = useState<Tab>('notes');
  return (
    <div className="notes-area">
      <div className="notes-tabs" role="tablist" aria-label="Notes and to-do">
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" id={`notes-tab-${t.id}`} aria-selected={tab === t.id} aria-controls="notes-tabpanel" className="notes-tab" onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <div id="notes-tabpanel" role="tabpanel" aria-labelledby={`notes-tab-${tab}`} className="notes-body">
        {tab === 'notes' ? <NotepadPanel useWs={useWs} /> : <TodoPanel useWs={useWs} />}
      </div>
    </div>
  );
}

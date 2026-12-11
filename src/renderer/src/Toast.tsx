import { Icon } from './icons';
import { useEffect } from 'react';
import { create } from 'zustand';

type Kind = 'info' | 'error';
interface Item {
  id: number;
  text: string;
  kind: Kind;
  leaving: boolean;
}

const MAX_VISIBLE = 3;
const LIFETIME_MS = 5000;
const EXIT_MS = 120;

interface State {
  items: Item[];
  push(text: string, kind: Kind): void;
  leave(id: number): void;
  remove(id: number): void;
}

let nextId = 1;
const useToasts = create<State>((set) => ({
  items: [],
  push: (text, kind) =>
    set((s) => {
      const items = [...s.items, { id: nextId++, text, kind, leaving: false }];
      return { items: items.slice(-MAX_VISIBLE) };
    }),
  leave: (id) => set((s) => ({ items: s.items.map((i) => (i.id === id ? { ...i, leaving: true } : i)) })),
  remove: (id) => set((s) => ({ items: s.items.filter((i) => i.id !== id) })),
}));

/** Shows a short message bottom right. Errors are announced assertively. */
export function toast(text: string, kind: Kind = 'info') {
  useToasts.getState().push(text, kind);
}

function ToastItem({ item }: { item: Item }) {
  const { leave, remove } = useToasts.getState();
  useEffect(() => {
    const t = setTimeout(() => leave(item.id), LIFETIME_MS);
    return () => clearTimeout(t);
  }, [item.id, leave]);
  useEffect(() => {
    if (!item.leaving) return;
    const t = setTimeout(() => remove(item.id), EXIT_MS);
    return () => clearTimeout(t);
  }, [item.leaving, item.id, remove]);
  return (
    <div className="toast" data-kind={item.kind} data-leaving={item.leaving ? 'true' : undefined} role={item.kind === 'error' ? 'alert' : 'status'}>
      <Icon name={item.kind === 'error' ? 'circleAlert' : 'info'} />
      <span>{item.text}</span>
      <button type="button" className="toast-x" aria-label="Dismiss" onClick={() => leave(item.id)}>
        <Icon name="x" />
      </button>
    </div>
  );
}

export function ToastHost() {
  const items = useToasts((s) => s.items);
  if (!items.length) return null;
  return (
    <div className="toast-stack">
      {items.map((i) => (
        <ToastItem key={i.id} item={i} />
      ))}
    </div>
  );
}

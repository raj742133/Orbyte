// "Ask in side chat": a drawer inside the Assistant panel for a side question about the open chat. The side chat is its
// own chat record (a fork marked side, nested under the parent, hidden from the main list), so the main thread is not
// touched. "Bring back to main chat" only puts a short quote into the main composer as a draft; nothing is sent.
import { useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
import type { OrbyteBridge } from '../../shared/ipc/api';
import type { AgentEvent, TaskRun } from '../../shared/schemas/agent';
import type { Provider } from '../../shared/schemas/providers';
import { Icon } from './icons';
import { AGENT_NAME, agentKindOf, ProviderLogo, type AgentKind } from './provider-logos';
import { turnsOf } from './assistant-turns';
import { bringBackText, sideInfo } from './chat-actions';

type Api = Pick<OrbyteBridge, 'tasks'>;
const OPEN: readonly TaskRun['status'][] = ['queued', 'running', 'awaiting-approval'];
const POLL_MS = 1500;

export function SideChat({
  api,
  sideId,
  providers,
  providerId: initialProvider,
  Text,
  initialPrompt = '',
  autoSend = false,
  onClose,
  onBringBack,
}: {
  /** Text moved over from the main composer (Ctrl+Shift+Enter). */
  initialPrompt?: string;
  /** Send the initial prompt at once (Second opinion). */
  autoSend?: boolean;
  api: Api;
  sideId: string;
  /** Runnable providers (Claude Code / Antigravity), as in the main composer. */
  providers: Provider[];
  providerId: string;
  Text: ComponentType<{ text: string }>;
  onClose: () => void;
  /** Puts the draft into the main composer (never sends). */
  onBringBack: (draft: string) => void;
}) {
  const [events, setEvents] = useState<AgentEvent[] | null>(null);
  const [status, setStatus] = useState<TaskRun['status'] | null>(null);
  const [providerId, setProviderId] = useState(initialProvider);
  const [prompt, setPrompt] = useState(initialPrompt);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    const [ev, list] = await Promise.all([api.tasks.events({ taskId: sideId }), api.tasks.list()]);
    if (ev.ok) setEvents(ev.data);
    if (list.ok) setStatus(list.data.find((t) => t.id === sideId)?.status ?? null);
  }, [api, sideId]);
  useEffect(() => {
    void load();
    requestAnimationFrame(() => input.current?.focus());
  }, [load]);
  const running = !!status && OPEN.includes(status);
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(id);
  }, [running, load]);
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [events]);

  const selected = providers.find((p) => p.id === providerId) ?? providers[0] ?? null;
  const kind = agentKindOf(selected);
  const kinds = (['claude-code', 'agent-cli'] as const).filter((k) => providers.some((p) => agentKindOf(p) === k));
  const info = sideInfo(events ?? []);
  const own = turnsOf(events ?? []).slice(info?.firstOwnTurn ?? 0);
  const lastAnswer = [...own].reverse().find((t) => t.replies.length > 0);

  const send = async () => {
    const text = prompt.trim();
    if (!text || !selected || sending || running) return;
    setSending(true);
    const r = await api.tasks.run({ providerId: selected.id, prompt: text.slice(0, 8000), taskId: sideId });
    setSending(false);
    setError(r.ok ? null : r.message);
    if (r.ok) setPrompt('');
    await load();
  };
  const autoSent = useRef(false);
  useEffect(() => {
    if (!autoSend || autoSent.current || events === null || !selected || !initialPrompt.trim()) return;
    autoSent.current = true;
    void send();
    // send once, when the side chat has loaded
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSend, events, selected]);

  return (
    <aside className="side-chat" role="complementary" aria-label="Side chat" data-testid="side-chat">
      <header className="side-chat-head">
        <Icon name="fork" />
        <strong>Side chat</strong>
        <span className="muted small">Not added to the main thread</span>
        <span className="side-chat-spacer" />
        <button
          type="button"
          className="btn small"
          disabled={!lastAnswer}
          title="Put a short quote of the last side answer into the main composer as a draft (not sent)"
          onClick={() => lastAnswer && onBringBack(bringBackText(lastAnswer.replies.join('\n\n'), lastAnswer.asked))}
        >
          Bring back to main chat
        </button>
        <button type="button" className="icon-btn ghost" aria-label="Close side chat" title="Close side chat (Esc). It stays in history." onClick={onClose}>
          <Icon name="x" />
        </button>
      </header>
      <div className="side-chat-body" ref={listRef}>
        {info?.quote ? (
          <blockquote className="side-chat-quote" aria-label="Asking about">
            {info.quote}
          </blockquote>
        ) : (
          <p className="muted small">Ask anything about this chat. The answer stays here.</p>
        )}
        {events === null && <p className="muted small">Loading…</p>}
        {own.map((t, i) => (
          <div key={t.events[0]?.id ?? i} className="side-chat-turn">
            <p className="side-chat-q">{t.asked}</p>
            {t.replies.map((m, j) => (
              <div key={j} className="side-chat-a" data-agent={t.agent.kind ?? undefined}>
                <Text text={m} />
              </div>
            ))}
            {i === own.length - 1 && running && t.replies.length === 0 && <p className="muted small">Thinking…</p>}
          </div>
        ))}
        {error && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
      </div>
      <form
        className="side-chat-composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <textarea
          ref={input}
          rows={2}
          value={prompt}
          maxLength={8000}
          aria-label="Side question"
          placeholder="Ask a side question…"
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose();
            else if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="side-chat-row">
          <div className="agent-switch" role="radiogroup" aria-label="Agent for the side question">
            {kinds.map((k: AgentKind) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={kind === k}
                className="agent-seg"
                title={`${AGENT_NAME[k]} answers the side question`}
                onClick={() => setProviderId(providers.find((p) => agentKindOf(p) === k)?.id ?? providerId)}
              >
                <ProviderLogo kind={k} size="sm" />
                <span className="agent-seg-name">{AGENT_NAME[k]}</span>
              </button>
            ))}
          </div>
          <button type="submit" className="btn primary small" disabled={!prompt.trim() || !selected || sending || running}>
            {running ? 'Working…' : 'Ask'}
          </button>
        </div>
      </form>
    </aside>
  );
}

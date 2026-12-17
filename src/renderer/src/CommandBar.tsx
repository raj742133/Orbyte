// Command bar (Alt+Space): type what you want in plain words, see exactly what will happen, press Enter to do it.
// Parsing is local (intent.ts); questions about Orbyte itself are answered locally too (app-answers.ts) and the answer
// points at the element on screen (Pointer.tsx). Nothing runs on typing.
//
// Voice commands: hold the voice shortcut (default Ctrl+Alt+Space, Settings > Voice commands; View > Voice commands turns
// it off) and talk; let go to transcribe on this computer and run the words through the same pipeline as typing. Answers
// are shown, never spoken. A plan that changes something (types into a prompt, writes TODO.md, runs a command) waits for
// Yes / No: Enter or a spoken "yes" runs it, Esc or "no" drops it. Without the speech model the bar refuses to listen and
// offers the one-time download (asked first); with the microphone refused it says where to turn it on. Typing always works.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DESIGNS, DESIGN_LABELS, designFromName, setDesign, type Design } from './design';
import { GO_PANE_EVENT, NOTES_TAB_EVENT, NOTES_TAB_KEY } from './app-shortcuts';
import { describeIntent, describeNotion, needsConfirm, PANEL_AREA, parseIntent, type Intent } from './intent';
import { getModePrefs, setModePrefs } from './layout-mode';
import { insertIntoPrompt, openChat, SPEAK_LAST_EVENT, useProjects } from './projects-context';
import { answerAppQuestion, type Answer, type AppSnapshot } from './app-answers';
import { pointAt } from './point-registry';
import { lineItems, loadSeen } from './status-line';
import { VOICE_BUTTON_EVENT } from './voice-hold';
import { createAltGrGuard, createConfirmGate, holdStep, isVoiceDown, isVoiceUp, parseVoiceKey, spokenAnswer, DEFAULT_VOICE_KEY, type HoldEvent, type HoldState } from './voice-hold';
import { ensureSpeechModel, isMicDenied, MIC_DENIED, openMic, type DownloadView, type Mic } from './dictation';
import { requestRunCommand } from './sign-in';
import { scopedApi } from './project-api';
import { addTodoUnder } from '../../shared/todo-md';
import { TODO_PATH } from './todos';
import { toast } from './Toast';
import type { AppStore } from './store';

const EXAMPLES = ['open <project>', 'new chat in <project>', 'which session needs me', 'where is the board', 'what’s running', 'how do I fork a chat', 'add to-do <task>', 'add <task> to Notion', 'go to missions', 'help'];

type Stage =
  | { kind: 'type' }
  | { kind: 'listening'; heard: string; forAnswer: boolean }
  | { kind: 'transcribing'; heard: string; forAnswer: boolean }
  | { kind: 'answer'; answer: Answer; heard?: string }
  | { kind: 'confirm'; plan: string; voice: boolean; heard?: string; note?: string }
  | { kind: 'notice'; text: string; action?: 'download' | 'notion'; tone?: 'error' };

/** Notes > Notion, where the integration secret is entered and the database linked (never in the command bar). */
function openNotionSettings(projectId: string | undefined): void {
  try {
    localStorage.setItem(NOTES_TAB_KEY, 'notion');
  } catch {
    /* the event below still switches an open Notes area */
  }
  window.dispatchEvent(new CustomEvent(GO_PANE_EVENT, { detail: { projectId, area: 'notes' } }));
  window.dispatchEvent(new CustomEvent(NOTES_TAB_EVENT, { detail: { tab: 'notion' } }));
}

interface Session {
  mic: Mic | null;
  finals: string;
  partial: string;
  released: boolean;
  stopped: boolean;
  forAnswer: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export function CommandBar({ useStore }: { useStore?: AppStore }) {
  const projects = useProjects();
  const settings = useStore?.((s) => s.settings);
  const voiceOn = settings?.voiceCommands ?? false;
  const voiceKey = settings?.voiceKey ?? DEFAULT_VOICE_KEY;
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [stage, setStage] = useState<Stage>({ kind: 'type' });
  const [download, setDownload] = useState<DownloadView | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const confirmView = useRef<Extract<Stage, { kind: 'confirm' }> | null>(null);

  const list = useMemo(() => (projects?.list ?? []).filter((p) => p.name !== null).map((p) => ({ id: p.id, label: projects!.labelOf(p.id) })), [projects]);
  const current = list.find((p) => p.id === projects?.current) ?? null;
  const designs = useMemo(() => [...DESIGNS, ...DESIGNS.map((d) => DESIGN_LABELS[d].toLowerCase())], []);
  const parse = useCallback((text: string) => parseIntent(text, list, current, designs), [list, current, designs]);
  const snapshot = useCallback((): AppSnapshot => {
    const ps = projects?.list ?? [];
    const label = (id: string) => projects?.labelOf(id) ?? 'Project';
    const all = ps.filter((p) => p.name !== null).map((p) => ({ id: p.id, label: label(p.id), agents: p.agents, terminals: p.terminals }));
    return {
      layout: getModePrefs().layout === 'chat' ? 'chat' : 'ide',
      current: all.find((p) => p.id === projects?.current) ?? null,
      projects: all,
      line: projects ? lineItems(projects.chats, label, loadSeen()) : [],
      voiceOn,
      voiceKey,
    };
  }, [projects, voiceOn, voiceKey]);
  const intent = useMemo(() => parse(q), [parse, q]);
  const preview = useMemo(() => (intent || !q.trim() ? null : answerAppQuestion(q, snapshot())), [intent, q, snapshot]);

  // ---- running a plan -------------------------------------------------------------------------------------------
  const run = useCallback(
    (i: Intent) => {
      setOpen(false);
      if (i.kind === 'project') projects?.select(i.projectId);
      else if (i.kind === 'new-chat' || i.kind === 'type') {
        projects?.select(i.projectId);
        openChat(i.projectId, null);
        if (i.kind === 'type') setTimeout(() => insertIntoPrompt(i.projectId, i.text), 50);
      } else if (i.kind === 'layout') setModePrefs({ ...getModePrefs(), layout: i.layout });
      else if (i.kind === 'design') setDesign(designFromName(i.design) as Design);
      else if (i.kind === 'panel') {
        // The shell on screen decides: in the Agent layout the pane opens beside the Assistant (Source control as the Git
        // tab of Changes & Git, the Terminal in the Code pane); the layout never changes.
        const area = PANEL_AREA[i.panel as keyof typeof PANEL_AREA];
        if (area) window.dispatchEvent(new CustomEvent(GO_PANE_EVENT, { detail: { projectId: projects?.current, area } }));
      } else if (i.kind === 'todo') {
        const ws = scopedApi(window.orbyte, i.projectId).workspace;
        void (async () => {
          const r = await ws.read({ path: TODO_PATH });
          if (!r.ok && r.code !== 'NOT_FOUND') return toast(r.message || 'TODO.md could not be read.', 'error');
          const w = await ws.write({ path: TODO_PATH, content: addTodoUnder(r.ok ? r.data.content : '', i.text), expectedHash: r.ok ? r.data.hash : null });
          toast(w.ok ? `Added to the to-dos in ${i.label}.` : w.message || 'The to-do could not be added.', w.ok ? 'info' : 'error');
        })();
      } else if (i.kind === 'task') {
        projects?.select(i.projectId);
        setTimeout(() => insertIntoPrompt(i.projectId, i.text, true), 80);
      } else if (i.kind === 'summary') {
        projects?.select(i.projectId);
        window.dispatchEvent(new CustomEvent(SPEAK_LAST_EVENT, { detail: { projectId: i.projectId } }));
      } else if (i.kind === 'decide') {
        const ap = scopedApi(window.orbyte, i.projectId).approvals;
        void (async () => {
          const p = await ap.pending();
          if (!p.ok) return toast(p.message || 'The waiting changes could not be read.', 'error');
          const first = p.data[0];
          if (!first) return toast(`No change is waiting for approval in ${i.label}.`, 'info');
          const r = await ap.decide({ taskId: first.taskId, patchId: first.patch.id, decision: i.decision });
          const left = p.data.length - 1;
          toast(r.ok ? `${i.decision === 'approve' ? 'Approved' : 'Rejected'} the change to ${first.patch.path}.${left ? ` ${left} more waiting.` : ''}` : r.message || 'That did not work.', r.ok ? 'info' : 'error');
        })();
      } else if (i.kind === 'run') {
        projects?.select(i.projectId);
        setTimeout(() => requestRunCommand(i.command), 50);
      } else if (i.kind === 'notion') {
        // The write happens in main (notion:add); the token never reaches this window.
        const n = scopedApi(window.orbyte, i.projectId).notion;
        void (async () => {
          const r = await n.add({ title: i.text, date: i.date }).catch((e: unknown) => ({ ok: false as const, message: e instanceof Error ? e.message : '' }));
          if (r.ok) toast(`Added “${r.data.title}” to Notion${r.data.databaseTitle ? ` (${r.data.databaseTitle})` : ''}${r.data.dateColumn ? `, ${r.data.dateColumn}: ${i.date}` : ''}.`, 'info');
          else toast(`Nothing was added to Notion: ${r.message || 'the request failed.'}`, 'error');
        })();
      }
    },
    [projects],
  );
  const runRef = useRef(run);
  runRef.current = run;
  const gate = useRef(createConfirmGate<Intent>((i) => runRef.current(i))).current;
  /** Bumped on close and on typing, so a Notion status check that comes back late is dropped. */
  const notionCheck = useRef(0);

  /** A Notion write is only proposed once main says Notion is connected and this project has a linked database. */
  const proposeNotion = useCallback(
    async (i: Extract<Intent, { kind: 'notion' }>, voice: boolean, heard?: string) => {
      const seq = ++notionCheck.current;
      setStage({ kind: 'notice', text: 'Checking the Notion connection…' });
      const n = window.orbyte?.notion ? scopedApi(window.orbyte, i.projectId).notion : null;
      const r = n ? await n.status({}).catch(() => null) : null;
      if (seq !== notionCheck.current) return;
      const settings = 'Open Notes > Notion to connect it; the integration secret is entered there, never in this bar.';
      if (!r || !r.ok) return setStage({ kind: 'notice', tone: 'error', text: `Could not check Notion${r && !r.ok && r.message ? `: ${r.message}` : '.'} Nothing was done.` });
      if (!r.data.connected) return setStage({ kind: 'notice', tone: 'error', action: 'notion', text: `Notion is not connected, so nothing was done. ${settings}` });
      if (!r.data.linked) {
        return setStage({ kind: 'notice', tone: 'error', action: 'notion', text: `${i.label} is not linked to a Notion database yet, so nothing was done. Link one in Notes > Notion.` });
      }
      gate.propose(i);
      const view = { kind: 'confirm' as const, plan: describeNotion(i, r.data.linked.databaseTitle), voice, ...(heard ? { heard } : {}) };
      confirmView.current = view;
      setStage(view);
    },
    [gate],
  );

  /** One pipeline for typed and spoken text: a plan (confirmed first when it changes something), an app answer, or "not understood". */
  const submit = useCallback(
    (text: string, voice: boolean, heard?: string) => {
      const i = parse(text);
      if (i) {
        if (!needsConfirm(i)) return run(i);
        if (i.kind === 'notion') return void proposeNotion(i, voice, heard);
        gate.propose(i);
        const view = { kind: 'confirm' as const, plan: describeIntent(i), voice, ...(heard ? { heard } : {}) };
        confirmView.current = view;
        setStage(view);
        return;
      }
      const a = answerAppQuestion(text, snapshot());
      if (a) {
        setStage({ kind: 'answer', answer: a, ...(heard ? { heard } : {}) });
        if (a.point) pointAt(a.point);
        return;
      }
      setStage({ kind: 'notice', text: heard ? `Heard “${heard}”, but that is not a command or a question I know. Try one of the examples, or type it.` : 'Not understood. Try one of the examples below.' });
    },
    [parse, run, snapshot, gate, proposeNotion],
  );
  const answerConfirm = useCallback(
    (yes: boolean) => {
      confirmView.current = null;
      if (gate.answer(yes)) return; // ran (and closed the bar)
      setStage({ kind: 'notice', text: 'Cancelled. Nothing was done.' });
    },
    [gate],
  );

  // ---- voice ----------------------------------------------------------------------------------------------------
  const voice = typeof window === 'undefined' ? undefined : window.orbyte?.voice;
  const events = typeof window === 'undefined' ? undefined : window.orbyte?.events;
  const hold = useRef<HoldState>({ kind: 'idle' });
  const session = useRef<Session | null>(null);
  const owns = useRef(false);
  const downloading = useRef(false);

  const endSession = useCallback(() => {
    const s = session.current;
    session.current = null;
    owns.current = false;
    if (s?.timer) clearTimeout(s.timer);
    s?.mic?.close();
    return s;
  }, []);
  const backFromAnswer = useCallback((note?: string) => {
    const v = confirmView.current;
    if (v && gate.pending) setStage({ ...v, ...(note ? { note } : {}) });
    else setStage({ kind: 'type' });
  }, [gate]);
  const refuse = useCallback(
    (text: string, action?: 'download') => {
      endSession();
      hold.current = { kind: 'idle' };
      gate.cancel();
      confirmView.current = null;
      setStage({ kind: 'notice', text, tone: 'error', ...(action ? { action } : {}) });
    },
    [endSession, gate],
  );

  const finish = useCallback(
    (text: string) => {
      const s = endSession();
      hold.current = { kind: 'idle' };
      const said = text.replace(/\s+/g, ' ').trim();
      if (s?.forAnswer) {
        const yn = spokenAnswer(said);
        if (yn) return answerConfirm(yn === 'yes');
        return backFromAnswer(said ? `Heard “${said}”. Say yes or no, or press Enter / Esc.` : 'I did not catch that. Say yes or no, or press Enter / Esc.');
      }
      if (!said) return setStage({ kind: 'notice', text: 'I did not catch that. Hold the shortcut while you talk, or type instead.' });
      setQ(said);
      submit(said, true, said);
    },
    [endSession, answerConfirm, backFromAnswer, submit],
  );

  const stopListening = useCallback(() => {
    const s = session.current;
    if (!s) return;
    s.released = true;
    if (!s.mic) return; // still opening: startListening stops once the mic is up
    s.stopped = true;
    s.mic.close();
    s.mic = null;
    setStage({ kind: 'transcribing', heard: `${s.finals} ${s.partial}`.trim(), forAnswer: s.forAnswer });
    s.timer = setTimeout(() => finish(`${s.finals} ${s.partial}`), 20_000);
    void voice?.stop({});
  }, [voice, finish]);

  const startListening = useCallback(
    async (forAnswer: boolean) => {
      setOpen(true);
      setStage({ kind: 'listening', heard: '', forAnswer });
      const s: Session = { mic: null, finals: '', partial: '', released: false, stopped: false, forAnswer, timer: null };
      session.current = s;
      if (!voice) return refuse('Voice is not available in this window. Typing still works.');
      try {
        const st = await voice.status({});
        if (!st.ok) throw new Error(st.message);
        if (st.data.state === 'missing') return refuse(`Voice commands need the on-device speech model (about ${Math.round(st.data.downloadBytes / 1e6)} MB, downloaded once, only after you say yes). Nothing you say leaves this computer. Typing works without it.`, 'download');
        if (st.data.state === 'downloading') return refuse('The speech model is still downloading. Try again when it is done; typing works meanwhile.');
        if (st.data.state === 'listening') return refuse('Dictation is on in the message box or a note. Stop it first, then hold the shortcut again.');
        const mic = await openMic(voice, async () => {
          owns.current = true;
          const r = await voice.start({});
          if (!r.ok) {
            owns.current = false;
            throw new Error(r.message);
          }
        });
        if (session.current !== s) {
          // Cancelled while the microphone was opening.
          mic.close();
          void voice.stop({});
          return;
        }
        s.mic = mic;
        if (s.released) stopListening();
      } catch (e) {
        if (session.current !== s) return;
        refuse(isMicDenied(e) ? `${MIC_DENIED} Typing still works.` : e instanceof Error ? e.message.slice(0, 200) : 'Listening failed. Typing still works.');
      }
    },
    [voice, refuse, stopListening],
  );

  const cancelListening = useCallback(() => {
    const s = endSession();
    hold.current = { kind: 'idle' };
    void voice?.stop({});
    if (s?.forAnswer) return backFromAnswer();
    setStage({ kind: 'notice', text: 'Stopped listening. Nothing was done.' });
  }, [endSession, voice, backFromAnswer]);

  // Transcripts for a session this bar started (the composer and notes ignore them, and this ignores theirs).
  useEffect(
    () =>
      events?.on('voice:text', (e) => {
        const s = session.current;
        if (!owns.current || !s) return;
        if (e.kind === 'partial') s.partial = e.text;
        else if (e.kind === 'final') {
          s.finals = `${s.finals} ${e.text}`.trim();
          s.partial = '';
        } else if (e.kind === 'notice') return;
        if (e.kind === 'done' || e.kind === 'refined') {
          if (s.stopped) finish(e.kind === 'refined' && e.text ? e.text : `${s.finals} ${s.partial}`);
          return;
        }
        const heard = `${s.finals} ${s.partial}`.trim();
        setStage((st) => (st.kind === 'listening' || st.kind === 'transcribing' ? { ...st, heard } : st));
      }),
    [events, finish],
  );
  useEffect(
    () =>
      events?.on('voice:progress', (p) => {
        if (!downloading.current) return;
        if (p.state === 'downloading') setDownload({ received: p.received, total: p.total, file: p.file, cancelling: false });
      }),
    [events],
  );

  const getModel = useCallback(async () => {
    if (!voice || downloading.current) return;
    downloading.current = true;
    try {
      const r = await ensureSpeechModel(voice, { onDownload: setDownload, cancelled: () => false });
      setStage({ kind: 'notice', text: r === 'ready' ? `The speech model is ready. Hold ${voiceKey} and talk.` : 'Nothing was downloaded. Typing still works.' });
    } catch (e) {
      setStage({ kind: 'notice', tone: 'error', text: `The download failed: ${e instanceof Error ? e.message.slice(0, 160) : 'unknown error'}` });
    } finally {
      downloading.current = false;
      setDownload(null);
    }
  }, [voice, voiceKey]);

  // ---- keyboard -------------------------------------------------------------------------------------------------
  const spec = useMemo(() => parseVoiceKey(voiceKey), [voiceKey]);
  const live = useRef({ voiceOn, spec, startListening, stopListening, cancelListening, answerConfirm, gate });
  live.current = { voiceOn, spec, startListening, stopListening, cancelListening, answerConfirm, gate };
  useEffect(() => {
    const step = (ev: HoldEvent) => {
      const r = holdStep(hold.current, ev);
      hold.current = r.state;
      const L = live.current;
      if (r.effect === 'start') void L.startListening(L.gate.pending !== null);
      else if (r.effect === 'stop') L.stopListening();
      else if (r.effect === 'cancel') L.cancelListening();
      else if (r.effect === 'too-short') {
        const s = endSession();
        void window.orbyte?.voice?.stop({});
        if (s?.forAnswer) backFromAnswer(`Hold ${voiceKey} while you say yes or no.`);
        else setStage({ kind: 'notice', text: `Hold ${voiceKey} while you talk, then let go.` });
      }
    };
    const altGr = createAltGrGuard(); // AltGr arrives as Ctrl+Alt; it must not start hold-to-talk (see voice-hold.ts)
    const onDown = (e: KeyboardEvent) => {
      const L = live.current;
      altGr.note(e, true);
      // The Settings shortcut recorder gets every chord while it is recording.
      if (e.target instanceof Element && e.target.closest('.voice-key[aria-pressed="true"]')) return;
      if (L.voiceOn && L.spec && isVoiceDown(e, L.spec, altGr.isAltGr(e))) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) step({ type: 'down', at: performance.now() });
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'Space') {
        e.preventDefault();
        setOpen((v) => !v);
      } else if (e.key === 'Escape') {
        if (hold.current.kind !== 'idle') {
          e.preventDefault();
          step({ type: 'esc' });
        } else if (L.gate.pending !== null) {
          e.preventDefault();
          L.answerConfirm(false);
        } else setOpen(false);
      }
    };
    const onUp = (e: KeyboardEvent) => {
      const L = live.current;
      altGr.note(e, false);
      if (hold.current.kind === 'listening' && L.spec && isVoiceUp(e, L.spec)) {
        e.preventDefault();
        step({ type: 'up', at: performance.now() });
      }
    };
    // Focus leaving the window while the key is held: treat it as letting go (the keyup would never arrive).
    const onBlur = () => {
      altGr.reset();
      if (hold.current.kind === 'listening') step({ type: 'up', at: performance.now() });
    };
    // The title-bar microphone button presses and releases the same hold as the shortcut does.
    const onButton = (e: Event) => {
      const d = (e as CustomEvent<'down' | 'up'>).detail;
      if (d === 'down' && live.current.voiceOn) step({ type: 'down', at: performance.now() });
      else if (d === 'up' && hold.current.kind === 'listening') step({ type: 'up', at: performance.now() });
    };
    window.addEventListener(VOICE_BUTTON_EVENT, onButton);
    window.addEventListener('keydown', onDown, true);
    window.addEventListener('keyup', onUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener(VOICE_BUTTON_EVENT, onButton);
      window.removeEventListener('keydown', onDown, true);
      window.removeEventListener('keyup', onUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [endSession, backFromAnswer, voiceKey]);

  // Opening fresh: empty box, typing stage. Closing drops any plan that was waiting (nothing runs) and any listening.
  useEffect(() => {
    if (open) {
      if (hold.current.kind === 'idle' && stage.kind !== 'notice') {
        setQ('');
        setStage({ kind: 'type' });
      }
      requestAnimationFrame(() => input.current?.focus());
    } else {
      gate.cancel();
      notionCheck.current++;
      confirmView.current = null;
      if (session.current) {
        endSession();
        hold.current = { kind: 'idle' };
        void voice?.stop({});
      }
    }
    // Only on open/close.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;
  const listening = stage.kind === 'listening' || stage.kind === 'transcribing';
  const close = () => setOpen(false);
  return (
    <div className="cmdbar-scrim" onMouseDown={close}>
      <div className="cmdbar" role="dialog" aria-label="Command bar" data-stage={stage.kind} onMouseDown={(e) => e.stopPropagation()}>
        {listening ? (
          <div className="cmdbar-listen" role="status" aria-live="polite" data-testid="cmdbar-listening">
            <span className="cmdbar-mic" data-state={stage.kind} aria-hidden="true">
              <i />
            </span>
            <span className="cmdbar-heard" data-empty={stage.heard ? undefined : ''}>
              {stage.heard || (stage.kind === 'listening' ? (stage.forAnswer ? 'Listening for yes or no…' : 'Listening…') : 'Transcribing…')}
            </span>
            <span className="cmdbar-listen-hint">{stage.kind === 'listening' ? 'Let go to run · Esc cancels' : 'Esc cancels'}</span>
          </div>
        ) : (
          <input
            ref={input}
            className="cmdbar-input"
            aria-label="What do you want to do?"
            placeholder={voiceOn ? `Type, or hold ${voiceKey} and talk` : 'What do you want to do?'}
            value={q}
            maxLength={400}
            readOnly={stage.kind === 'confirm'}
            onChange={(e) => {
              notionCheck.current++;
              setQ(e.target.value);
              if (stage.kind !== 'type') setStage({ kind: 'type' });
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              if (stage.kind === 'confirm') answerConfirm(true);
              else if (q.trim()) submit(q, false);
            }}
          />
        )}
        {stage.kind === 'confirm' ? (
          <div className="cmdbar-confirm" role="alertdialog" aria-label="Confirm this plan" aria-live="assertive">
            {stage.heard ? <p className="cmdbar-heard-line">Heard “{stage.heard}”</p> : null}
            <p className="cmdbar-confirm-plan">
              <span className="cmdbar-confirm-q">Do this?</span> {stage.plan}
            </p>
            {stage.note ? <p className="cmdbar-note">{stage.note}</p> : null}
            <div className="cmdbar-confirm-actions">
              <button type="button" className="btn small primary" onClick={() => answerConfirm(true)}>
                Yes <kbd>Enter</kbd>
              </button>
              <button type="button" className="btn small" onClick={() => answerConfirm(false)}>
                No <kbd>Esc</kbd>
              </button>
              {stage.voice && voiceOn ? <span className="cmdbar-note">or hold {voiceKey} and say yes or no</span> : null}
            </div>
          </div>
        ) : stage.kind === 'answer' ? (
          <div className="cmdbar-answer" role="status" aria-live="polite" data-testid="cmdbar-answer">
            {stage.heard ? <p className="cmdbar-heard-line">Heard “{stage.heard}”</p> : null}
            <p className="cmdbar-answer-text">{stage.answer.text}</p>
            <div className="cmdbar-answer-actions">
              {stage.answer.point ? (
                <button type="button" className="btn small ghost" onClick={() => stage.answer.point && pointAt(stage.answer.point)}>
                  Show me again
                </button>
              ) : null}
              {stage.answer.section ? (
                <button type="button" className="btn small ghost" onClick={() => (close(), window.dispatchEvent(new CustomEvent(GO_PANE_EVENT, { detail: { projectId: projects?.current, area: 'help' } })))}>
                  Open Help
                </button>
              ) : null}
            </div>
          </div>
        ) : stage.kind === 'notice' ? (
          <div className="cmdbar-plan" role="status" aria-live="polite" data-tone={stage.tone}>
            <span className="cmdbar-notice">{download ? `Downloading the speech model… ${Math.round((download.received / Math.max(1, download.total)) * 100)}%` : stage.text}</span>
            {stage.action === 'download' && !download ? (
              <button type="button" className="btn small" onClick={() => void getModel()}>
                Get the speech model…
              </button>
            ) : stage.action === 'notion' ? (
              <button type="button" className="btn small" onClick={() => (close(), openNotionSettings(projects?.current))}>
                Open Notion settings
              </button>
            ) : null}
          </div>
        ) : !listening ? (
          <div className="cmdbar-plan" role="status" aria-live="polite">
            {intent ? (
              <>
                <span className="cmdbar-verb">{intent.kind === 'design' ? `Use the ${DESIGN_LABELS[designFromName(intent.design) ?? 'bento']} design` : describeIntent(intent)}</span>
                {needsConfirm(intent) ? <span className="cmdbar-note">asks first</span> : null}
                <kbd>Enter</kbd>
              </>
            ) : preview ? (
              <>
                <span className="cmdbar-verb">Answer this question</span>
                <kbd>Enter</kbd>
              </>
            ) : q.trim() ? (
              <span className="muted">Not understood. Try one of the examples below.</span>
            ) : (
              <span className="muted">Nothing happens until you press Enter.{voiceOn ? ` Hold ${voiceKey} to talk.` : ''}</span>
            )}
          </div>
        ) : null}
        {stage.kind === 'type' || stage.kind === 'notice' ? (
          <ul className="cmdbar-examples">
            {EXAMPLES.map((x) => (
              <li key={x}>
                <button
                  type="button"
                  onClick={() => {
                    setQ(x.replace(/<project>/, current?.label ?? 'project').replace(/<task>/, 'write the release notes'));
                    setStage({ kind: 'type' });
                    input.current?.focus();
                  }}
                >
                  {x}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

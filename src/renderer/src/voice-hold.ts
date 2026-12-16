// Hold-to-talk for the command bar: pure pieces (shortcut parsing and matching, the hold state machine, spoken yes/no, the
// confirmation gate), unit-tested without a microphone. CommandBar.tsx wires them to the keyboard and to on-device speech.
//
// Hold the shortcut (default Ctrl+Alt+Space) and talk; let go to transcribe and run. A tap shorter than MIN_HOLD_MS is
// treated as an accident and cancelled with a hint. Esc cancels at any point; pressing the shortcut again while the last
// words are being transcribed cancels too. While a plan waits for Yes / No, holding the shortcut listens for the answer.

export const DEFAULT_VOICE_KEY = 'Ctrl+Alt+Space';
export const MIN_HOLD_MS = 250;
/** The title-bar microphone button sends this window event with detail 'down' or 'up', the same hold as the keys. */
export const VOICE_BUTTON_EVENT = 'orbyte:voice-button';

export interface KeySpec {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  /** "Space", "A".."Z", "0".."9" or "F1".."F12". */
  key: string;
}

/** "Ctrl+Alt+Space" -> KeySpec. Null for anything the settings schema would refuse. */
export function parseVoiceKey(s: string): KeySpec | null {
  const parts = s.split('+');
  const key = parts.pop() ?? '';
  if (!/^(?:Space|[A-Z0-9]|F(?:[1-9]|1[0-2]))$/.test(key) || parts.length < 1 || parts.length > 3) return null;
  const spec: KeySpec = { ctrl: false, alt: false, shift: false, meta: false, key };
  for (const p of parts) {
    const k = ({ Ctrl: 'ctrl', Alt: 'alt', Shift: 'shift', Meta: 'meta' } as const)[p as 'Ctrl'];
    if (!k || spec[k]) return null;
    spec[k] = true;
  }
  return spec;
}

/** KeyboardEvent.code -> the key name used in specs ("Space", "KeyA" -> "A", "Digit1" -> "1", "F5"). */
export function keyName(code: string): string | null {
  if (code === 'Space') return 'Space';
  let m = /^Key([A-Z])$/.exec(code);
  if (m) return m[1]!;
  m = /^Digit([0-9])$/.exec(code);
  if (m) return m[1]!;
  return /^F(?:[1-9]|1[0-2])$/.test(code) ? code : null;
}

export interface KeyEventLike {
  code: string;
  key?: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  repeat?: boolean;
  /** Present on real KeyboardEvents; 'AltGraph' is true while AltGr is held. */
  getModifierState?(key: string): boolean;
}

/**
 * AltGr (the right Alt on many non-US layouts) reaches the page as Ctrl+Alt: on Windows the OS sends a synthetic left
 * Ctrl plus right Alt, so AltGr+Space would look exactly like the default Ctrl+Alt+Space and start listening while
 * someone is typing. Two independent signals, either one is enough:
 *  1. the event itself says AltGraph is held (getModifierState('AltGraph'), set by Chromium for AltGr layouts);
 *  2. the Alt that is down was pressed as AltGr (its own keydown had key 'AltGraph'), tracked by createAltGrGuard, which
 *     covers events whose modifier state is not reported.
 * A layout without AltGr (US) reports right Alt as plain 'Alt', so real Ctrl+Alt+Space works with either Alt key there.
 */
export const altGraphHeld = (e: KeyEventLike): boolean => e.getModifierState?.('AltGraph') === true;

export function createAltGrGuard() {
  let altGr = false;
  return {
    /** Feed every keydown/keyup (and call reset() on window blur). */
    note(e: KeyEventLike, down: boolean): void {
      if (e.key === 'AltGraph') altGr = down;
      else if (!down && (e.code === 'AltRight' || e.key === 'Alt')) altGr = false;
    },
    reset(): void {
      altGr = false;
    },
    /** True when this Ctrl+Alt chord really comes from AltGr. */
    isAltGr(e: KeyEventLike): boolean {
      return altGraphHeld(e) || (altGr && e.altKey);
    },
  };
}

/** The exact chord: every modifier in the spec held, no other modifier, and the key itself. AltGr never counts as Ctrl+Alt. */
export const isVoiceDown = (e: KeyEventLike, k: KeySpec, altGr = altGraphHeld(e)): boolean =>
  !altGr && keyName(e.code) === k.key && e.ctrlKey === k.ctrl && e.altKey === k.alt && e.shiftKey === k.shift && e.metaKey === k.meta;

/** Letting go of the key or of any of its modifiers ends the hold. */
export function isVoiceUp(e: KeyEventLike, k: KeySpec): boolean {
  if (keyName(e.code) === k.key) return true;
  const mod = e.key ?? '';
  return (k.ctrl && mod === 'Control') || (k.alt && (mod === 'Alt' || mod === 'AltGraph')) || (k.shift && mod === 'Shift') || (k.meta && mod === 'Meta');
}

/** A shortcut from a key press in the Settings recorder; null until a key with at least one modifier is pressed. */
export function specFromEvent(e: KeyEventLike): string | null {
  const key = keyName(e.code);
  if (!key || altGraphHeld(e)) return null; // AltGr+key types a character; it is not a Ctrl+Alt shortcut
  const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Meta'].filter(Boolean) as string[];
  return mods.length ? [...mods, key].join('+') : null;
}

export type HoldState = { kind: 'idle' } | { kind: 'listening'; since: number } | { kind: 'transcribing' };
export type HoldEvent = { type: 'down'; at: number } | { type: 'up'; at: number } | { type: 'esc' } | { type: 'finished' };
/** What the caller must do: open the mic, stop it and transcribe, throw the audio away, or nothing. */
export type HoldEffect = 'start' | 'stop' | 'cancel' | 'too-short' | null;

/** The hold state machine. Pure. */
export function holdStep(s: HoldState, ev: HoldEvent): { state: HoldState; effect: HoldEffect } {
  switch (ev.type) {
    case 'down':
      if (s.kind === 'idle') return { state: { kind: 'listening', since: ev.at }, effect: 'start' };
      if (s.kind === 'transcribing') return { state: { kind: 'idle' }, effect: 'cancel' };
      return { state: s, effect: null }; // key repeat while held
    case 'up':
      if (s.kind !== 'listening') return { state: s, effect: null };
      if (ev.at - s.since < MIN_HOLD_MS) return { state: { kind: 'idle' }, effect: 'too-short' };
      return { state: { kind: 'transcribing' }, effect: 'stop' };
    case 'esc':
      return s.kind === 'idle' ? { state: s, effect: null } : { state: { kind: 'idle' }, effect: 'cancel' };
    case 'finished':
      return { state: { kind: 'idle' }, effect: null };
  }
}

/** A spoken answer to "Do it?": yes, no, or null when it is neither (the plan keeps waiting). */
export function spokenAnswer(text: string): 'yes' | 'no' | null {
  const t = text.toLowerCase().replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  if (/^(?:no|nope|nah|cancel|stop|don't|do not|never ?mind|abort)\b/.test(t)) return 'no';
  if (/^(?:yes|yeah|yep|yup|sure|ok|okay|do it|go ahead|confirm|please do|run it|correct|affirmative)\b/.test(t)) return 'yes';
  return null;
}

/**
 * The only way a side-effect plan runs: propose() it, then answer(true). answer(false), a new proposal, or cancel() drops
 * it. Run is called at most once per proposal.
 */
export function createConfirmGate<P>(run: (plan: P) => void) {
  let pending: { plan: P } | null = null;
  return {
    propose(plan: P) {
      pending = { plan };
    },
    get pending(): P | null {
      return pending?.plan ?? null;
    },
    answer(yes: boolean): boolean {
      const p = pending;
      pending = null;
      if (!p || !yes) return false;
      run(p.plan);
      return true;
    },
    cancel() {
      pending = null;
    },
  };
}

// Sign in / resume through the project's Terminal: the shell opens the Terminal (in the Agent layout, inside the Code side
// pane) and the Terminal types one of a few fixed command lines. Orbyte never sees the credentials.
// When the CLI is known to be missing nothing is typed: the agent setup opens instead, with the install commands.
import { getTools } from './tool-status';
import { toast } from './Toast';

/** Asks the shell to open the Terminal and run the sign-in command. */
export const SIGN_IN_EVENT = 'orbyte:agy-sign-in';
/** Opens the agent setup (first-run dialog at its Agents step). */
export const OPEN_SETUP_EVENT = 'orbyte:open-setup';
/** The Terminal may not be mounted while the Assistant is shown, so the request is also remembered until it is. */
export const signInRequest: { pending: boolean; cmd: string } = { pending: false, cmd: 'agy' };

const missing = (cli: 'claude' | 'agy'): boolean => getTools()?.[cli].installed === false;
export const openSetup = (): void => void window.dispatchEvent(new Event(OPEN_SETUP_EVENT));

/** Only these two fixed commands can ever be typed into the Terminal by a sign-in request. Returns false when nothing was typed. */
export const requestSignIn = (cmd: 'agy' | 'claude auth login'): boolean => {
  const cli = cmd === 'agy' ? 'agy' : 'claude';
  if (missing(cli)) {
    toast(`${cli === 'agy' ? 'The Antigravity CLI' : 'Claude Code'} is not installed. Install it first; the setup shows the official command.`, 'error');
    openSetup();
    return false;
  }
  signInRequest.pending = true;
  signInRequest.cmd = cmd;
  window.dispatchEvent(new Event(SIGN_IN_EVENT));
  return true;
};
/**
 * The command bar's "run <command>", only after the user said yes to the plan it showed. One line, control characters
 * removed, at most 300 characters; typed into the on-screen project's Terminal followed by Enter.
 */
export const requestRunCommand = (command: string): boolean => {
  const line = command.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 300);
  if (!line) return false;
  signInRequest.pending = true;
  signInRequest.cmd = line;
  window.dispatchEvent(new Event(SIGN_IN_EVENT));
  return true;
};
/** Resumes a Claude Code session in the Terminal. Only a UUID gets through, so the typed line is always "claude --resume <uuid>". */
export const requestResume = (sessionId: string): boolean => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) return false;
  if (missing('claude')) {
    toast('Claude Code is not installed, so the session cannot be resumed here.', 'error');
    openSetup();
    return false;
  }
  signInRequest.pending = true;
  signInRequest.cmd = `claude --resume ${sessionId}`;
  window.dispatchEvent(new Event(SIGN_IN_EVENT));
  return true;
};

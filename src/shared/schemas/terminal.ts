// Terminal (PTY) IPC shapes. Output reaches the renderer only through the 'terminal:data' / 'terminal:exit' events.
import { z } from 'zod';

export const TerminalId = z.number().int().positive().max(1_000_000);
export const Cols = z.number().int().min(2).max(500);
export const Rows = z.number().int().min(1).max(300);

/** Keystrokes and pastes. 64 KB per call bounds a single paste; larger pastes are chunked by the renderer. */
export const MAX_TERMINAL_INPUT = 64 * 1024;

export const TerminalCreateRequest = z.object({ cols: Cols, rows: Rows }).strict();
export const TerminalInfo = z.object({ id: TerminalId, pid: z.number().int(), shell: z.string() }).strict();
export const TerminalWriteRequest = z.object({ id: TerminalId, data: z.string().max(MAX_TERMINAL_INPUT) }).strict();
export const TerminalResizeRequest = z.object({ id: TerminalId, cols: Cols, rows: Rows }).strict();
export const TerminalIdRequest = z.object({ id: TerminalId }).strict();
export const TerminalKillResult = z.object({ killed: z.boolean(), survivors: z.number().int() }).strict();

export const TerminalDataEvent = z.object({ id: TerminalId, data: z.string() }).strict();
export const TerminalExitEvent = z.object({ id: TerminalId, exitCode: z.number().int().nullable() }).strict();

export type TerminalInfo = z.infer<typeof TerminalInfo>;
export type TerminalKillResult = z.infer<typeof TerminalKillResult>;
export type TerminalDataEvent = z.infer<typeof TerminalDataEvent>;
export type TerminalExitEvent = z.infer<typeof TerminalExitEvent>;

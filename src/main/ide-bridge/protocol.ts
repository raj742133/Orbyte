// Wire shapes for the Claude Code IDE bridge: MCP (JSON-RPC 2.0) over WebSocket text frames, one message per frame.
// Everything that arrives here comes from a local process that only proved it read our lock file: treat it as
// untrusted and validate every message and every tool argument before acting on it.
//
// Verified against claude.exe 2.1.325 (bundle strings and a real run, see docs/CHANGELOG-DECISIONS.md 2026-12-08):
// - lock file <CLAUDE_CONFIG_DIR or ~/.claude>/ide/<port>.lock; the CLI connects to ws://127.0.0.1:<port> with the
//   subprotocol "mcp" and the header X-Claude-Code-Ide-Authorization: <authToken>.
// - openDiff {old_file_path,new_file_path,new_file_contents,tab_name} is answered with content
//   [{text:"FILE_SAVED"},{text:<final text>}] | [{text:"TAB_CLOSED"}] | [{text:"DIFF_REJECTED"}]. The CLI then writes
//   the file itself through its own Edit/Write tool; the IDE does not write it.
// - TAB_CLOSED makes the CLI go ahead with its own proposed text, so Orbyte never sends it as "the user closed the
//   review"; it is only the answer to a diff the CLI itself closed (close_tab / closeAllDiffTabs).
import { z } from 'zod';

export const JSONRPC = '2.0';
/** Large enough for a 4 MiB file proposal after JSON escaping; ws closes the socket (1009) beyond it. */
export const MAX_MESSAGE_BYTES = 12 * 1024 * 1024;
export const MAX_FILE_CHARS = 4 * 1024 * 1024;
/** Protocol versions this server answers with; a client asking for another one gets the newest of these. */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

export const RpcId = z.union([z.string().max(200), z.number().int()]);
export type RpcId = z.infer<typeof RpcId>;

/** A request (has id) or a notification (no id). Responses from the client to us are not expected: we send no requests. */
export const RpcIncoming = z
  .object({
    jsonrpc: z.literal(JSONRPC),
    id: RpcId.optional(),
    method: z.string().min(1).max(200),
    params: z.unknown().optional(),
  })
  .strict();
export type RpcIncoming = z.infer<typeof RpcIncoming>;

export const InitializeParams = z
  .object({
    protocolVersion: z.string().max(40),
    capabilities: z.record(z.string(), z.unknown()).optional(),
    clientInfo: z.object({ name: z.string().max(200), version: z.string().max(100) }).loose().optional(),
  })
  .loose();

export const ToolCallParams = z
  .object({
    name: z.string().min(1).max(100),
    arguments: z.record(z.string(), z.unknown()).optional(),
  })
  .loose();

const AbsPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((p) => !p.includes('\0'), 'NUL in path');
const TabName = z.string().min(1).max(200);

export const OpenDiffArgs = z
  .object({
    old_file_path: AbsPath,
    new_file_path: AbsPath,
    new_file_contents: z.string().max(MAX_FILE_CHARS),
    tab_name: TabName,
  })
  .strict();
export type OpenDiffArgs = z.infer<typeof OpenDiffArgs>;
export const CloseTabArgs = z.object({ tab_name: TabName }).strict();
export const EmptyArgs = z.object({}).strict();
export const DiagnosticsArgs = z.object({ uri: z.string().max(4200).optional() }).strict();
export const PermissionModeArgs = z.object({ mode: z.string().min(1).max(60) }).strict();

/** Notification params Orbyte sends (shapes read from the CLI's own validators). */
export interface SelectionChangedParams {
  text: string;
  filePath: string;
  fileUrl: string;
  selection: { start: { line: number; character: number }; end: { line: number; character: number }; isEmpty: boolean };
}
export interface AtMentionedParams {
  filePath: string;
  /** 0-based, like the CLI expects. */
  lineStart?: number;
  lineEnd?: number;
}

const obj = { type: 'object' as const, additionalProperties: false };
/** tools/list. Only what the CLI calls; set_permission_mode is answered but not advertised. */
export const TOOLS = [
  {
    name: 'openDiff',
    description: 'Show a proposed file change in Orbyte for the user to accept or reject.',
    inputSchema: {
      ...obj,
      properties: {
        old_file_path: { type: 'string' },
        new_file_path: { type: 'string' },
        new_file_contents: { type: 'string' },
        tab_name: { type: 'string' },
      },
      required: ['old_file_path', 'new_file_path', 'new_file_contents', 'tab_name'],
    },
  },
  { name: 'close_tab', description: 'Close a diff opened with openDiff.', inputSchema: { ...obj, properties: { tab_name: { type: 'string' } }, required: ['tab_name'] } },
  { name: 'closeAllDiffTabs', description: 'Close every diff this session opened.', inputSchema: { ...obj, properties: {} } },
  { name: 'getDiagnostics', description: 'Language diagnostics. Orbyte reports none.', inputSchema: { ...obj, properties: { uri: { type: 'string' } } } },
] as const;

export const text = (...parts: string[]) => ({ content: parts.map((t) => ({ type: 'text' as const, text: t })) });

export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL = -32603;

export function negotiateVersion(requested: string): string {
  return (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
}

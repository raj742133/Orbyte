// Chat export/import between PCs. Export saves the chat's recorded history (already redacted) as a JSON file through
// the webview's own download; import reads a file the user picks and hands it to the backend, which checks every
// field. The UI never touches the filesystem itself.
import { z } from 'zod';
import { TaskExport as TaskExportSchema } from '../../shared/schemas/agent';

type TaskExport = z.infer<typeof TaskExportSchema>;

export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;

export function exportFileName(title: string, now = new Date()): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'chat';
  return `orbyte-chat-${slug}-${now.toISOString().slice(0, 10)}.json`;
}

export function downloadJson(name: string, data: unknown): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Parses and checks an export file; the error is a plain sentence for the user. */
export function parseExport(text: string): { ok: true; data: TaskExport } | { ok: false; message: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, message: 'That file is not JSON. Pick a file made by Export chat.' };
  }
  const r = TaskExportSchema.safeParse(raw);
  return r.success ? { ok: true, data: r.data } : { ok: false, message: 'That file is not a chat export from Orbyte.' };
}

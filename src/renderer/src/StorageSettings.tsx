// Settings > Storage: how much space each part of Orbyte uses, and Clean up for the parts that are safe to delete.
import { useCallback, useEffect, useState } from 'react';
import { Icon } from './icons';
import { formatBytes } from '../../shared/format-bytes';

type Area = { id: string; label: string; detail: string; bytes: number; cleanable: boolean };
type CleanId = 'testArtifacts' | 'updates' | 'attachments' | 'browserCache';

export function StorageSettings() {
  const [areas, setAreas] = useState<Area[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const load = useCallback(async () => {
    const r = await window.orbyte?.storage?.usage();
    if (r?.ok) setAreas(r.data);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  const cleanable = (areas ?? []).filter((a) => a.cleanable);
  const total = (areas ?? []).reduce((t, a) => t + a.bytes, 0);
  const freeable = cleanable.reduce((t, a) => t + a.bytes, 0);
  const clean = async () => {
    setBusy(true);
    setNote(null);
    const r = await window.orbyte.storage.clean({ ids: cleanable.map((a) => a.id as CleanId) });
    setBusy(false);
    if (r.ok) {
      setAreas(r.data.areas);
      setNote(`Freed ${formatBytes(r.data.freed)}.`);
    } else setNote(r.message);
  };
  return (
    <div className="settings-storage" data-testid="settings-storage">
      <p className="settings-hint">{areas ? `Orbyte uses ${formatBytes(total)} on this computer.` : 'Measuring…'}</p>
      {areas ? (
        <ul className="storage-list">
          {areas.map((a) => (
            <li key={a.id} className="storage-row">
              <span className="settings-row-text">
                <strong>{a.label}</strong>
                <span className="settings-hint">{a.detail}</span>
              </span>
              <span className="storage-size">{formatBytes(a.bytes)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="storage-actions">
        <button type="button" className="btn small" disabled={busy || !areas || freeable === 0} onClick={() => void clean()}>
          <Icon name="trash" /> {busy ? 'Cleaning…' : `Clean up ${formatBytes(freeable)}`}
        </button>
        <button type="button" className="icon-btn" aria-label="Measure again" title="Measure again" onClick={() => void load()}>
          <Icon name="refresh" />
        </button>
        {note ? <span className="small muted" role="status">{note}</span> : null}
      </div>
    </div>
  );
}

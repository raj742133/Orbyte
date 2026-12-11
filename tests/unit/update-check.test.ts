import { describe, expect, it } from 'vitest';
import { checkForUpdate, compareVersions } from '../../src/main/update-check';

const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('update check', () => {
  it('compares versions', () => {
    expect(compareVersions('v0.2.0', '0.1.9')).toBe(1);
    expect(compareVersions('1.2', '1.2.0')).toBe(0);
    expect(compareVersions('1.0.0-beta', '1.0.1')).toBe(-1);
  });
  it('reports a newer release with its page', async () => {
    const r = await checkForUpdate('0.1.0', reply(200, { tag_name: 'v0.2.0', html_url: 'https://github.com/raj742133/Orbyte/releases/tag/v0.2.0' }));
    expect(r).toMatchObject({ latest: '0.2.0', newer: true, url: 'https://github.com/raj742133/Orbyte/releases/tag/v0.2.0' });
  });
  it('handles no releases, foreign links and network failure', async () => {
    expect((await checkForUpdate('0.1.0', reply(404, {}))).note).toMatch(/No releases/);
    expect((await checkForUpdate('0.1.0', reply(200, { tag_name: 'v9', html_url: 'https://evil.example/x' }))).url).toBeNull();
    const fail = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect((await checkForUpdate('0.1.0', fail)).note).toMatch(/Could not reach/);
  });
});

describe('pickInstaller', () => {
  it("takes this platform's installer from this repository's releases only", async () => {
    const { pickInstaller } = await import('../../src/main/update-check');
    const base = 'https://github.com/raj742133/Orbyte/releases/download/v2.0.0/';
    const assets = [
      { name: 'Orbyte-Setup-2.0.0.exe.blockmap', browser_download_url: `${base}x.blockmap`, size: 10 },
      { name: 'Orbyte-Setup-2.0.0.exe', browser_download_url: 'https://evil.example/Orbyte.exe', size: 10 },
      { name: 'Orbyte-Setup-2.0.0.exe', browser_download_url: `${base}Orbyte-Setup-2.0.0.exe`, size: 1234 },
      { name: 'Orbyte-2.0.0.dmg', browser_download_url: `${base}Orbyte-2.0.0.dmg`, size: 99 },
    ];
    expect(pickInstaller(assets, 'win32')).toEqual({ name: 'Orbyte-Setup-2.0.0.exe', url: `${base}Orbyte-Setup-2.0.0.exe`, size: 1234 });
    expect(pickInstaller(assets, 'darwin')?.name).toBe('Orbyte-2.0.0.dmg');
    expect(pickInstaller(assets, 'linux')).toBeNull();
    expect(pickInstaller('nope', 'win32')).toBeNull();
  });
});

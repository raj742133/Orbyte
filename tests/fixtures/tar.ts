// Builds tar.gz archives in memory for tests, including deliberately hostile ones. Test-only.
import { gzipSync } from 'node:zlib';

export interface Entry {
  name: string;
  data?: string | Buffer;
  /** tar type flag; '0' file (default), '5' directory, '1' hard link, '2' symlink, 'x'/'g' pax, 'L' GNU long name. */
  type?: string;
  linkname?: string;
}

/** A pax extended ('x') or global ('g') header entry. */
export function pax(type: 'x' | 'g', records: Record<string, string>): Entry {
  let data = '';
  for (const [k, v] of Object.entries(records)) {
    const body = ` ${k}=${v}\n`;
    let len = Buffer.byteLength(body) + 1;
    while (Buffer.byteLength(String(len)) + Buffer.byteLength(body) !== len) len = Buffer.byteLength(String(len)) + Buffer.byteLength(body);
    data += `${len}${body}`;
  }
  return { name: 'pax_header', type, data };
}

function header(e: Entry, size: number): Buffer {
  const h = Buffer.alloc(512);
  h.write(e.name.slice(0, 100), 0, 'utf8');
  h.write('0000644\0', 100, 'latin1');
  h.write('0000000\0', 108, 'latin1');
  h.write('0000000\0', 116, 'latin1');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  h.write('00000000000\0', 136, 'latin1');
  h.write('        ', 148, 'latin1');
  h.write(e.type ?? '0', 156, 'latin1');
  if (e.linkname) h.write(e.linkname.slice(0, 100), 157, 'utf8');
  h.write('ustar\0', 257, 'latin1');
  h.write('00', 263, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

export function tarGz(entries: Entry[], opts?: { raw?: false }): Buffer;
export function tarGz(entries: Entry[], opts: { raw: true }): Buffer;
export function tarGz(entries: Entry[], opts: { raw?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? '', 'utf8');
    parts.push(header(e, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  const tar = Buffer.concat(parts);
  return opts.raw ? tar : gzipSync(tar);
}

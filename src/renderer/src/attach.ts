// Prepares files chosen for a message: pictures are downscaled, and a video becomes a few still frames (the agents read images,
// not video). Everything happens in the page; only the small encoded images are sent to the main process.
export const MAX_ITEMS = 12;
export const MAX_FILE_BYTES = 250 * 1024 * 1024;
const MAX_SIDE_IMAGE = 1568;
const MAX_SIDE_FRAME = 1024;

export interface AttachItem {
  name: string;
  mime: 'image/png' | 'image/jpeg';
  /** Base64 without the data: prefix. */
  data: string;
  source?: string;
  at?: number;
}
export interface Attached {
  id: string;
  name: string;
  kind: 'image' | 'video';
  /** A small data: URL for the chip. */
  thumb: string;
  items: AttachItem[];
}

export const kindOf = (f: { type: string; name: string }): 'image' | 'video' | null => {
  if (/^image\/(png|jpe?g|webp|gif|bmp)$/i.test(f.type) || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name)) return 'image';
  if (/^video\//i.test(f.type) || /\.(mp4|webm|mov|m4v|ogv)$/i.test(f.name)) return 'video';
  return null;
};

/** Where to take frames from a video of `duration` seconds: evenly spread through it, never more than `max`. */
export function frameTimes(duration: number, max = 8): number[] {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  // About one frame per 3 s, but never fewer than 3 (a short clip can still change a lot), and never more than `max`.
  const n = Math.max(1, Math.min(max, Math.max(3, Math.ceil(duration / 3))));
  // Spread from near the start to near the end, so the first and last moments are both seen.
  const lo = Math.min(0.05, duration / 4);
  const hi = Math.max(lo, duration - 0.05);
  return Array.from({ length: n }, (_, i) => (n === 1 ? duration / 2 : lo + ((hi - lo) * i) / (n - 1)));
}

/** Longest side scaled down to `max`, never up. */
export function fitSize(w: number, h: number, max: number): { w: number; h: number } {
  const s = Math.min(1, max / Math.max(w, h, 1));
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
}

const toBlob = (c: HTMLCanvasElement, type: string, q?: number) => new Promise<Blob | null>((r) => c.toBlob(r, type, q));
const toBase64 = (b: Blob) =>
  new Promise<string>((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result).split(',')[1] ?? '');
    fr.onerror = () => rej(new Error('Could not read the file'));
    fr.readAsDataURL(b);
  });

function draw(src: CanvasImageSource, w: number, h: number, max: number): HTMLCanvasElement {
  const { w: cw, h: ch } = fitSize(w, h, max);
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  const g = c.getContext('2d');
  if (!g) throw new Error('This window cannot process images');
  g.fillStyle = '#ffffff'; // transparent screenshots are shown on white, as a viewer would
  g.fillRect(0, 0, cw, ch);
  g.drawImage(src, 0, 0, cw, ch);
  return c;
}
const thumbOf = (c: HTMLCanvasElement) => draw(c, c.width, c.height, 96).toDataURL('image/jpeg', 0.7);

/** Keeps screenshots as PNG (text stays crisp) unless that is large, then JPEG. */
async function encode(c: HTMLCanvasElement, preferPng: boolean): Promise<{ mime: 'image/png' | 'image/jpeg'; data: string }> {
  if (preferPng) {
    const p = await toBlob(c, 'image/png');
    if (p && p.size <= 3_500_000) return { mime: 'image/png', data: await toBase64(p) };
  }
  const j = await toBlob(c, 'image/jpeg', 0.88);
  if (!j) throw new Error('Could not encode the image');
  return { mime: 'image/jpeg', data: await toBase64(j) };
}

export async function prepareImage(file: File): Promise<Attached> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    throw new Error(`"${file.name}" could not be opened as an image`);
  }
  const c = draw(bmp, bmp.width, bmp.height, MAX_SIDE_IMAGE);
  bmp.close();
  const e = await encode(c, /png|gif|webp/i.test(file.type));
  const name = file.name || 'pasted-image.png';
  return { id: crypto.randomUUID(), name, kind: 'image', thumb: thumbOf(c), items: [{ name, mime: e.mime, data: e.data }] };
}

/** Decodes the video in an off-screen element from a blob: URL (allowed by `media-src blob:`) and samples frames. */
export async function prepareVideo(file: File, room: number): Promise<Attached> {
  if (room < 2) throw new Error(`Too many images already attached (limit ${MAX_ITEMS}). Remove one first.`);
  const url = URL.createObjectURL(file);
  const v = document.createElement('video');
  v.muted = true;
  v.preload = 'auto';
  v.playsInline = true;
  try {
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error('The video took too long to open')), 15_000);
      v.onloadedmetadata = () => {
        clearTimeout(t);
        res();
      };
      v.onerror = () => {
        clearTimeout(t);
        rej(new Error(`"${file.name}" could not be opened as a video (this app can read MP4/H.264 and WebM)`));
      };
      v.src = url;
    });
    // Browser-recorded clips (MediaRecorder WebM) report duration Infinity until the end is seen: seek far past it to learn the real length.
    if (v.duration === Infinity) {
      await new Promise<void>((res) => {
        const to = setTimeout(res, 10_000);
        v.ontimeupdate = () => {
          if (Number.isFinite(v.duration)) {
            clearTimeout(to);
            v.ontimeupdate = null;
            res();
          }
        };
        v.currentTime = 1e101;
      });
    }
    const times = frameTimes(v.duration, Math.min(8, room));
    if (!times.length || !v.videoWidth) throw new Error(`"${file.name}" has no readable picture`);
    const items: AttachItem[] = [];
    let thumb = '';
    for (const t of times) {
      await new Promise<void>((res, rej) => {
        const to = setTimeout(() => rej(new Error('Could not read a frame from the video')), 10_000);
        v.onseeked = () => {
          clearTimeout(to);
          res();
        };
        v.currentTime = t;
      });
      const c = draw(v, v.videoWidth, v.videoHeight, MAX_SIDE_FRAME);
      if (!thumb) thumb = thumbOf(c);
      const e = await encode(c, false);
      items.push({ name: `${file.name} @${t.toFixed(1)}s.jpg`, mime: e.mime, data: e.data, source: file.name, at: Math.round(t * 10) / 10 });
    }
    return { id: crypto.randomUUID(), name: file.name, kind: 'video', thumb, items };
  } finally {
    v.removeAttribute('src');
    v.load();
    URL.revokeObjectURL(url);
  }
}

export async function prepareFile(file: File, used: number): Promise<Attached> {
  const k = kindOf(file);
  if (!k) throw new Error(`"${file.name}" is not an image or video`);
  if (file.size > MAX_FILE_BYTES) throw new Error(`"${file.name}" is too large (250 MB limit)`);
  if (used >= MAX_ITEMS) throw new Error(`Too many images attached (limit ${MAX_ITEMS})`);
  return k === 'image' ? prepareImage(file) : prepareVideo(file, MAX_ITEMS - used);
}

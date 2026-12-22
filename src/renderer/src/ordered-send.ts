// The backend runs requests concurrently, so two sent back to back can arrive swapped: fast typing came out scrambled on a busy
// computer. This sends one at a time, in order. What arrives meanwhile waits, merged where the caller allows it.

/** `send` must settle once the backend is done with the item; a failure never blocks the items behind it.
 *  `merge` returns the two waiting items as one, or null to keep them apart. */
export function orderedSender<T>(send: (item: T) => Promise<unknown>, merge?: (a: T, b: T) => T | null): (item: T) => void {
  const waiting: T[] = [];
  let busy = false;
  const drain = async () => {
    busy = true;
    while (waiting.length) {
      try {
        await send(waiting.shift()!);
      } catch {
        /* the caller's send reports its own errors */
      }
    }
    busy = false;
  };
  return (item) => {
    const last = waiting.length - 1;
    const merged = merge && last >= 0 ? merge(waiting[last]!, item) : null;
    if (merged !== null) waiting[last] = merged;
    else waiting.push(item);
    if (!busy) void drain();
  };
}

/** Cuts text into pieces of at most `max` UTF-16 units, never through the middle of a character such as an emoji. */
export function textChunks(text: string, max: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; ) {
    let end = Math.min(text.length, i + max);
    const c = text.charCodeAt(end - 1);
    if (end < text.length && end - i > 1 && c >= 0xd800 && c <= 0xdbff) end--;
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

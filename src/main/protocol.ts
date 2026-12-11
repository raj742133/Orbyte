// app:// protocol serving the built renderer with the production CSP (ARCHITECTURE §4).
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

export const PRODUCTION_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  // Monaco 0.57 injects <style> elements at runtime with no nonce support (CHANGELOG-DECISIONS). Scripts stay 'self'.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  // Video attachments are decoded in the composer from a blob: URL of the file the user picked (frames only leave the page).
  "media-src blob:",
  "font-src 'self'",
  "connect-src 'self'",
  // The Monaco worker is a bundled same-origin module (Vite ?worker); e2e asserts it starts without blob:.
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join('; ');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/** Map an app:// URL to a file inside rootDir, or null if it escapes or targets another host. */
export function resolveAppPath(rootDir: string, requestUrl: string, host = 'orbyte'): string | null {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'app:' || url.host !== host) return null;
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (pathname.includes('\0') || pathname.includes('\\') || pathname.includes(':')) return null;
  const root = resolve(rootDir);
  const file = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  return file.startsWith(root + sep) ? file : null;
}

export function createAppProtocolHandler(rootDir: string) {
  return async (request: Request): Promise<Response> => {
    const file = resolveAppPath(rootDir, request.url);
    if (!file) return new Response('Not found', { status: 404 });
    try {
      const body = await readFile(file);
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
          'content-security-policy': PRODUCTION_CSP,
          'x-content-type-options': 'nosniff',
        },
      });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  };
}

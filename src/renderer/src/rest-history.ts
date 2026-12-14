// REST client history is kept in localStorage (plain text): secrets are removed before anything is saved.
/** Header lines that carry secrets are dropped before a request goes into history (localStorage is plain text). */
const SECRET_HEADER = /^\s*(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|[\w-]*(token|secret|key))\s*:/i;
export const scrubHeaders = (headers: string): string =>
  headers
    .split(/\r?\n/)
    .filter((l) => !SECRET_HEADER.test(l))
    .join('\n');

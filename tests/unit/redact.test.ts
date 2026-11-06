// TESTING.md #10: redaction core.
import { describe, expect, it, vi } from 'vitest';
import { createRedactor, log, REDACTED } from '../../src/main/redact';

describe('redactor', () => {
  it('removes registered secret values', () => {
    const r = createRedactor();
    r.register('my-provider-key-42');
    expect(r.redact('auth failed for my-provider-key-42!')).toBe(`auth failed for ${REDACTED}!`);
  });

  it('ignores values too short to register safely', () => {
    const r = createRedactor();
    r.register('abc');
    expect(r.redact('abc def')).toBe('abc def');
  });

  it('removes the longer of two overlapping secrets fully', () => {
    const r = createRedactor();
    r.register('token-aaaa');
    r.register('token-aaaa-bbbb-cccc');
    expect(r.redact('x token-aaaa-bbbb-cccc y')).toBe(`x ${REDACTED} y`);
  });

  it.each([
    ['sk-ant-api03-abcdefghijklmnopqrstuvwxyz'],
    ['sk-proj-abcdefghijklmnopqrstuvwxyz0123'],
    ['hf_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['AKIAABCDEFGHIJKLMNOP'],
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----'],
  ])('redacts known token pattern %#', (token) => {
    const out = createRedactor().redact(`value=${token};`);
    expect(out).not.toContain(token);
    expect(out).toContain(REDACTED);
  });

  it('keeps the auth scheme but hides the credential', () => {
    expect(createRedactor().redact('Authorization: Bearer abcdefghijklmnop1234')).toBe(`Authorization: Bearer ${REDACTED}`);
  });

  it('does not redact prose that merely starts with "basic"', () => {
    const text = 'basic internationalization support';
    expect(createRedactor().redact(text)).toBe(text);
  });

  it('log() never writes a registered secret', () => {
    const r = createRedactor();
    r.register('seeded-secret-xyz');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    log('error', 'failed with seeded-secret-xyz', r);
    expect(spy.mock.calls.flat().join(' ')).not.toContain('seeded-secret-xyz');
    spy.mockRestore();
  });
});

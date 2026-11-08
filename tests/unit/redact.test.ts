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

  describe('holdback (streamed output)', () => {
    const r = createRedactor();
    r.register('my-provider-key-42');
    const held = (text: string) => text.slice(text.length - r.holdback(text));

    it.each([
      ['output my-prov', 'my-prov'], // prefix of a registered secret
      ['x sk-ant-api0', 'sk-ant-api0'], // start of a known token
      ['x g', 'g'], // could still become gh…
      ['Authorization: Bearer abc', 'Bearer abc'],
      ['key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIabc', '-----BEGIN RSA PRIVATE KEY-----\nMIIabc'],
    ])('holds the tail of %j', (text, tail) => expect(held(text)).toBe(tail));

    it.each(['plain prose\r\n', 'PS C:\\ws> ', 'done my-provider-key-42 ok'])('holds nothing in %j', (text) =>
      expect(r.holdback(text)).toBe(0),
    );

    it('never cuts through a complete match', () => {
      const s = createRedactor();
      s.register('pass word gh');
      // The pattern tail "ghp_" alone would cut inside the complete secret "pass word gh".
      expect('x pass word ghp_'.slice(0, -s.holdback('x pass word ghp_'))).toBe('x ');
    });

    it('releases a tail longer than the cap', () => {
      expect(r.holdback(`-----BEGIN ${'A'.repeat(20000)}`)).toBe(0);
    });
  });

  describe('pinned (registered-secret prefix kept for any gap)', () => {
    const r = createRedactor();
    r.register('my-provider-key-42');
    it('pins a long-enough prefix of a registered secret', () => expect(r.pinned('out my-prov')).toBe(7));
    it('does not pin short prefixes, pattern starts or complete values', () => {
      expect(r.pinned('out my-')).toBe(0);
      expect(r.pinned('x ghp_')).toBe(0);
      expect(r.pinned('done my-provider-key-42')).toBe(0);
    });
    it('pins the longest matching prefix across secrets', () => {
      const s = createRedactor();
      s.register('abcdefgh-one');
      s.register('abcdefghij-two');
      expect(s.pinned('x abcdefghij')).toBe(10);
    });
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

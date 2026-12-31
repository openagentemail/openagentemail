import { describe, expect, mock, test } from 'bun:test';

mock.module('node:dns/promises', () => ({
  resolve4: async () => [],
  resolve6: async () => [],
}));

const { resolveFreshMailserverHost } = await import('../src/lib/mailserver-reconnect.ts');
const { isLocalSendFailure } = await import('../src/lib/sendfailure.ts');

describe('empty DNS answer carries ENODATA', () => {
  test('no A or AAAA address throws ENODATA and counts as a local send failure', async () => {
    try {
      await resolveFreshMailserverHost('mailserver');
      throw new Error('expected DNS failure');
    } catch (err) {
      expect((err as NodeJS.ErrnoException).code).toBe('ENODATA');
      expect(isLocalSendFailure(err)).toBe(true);
    }
  });
});

process.env.DOMAIN = 'test.example';
process.env.API_KEYS = 'test-key';
process.env.IMAP_USER = 'agent@test.example';
process.env.IMAP_PASS = 'test-only';
process.env.SMTP_USER = 'agent@test.example';
process.env.SMTP_PASS = 'test-only';
process.env.TASK_SIGNING_SECRET = '01234567890123456789012345678901';
process.env.WEBHOOK_SIGNING_SECRET = '01234567890123456789012345678901';

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const { createApp } = await import('../src/app.ts');
const { config } = await import('../src/lib/config.ts');
const { createIdentity } = await import('../src/lib/identities.ts');
const { putAccessTokenForTests, resetOAuthStoreCacheForTests } = await import('../src/lib/oauth-store.ts');
const { resolveResourceUri } = await import('../src/lib/oauth-url.ts');

let dataDir = '';
let app: ReturnType<typeof createApp>;
let identityToken = '';
let oauthToken = '';
const originalDataDir = config.dataDir;
const originalDataDirEnv = process.env.DATA_DIR;
const originalWebhooksEnabled = config.webhooks.enabled;
const originalNtfyEnabled = config.ntfy.enabled;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'oae-notify-oauth-'));
  process.env.DATA_DIR = dataDir;
  (config as any).dataDir = dataDir;
  (config.ntfy as { enabled: boolean }).enabled = false;
  const created = createIdentity({ localpart: 'alice', domain: 'test.example', canNotifyUser: true });
  identityToken = created?.token ?? '';
  resetOAuthStoreCacheForTests();
  oauthToken = 'oa_access_test_oauth_32bytes_pad!';
  putAccessTokenForTests({
    token: oauthToken,
    grantId: 'g-test-oauth',
    address: 'alice@test.example',
    aud: resolveResourceUri('http://localhost'),
    expiresAt: Date.now() + 3600_000,
    ensureGrant: { clientId: 'https://client.example/cb', clientName: 'Test Client' },
  });
  (config.webhooks as any).enabled = true;
  app = createApp();
});

afterEach(() => {
  (config as any).dataDir = originalDataDir;
  if (originalDataDirEnv === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDirEnv;
  (config.webhooks as any).enabled = originalWebhooksEnabled;
  (config.ntfy as { enabled: boolean }).enabled = originalNtfyEnabled;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('POST /v1/notify/verify OAuth denial', () => {
  test('OAuth access token is rejected with 403 even when the identity may notify the user', async () => {
    const res = await app.request('/v1/notify/verify', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + oauthToken },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden: oauth tokens may not verify notifications' });
  });

  test('the identity token itself is not rejected as an OAuth token', async () => {
    const res = await app.request('/v1/notify/verify', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + identityToken },
    });
    const body = await res.json() as { error?: string };
    expect(res.status).toBe(503);
    expect(body.error).toBe('notifications_disabled');
  });
});

describe('critical MCP tools reject OAuth on their REST routes', () => {
  const cases = [
    {
      tool: 'notify_verify',
      path: '/v1/notify/verify',
      init: { method: 'POST' },
    },
    {
      tool: 'mail_webhook_create',
      path: '/v1/webhooks',
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://consumer.example/hook',
          address: 'alice@test.example',
          events: ['mail.received'],
        }),
      },
    },
    {
      tool: 'mail_new_identity',
      path: '/v1/identities',
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ localpart: 'child' }),
      },
    },
  ];

  test('each critical tool maps to a REST route that returns 403 for an OAuth token', async () => {
    const toolsSource = await Bun.file(new URL('../src/mcp/tools.ts', import.meta.url)).text();
    const critical = [...toolsSource.matchAll(/tier\("([^"]+)", "critical"\)/g)].map((m) => m[1]);
    expect(critical.sort()).toEqual(cases.map((c) => c.tool).sort());
    for (const item of cases) {
      const extra = 'headers' in item.init ? item.init.headers : {};
      const headers = { Authorization: 'Bearer ' + oauthToken, ...extra };
      const res = await app.request(item.path, { ...item.init, headers });
      expect(res.status, item.tool).toBe(403);
      const body = await res.json() as { error?: string };
      const expected: Record<string, string> = {
        notify_verify: 'forbidden: oauth tokens may not verify notifications',
        mail_webhook_create: 'forbidden: oauth tokens may not mutate webhook subscriptions',
        mail_new_identity: 'forbidden: child identity creation requires direct identity credentials',
      };
      expect(body.error, item.tool).toBe(expected[item.tool]);
    }
  });
});

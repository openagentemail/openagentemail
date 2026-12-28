import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DOMAIN = 'test.example';
process.env.API_KEYS = 'admin-security-checks-test-key';
process.env.IMAP_USER = 'agent@test.example';
process.env.IMAP_PASS = 'imap-secret';
process.env.SMTP_USER = 'agent@test.example';
process.env.SMTP_PASS = 'smtp-secret';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'oae-security-checks-'));
process.env.UI_ENABLED = 'false';
process.env.MCP_PUBLIC_URL = 'http://localhost';

const { describe, expect, test } = await import('bun:test');
const { createApp } = await import('../src/app.ts');
const { createIdentity } = await import('../src/lib/identities.ts');
const { config } = await import('../src/lib/config.ts');
const { runSecurityChecks } = await import('../src/lib/security-checks.ts');

const app = createApp();
// Other test files may set API_KEYS first; use the key the app actually loaded.
const adminKey = [...config.apiKeys][0]!;

describe('GET /v1/security/checks', () => {
  test('requires an admin key', async () => {
    const anon = await app.request('/v1/security/checks');
    expect(anon.status).toBe(401);
    const identity = createIdentity({ localpart: 'sec-check-user' })!;
    const res = await app.request('/v1/security/checks', {
      headers: { authorization: 'Bearer ' + identity.token },
    });
    expect(res.status).toBe(403);
  });

  test('admin gets a redacted report with score and checks', async () => {
    createIdentity({ localpart: 'sec-check-unscoped' });
    const res = await app.request('/v1/security/checks', {
      headers: { authorization: 'Bearer ' + adminKey },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ReturnType<typeof runSecurityChecks>;
    expect(body.score).toBeGreaterThanOrEqual(0);
    expect(body.score).toBeLessThanOrEqual(100);
    expect(['A', 'B', 'C', 'D', 'F']).toContain(body.grade);
    const ids = body.checks.map((c) => c.id);
    expect(ids).toEqual([
      'broad_identity_tokens',
      'idle_identity_tokens',
      'admin_keys',
      'signing_secrets',
      'mcp_transport',
      'failing_webhooks',
    ]);
    const broad = body.checks.find((c) => c.id === 'broad_identity_tokens')!;
    expect(broad.findings.some((f) => f.subject === 'sec-check-unscoped@test.example')).toBe(true);
    expect(body.checks.find((c) => c.id === 'idle_identity_tokens')!.status).toBe('skipped');
    const text = JSON.stringify(body);
    expect(text).not.toContain(adminKey);
    expect(text).not.toContain('smtp-secret');
    expect(text).not.toContain(identity.token);
  });
});


const identity = createIdentity({ localpart: 'sec-check-secret-holder' })!;

describe('runSecurityChecks scoring', () => {
  test('score equals 100 minus severity penalties', () => {
    const report = runSecurityChecks(new Date('2026-12-24T00:00:00Z'));
    const penalty = report.summary.high * 25 + report.summary.medium * 10 + report.summary.low * 3;
    expect(report.score).toBe(Math.max(0, 100 - penalty));
    expect(report.checkedAt).toBe('2026-12-24T00:00:00.000Z');
  });
});

describe('runSecurityChecks placeholder and task-stamp warnings', () => {
  test('flags shipped placeholder credentials as high severity without leaking values', () => {
    const origKeys = new Set(config.apiKeys);
    const origTaskSecret = config.taskSigningSecretExplicit;
    try {
      const placeholder = 'change-me-generate-with-openssl-rand-hex-32';
      config.apiKeys.clear();
      config.apiKeys.add(placeholder);
      (config as { taskSigningSecretExplicit?: string }).taskSigningSecretExplicit = placeholder;
      const report = runSecurityChecks(new Date('2026-12-24T00:00:00Z'));
      const adminCheck = report.checks.find((c) => c.id === 'admin_keys')!;
      expect(adminCheck.findings.some((f) => f.severity === 'high' && /placeholder/i.test(f.message))).toBe(true);
      const signingCheck = report.checks.find((c) => c.id === 'signing_secrets')!;
      const taskFinding = signingCheck.findings.find((f) => f.subject === 'TASK_SIGNING_SECRET')!;
      expect(taskFinding.severity).toBe('high');
      expect(taskFinding.message).toMatch(/placeholder/i);
      expect(taskFinding.remediation).toMatch(/lease_journal_corrupt/);
      expect(taskFinding.remediation).toMatch(/X-OA-Task-Stamp/);
      expect(JSON.stringify(report)).not.toContain(placeholder);
    } finally {
      config.apiKeys.clear();
      for (const k of origKeys) config.apiKeys.add(k);
      (config as { taskSigningSecretExplicit?: string }).taskSigningSecretExplicit = origTaskSecret;
    }
  });
});

describe('runSecurityChecks fallback secret, previous webhook secret, and corrupt store', () => {
  test('flags weak fallback SMTP password and placeholder WEBHOOK_SIGNING_SECRET_PREVIOUS', () => {
    const origExplicit = config.taskSigningSecretExplicit;
    const origEffective = config.taskSigningSecret;
    const origWebhooks = { ...config.webhooks };
    try {
      (config as { taskSigningSecretExplicit?: string }).taskSigningSecretExplicit = undefined;
      (config as { taskSigningSecret: string }).taskSigningSecret = 'short-smtp-pass';
      (config.webhooks as { enabled: boolean }).enabled = true;
      (config.webhooks as { signingSecret?: string }).signingSecret = 'a'.repeat(40);
      (config.webhooks as { signingSecretPrevious?: string }).signingSecretPrevious =
        'change-me-generate-with-openssl-rand-hex-32';
      const report = runSecurityChecks(new Date('2026-12-24T00:00:00Z'));
      const signing = report.checks.find((c) => c.id === 'signing_secrets')!;
      expect(signing.findings.some((f) => f.subject === 'TASK_SIGNING_SECRET' && f.severity === 'high')).toBe(true);
      expect(
        signing.findings.some((f) => f.subject === 'WEBHOOK_SIGNING_SECRET_PREVIOUS' && f.severity === 'high'),
      ).toBe(true);
      expect(JSON.stringify(report)).not.toContain('short-smtp-pass');
    } finally {
      (config as { taskSigningSecretExplicit?: string }).taskSigningSecretExplicit = origExplicit;
      (config as { taskSigningSecret: string }).taskSigningSecret = origEffective;
      Object.assign(config.webhooks, origWebhooks);
    }
  });
});

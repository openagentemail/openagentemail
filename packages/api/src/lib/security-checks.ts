/**
 * Read-only instance security self-check (veto-list item ㉙, minimal version).
 *
 * Inspects runtime posture and returns redacted findings with remediation hints.
 * It never changes configuration, never returns secrets, and never returns
 * webhook URLs or token material. Findings name identities by address only.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.ts';
import { listIdentities, listIdentityAddressesWithToken } from './identities.ts';
import { isSupportedScope } from './identity-scopes.ts';

export type SecuritySeverity = 'high' | 'medium' | 'low';

export type SecurityCheckStatus = 'pass' | 'warn' | 'skipped';

export interface SecurityFinding {
  check: string;
  severity: SecuritySeverity;
  /** Identity address, webhook id, or config name. Never a secret or URL. */
  subject?: string;
  message: string;
  remediation: string;
}

export interface SecurityCheckResult {
  id: string;
  title: string;
  status: SecurityCheckStatus;
  findings: SecurityFinding[];
  /** Present when status is skipped. */
  reason?: string;
}

export interface SecurityReport {
  checkedAt: string;
  score: number;
  grade: 'A' | 'B' | 'C' | 'D' | 'F';
  summary: Record<SecuritySeverity, number>;
  checks: SecurityCheckResult[];
}

const SEVERITY_PENALTY: Record<SecuritySeverity, number> = { high: 25, medium: 10, low: 3 };
const MIN_SIGNING_SECRET_LENGTH = 32;
const MIN_ADMIN_KEY_LENGTH = 24;
const WEBHOOK_FAILING_THRESHOLD = 3;

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1') return true;
  // Only a literal IPv4 address in 127.0.0.0/8; names like 127.example.com are not loopback.
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return !!m && m[1] === '127' && m.slice(1).every((part) => Number(part) <= 255);
}

function checkBroadTokens(): SecurityCheckResult {
  const findings: SecurityFinding[] = [];
  let withToken: Set<string>;
  let identities: ReturnType<typeof listIdentities>;
  try {
    withToken = listIdentityAddressesWithToken();
    identities = listIdentities();
  } catch {
    findings.push({
      check: 'broad_identity_tokens',
      severity: 'high',
      subject: 'identities.json',
      message: 'Identity store is unreadable or corrupt; identity token scopes could not be inspected.',
      remediation: 'Inspect and repair identities.json before restarting or issuing new tokens.',
    });
    return {
      id: 'broad_identity_tokens',
      title: 'Identity tokens with broader permissions than needed',
      status: 'warn',
      findings,
    };
  }
  for (const identity of identities) {
    // Identities created without a token (for example via OAuth consent) hold no credential.
    if (!withToken.has(identity.address)) continue;
    if (identity.scopes === undefined) {
      findings.push({
        check: 'broad_identity_tokens',
        severity: 'medium',
        subject: identity.address,
        message: 'Identity token has no scopes (legacy full identity permissions).',
        remediation:
          'Rotate the identity token with explicit scopes (for example ["read:messages"]) so it only holds the permissions it needs.',
      });
    } else if (identity.scopes.some((scope) => !isSupportedScope(scope))) {
      findings.push({
        check: 'broad_identity_tokens',
        severity: 'low',
        subject: identity.address,
        message: 'Identity stores a scope this version does not support; it is denied by default.',
        remediation: 'Rotate the identity token with supported scopes if it should regain access.',
      });
    }
  }
  return {
    id: 'broad_identity_tokens',
    title: 'Identity tokens with broader permissions than needed',
    status: findings.length ? 'warn' : 'pass',
    findings,
  };
}

function checkIdleTokens(): SecurityCheckResult {
  return {
    id: 'idle_identity_tokens',
    title: 'Identity tokens unused for more than 30 days',
    status: 'skipped',
    findings: [],
    reason: 'The server does not record when an identity token was last used.',
  };
}

function isPlaceholderSecret(value: string): boolean {
  return /^change-me(?:-|$)/i.test(value.trim());
}

function checkAdminKeys(): SecurityCheckResult {
  const keys = [...config.apiKeys];
  const findings: SecurityFinding[] = [];
  if (keys.length > 2) {
    findings.push({
      check: 'admin_keys',
      severity: 'low',
      subject: 'API_KEYS',
      message: 'More than two admin keys are configured (' + keys.length + ').',
      remediation: 'Remove admin keys that are no longer used; keep one active key plus one for rotation.',
    });
  }
  const placeholders = keys.filter(isPlaceholderSecret).length;
  if (placeholders > 0) {
    findings.push({
      check: 'admin_keys',
      severity: 'high',
      subject: 'API_KEYS',
      message: placeholders + ' admin key(s) use a shipped example placeholder value.',
      remediation: 'Replace placeholder admin keys with long random values generated with openssl rand -hex 32.',
    });
  }
  const weak = keys.filter((key) => !isPlaceholderSecret(key) && key.length < MIN_ADMIN_KEY_LENGTH).length;
  if (weak > 0) {
    findings.push({
      check: 'admin_keys',
      severity: 'high',
      subject: 'API_KEYS',
      message: weak + ' admin key(s) are shorter than ' + MIN_ADMIN_KEY_LENGTH + ' characters.',
      remediation: 'Replace short admin keys with long random values.',
    });
  }
  return {
    id: 'admin_keys',
    title: 'Admin key count and strength',
    status: findings.length ? 'warn' : 'pass',
    findings,
  };
}

function secretFinding(
  check: string,
  name: string,
  value: string | undefined,
  missingSeverity: SecuritySeverity,
): SecurityFinding | null {
  if (!value) {
    return {
      check,
      severity: missingSeverity,
      subject: name,
      message: name + ' is not set explicitly.',
      remediation: 'Set ' + name + ' to a random value of at least ' + MIN_SIGNING_SECRET_LENGTH + ' characters.',
    };
  }
  if (isPlaceholderSecret(value)) {
    return {
      check,
      severity: 'high',
      subject: name,
      message: name + ' uses a shipped example placeholder value.',
      remediation: 'Replace ' + name + ' with a random value of at least ' + MIN_SIGNING_SECRET_LENGTH + ' characters.',
    };
  }
  if (value.length < MIN_SIGNING_SECRET_LENGTH) {
    return {
      check,
      severity: 'high',
      subject: name,
      message: name + ' is shorter than ' + MIN_SIGNING_SECRET_LENGTH + ' characters.',
      remediation: 'Replace ' + name + ' with a random value of at least ' + MIN_SIGNING_SECRET_LENGTH + ' characters.',
    };
  }
  return null;
}

function checkSigningSecrets(): SecurityCheckResult {
  const findings: SecurityFinding[] = [];
  const task = secretFinding(
    'signing_secrets',
    'TASK_SIGNING_SECRET',
    config.taskSigningSecretExplicit,
    'medium',
  );
  if (task) {
    if (!config.taskSigningSecretExplicit) {
      const effective = config.taskSigningSecret;
      if (isPlaceholderSecret(effective)) {
        task.severity = 'high';
        task.message =
          'TASK_SIGNING_SECRET is not set explicitly, and the fallback SMTP password uses a shipped example placeholder value.';
      } else if (effective.length < MIN_SIGNING_SECRET_LENGTH) {
        task.severity = 'high';
        task.message =
          'TASK_SIGNING_SECRET is not set explicitly, and the fallback SMTP password is shorter than ' +
          MIN_SIGNING_SECRET_LENGTH +
          ' characters.';
      } else {
        task.message =
          'TASK_SIGNING_SECRET is not set explicitly; task and notify signatures fall back to the SMTP password.';
      }
      task.remediation =
        'Set TASK_SIGNING_SECRET to a dedicated random value of at least 32 characters on a fresh instance before creating tasks or provisioning a lease journal. Do not change the effective signing key (TASK_SIGNING_SECRET, or SMTP_PASS while relying on the fallback) on an instance with an existing lease journal (it permanently latches as lease_journal_corrupt with no supported reseal) or persisted task messages (historical tasks will fail X-OA-Task-Stamp verification and outstanding signed task/notify cursors will become invalid) unless you explicitly accept losing historical task verification or reset state.';
    } else {
      task.remediation =
        'Do not rotate TASK_SIGNING_SECRET on an instance with a provisioned lease journal (it permanently latches as lease_journal_corrupt with no supported reseal). Even without a lease journal, rotating it invalidates persisted task X-OA-Task-Stamp verification and outstanding signed task/notify cursors; only replace it with a random value of at least 32 characters on a fresh instance or if you explicitly accept losing verification of historical tasks and cursors.';
    }
    if (config.webhooks.enabled && !config.webhooks.signingSecret) {
      task.remediation +=
        ' Because WEBHOOK_SIGNING_SECRET is unset, changing the effective task signing secret also changes all derived webhook signing keys; coordinate with receivers and use WEBHOOK_SIGNING_SECRET_PREVIOUS during the overlap window.';
    }
    findings.push(task);
  }
  if (config.webhooks.enabled) {
    const hook = secretFinding(
      'signing_secrets',
      'WEBHOOK_SIGNING_SECRET',
      config.webhooks.signingSecret,
      'medium',
    );
    if (hook) {
      if (!config.webhooks.signingSecret) {
        hook.message =
          'WEBHOOK_SIGNING_SECRET is not set; webhook signing keys are derived from TASK_SIGNING_SECRET.';
        hook.severity = 'low';
        hook.remediation =
          'Optional hardening: set a dedicated WEBHOOK_SIGNING_SECRET. This changes every derived webhook signing key, so coordinate with receivers and use WEBHOOK_SIGNING_SECRET_PREVIOUS during the overlap window.';
      } else {
        hook.remediation =
          'Replace WEBHOOK_SIGNING_SECRET with a random value of at least 32 characters. Because this changes every derived webhook signing key, coordinate with receivers and set WEBHOOK_SIGNING_SECRET_PREVIOUS during the overlap window.';
      }
      findings.push(hook);
    }
    const prev = config.webhooks.signingSecretPrevious;
    if (prev) {
      const prevFinding = secretFinding(
        'signing_secrets',
        'WEBHOOK_SIGNING_SECRET_PREVIOUS',
        prev,
        'low',
      );
      if (prevFinding) {
        prevFinding.remediation =
          'Remove WEBHOOK_SIGNING_SECRET_PREVIOUS once receivers have migrated to the current signing secret, or replace it with a strong random value if rotation is still in progress.';
        findings.push(prevFinding);
      }
    }
  }
  return {
    id: 'signing_secrets',
    title: 'Signing secrets present and strong',
    status: findings.length ? 'warn' : 'pass',
    findings,
  };
}

function checkMcpTransport(): SecurityCheckResult {
  const findings: SecurityFinding[] = [];
  const url = config.mcpPublicUrl;
  if (!url) {
    findings.push({
      check: 'mcp_transport',
      severity: 'low',
      subject: 'MCP_PUBLIC_URL',
      message: 'MCP_PUBLIC_URL is not set; OAuth metadata falls back to the request origin.',
      remediation: 'Set MCP_PUBLIC_URL to the public https:// base URL of the remote MCP endpoint.',
    });
  } else {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
        findings.push({
          check: 'mcp_transport',
          severity: 'high',
          subject: 'MCP_PUBLIC_URL',
          message: 'Remote MCP is advertised over plain HTTP on a non-loopback host.',
          remediation: 'Serve remote MCP over HTTPS and set MCP_PUBLIC_URL to the https:// URL.',
        });
      }
    } catch {
      findings.push({
        check: 'mcp_transport',
        severity: 'low',
        subject: 'MCP_PUBLIC_URL',
        message: 'MCP_PUBLIC_URL is not a valid URL.',
        remediation: 'Set MCP_PUBLIC_URL to a valid https:// URL.',
      });
    }
  }
  return {
    id: 'mcp_transport',
    title: 'Remote MCP transport uses HTTPS',
    status: findings.length ? 'warn' : 'pass',
    findings,
  };
}

interface ReadOnlyWebhookRecord {
  id: string;
  state: string;
  disabledReason?: string;
  consecutiveFailures: number;
}

function readWebhooksReadOnly(): ReadOnlyWebhookRecord[] {
  const storeFile = join(config.dataDir, 'webhooks.json');
  const failClosedFile = join(config.dataDir, 'webhooks.json.failclosed');
  if (existsSync(failClosedFile)) {
    throw new Error('webhook_store_failclosed');
  }
  if (!existsSync(storeFile)) return [];
  const parsed = JSON.parse(readFileSync(storeFile, 'utf8')) as {
    schemaVersion?: unknown;
    webhooks?: unknown;
  };
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1 || !Array.isArray(parsed.webhooks)) {
    throw new Error('webhook_store_corrupt');
  }
  const records: ReadOnlyWebhookRecord[] = [];
  for (const item of parsed.webhooks) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('webhook_store_corrupt');
    }
    const r = item as Record<string, unknown>;
    if (
      typeof r.id !== 'string' ||
      !r.id.startsWith('whk_') ||
      typeof r.url !== 'string' ||
      typeof r.address !== 'string' ||
      !Array.isArray(r.events) ||
      typeof r.contentScope !== 'string' ||
      typeof r.secretSalt !== 'string' ||
      typeof r.createdAt !== 'string' ||
      typeof r.state !== 'string' ||
      typeof r.consecutiveFailures !== 'number'
    ) {
      throw new Error('webhook_store_corrupt');
    }
    records.push({
      id: r.id,
      state: r.state,
      disabledReason: typeof r.disabledReason === 'string' ? r.disabledReason : undefined,
      consecutiveFailures: r.consecutiveFailures,
    });
  }
  return records;
}

function checkFailingWebhooks(): SecurityCheckResult {
  const findings: SecurityFinding[] = [];
  if (config.webhooks.enabled) {
    let hooks: ReadOnlyWebhookRecord[];
    try {
      hooks = readWebhooksReadOnly();
    } catch {
      findings.push({
        check: 'failing_webhooks',
        severity: 'high',
        subject: 'webhooks.json',
        message: 'Webhook store is unreadable or fail-closed; webhook delivery health could not be inspected.',
        remediation: 'Inspect and repair webhooks.json before restarting or re-enabling webhooks.',
      });
      return {
        id: 'failing_webhooks',
        title: 'Webhooks failing for a long time',
        status: 'warn',
        findings,
      };
    }
    for (const hook of hooks) {
      if (hook.state === 'disabled' && hook.disabledReason === 'threshold') {
        findings.push({
          check: 'failing_webhooks',
          severity: 'medium',
          subject: hook.id,
          message: 'Webhook was disabled automatically after repeated delivery failures.',
          remediation: 'Fix the receiver, then re-enable or delete the webhook.',
        });
      } else if (hook.state === 'disabled' && hook.disabledReason === 'refused') {
        findings.push({
          check: 'failing_webhooks',
          severity: 'medium',
          subject: hook.id,
          message: 'Webhook was disabled because delivery was refused by the outbound security guard.',
          remediation: 'Review the receiver URL and the private-target policy before re-enabling it.',
        });
      } else if (hook.consecutiveFailures >= WEBHOOK_FAILING_THRESHOLD) {
        findings.push({
          check: 'failing_webhooks',
          severity: 'low',
          subject: hook.id,
          message: 'Webhook has ' + hook.consecutiveFailures + ' consecutive delivery failures.',
          remediation: 'Check that the receiver is reachable and accepts signed deliveries.',
        });
      }
    }
  }
  return {
    id: 'failing_webhooks',
    title: 'Webhooks failing for a long time',
    status: findings.length ? 'warn' : 'pass',
    findings,
  };
}

export function runSecurityChecks(now: Date = new Date()): SecurityReport {
  const checks = [
    checkBroadTokens(),
    checkIdleTokens(),
    checkAdminKeys(),
    checkSigningSecrets(),
    checkMcpTransport(),
    checkFailingWebhooks(),
  ];
  const summary: Record<SecuritySeverity, number> = { high: 0, medium: 0, low: 0 };
  for (const check of checks) {
    for (const finding of check.findings) summary[finding.severity] += 1;
  }
  const penalty =
    summary.high * SEVERITY_PENALTY.high +
    summary.medium * SEVERITY_PENALTY.medium +
    summary.low * SEVERITY_PENALTY.low;
  const score = Math.max(0, 100 - penalty);
  const grade = score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : score >= 40 ? 'D' : 'F';
  return { checkedAt: now.toISOString(), score, grade, summary, checks };
}

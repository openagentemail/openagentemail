import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DOMAIN = 'test.example';
process.env.API_KEYS = 'admin-key';
process.env.IMAP_USER = 'agent@test.example';
process.env.IMAP_PASS = 'imap-secret';
process.env.SMTP_USER = 'agent@test.example';
process.env.SMTP_PASS = 'smtp-secret';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'oae-sendlog-'));
process.env.TASK_SIGNING_SECRET = 'send-log-test-secret';

const { afterEach, beforeEach, describe, expect, test } = await import('bun:test');
const {
  SEND_LOG_EMAIL_MAX_LEN,
  SEND_LOG_RETENTION_MS,
  appendSendLog,
  compactSendLog,
  querySendLog,
  resetSendLogForTests,
  sendLogInspectCountForTests,
  sendLogPathForTests,
  setSendLogCapsForTests,
  setSendLogDirFsyncHookForTests,
  setSendLogNowForTests,
  setSendLogPersistHookForTests,
} = await import('../src/lib/send-log.ts');
const { setSendIdempotencyCapForTests } = await import('../src/lib/send-idempotency.ts');

function seed(partial: {
  from?: string;
  to?: string[];
  subject?: string;
  result?: 'queued' | 'failed';
  error?: string;
  source?: 'api' | 'mcp';
  messageId?: string | null;
  senderCreatedAt?: string;
  rateLimitAt?: string;
} = {}) {
  return appendSendLog({
    from: partial.from ?? 'fox@test.example',
    to: partial.to ?? ['owl@example.net'],
    subject: partial.subject ?? 'hello',
    result: partial.result ?? 'queued',
    error: partial.error,
    source: partial.source ?? 'api',
    messageId: partial.messageId === undefined ? '<m@test.example>' : partial.messageId,
    senderCreatedAt: partial.senderCreatedAt,
    rateLimitAt: partial.rateLimitAt,
  });
}

beforeEach(() => {
  resetSendLogForTests();
});

afterEach(() => {
  resetSendLogForTests();
  setSendIdempotencyCapForTests(null);
});

describe('send-log store', () => {
  test('append writes one schema row without body or token', async () => {
    const row = await seed({
      subject: 'Ship it',
      messageId: '<out@test.example>',
      source: 'mcp',
    });
    expect(row.id).toMatch(/^snd_/);
    expect(row.result).toBe('queued');
    expect(row.source).toBe('mcp');
    const text = readFileSync(sendLogPathForTests(), 'utf8');
    expect(text).not.toContain('body-secret');
    expect(text).not.toContain('oa_');
    expect(text).not.toContain('"text"');
    expect(text).not.toContain('"html"');
    expect(text).not.toContain('"token"');
    expect(JSON.parse(text.trim()).subject).toBe('Ship it');
    expect(statSync(sendLogPathForTests()).mode & 0o777).toBe(0o600);
  });

  test('#390 只落显式 autoReply true，旧行和 false 没有该字段', async () => {
    setSendLogNowForTests(() => Date.parse('2026-08-14T12:00:00.000Z'));
    const yes = await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'yes',
      result: 'queued',
      source: 'api',
      autoReply: true,
    });
    const no = await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'no',
      result: 'failed',
      error: 'smtp_error',
      source: 'api',
      autoReply: false,
    });
    const omit = await seed({ subject: 'omit' });
    expect(yes.autoReply).toBe(true);
    expect(no).not.toHaveProperty('autoReply');
    expect(omit).not.toHaveProperty('autoReply');
    const text = readFileSync(sendLogPathForTests(), 'utf8');
    expect(text).not.toContain('"text"');
    expect(text).not.toContain('"html"');
    expect(text).not.toContain('"token"');
    expect(text).not.toContain('"headers"');
    const page = await querySendLog({ limit: 20 });
    expect(page.items.find((row) => row.subject === 'yes')?.autoReply).toBe(true);
    expect(page.items.find((row) => row.subject === 'no')).not.toHaveProperty('autoReply');
    const base = {
      schemaVersion: 1,
      sentAt: '2026-08-14T00:00:00.000Z',
      from: 'fox@test.example',
      to: ['owl@example.net'],
      messageId: null,
      result: 'queued',
      source: 'api',
    };
    writeFileSync(
      sendLogPathForTests(),
      `${JSON.stringify({ ...base, id: 'snd_histfalse00000000000000', subject: 'old-false', autoReply: false })}\n${JSON.stringify({ ...base, id: 'snd_histomit000000000000000', subject: 'old-omit' })}\n`,
      { mode: 0o600 },
    );
    const old = await querySendLog({ limit: 20 });
    expect(old.items.find((row) => row.subject === 'old-false')).not.toHaveProperty('autoReply');
    expect(old.items.find((row) => row.subject === 'old-omit')).not.toHaveProperty('autoReply');
  });
  test('failed row stores stable error code only', async () => {
    const row = await seed({ result: 'failed', error: 'smtp_error', messageId: null });
    expect(row.result).toBe('failed');
    expect(row.error).toBe('smtp_error');
    expect(row.messageId).toBeNull();
    expect(row).not.toHaveProperty('failureKind');
  });

  test('failureKind 往返并在压缩后保留，非法值丢掉且不拒行', async () => {
    const smtp = await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'smtp',
      result: 'failed',
      error: 'smtp_error',
      source: 'api',
      failureKind: 'smtp_response',
    });
    const local = await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'local',
      result: 'failed',
      error: 'smtp_error',
      source: 'api',
      failureKind: 'local',
    });
    const queued = await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'queued',
      result: 'queued',
      source: 'api',
      failureKind: 'smtp_response',
    });
    const limited = await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'limited',
      result: 'failed',
      error: 'rate_limited',
      source: 'api',
    });
    expect(smtp.failureKind).toBe('smtp_response');
    expect(local.failureKind).toBe('local');
    expect(queued).not.toHaveProperty('failureKind');
    expect(limited).not.toHaveProperty('failureKind');
    await compactSendLog();
    const kept = await querySendLog({ limit: 20 });
    expect(kept.items.find((row) => row.subject === 'smtp')?.failureKind).toBe('smtp_response');
    expect(kept.items.find((row) => row.subject === 'local')?.failureKind).toBe('local');
    expect(kept.items.find((row) => row.subject === 'queued')).not.toHaveProperty('failureKind');
    expect(kept.items.find((row) => row.subject === 'limited')).not.toHaveProperty('failureKind');

    const sentAt = new Date().toISOString();
    const oldSentAt = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    const base = {
      schemaVersion: 1,
      sentAt,
      from: 'fox@test.example',
      to: ['owl@example.net'],
      messageId: null,
      source: 'api',
    };
    writeFileSync(
      sendLogPathForTests(),
      [
        {
          ...base,
          id: 'snd_fk_old000000000000000001',
          subject: 'old',
          sentAt: oldSentAt,
          result: 'queued',
        },
        {
          ...base,
          id: 'snd_fk_bogus0000000000000001',
          subject: 'bogus',
          result: 'failed',
          error: 'smtp_error',
          failureKind: 'nope',
        },
        {
          ...base,
          id: 'snd_fk_kept00000000000000002',
          subject: 'kept',
          result: 'failed',
          error: 'smtp_error',
          failureKind: 'smtp_response',
        },
        {
          ...base,
          id: 'snd_fk_queued000000000000003',
          subject: 'queued-kind',
          result: 'queued',
          failureKind: 'local',
        },
        {
          ...base,
          id: 'snd_fk_num000000000000000004',
          subject: 'numeric-kind',
          result: 'failed',
          error: 'smtp_error',
          failureKind: 1,
        },
      ].map((row) => `${JSON.stringify(row)}\n`).join(''),
      { mode: 0o600 },
    );
    const parsed = await querySendLog({ limit: 20 });
    expect(parsed.items).toHaveLength(4);
    expect(parsed.items.find((row) => row.subject === 'bogus')).not.toHaveProperty('failureKind');
    expect(parsed.items.find((row) => row.subject === 'kept')?.failureKind).toBe('smtp_response');
    expect(parsed.items.find((row) => row.subject === 'queued-kind')).not.toHaveProperty('failureKind');
    expect(parsed.items.find((row) => row.subject === 'numeric-kind')).not.toHaveProperty('failureKind');
    // 没东西可丢时压缩不重写。放一行过期记录，迫使按解析结果落盘。
    const compacted = await compactSendLog();
    expect(compacted.dropped).toBe(1);
    const text = readFileSync(sendLogPathForTests(), 'utf8');
    expect(text).toContain('"failureKind":"smtp_response"');
    expect(text).not.toContain('nope');
    expect(text).not.toContain('"failureKind":"local"');
    expect(text).not.toContain('"failureKind":1');
    const again = await querySendLog({ limit: 20 });
    expect(again.items.find((row) => row.subject === 'kept')?.failureKind).toBe('smtp_response');
    expect(again.items.find((row) => row.subject === 'bogus')?.result).toBe('failed');
  });

  test('rateLimitAt 往返，非法值丢掉且不拒行', async () => {
    const admitted = '2026-10-26T05:00:00.000Z';
    const queued = await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'slot',
      result: 'queued',
      source: 'api',
      rateLimitAt: admitted,
    });
    const smtp = await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'smtp-slot',
      result: 'failed',
      error: 'smtp_error',
      source: 'api',
      failureKind: 'smtp_response',
      rateLimitAt: admitted,
    });
    const local = await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'local-slot',
      result: 'failed',
      error: 'smtp_error',
      source: 'api',
      failureKind: 'local',
      rateLimitAt: admitted,
    });
    const limited = await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'limited-slot',
      result: 'failed',
      error: 'rate_limited',
      source: 'api',
      rateLimitAt: admitted,
    });
    expect(queued.rateLimitAt).toBe(admitted);
    expect(queued.sentAt).not.toBe(admitted);
    expect(smtp.rateLimitAt).toBe(admitted);
    expect(local).not.toHaveProperty('rateLimitAt');
    expect(limited).not.toHaveProperty('rateLimitAt');
    const written = await querySendLog({ limit: 20 });
    expect(written.items.find((row) => row.subject === 'slot')?.rateLimitAt).toBe(admitted);
    expect(written.items.find((row) => row.subject === 'slot')?.sentAt).toBe(queued.sentAt);

    const sentAt = new Date().toISOString();
    const base = {
      schemaVersion: 1,
      sentAt,
      from: 'fox@test.example',
      to: ['owl@example.net'],
      messageId: null,
      source: 'api',
    };
    writeFileSync(
      sendLogPathForTests(),
      [
        {
          ...base,
          id: 'snd_rl_ok000000000000000001',
          subject: 'ok',
          result: 'queued',
          rateLimitAt: admitted,
        },
        {
          ...base,
          id: 'snd_rl_bad00000000000000002',
          subject: 'bad',
          result: 'queued',
          rateLimitAt: 'not-a-time',
        },
        {
          ...base,
          id: 'snd_rl_long0000000000000003',
          subject: 'long',
          result: 'queued',
          rateLimitAt: `${admitted}${'x'.repeat(64)}`,
        },
        {
          ...base,
          id: 'snd_rl_num00000000000000004',
          subject: 'num',
          result: 'queued',
          rateLimitAt: 1,
        },
      ].map((row) => `${JSON.stringify(row)}\n`).join(''),
      { mode: 0o600 },
    );
    const parsed = await querySendLog({ limit: 20 });
    expect(parsed.items).toHaveLength(4);
    expect(parsed.items.find((row) => row.subject === 'ok')?.rateLimitAt).toBe(admitted);
    expect(parsed.items.find((row) => row.subject === 'ok')?.sentAt).toBe(sentAt);
    expect(parsed.items.find((row) => row.subject === 'bad')).not.toHaveProperty('rateLimitAt');
    expect(parsed.items.find((row) => row.subject === 'bad')?.sentAt).toBe(sentAt);
    expect(parsed.items.find((row) => row.subject === 'long')).not.toHaveProperty('rateLimitAt');
    expect(parsed.items.find((row) => row.subject === 'num')).not.toHaveProperty('rateLimitAt');
  });

  test('幂等哈希往返，非法值丢掉，原始键不落盘', async () => {
    const keyHash = 'a'.repeat(64);
    const requestHash = 'b'.repeat(64);
    const rawKey = 'Idem-Key/Not-Hex!';
    const queued = await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'idem-ok',
      result: 'queued',
      source: 'api',
      messageId: '<idem@test.example>',
      idempotencyKeyHash: keyHash,
      requestHash,
    });
    expect(queued.idempotencyKeyHash).toBe(keyHash);
    expect(queued.requestHash).toBe(requestHash);
    const bogus = await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'idem-bad',
      result: 'queued',
      source: 'api',
      idempotencyKeyHash: rawKey,
      requestHash: 'B'.repeat(64),
    });
    expect(bogus).not.toHaveProperty('idempotencyKeyHash');
    expect(bogus).not.toHaveProperty('requestHash');
    const text = readFileSync(sendLogPathForTests(), 'utf8');
    expect(text).toContain(`"idempotencyKeyHash":"${keyHash}"`);
    expect(text).toContain(`"requestHash":"${requestHash}"`);
    expect(text).not.toContain(rawKey);
    expect(text).not.toContain('"idempotencyKey"');
    const page = await querySendLog({ limit: 20 });
    expect(page.items.find((row) => row.subject === 'idem-ok')).toMatchObject({
      idempotencyKeyHash: keyHash,
      requestHash,
    });
    expect(page.items.find((row) => row.subject === 'idem-bad')).not.toHaveProperty('idempotencyKeyHash');
  });

  test('query hard-clamps to 30 days', async () => {
    const now = Date.parse('2026-08-14T12:00:00.000Z');
    setSendLogNowForTests(() => now - SEND_LOG_RETENTION_MS - 60_000);
    await seed({ subject: 'old' });
    setSendLogNowForTests(() => now);
    await seed({ subject: 'fresh' });
    const page = await querySendLog({ limit: 20 });
    expect(page.items.map((row) => row.subject)).toEqual(['fresh']);
  });

  test('compact drops rows older than 30 days', async () => {
    const now = Date.parse('2026-08-14T12:00:00.000Z');
    setSendLogNowForTests(() => now - SEND_LOG_RETENTION_MS - 1);
    await seed({ subject: 'gone' });
    setSendLogNowForTests(() => now);
    await seed({ subject: 'kept' });
    const result = await compactSendLog();
    expect(result.dropped).toBe(1);
    expect(result.kept).toBe(1);
    const page = await querySendLog({ limit: 20 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.subject).toBe('kept');
  });

  test('pagination cursor is bound to address filter', async () => {
    await seed({ from: 'fox@test.example', subject: 'a' });
    await seed({ from: 'fox@test.example', subject: 'b' });
    await seed({ from: 'owl@test.example', subject: 'c' });
    const first = await querySendLog({ address: 'fox@test.example', limit: 20 });
    expect(first.items).toHaveLength(2);
    const page = await querySendLog({ address: 'fox@test.example', limit: 1 });
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBeTruthy();
    const next = await querySendLog({
      address: 'fox@test.example',
      limit: 1,
      cursor: page.nextCursor!,
    });
    expect(next.items).toHaveLength(1);
    expect(next.items[0]?.id).not.toBe(page.items[0]?.id);
    await expect(
      querySendLog({ address: 'owl@test.example', limit: 1, cursor: page.nextCursor! }),
    ).rejects.toMatchObject({ code: 'invalid_cursor' });
  });

  test('disk-full persist hook surfaces persist error and leaves no secret', async () => {
    setSendLogPersistHookForTests(() => {
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    });
    await expect(seed({ subject: 'no-space' })).rejects.toMatchObject({
      code: 'send_log_persist_failed',
    });
    setSendLogPersistHookForTests(null);
  });

  test('readonly data dir append fails closed without writing a body', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oae-sendlog-ro-'));
    const prev = process.env.DATA_DIR;
    process.env.DATA_DIR = dir;
    // config.dataDir 已在 import 时钉死；这里改目录 mode 模拟只读失败路径用 persist hook。
    process.env.DATA_DIR = prev;
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o500);
    setSendLogPersistHookForTests(() => {
      throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    });
    await expect(seed()).rejects.toMatchObject({ code: 'send_log_persist_failed' });
    chmodSync(dir, 0o700);
    setSendLogPersistHookForTests(null);
  });

  test('middle corrupt fail-closes query', async () => {
    await seed({ subject: 'ok' });
    writeFileSync(sendLogPathForTests(), '{"schemaVersion":1}\nnot-json\n', { mode: 0o600 });
    await expect(querySendLog({ limit: 20 })).rejects.toMatchObject({ code: 'send_log_corrupt' });
  });

  test('dir fsync failure on compact rolls back dropped rows', async () => {
    const now = Date.parse('2026-08-14T12:00:00.000Z');
    setSendLogNowForTests(() => now - SEND_LOG_RETENTION_MS - 1);
    await seed({ subject: 'old-keep-on-fail' });
    setSendLogNowForTests(() => now);
    await seed({ subject: 'new' });
    let blows = 0;
    setSendLogDirFsyncHookForTests(() => {
      blows += 1;
      // 只打第一次目录 fsync，让 bak 换回后的第二次 fsync 成功，才能断言磁盘回到旧态。
      if (blows === 1) {
        throw Object.assign(new Error('EIO: dir fsync'), { code: 'EIO' });
      }
    });
    await expect(compactSendLog()).rejects.toBeTruthy();
    setSendLogDirFsyncHookForTests(null);
    // bak+rename 回滚：活文件不得被 truncate；旧行必须还在盘上。
    const disk = readFileSync(sendLogPathForTests(), 'utf8');
    expect(disk).toContain('old-keep-on-fail');
    expect(disk).toContain('new');
    const page = await querySendLog({ limit: 20 });
    expect(page.items.map((row) => row.subject)).toEqual(['new']);
  });

  test('oversized address is clipped and never writes a giant line', async () => {
    const huge = `${'a'.repeat(400)}@example.net`;
    const row = await seed({ from: huge, to: [huge] });
    expect(row.from.length).toBeLessThanOrEqual(SEND_LOG_EMAIL_MAX_LEN);
    expect(row.to[0]?.length).toBeLessThanOrEqual(SEND_LOG_EMAIL_MAX_LEN);
    const disk = readFileSync(sendLogPathForTests(), 'utf8');
    expect(disk.length).toBeLessThan(2000);
    expect(disk).not.toContain('a'.repeat(400));
  });

  test('parseRecord rejects a giant from on disk as corrupt', async () => {
    const giant = `${'b'.repeat(400)}@x.example`;
    writeFileSync(
      sendLogPathForTests(),
      `${JSON.stringify({
        schemaVersion: 1,
        id: 'snd_deadbeefdeadbeefdeadbeef',
        sentAt: '2026-08-14T00:00:00.000Z',
        from: giant,
        to: ['owl@example.net'],
        subject: 'x',
        messageId: null,
        result: 'queued',
        source: 'api',
      })}\n`,
      { mode: 0o600 },
    );
    await expect(querySendLog({ limit: 20 })).rejects.toMatchObject({ code: 'send_log_corrupt' });
  });

  test('hard cap drop-oldest on append and compact by size', async () => {
    setSendLogCapsForTests({ rows: 3, bytes: 8 * 1024 * 1024 });
    let t = Date.parse('2026-08-14T12:00:00.000Z');
    setSendLogNowForTests(() => t);
    await seed({ subject: 'one' });
    t += 1000;
    await seed({ subject: 'two' });
    t += 1000;
    await seed({ subject: 'three' });
    t += 1000;
    await seed({ subject: 'four' });
    const page = await querySendLog({ limit: 20 });
    expect(page.items.map((row) => row.subject)).toEqual(['four', 'three', 'two']);
    setSendLogCapsForTests({ rows: 10_000, bytes: 80 });
    const compact = await compactSendLog();
    expect(compact.kept).toBeLessThan(3);
    expect(compact.dropped).toBeGreaterThan(0);
  });

  test('trim keeps in-window keyed rows and drops other old rows first', async () => {
    const now = Date.parse('2026-10-28T12:00:00.000Z');
    const keyHash = 'ab'.repeat(32);
    const requestHash = 'cd'.repeat(32);
    const line = (
      subject: string,
      messageId: string,
      hashes?: { idempotencyKeyHash: string; requestHash: string },
    ) =>
      appendSendLog({
        from: 'fox@test.example',
        to: ['owl@example.net'],
        subject,
        result: 'queued',
        source: 'api',
        messageId,
        ...hashes,
      });
    setSendLogNowForTests(() => now - 25 * 60 * 60 * 1000);
    await line('expired-key', '<old@test>', { idempotencyKeyHash: keyHash, requestHash });
    setSendLogNowForTests(() => now);
    await line('keyed-keep', '<keep@test>', { idempotencyKeyHash: keyHash, requestHash });
    await line('plain-old', '<plain@test>');
    setSendLogCapsForTests({ rows: 2 });
    await line('plain-new', '<new@test>');
    const subjects = (await querySendLog({ limit: 20 })).items.map((row) => row.subject);
    expect(subjects).toContain('keyed-keep');
    expect(subjects).toContain('plain-new');
    expect(subjects).not.toContain('plain-old');
    expect(subjects).not.toContain('expired-key');
  });

  test('idempotency trim keeps only the newest rows up to the table cap', async () => {
    const now = Date.parse('2026-10-28T12:00:00.000Z');
    setSendIdempotencyCapForTests(1);
    setSendLogNowForTests(() => now);
    await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'keyed-old',
      result: 'queued',
      source: 'api',
      messageId: '<old@test>',
      idempotencyKeyHash: 'ab'.repeat(32),
      requestHash: 'cd'.repeat(32),
    });
    setSendLogNowForTests(() => now + 1000);
    await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'keyed-new',
      result: 'queued',
      source: 'api',
      messageId: '<new-key@test>',
      idempotencyKeyHash: 'ef'.repeat(32),
      requestHash: '12'.repeat(32),
    });
    setSendLogCapsForTests({ rows: 2 });
    setSendLogNowForTests(() => now + 2000);
    await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'plain-new',
      result: 'queued',
      source: 'api',
      messageId: '<plain@test>',
    });
    const subjects = (await querySendLog({ limit: 20 })).items.map((row) => row.subject);
    expect(subjects).toContain('keyed-new');
    expect(subjects).toContain('plain-new');
    expect(subjects).not.toContain('keyed-old');
  });

  test('byte cap drops unkeyed rows before in-window keyed rows', async () => {
    const now = Date.parse('2026-10-28T12:00:00.000Z');
    setSendLogNowForTests(() => now);
    await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'keyed-keep',
      result: 'queued',
      source: 'api',
      messageId: '<keep@test>',
      idempotencyKeyHash: 'ab'.repeat(32),
      requestHash: 'cd'.repeat(32),
    });
    await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'x'.repeat(400),
      result: 'queued',
      source: 'api',
      messageId: '<fat@test>',
    });
    const lines = readFileSync(sendLogPathForTests(), 'utf8').split('\n').filter(Boolean);
    const keyedLine = lines.find((line) => line.includes('keyed-keep'));
    const fatLine = lines.find((line) => line.includes('x'.repeat(40)));
    expect(keyedLine).toBeTruthy();
    expect(fatLine).toBeTruthy();
    const keyedBytes = Buffer.byteLength(`${keyedLine}\n`);
    const fatBytes = Buffer.byteLength(`${fatLine}\n`);
    setSendLogCapsForTests({ rows: 100, bytes: keyedBytes + fatBytes - 1 });
    await appendSendLog({
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'plain-new',
      result: 'queued',
      source: 'api',
      messageId: '<new@test>',
    });
    const subjects = (await querySendLog({ limit: 20 })).items.map((row) => row.subject);
    expect(subjects).toContain('keyed-keep');
    expect(subjects).toContain('plain-new');
    expect(subjects.some((subject) => subject.startsWith('xxx'))).toBe(false);
  });

  test('byte cap still drops unkeyed rows before protected rows, then the oldest protected row', async () => {
    const now = Date.parse('2026-10-28T12:00:00.000Z');
    const keyed = (subject: string, messageId: string, keyHex: string) =>
      appendSendLog({
        from: 'fox@test.example',
        to: ['owl@example.net'],
        subject,
        result: 'queued',
        source: 'api',
        messageId,
        idempotencyKeyHash: keyHex,
        requestHash: 'cd'.repeat(32),
      });
    const plain = (subject: string, messageId: string) =>
      appendSendLog({
        from: 'fox@test.example',
        to: ['owl@example.net'],
        subject,
        result: 'queued',
        source: 'api',
        messageId,
      });
    setSendLogNowForTests(() => now);
    await keyed('p1', '<p1@test>', 'ab'.repeat(32));
    setSendLogNowForTests(() => now + 1000);
    await plain('u1', '<u1@test>');
    setSendLogNowForTests(() => now + 2000);
    await keyed('p2', '<p2@test>', 'ef'.repeat(32));
    setSendLogNowForTests(() => now + 3000);
    await plain('u2', '<u2@test>');
    const lines = readFileSync(sendLogPathForTests(), 'utf8').split('\n').filter(Boolean);
    const wire = (subject: string) => {
      const line = lines.find((row) => row.includes(`"subject":"${subject}"`));
      if (!line) throw new Error(`missing ${subject}`);
      return Buffer.byteLength(`${line}\n`);
    };
    // 新行的 id 长度固定，其余字段也固定，字节数可以事先算准。
    const appendedAt = now + 4000;
    const newLine = `${JSON.stringify({
      schemaVersion: 1,
      id: 'snd_0123456789abcdef01234567',
      sentAt: new Date(appendedAt).toISOString(),
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'n',
      messageId: '<n@test>',
      result: 'queued',
      source: 'api',
    })}\n`;
    const newBytes = Buffer.byteLength(newLine);
    // 刚好放下 p2 和即将追加的新行。两条无键行先被丢掉；仍超限时再丢最旧的受保护行 p1。
    setSendLogCapsForTests({ rows: 100, bytes: wire('p2') + newBytes });
    setSendLogNowForTests(() => appendedAt);
    await plain('n', '<n@test>');
    expect((await querySendLog({ limit: 20 })).items.map((row) => row.subject)).toEqual(['n', 'p2']);
  });

  test('torn trailing line is isolated without fail-closing the log', async () => {
    // 夹具行 sentAt 固定 2026-08-14T00:00:00Z；钉测试时钟，使该行落在 30 天保留窗内后再 seed/query。
    const now = Date.parse('2026-08-14T12:00:00.000Z');
    setSendLogNowForTests(() => now);
    const good = JSON.stringify({
      schemaVersion: 1,
      id: 'snd_aaaaaaaaaaaaaaaaaaaaaaaa',
      sentAt: '2026-08-14T00:00:00.000Z',
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'complete',
      messageId: null,
      result: 'queued',
      source: 'api',
    });
    writeFileSync(sendLogPathForTests(), `${good}\n{"schemaVersion":1,"id":"snd_torn`, { mode: 0o600 });
    const before = sendLogInspectCountForTests();
    await seed({ subject: 'after-torn' });
    expect(sendLogInspectCountForTests()).toBe(before);
    const page = await querySendLog({ limit: 20 });
    expect(page.items.map((row) => row.subject).sort()).toEqual(['after-torn', 'complete']);
    expect(readFileSync(`${sendLogPathForTests()}.partial`, 'utf8')).toContain('snd_torn');
  });

  test('complete last line missing newline is kept then appended', async () => {
    // 夹具行 sentAt 固定 2026-08-14T00:00:00Z；钉测试时钟，使该行落在 30 天保留窗内后再 seed/query。
    const now = Date.parse('2026-08-14T12:00:00.000Z');
    setSendLogNowForTests(() => now);
    const good = JSON.stringify({
      schemaVersion: 1,
      id: 'snd_bbbbbbbbbbbbbbbbbbbbbbbb',
      sentAt: '2026-08-14T00:00:00.000Z',
      from: 'fox@test.example',
      to: ['owl@example.net'],
      subject: 'no-nl',
      messageId: null,
      result: 'queued',
      source: 'api',
    });
    writeFileSync(sendLogPathForTests(), good, { mode: 0o600 });
    await seed({ subject: 'next' });
    const page = await querySendLog({ limit: 20 });
    expect(page.items.map((row) => row.subject).sort()).toEqual(['next', 'no-nl']);
  });

  test('append hot path does not full-reparse as the file grows', async () => {
    // 夹具行 sentAt 固定 2026-08-14T00:00:00Z；钉测试时钟，避免 30 天保留窗滤掉预置行。
    const now = Date.parse('2026-08-14T12:00:00.000Z');
    setSendLogNowForTests(() => now);
    const lines = Array.from({ length: 80 }, (_, i) =>
      JSON.stringify({
        schemaVersion: 1,
        id: `snd_${i.toString(16).padStart(24, '0')}`,
        sentAt: '2026-08-14T00:00:00.000Z',
        from: 'fox@test.example',
        to: ['owl@example.net'],
        subject: `pre-${i}`,
        messageId: null,
        result: 'queued',
        source: 'api',
      }),
    ).join('\n') + '\n';
    writeFileSync(sendLogPathForTests(), lines, { mode: 0o600 });
    const before = sendLogInspectCountForTests();
    await seed({ subject: 'hot' });
    await seed({ subject: 'hot-2' });
    expect(sendLogInspectCountForTests()).toBe(before);
    const page = await querySendLog({ limit: 20 });
    expect(page.items.some((row) => row.subject === 'hot-2')).toBe(true);
    expect(sendLogInspectCountForTests()).toBeGreaterThan(before);
  });

  test('first-create dir fsync failure fails persist and leaves no file', async () => {
    setSendLogDirFsyncHookForTests(() => {
      throw Object.assign(new Error('EIO: dir fsync'), { code: 'EIO' });
    });
    await expect(seed({ subject: 'new-file' })).rejects.toMatchObject({
      code: 'send_log_persist_failed',
    });
    setSendLogDirFsyncHookForTests(null);
    expect(existsSync(sendLogPathForTests())).toBe(false);
  });

  test('dest missing with leftover bak is restored instead of empty log', async () => {
    await seed({ subject: 'keep-me' });
    const dest = sendLogPathForTests();
    const bak = `${dest}.bak`;
    const { renameSync } = await import('node:fs');
    renameSync(dest, bak);
    const page = await querySendLog({ limit: 20 });
    expect(page.items[0]?.subject).toBe('keep-me');
    expect(readFileSync(dest, 'utf8')).toContain('keep-me');
  });
});

describe('querySendLog address and incarnation filters', () => {
  test('an over-long address does not match a different sender via clipping', async () => {
    const stored = 'a'.repeat(63) + '@' + 'x'.repeat(182) + '.example';
    expect(stored.length).toBeLessThanOrEqual(SEND_LOG_EMAIL_MAX_LEN);
    await seed({ from: stored });
    const exact = await querySendLog({ address: stored, limit: 20 });
    expect(exact.items).toHaveLength(1);
    const overLong = stored + 'x'.repeat(SEND_LOG_EMAIL_MAX_LEN);
    expect(overLong.length).toBeGreaterThan(SEND_LOG_EMAIL_MAX_LEN);
    expect(overLong.slice(0, SEND_LOG_EMAIL_MAX_LEN)).toBe(stored);
    const clipped = await querySendLog({ address: overLong, limit: 20 });
    expect(clipped.items).toEqual([]);
  });

  test('notBeforeMs hides rows admitted before the instant and ambiguous legacy rows', async () => {
    const old = await seed({
      from: 'reborn@test.example',
      subject: 'old',
      rateLimitAt: new Date(Date.now() - 10_000).toISOString(),
    });
    const boundary = Date.now() - 5_000;
    const ambiguousLegacy = await seed({
      from: 'reborn@test.example',
      subject: 'ambiguous-no-admission-ts',
    });
    const fresh = await seed({
      from: 'reborn@test.example',
      subject: 'new',
      rateLimitAt: new Date(boundary + 1_000).toISOString(),
    });
    const all = await querySendLog({ address: 'reborn@test.example', limit: 20 });
    expect(all.items.map((row) => row.id).sort()).toEqual([old.id, ambiguousLegacy.id, fresh.id].sort());
    const filtered = await querySendLog({ address: 'reborn@test.example', limit: 20, notBeforeMs: boundary });
    expect(filtered.items.map((row) => row.id)).toEqual([fresh.id]);
  });

  test('incarnation mismatch hides an in-flight row logged after recreation', async () => {
    const oldIncarnation = new Date(Date.now() - 10_000).toISOString();
    const newIncarnation = new Date(Date.now() - 5_000).toISOString();
    // Row authorized by oldIncarnation, appended after newIncarnation was created
    const inFlight = await seed({
      from: 'inflight@test.example',
      subject: 'old-inflight',
      senderCreatedAt: oldIncarnation,
    });
    const current = await seed({
      from: 'inflight@test.example',
      subject: 'current',
      senderCreatedAt: newIncarnation,
    });
    const filtered = await querySendLog({
      address: 'inflight@test.example',
      limit: 20,
      notBeforeMs: Date.parse(newIncarnation),
      incarnation: newIncarnation,
    });
    expect(filtered.items.map((row) => row.id)).toEqual([current.id]);
    expect(filtered.items.map((row) => row.id)).not.toContain(inFlight.id);
  });

  test('legacy row without senderCreatedAt uses rateLimitAt admission time', async () => {
    const before = new Date(Date.now() - 10_000).toISOString();
    const boundary = Date.now() - 5_000;
    // Legacy row: no senderCreatedAt, rateLimitAt before boundary, sentAt now (after boundary)
    const legacyInFlight = await seed({
      from: 'legacy-inflight@test.example',
      subject: 'legacy-old',
      rateLimitAt: before,
    });
    const fresh = await seed({
      from: 'legacy-inflight@test.example',
      subject: 'fresh',
      rateLimitAt: new Date(boundary + 1_000).toISOString(),
    });
    const filtered = await querySendLog({
      address: 'legacy-inflight@test.example',
      limit: 20,
      notBeforeMs: boundary,
      incarnation: new Date(boundary).toISOString(),
    });
    expect(filtered.items.map((row) => row.id)).toEqual([fresh.id]);
    expect(filtered.items.map((row) => row.id)).not.toContain(legacyInFlight.id);
  });
});

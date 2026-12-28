/**
 * 发送审计日志（#1 Sent box light）。
 *
 * 权威存储：DATA_DIR/send-log.jsonl。/v1/send 成功与失败都追加一行。
 * 只记信封元数据，不写正文 / token。SMTP 直发不在此列。
 *
 * 纪律对齐 notification-log + notification-devices：
 * 单写者 promise 队列、目录 0700、文件/临时文件 0600、
 * 同目录 .tmp + 文件 fsync + dest→.bak + rename + 目录 fsync；
 * 目录 fsync 失败则 .bak 换回（不 truncate 活文件）；
 * 末尾半行隔离、中间损坏 fail-closed、30 天 sweeper。
 * 硬上限 10_000 行或 8MB（先到先限），append 超限时先丢其它旧行。
 * 24 小时幂等窗口内成对带哈希的行优先保留（最多内存表上限那么多，最新优先）。
 * 追加热路径不全量解析；inspectAndRepairSync 只在 query/compact/启动。
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { config } from './config.ts';
import { describeFailure } from './redact.ts';
import { SEND_IDEMPOTENCY_TTL_SEC, sendIdempotencyMaxEntries } from './send-idempotency.ts';

export const SEND_LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const SEND_LOG_SCHEMA_VERSION = 1;
export const SEND_LOG_LIMITS = [20, 50, 100] as const;
/** 单地址字段上限（RFC 5321 mailbox）。 */
export const SEND_LOG_EMAIL_MAX_LEN = 254;
/** 日志硬上限：行数与字节数先到先限。 */
export const SEND_LOG_MAX_ROWS = 10_000;
export const SEND_LOG_MAX_BYTES = 8 * 1024 * 1024;
const RATE_LIMITED_WINDOW_MS = 3_600_000;
export type SendLogLimit = (typeof SEND_LOG_LIMITS)[number];

export type SendLogSource = 'api' | 'mcp';
export type SendLogResult = 'queued' | 'failed';
/** SMTP catch 失败行的分类。与 isLocalSendFailure 同一口径。 */
export type SendLogFailureKind = 'smtp_response' | 'local';

export type SendLogRecord = {
  schemaVersion: typeof SEND_LOG_SCHEMA_VERSION;
  id: string;
  sentAt: string;
  from: string;
  to: string[];
  subject: string;
  messageId: string | null;
  result: SendLogResult;
  error?: string;
  source: SendLogSource;
  /** 只有显式 autoReply true 才出现。false、省略和旧行都没有该字段。 */
  autoReply?: true;
  /**
   * 只出现在 SMTP catch 写下的失败行。
   * smtp_response：对端已应答，重启回放要计入额度和冷却。
   * local：连接类失败，不计入。rate_limited 和旧行没有该字段。
   */
  failureKind?: SendLogFailureKind;
  /**
   * 每小时额度的准入时刻（checkSendLimit 推进窗口的那一枚）。
   * 只出现在真正占住额度的 queued 行，以及 failureKind 为 smtp_response 的失败行。
   * 限额关闭（没有 reservation）时不写。发送历史仍看 sentAt。
   */
  rateLimitAt?: string;
  /**
   * 幂等键的 sha256（十六进制）。只在已完成的发送上出现：queued，
   * 以及对端已应答的失败。不存原始键。连接类失败和额度拒绝不写。
   */
  idempotencyKeyHash?: string;
  /** 校验后发信 body 的指纹（sha256）。与 idempotencyKeyHash 成对出现。 */
  requestHash?: string;
  /**
   * createdAt of the sender identity that authorized the send, captured before
   * SMTP. Binds the row to one incarnation of the from address. Absent on old rows.
   */
  senderCreatedAt?: string;
  /** Unique incarnation ID of the sender identity. Absent on old rows. */
  senderIncarnationId?: string;
};

export type SendLogQuery = {
  address?: string;
  cursor?: string;
  limit: SendLogLimit;
  /**
   * Keep only rows sent at or after this epoch-ms instant. Used to hide rows
   * written by an earlier identity that held the same address.
   */
  notBeforeMs?: number;
  /**
   * Current incarnation of the queried identity (its createdAt). Rows that
   * recorded a different senderCreatedAt are hidden; rows without it fall back
   * to the notBeforeMs comparison.
   */
  incarnation?: string;
  /** Unique incarnation ID of the queried identity (preferred over createdAt). */
  incarnationId?: string;
};

export type SendLogPage = {
  items: SendLogRecord[];
  nextCursor: string | null;
  queryNow: string;
};

export class SendLogCorruptError extends Error {
  readonly code = 'send_log_corrupt';
  constructor() {
    super('send_log_corrupt');
    this.name = 'SendLogCorruptError';
  }
}

export class SendLogPersistError extends Error {
  readonly code = 'send_log_persist_failed';
  constructor(cause?: unknown) {
    super(cause instanceof Error ? cause.message : 'send_log_persist_failed');
    this.name = 'SendLogPersistError';
  }
}

export class InvalidSendCursorError extends Error {
  readonly code = 'invalid_cursor';
  /** parse_fail=解码失败；lookup_miss=解码成功但 addr 绑定 miss */
  readonly kind: 'parse_fail' | 'lookup_miss';
  /** lookup_miss 时解码出的游标时间戳（ms） */
  readonly cursorTs?: number;
  constructor(kind: 'parse_fail' | 'lookup_miss' = 'parse_fail', cursorTs?: number) {
    super('invalid_cursor');
    this.name = 'InvalidSendCursorError';
    this.kind = kind;
    if (cursorTs !== undefined) this.cursorTs = cursorTs;
  }
}

const LOG_NAME = 'send-log.jsonl';
const CURSOR_PREFIX = 'send-log-cursor-v1';
const SOURCES = new Set<SendLogSource>(['api', 'mcp']);
const RESULTS = new Set<SendLogResult>(['queued', 'failed']);

type CursorPayload = { addr: string; t: number; id: string };

let writeChain: Promise<void> = Promise.resolve();
let failClosed = false;
let nowFn: () => number = () => Date.now();
let persistHookForTests: (() => void) | null = null;
let dirFsyncHookForTests: (() => void) | null = null;
let inspectCountForTests = 0;
let liveLineCount = -1;
let maxRowsCap = SEND_LOG_MAX_ROWS;
let maxBytesCap = SEND_LOG_MAX_BYTES;
/** 每身份每限流窗口最多一条 rate_limited。 */
const rateLimitedSlots = new Map<string, number>();
const healthAlerts: string[] = [];

function logPath(): string {
  return join(config.dataDir, LOG_NAME);
}

function tmpPath(): string {
  return join(config.dataDir, `${LOG_NAME}.tmp`);
}

function bakPath(): string {
  return join(config.dataDir, `${LOG_NAME}.bak`);
}

function partialPath(): string {
  return join(config.dataDir, `${LOG_NAME}.partial`);
}

function nowMs(): number {
  return nowFn();
}

function retentionCutoffMs(now = nowMs()): number {
  return now - SEND_LOG_RETENTION_MS;
}

function ensureDataDir(): void {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(config.dataDir, 0o700);
  } catch {
    // bind mount 属主可能不同
  }
}

/** 与 notification-log 同级：`[send-log] HIGH:` 可被采集；并留环供测试。 */
export function sendLogHealthAlert(kind: string, detail: Record<string, unknown> = {}): void {
  console.error(`[send-log] HIGH: ${kind}`, detail);
  healthAlerts.push(kind);
  if (healthAlerts.length > 32) healthAlerts.shift();
}

export function sendLogAlertsForTests(): string[] {
  return [...healthAlerts];
}

function enqueue<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = writeChain.then(fn, fn);
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function isSendLogLimit(value: number): value is SendLogLimit {
  return (SEND_LOG_LIMITS as readonly number[]).includes(value);
}

/** 落盘层只做长度截断，不再用第二套 email 正则（口径统一到 sendSchema）。 */
function clipEmail(value: string): string {
  return value.trim().toLowerCase().slice(0, SEND_LOG_EMAIL_MAX_LEN);
}

function isLoggedEmail(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= SEND_LOG_EMAIL_MAX_LEN;
}

/** 准入时刻只接受短 ISO 字符串。更长或解析不了的丢掉该字段，不拒整行。 */
const RATE_LIMIT_AT_MAX_LEN = 64;
/** 幂等哈希只接受小写 sha256。别的值丢掉该字段，不拒整行，也不把原始键抄进来。 */
const SHA256_HEX = /^[0-9a-f]{64}$/;

function acceptedSha256Hex(value: unknown): string | undefined {
  if (typeof value !== 'string' || !SHA256_HEX.test(value)) return undefined;
  return value;
}

function acceptedRateLimitAt(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > RATE_LIMIT_AT_MAX_LEN) return undefined;
  if (!Number.isFinite(Date.parse(value))) return undefined;
  return value;
}

function parseRecord(raw: unknown): SendLogRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  if (row.schemaVersion !== SEND_LOG_SCHEMA_VERSION) return null;
  if (typeof row.id !== 'string' || !row.id.startsWith('snd_') || row.id.length > 80) return null;
  if (typeof row.sentAt !== 'string' || !Number.isFinite(Date.parse(row.sentAt))) return null;
  if (!isLoggedEmail(row.from)) return null;
  if (!Array.isArray(row.to) || row.to.length === 0 || row.to.length > 50) return null;
  const to: string[] = [];
  for (const item of row.to) {
    if (!isLoggedEmail(item)) return null;
    to.push(item.toLowerCase());
  }
  if (typeof row.subject !== 'string' || row.subject.length > 998) return null;
  if (row.messageId !== null && typeof row.messageId !== 'string') return null;
  if (typeof row.result !== 'string' || !RESULTS.has(row.result as SendLogResult)) return null;
  if (typeof row.source !== 'string' || !SOURCES.has(row.source as SendLogSource)) return null;
  if (row.error !== undefined && (typeof row.error !== 'string' || row.error.length > 64)) return null;
  // 禁止正文/秘密键混入落盘行
  if ('text' in row || 'html' in row || 'token' in row || 'body' in row) return null;
  const record: SendLogRecord = {
    schemaVersion: SEND_LOG_SCHEMA_VERSION,
    id: row.id,
    sentAt: row.sentAt,
    from: row.from.toLowerCase(),
    to,
    subject: row.subject,
    messageId: typeof row.messageId === 'string' ? row.messageId : null,
    result: row.result as SendLogResult,
    source: row.source as SendLogSource,
  };
  if (typeof row.error === 'string' && row.error) record.error = row.error;
  if (row.autoReply === true) record.autoReply = true;
  const senderCreatedAt = acceptedRateLimitAt(row.senderCreatedAt);
  if (senderCreatedAt) record.senderCreatedAt = senderCreatedAt;
  if (typeof row.senderIncarnationId === 'string' && /^[0-9a-f]{32}$/.test(row.senderIncarnationId)) {
    record.senderIncarnationId = row.senderIncarnationId;
  }
  // 只认两种分类。别的值丢掉该字段，不因此拒掉整行。成功行和额度拒绝行也不留。
  if (
    record.result === 'failed' &&
    (row.failureKind === 'smtp_response' || row.failureKind === 'local')
  ) {
    record.failureKind = row.failureKind;
  }
  // 只认短且能解析的时间。别的值丢掉该字段，不因此拒掉整行。
  const rateLimitAt = acceptedRateLimitAt(row.rateLimitAt);
  if (rateLimitAt) record.rateLimitAt = rateLimitAt;
  // 只认成对的小写 sha256。原始键不是本结构的字段，解析时不会留下。
  const idempotencyKeyHash = acceptedSha256Hex(row.idempotencyKeyHash);
  const requestHash = acceptedSha256Hex(row.requestHash);
  if (idempotencyKeyHash) record.idempotencyKeyHash = idempotencyKeyHash;
  if (requestHash) record.requestHash = requestHash;
  return record;
}

type ParsedFile = {
  records: SendLogRecord[];
  trailingPartial: string | null;
  middleCorrupt: boolean;
};

function safeJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function parseFileText(raw: string): ParsedFile {
  if (raw.length === 0) return { records: [], trailingPartial: null, middleCorrupt: false };
  const endsWithNl = raw.endsWith('\n');
  const parts = raw.split('\n');
  if (endsWithNl && parts[parts.length - 1] === '') parts.pop();

  let trailingPartial: string | null = null;
  let complete = parts;
  if (!endsWithNl) {
    const last = parts[parts.length - 1] ?? '';
    complete = parts.slice(0, -1);
    const parsedLast = last.trim() ? parseRecord(safeJson(last)) : null;
    if (parsedLast) complete = [...complete, last];
    else trailingPartial = last;
  }

  const records: SendLogRecord[] = [];
  for (const line of complete) {
    if (!line.trim()) return { records, trailingPartial, middleCorrupt: true };
    const parsed = parseRecord(safeJson(line));
    if (!parsed) return { records, trailingPartial, middleCorrupt: true };
    records.push(parsed);
  }
  return { records, trailingPartial, middleCorrupt: false };
}

function readRawSync(): string {
  if (!existsSync(logPath())) return '';
  return readFileSync(logPath(), 'utf8');
}

function fsyncDirectorySync(dir: string): void {
  dirFsyncHookForTests?.();
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EINVAL' || code === 'ENOTSUP' || code === 'ENOSYS') return;
    throw err;
  } finally {
    closeSync(fd);
  }
}

function writeAllSync(fd: number, text: string): void {
  const buf = Buffer.from(text);
  let offset = 0;
  while (offset < buf.length) {
    offset += writeSync(fd, buf, offset, buf.length - offset);
  }
}

/** 覆盖写留下的 .bak：dest 缺失则恢复旧日志；dest 已在则丢掉残留备份。 */
function recoverBackupSync(): void {
  const bak = bakPath();
  const dest = logPath();
  if (!existsSync(bak)) return;
  if (!existsSync(dest)) {
    try {
      renameSync(bak, dest);
      sendLogHealthAlert('crash_bak_restored', { path: LOG_NAME });
    } catch (err) {
      failClosed = true;
      sendLogHealthAlert('crash_bak_restore_failed', {
        path: LOG_NAME,
        error: err instanceof Error ? err.message : 'unknown',
      });
      throw new SendLogCorruptError();
    }
    return;
  }
  try {
    rmSync(bak, { force: true });
    sendLogHealthAlert('crash_bak_discarded', { path: LOG_NAME });
  } catch (err) {
    sendLogHealthAlert('crash_bak_cleanup_failed', {
      path: LOG_NAME,
      error: err instanceof Error ? err.message : 'unknown',
    });
  }
}

/** 目录 fsync 失败时把覆盖写滚回旧日志（.bak 优先，内存快照兜底）。 */
function restoreOverwrittenLog(dest: string, bak: string, previous: Buffer | null): void {
  try {
    if (existsSync(bak)) {
      renameSync(bak, dest);
      return;
    }
  } catch {
    // 下面用内存快照再写一次
  }
  try {
    if (previous) {
      writeFileSync(dest, previous, { mode: 0o600 });
      return;
    }
  } catch {
    // 两路都失败则 fail-closed，避免把半截新文件当有效审计
  }
  failClosed = true;
  sendLogHealthAlert('crash_bak_restore_exhausted', { path: LOG_NAME });
  throw new SendLogCorruptError();
}

/** 重写整文件：tmp + 文件 fsync + dest→bak + rename + 目录 fsync；目录 fsync 失败则 bak 换回。 */
function writeAtomicSync(text: string): void {
  // dest 缺而 .bak 还在：禁止当空日志落盘，否则会丢掉历史审计。
  if (existsSync(bakPath()) && !existsSync(logPath())) {
    failClosed = true;
    sendLogHealthAlert('crash_bak_unrestored', { path: LOG_NAME });
    throw new SendLogCorruptError();
  }
  ensureDataDir();
  persistHookForTests?.();
  const tmp = tmpPath();
  const dest = logPath();
  const bak = bakPath();
  const replacing = existsSync(dest);
  const previous = replacing ? readFileSync(dest) : null;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    if (text.length > 0) writeAllSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best effort
  }
  if (replacing) renameSync(dest, bak);
  renameSync(tmp, dest);
  try {
    chmodSync(dest, 0o600);
  } catch {
    // best effort
  }
  try {
    fsyncDirectorySync(config.dataDir);
  } catch (err) {
    let rollbackErr: unknown = null;
    try {
      if (!replacing) {
        try {
          rmSync(dest, { force: true });
        } catch {
          // ignore
        }
      } else {
        restoreOverwrittenLog(dest, bak, previous);
      }
    } catch (inner) {
      rollbackErr = inner;
    }
    try {
      fsyncDirectorySync(config.dataDir);
    } catch {
      failClosed = true;
      sendLogHealthAlert('crash_rollback_fsync_failed', { path: LOG_NAME });
      throw new SendLogCorruptError();
    }
    if (rollbackErr) throw rollbackErr;
    throw err;
  }
  if (replacing) {
    try {
      rmSync(bak, { force: true });
    } catch {
      // 残留 .bak 下次读盘会丢掉
    }
  }
}

function appendLineSync(line: string): boolean {
  ensureDataDir();
  persistHookForTests?.();
  const path = logPath();
  const created = !existsSync(path);
  const fd = openSync(path, 'a', 0o600);
  try {
    writeAllSync(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    // best effort
  }
  // 首次创建必须目录 fsync，否则崩溃会丢掉目录项（PR 6 纪律）。
  if (created) {
    try {
      fsyncDirectorySync(config.dataDir);
    } catch (err) {
      try {
        rmSync(path, { force: true });
      } catch {
        // 撤回失败仍按 persist 失败上抛
      }
      throw err;
    }
  }
  return created;
}

function appendMissingFinalNewlineSync(): void {
  const path = logPath();
  if (!existsSync(path)) return;
  const fd = openSync(path, 'a', 0o600);
  try {
    writeSync(fd, '\n');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function fileEndsWithNewline(path: string): boolean {
  const size = statSync(path).size;
  if (size === 0) return true;
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(1);
    const n = readSync(fd, buf, 0, 1, size - 1);
    return n === 1 && buf[0] === 0x0a;
  } finally {
    closeSync(fd);
  }
}

/** 从文件末尾往前找最后一个 \\n，O(尾块) 不扫整文件。 */
function findLastNewlineOffset(path: string): number {
  const size = statSync(path).size;
  if (size === 0) return -1;
  const fd = openSync(path, 'r');
  try {
    const chunk = 4096;
    let pos = size;
    while (pos > 0) {
      const start = Math.max(0, pos - chunk);
      const len = pos - start;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, start);
      for (let i = len - 1; i >= 0; i--) {
        if (buf[i] === 0x0a) return start + i;
      }
      pos = start;
    }
    return -1;
  } finally {
    closeSync(fd);
  }
}

function readTailAfterLastNewline(path: string): { tailStart: number; tail: string } {
  const size = statSync(path).size;
  const lastNl = findLastNewlineOffset(path);
  const tailStart = lastNl < 0 ? 0 : lastNl + 1;
  const tailLen = size - tailStart;
  if (tailLen <= 0) return { tailStart, tail: '' };
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(tailLen);
    readSync(fd, buf, 0, tailLen, tailStart);
    return { tailStart, tail: buf.toString('utf8') };
  } finally {
    closeSync(fd);
  }
}

function isolateFragmentToPartial(fragment: string): void {
  ensureDataDir();
  const text = fragment.endsWith('\n') ? fragment : `${fragment}\n`;
  const pfd = openSync(partialPath(), 'a', 0o600);
  try {
    writeAllSync(pfd, text);
    fsyncSync(pfd);
  } finally {
    closeSync(pfd);
  }
  try {
    chmodSync(partialPath(), 0o600);
  } catch {
    // sidecar 权限失败不否决已隔离
  }
  sendLogHealthAlert('trailing_partial_isolated', {
    path: LOG_NAME,
    bytes: fragment.length,
  });
}

function truncateLogTo(offset: number): void {
  const fd = openSync(logPath(), 'r+');
  try {
    ftruncateSync(fd, offset);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * 热路径只看末行：完整 JSON 缺换行则补 \\n；不可解析半行隔离到 .partial 再截断。
 * 不调用 inspectAndRepairSync，不扫已完成行。
 */
function repairTrailingTailHotPath(): void {
  const path = logPath();
  if (!existsSync(path) || fileEndsWithNewline(path)) return;
  const { tailStart, tail } = readTailAfterLastNewline(path);
  if (!tail.trim()) {
    appendMissingFinalNewlineSync();
    return;
  }
  if (parseRecord(safeJson(tail))) {
    appendMissingFinalNewlineSync();
    return;
  }
  isolateFragmentToPartial(tail);
  truncateLogTo(tailStart);
}

/** 一行落盘后的字节数，含结尾换行。各行之和等于整段日志的字节数。 */
function rowWireBytes(row: SendLogRecord): number {
  return Buffer.byteLength(`${JSON.stringify(row)}\n`);
}

function oldestFirst(records: SendLogRecord[]): SendLogRecord[] {
  return [...records].sort((a, b) => {
    const dt = Date.parse(a.sentAt) - Date.parse(b.sentAt);
    if (dt !== 0) return dt;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * 仍在幂等窗口内、并且两个哈希都在的行。最多留当前幂等表上限那么多，最新优先。
 * 窗口外、未来时间、或哈希不成对的行不在这里。
 */
function idempotencyRowIdsToKeep(records: SendLogRecord[]): Set<string> {
  const now = nowMs();
  const ttlMs = SEND_IDEMPOTENCY_TTL_SEC * 1000;
  const eligible: SendLogRecord[] = [];
  for (const row of records) {
    if (!acceptedSha256Hex(row.idempotencyKeyHash) || !acceptedSha256Hex(row.requestHash)) continue;
    const sentAt = Date.parse(row.sentAt);
    if (!Number.isFinite(sentAt) || sentAt > now || sentAt + ttlMs <= now) continue;
    eligible.push(row);
  }
  eligible.sort((a, b) => {
    const dt = Date.parse(b.sentAt) - Date.parse(a.sentAt);
    if (dt !== 0) return dt;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
  const cap = sendIdempotencyMaxEntries();
  const ids = new Set<string>();
  for (const row of eligible) {
    if (ids.size >= cap) break;
    ids.add(row.id);
  }
  return ids;
}

/**
 * 先到先限：超过行数或字节则先丢掉不在幂等保留集里的最旧行。
 * 保留集本身仍放不下即将追加的新行时，才从最旧的保留行开始丢。
 * extra* 为即将追加的新行留空。
 * 每行字节只算一次，丢掉时从累计值里减。跳过受保护行不再整份重序列化。
 */
function trimToCap(records: SendLogRecord[], extraBytes = 0, extraRows = 0): SendLogRecord[] {
  const protectedIds = idempotencyRowIdsToKeep(records);
  const ordered = oldestFirst(records);
  const sizes = ordered.map(rowWireBytes);
  let totalBytes = 0;
  for (const size of sizes) totalBytes += size;
  let totalRows = ordered.length;
  const over = () => totalRows + extraRows > maxRowsCap || totalBytes + extraBytes > maxBytesCap;
  // 与原先 splice / shift 同一顺序：先跳过受保护行，只丢其它旧行；仍超限再从最旧的留下行丢。
  const dropped = new Array<boolean>(ordered.length).fill(false);
  let index = 0;
  while (index < ordered.length && over()) {
    const row = ordered[index];
    if (row && protectedIds.has(row.id)) {
      index += 1;
      continue;
    }
    dropped[index] = true;
    totalRows -= 1;
    totalBytes -= sizes[index] ?? 0;
    index += 1;
  }
  index = 0;
  while (totalRows > 0 && over()) {
    while (index < ordered.length && dropped[index]) index += 1;
    if (index >= ordered.length) break;
    dropped[index] = true;
    totalRows -= 1;
    totalBytes -= sizes[index] ?? 0;
    index += 1;
  }
  const kept: SendLogRecord[] = [];
  for (let i = 0; i < ordered.length; i++) {
    if (dropped[i]) continue;
    const row = ordered[i];
    if (row) kept.push(row);
  }
  return kept;
}

function inspectAndRepairSync(): SendLogRecord[] {
  inspectCountForTests += 1;
  recoverBackupSync();
  const raw = readRawSync();
  const parsed = parseFileText(raw);
  if (parsed.middleCorrupt) {
    failClosed = true;
    sendLogHealthAlert('middle_corrupt', { path: LOG_NAME });
    throw new SendLogCorruptError();
  }
  failClosed = false;
  if (parsed.trailingPartial !== null) {
    try {
      ensureDataDir();
      const fragment = parsed.trailingPartial.endsWith('\n')
        ? parsed.trailingPartial
        : `${parsed.trailingPartial}\n`;
      const pfd = openSync(partialPath(), 'a', 0o600);
      try {
        writeAllSync(pfd, fragment);
        fsyncSync(pfd);
      } finally {
        closeSync(pfd);
      }
      try {
        chmodSync(partialPath(), 0o600);
      } catch {
        // sidecar 权限失败不否决已隔离
      }
    } catch (err) {
      sendLogHealthAlert('partial_isolate_failed', { error: describeFailure(err) });
      throw err;
    }
    sendLogHealthAlert('trailing_partial_isolated', {
      path: LOG_NAME,
      bytes: parsed.trailingPartial.length,
    });
    writeAtomicSync(parsed.records.map((row) => `${JSON.stringify(row)}\n`).join(''));
  } else if (raw.length > 0 && !raw.endsWith('\n')) {
    appendMissingFinalNewlineSync();
  }
  liveLineCount = parsed.records.length;
  return parsed.records;
}

function loadRecordsOrThrow(): SendLogRecord[] {
  if (failClosed) throw new SendLogCorruptError();
  return inspectAndRepairSync();
}

/**
 * 启动回放读盘。复用 inspect 解析（缺文件为 []，中间损坏抛 SendLogCorruptError）。
 * 调用方必须自己接住错误并只告警，不得让回放失败拖垮进程。
 */
export function readSendLogRecordsForReplay(): SendLogRecord[] {
  return loadRecordsOrThrow();
}

const cursorKey = createHmac('sha256', config.taskSigningSecret)
  .update(CURSOR_PREFIX)
  .digest();

function cursorMac(payload: CursorPayload): string {
  return createHmac('sha256', cursorKey)
    .update(`${CURSOR_PREFIX}\n${payload.addr}\n${payload.t}\n${payload.id}`)
    .digest('base64url');
}

function encodeCursor(payload: CursorPayload): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${CURSOR_PREFIX}.${body}.${cursorMac(payload)}`;
}

/**
 * 测试用：用模块冻结的 cursorKey 签 send-log 游标。
 * 全量套件下 live config 可能漂移；本 helper 保证 MAC 与 decode 同源，便于路由级 stale 负控。
 */
export function encodeSendLogCursorForTests(payload: {
  addr: string;
  t: number;
  id: string;
}): string {
  return encodeCursor(payload);
}

function decodeCursor(token: string): CursorPayload {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== CURSOR_PREFIX || !parts[1] || !parts[2]) {
    throw new InvalidSendCursorError();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    throw new InvalidSendCursorError();
  }
  if (!parsed || typeof parsed !== 'object') throw new InvalidSendCursorError();
  const raw = parsed as { addr?: unknown; t?: unknown; id?: unknown };
  if (typeof raw.addr !== 'string') throw new InvalidSendCursorError();
  if (typeof raw.t !== 'number' || !Number.isFinite(raw.t)) throw new InvalidSendCursorError();
  if (typeof raw.id !== 'string' || !raw.id) throw new InvalidSendCursorError();
  const payload: CursorPayload = { addr: raw.addr, t: raw.t, id: raw.id };
  const expected = cursorMac(payload);
  try {
    const a = Buffer.from(parts[2]);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new InvalidSendCursorError();
  } catch (err) {
    if (err instanceof InvalidSendCursorError) throw err;
    throw new InvalidSendCursorError();
  }
  return payload;
}

function olderThanCursor(row: SendLogRecord, cursor: CursorPayload): boolean {
  const t = Date.parse(row.sentAt);
  if (t < cursor.t) return true;
  if (t > cursor.t) return false;
  return row.id < cursor.id;
}

export type AppendSendLogInput = {
  from: string;
  to: string[];
  subject: string;
  messageId?: string | null;
  result: SendLogResult;
  error?: string;
  source: SendLogSource;
  autoReply?: boolean;
  /** 仅 SMTP 失败行。其它结果即使传入也不落盘。 */
  failureKind?: SendLogFailureKind;
  /**
   * 准入时刻的 ISO 时间。只在 queued，或 failed 且 failureKind 为 smtp_response 时落盘。
   * 不是短的可解析时间就丢掉。限额为 0 时调用方不传。
   */
  rateLimitAt?: string;
  /** 幂等键 sha256。不是 64 位小写十六进制就丢掉。不要传原始键。 */
  idempotencyKeyHash?: string;
  /** 发信 body 指纹。规则与 idempotencyKeyHash 相同。 */
  requestHash?: string;
  /**
   * 生成 sentAt 的同一刻调用。返回 false 则两个哈希都不写。
   * 飞行中的身份被删或换成另一任时，发送本身仍落盘。
   */
  keepIdempotencyHashes?: () => boolean;
  /** Sender identity createdAt captured when the send was authorized. */
  senderCreatedAt?: string;
  /** Unique incarnation ID of the sender identity. */
  senderIncarnationId?: string;
};

/** 每身份每限流窗口最多落 1 条 rate_limited；窗口内后续 429 不落盘。 */
export function claimRateLimitedLog(address: string, now = nowMs()): boolean {
  const key = clipEmail(address);
  if (!key) return false;
  const prev = rateLimitedSlots.get(key);
  if (prev !== undefined && now - prev < RATE_LIMITED_WINDOW_MS) return false;
  rateLimitedSlots.set(key, now);
  return true;
}

function prepareAppendHotPath(line: string): void {
  const path = logPath();
  if (existsSync(path) && !fileEndsWithNewline(path)) {
    repairTrailingTailHotPath();
  }
  const size = existsSync(path) ? statSync(path).size : 0;
  const add = Buffer.byteLength(line);
  const overBytes = size + add > maxBytesCap;
  const overRows = liveLineCount >= 0 && liveLineCount + 1 > maxRowsCap;
  if (!overBytes && !overRows) return;
  // 超限才走全量解析 + drop-oldest，非常驻热路径。
  const records = inspectAndRepairSync();
  const kept = trimToCap(records, add, 1);
  writeAtomicSync(kept.map((row) => `${JSON.stringify(row)}\n`).join(''));
  liveLineCount = kept.length;
}

export function appendSendLog(input: AppendSendLogInput): Promise<SendLogRecord> {
  return enqueue(() => {
    const from = clipEmail(input.from);
    const to = input.to.map(clipEmail).filter(Boolean).slice(0, 50);
    const record: SendLogRecord = {
      schemaVersion: SEND_LOG_SCHEMA_VERSION,
      id: `snd_${randomBytes(12).toString('hex')}`,
      sentAt: new Date(nowMs()).toISOString(),
      from,
      to,
      subject: input.subject.slice(0, 998),
      messageId: input.messageId ?? null,
      result: input.result,
      source: input.source,
    };
    if (input.result === 'failed' && input.error) {
      record.error = input.error.slice(0, 64);
    }
    if (
      input.result === 'failed' &&
      (input.failureKind === 'smtp_response' || input.failureKind === 'local')
    ) {
      record.failureKind = input.failureKind;
    }
    // 额度槽在准入时占上。只写真正占住槽的行：成功，以及 SMTP 已应答的失败。
    const holdsHourlySlot =
      input.result === 'queued' ||
      (input.result === 'failed' && input.failureKind === 'smtp_response');
    const rateLimitAt = holdsHourlySlot ? acceptedRateLimitAt(input.rateLimitAt) : undefined;
    if (rateLimitAt) record.rateLimitAt = rateLimitAt;
    if (input.autoReply === true) record.autoReply = true;
    const senderCreatedAt = acceptedRateLimitAt(input.senderCreatedAt);
    if (senderCreatedAt) record.senderCreatedAt = senderCreatedAt;
    if (typeof input.senderIncarnationId === 'string' && /^[0-9a-f]{32}$/.test(input.senderIncarnationId)) {
      record.senderIncarnationId = input.senderIncarnationId;
    }
    // 只落哈希。调用方在连接类失败和额度拒绝时不传，避免重启把已放开的键当成已完成。
    // 身份是否仍是占位时那一任，和 sentAt 在同一次同步里决定，避免落盘前被换掉。
    const idempotencyKeyHash = acceptedSha256Hex(input.idempotencyKeyHash);
    const requestHash = acceptedSha256Hex(input.requestHash);
    // 回调抛错说明身份库在 SMTP 已接受之后读失败，不是“身份已换”。
    // 不能让这次追加失败：调用方会放开占位，同一键重试会再发一封。
    // 哈希照写。调用方应已把这次响应当成终态。
    let keepHashes = true;
    if (input.keepIdempotencyHashes) {
      try {
        keepHashes = input.keepIdempotencyHashes();
      } catch (err) {
        console.warn(
          '[send-log] identity check failed after send; keeping idempotency hashes:',
          describeFailure(err),
        );
        keepHashes = true;
      }
    }
    if (keepHashes && idempotencyKeyHash) record.idempotencyKeyHash = idempotencyKeyHash;
    if (keepHashes && requestHash) record.requestHash = requestHash;
    const line = `${JSON.stringify(record)}\n`;
    try {
      prepareAppendHotPath(line);
      const created = appendLineSync(line);
      if (liveLineCount < 0) liveLineCount = created ? 1 : -1;
      else liveLineCount += 1;
    } catch (err) {
      sendLogHealthAlert('persist_failed', { error: describeFailure(err) });
      throw new SendLogPersistError(err);
    }
    return record;
  });
}

export function querySendLog(query: SendLogQuery): Promise<SendLogPage> {
  return enqueue(() => {
    const now = nowMs();
    const records = loadRecordsOrThrow();
    const cutoff = retentionCutoffMs(now);
    // clipEmail would shorten an over-long address and could then match a
    // different, shorter sender. Stored senders are clipped, so an over-long
    // address can never be a stored sender: match nothing.
    const overLong = !!query.address && query.address.trim().length > SEND_LOG_EMAIL_MAX_LEN;
    const address = query.address ? clipEmail(query.address) : undefined;
    const notBefore = query.notBeforeMs;
    const incarnation = query.incarnation;
    const incarnationId = query.incarnationId;
    const rows = records
      .filter((row) => {
        if (overLong) return false;
        const t = Date.parse(row.sentAt);
        if (!Number.isFinite(t) || t < cutoff || t > now) return false;
        if (incarnationId !== undefined) {
          if (row.senderIncarnationId !== incarnationId) return false;
        } else if (incarnation !== undefined && row.senderCreatedAt !== undefined) {
          if (row.senderCreatedAt !== incarnation) return false;
        } else if (notBefore !== undefined) {
          // Legacy rows have no senderCreatedAt, and sentAt is only the append
          // time (which can fall after a recreation while SMTP was in flight).
          // Require a valid pre-SMTP admission timestamp (rateLimitAt); fail
          // closed when neither senderCreatedAt nor rateLimitAt is present.
          const admitted = row.rateLimitAt ? Date.parse(row.rateLimitAt) : Number.NaN;
          if (!Number.isFinite(admitted) || Math.min(admitted, t) < notBefore) return false;
        }
        if (address && row.from !== address) return false;
        return true;
      })
      .sort((a, b) => {
        const dt = Date.parse(b.sentAt) - Date.parse(a.sentAt);
        if (dt !== 0) return dt;
        return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
      });
    const fp = address ?? '';
    let start = 0;
    if (query.cursor) {
      const cursor = decodeCursor(query.cursor);
      if (cursor.addr !== fp) throw new InvalidSendCursorError('lookup_miss', cursor.t);
      start = rows.findIndex((row) => olderThanCursor(row, cursor));
      if (start < 0) start = rows.length;
    }
    const slice = rows.slice(start, start + query.limit);
    const last = slice[slice.length - 1];
    const hasMore = start + slice.length < rows.length;
    return {
      items: slice,
      nextCursor:
        hasMore && last
          ? encodeCursor({ addr: fp, t: Date.parse(last.sentAt), id: last.id })
          : null,
      queryNow: new Date(now).toISOString(),
    };
  });
}

export function getSendLogRecord(id: string): Promise<SendLogRecord | null> {
  return enqueue(() => {
    const records = loadRecordsOrThrow();
    const cutoff = retentionCutoffMs();
    return (
      records.find((row) => row.id === id && Date.parse(row.sentAt) >= cutoff) ?? null
    );
  });
}

export function compactSendLog(): Promise<{ kept: number; dropped: number }> {
  return enqueue(() => {
    const now = nowMs();
    const cutoff = retentionCutoffMs(now);
    let records: SendLogRecord[];
    try {
      records = loadRecordsOrThrow();
    } catch (err) {
      if (err instanceof SendLogCorruptError) {
        sendLogHealthAlert('compact_skipped_corrupt', {});
        throw err;
      }
      throw err;
    }
    const aged = records.filter((row) => Date.parse(row.sentAt) >= cutoff);
    const kept = trimToCap(aged);
    const dropped = records.length - kept.length;
    if (dropped > 0) {
      writeAtomicSync(kept.map((row) => `${JSON.stringify(row)}\n`).join(''));
    }
    liveLineCount = kept.length;
    return { kept: kept.length, dropped };
  });
}

function msUntilNextUtcMidnight(now: number): number {
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1_000, next - now);
}

export function startSendLogMaintenance(): void {
  const tick = async () => {
    try {
      const result = await compactSendLog();
      if (result.dropped > 0) {
        console.log(`[send-log] compacted: kept ${result.kept}, dropped ${result.dropped}`);
      }
    } catch (err) {
      if (!(err instanceof SendLogCorruptError)) {
        sendLogHealthAlert('compact_failed', { error: describeFailure(err) });
      }
    }
  };
  void tick();
  const schedule = () => {
    const timer = setTimeout(() => {
      void tick().finally(schedule);
    }, msUntilNextUtcMidnight(Date.now()));
    timer.unref?.();
  };
  schedule();
}

export function setSendLogNowForTests(fn: (() => number) | null): void {
  nowFn = fn ?? (() => Date.now());
}

export function setSendLogPersistHookForTests(hook: (() => void) | null): void {
  persistHookForTests = hook;
}

export function setSendLogDirFsyncHookForTests(hook: (() => void) | null): void {
  dirFsyncHookForTests = hook;
}

export function setSendLogCapsForTests(caps: { rows?: number; bytes?: number } | null): void {
  maxRowsCap = caps?.rows ?? SEND_LOG_MAX_ROWS;
  maxBytesCap = caps?.bytes ?? SEND_LOG_MAX_BYTES;
}

export function sendLogInspectCountForTests(): number {
  return inspectCountForTests;
}

export function resetSendLogForTests(): void {
  failClosed = false;
  persistHookForTests = null;
  dirFsyncHookForTests = null;
  nowFn = () => Date.now();
  writeChain = Promise.resolve();
  inspectCountForTests = 0;
  liveLineCount = -1;
  maxRowsCap = SEND_LOG_MAX_ROWS;
  maxBytesCap = SEND_LOG_MAX_BYTES;
  rateLimitedSlots.clear();
  healthAlerts.length = 0;
  for (const path of [logPath(), tmpPath(), bakPath(), partialPath()]) {
    try {
      if (existsSync(path)) rmSync(path, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export function sendLogPathForTests(): string {
  return logPath();
}

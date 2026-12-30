/**
 * Long-lived IMAP watcher for server-side mail notifications.
 *
 * This owns one IDLE connection, unlike mail_wait_for which intentionally owns
 * one connection per caller. It starts from the current mailbox high-water
 * mark so enabling notifications never replays old mail, and reconnects after
 * a dropped IDLE socket. Recipient matching reuses the same exact primitive as
 * read authorization; a watcher must never invent a second interpretation.
 */

import type { FetchMessageObject, ImapFlow } from 'imapflow';
import { config } from './config.ts';
import {
  findIdentity,
  listIdentities,
  resolvePushContentTier,
  type Identity,
  type PushContentTier,
} from './identities.ts';
import { connectImap, messageRecipients } from './imap.ts';
import {
  jsonEscapedByteLength,
  isNotifyServiceFailure,
  notifyAvailableMessageBytes,
  NotifyError,
  type NotifyService,
  notificationService,
} from './notify.ts';
import {
  buildAlnumMaskRe,
  canonicalDigits,
  collectMetaAlnumForms,
  extractBodyAlnumCodes,
  extractHttpLinks,
  extractMetaAlnumCodes,
  extractNumericOtp,
  hasStrongOtpCue,
  htmlToText,
  isDisplayableAlnumCode,
  isMetaAlnumOtpForm,
  maskNormalizedHttpUrls,
  nfkcWithSourceMap,
  otpCodeRunRe,
} from './otp.ts';
import { parseMailForExtraction } from './parse-mail.ts';
import { approvalEventForWatcher } from './tasks.ts';
import { truncateUtf8Bytes } from './utf8-truncate.ts';
import {
  EventDispatcher,
  getEventDispatcher,
  isEventDispatcher,
  isSinkServiceFailure,
  type EventSink,
  type MailReceivedEvent,
  type SinkWatermark,
  type WatchedMessage,
} from './event-dispatcher.ts';
import { createWebhookSink } from './webhook-sink.ts';

export { buildAlnumMaskRe, extractMetaAlnumCodes };
export type { WatchedMessage } from './event-dispatcher.ts';

const RECONNECT_INITIAL_MS = 2_000;
const RECONNECT_MAX_MS = 120_000;
const RECONNECT_STABLE_MS = 30_000;
const PUBLISH_MAX_ATTEMPTS = 3;
const PUBLISH_RETRY_INITIAL_MS = 250;
const PUBLISH_RETRY_MAX_MS = 500;
const SERVICE_FAILURE_MAX_MS = 10 * 60_000;
const WATCHER_ERROR_LOG_MAX_BYTES = 512;
const WATCHER_ERROR_TRUNCATED = '… [truncated]';
/** Bounded plain-text preview length for tier-3 mail-arrival pushes. */
export const PUSH_BODY_PREVIEW_CHARS = 280;
/** Max OTP codes/links included in a tier-3 push (each list). */
export const PUSH_OTP_ITEM_MAX = 5;
/** Max characters per code/link entry before truncation. */
export const PUSH_OTP_ENTRY_CHARS = 200;
/**
 * Hard cap on the full ntfy message body in UTF-8 bytes. ntfy rejects ~4096
 * bytes; leave headroom for title/tags/JSON framing so one oversized mail
 * cannot make publish() throw and stall the UID watermark forever.
 * Measured as encoded bytes, not JS string length (CJK/emoji are multi-byte).
 */
export const PUSH_MESSAGE_MAX_BYTES = 3500;
/**
 * Per-field UTF-8 byte cap for tier-2+ From/Subject lines so a huge subject
 * cannot consume the whole message budget before Preview/Codes/Links.
 */
export const PUSH_META_FIELD_MAX_BYTES = 400;
/** UTF-8 ellipsis used when the body is truncated to stay under the byte budget. */
const PUSH_BODY_ELLIPSIS = '…';
const PUSH_BODY_ELLIPSIS_BYTES = Buffer.byteLength(PUSH_BODY_ELLIPSIS, 'utf8');
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) {
    resolve();
    return;
  }
  const finish = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', finish);
    resolve();
  };
  const timer = setTimeout(finish, ms);
  signal?.addEventListener('abort', finish, { once: true });
});

function watcherErrorLogMessage(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason);
  const encoded = Buffer.from(message, 'utf8');
  if (encoded.length <= WATCHER_ERROR_LOG_MAX_BYTES) return message;
  const markerBytes = Buffer.byteLength(WATCHER_ERROR_TRUNCATED, 'utf8');
  return truncateUtf8Bytes(encoded, WATCHER_ERROR_LOG_MAX_BYTES - markerBytes).toString('utf8') +
    WATCHER_ERROR_TRUNCATED;
}

async function waitForReconnect(
  wait: typeof sleep,
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  let onAbort!: () => void;
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([wait(ms, signal), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export type WatcherDispatch = {
  /** May carry NotifyInput.beforeSend for final tier/delete checks at fetch boundary. */
  publish: NotifyService['publish'];
};

/** Optional processWatchedMessage knobs (tests inject clickUrl; prod uses config). */
export type ProcessWatchedOptions = {
  /** When set, each mail-arrival push includes ntfy `click` = this URL. */
  clickUrl?: string;
  /**
   * Re-read identity immediately before each payload so a mid-flight admin
   * tier change is visible. When provided, `undefined` means the identity was
   * deleted (skip publish); when omitted, the matched snapshot is used.
   */
  refreshIdentity?: (address: string) => Identity | undefined;
  /** @internal Retry timer injection; production uses the module sleep helper. */
  wait?: (ms: number) => Promise<void>;
  /** @internal Identity-level poison logging injection. */
  error?: typeof console.error;
};

/** In-memory watermark survives a dropped IMAP connection in this process. */
export type WatcherWatermark = {
  uid?: number;
  uidValidity?: bigint;
  /** @internal First provider-wide failure for the blocked UID, across reconnects. */
  serviceFailure?: { uid: number; sinceMs: number };
};

export type MailContentExtras = {
  htmlOversized?: boolean;
  subject: string;
  from: string;
  preview: string;
  codes: string[];
  links: string[];
};

class WatcherPublishError extends Error {
  readonly attempts: number;
  readonly reason: unknown;

  constructor(attempts: number, reason: unknown) {
    super(watcherErrorLogMessage(reason));
    this.name = 'WatcherPublishError';
    this.attempts = attempts;
    this.reason = reason;
  }
}

async function publishWithRetry(
  publish: () => ReturnType<NotifyService['publish']>,
  wait: (ms: number) => Promise<void>,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= PUBLISH_MAX_ATTEMPTS; attempt++) {
    try {
      await publish();
      return;
    } catch (err) {
      if (err instanceof NotifyError && err.code === 'notify_cancelled') throw err;
      lastError = err;
      if (attempt < PUBLISH_MAX_ATTEMPTS) {
        await wait(Math.min(PUBLISH_RETRY_INITIAL_MS * 2 ** (attempt - 1), PUBLISH_RETRY_MAX_MS));
      }
    }
  }
  throw new WatcherPublishError(PUBLISH_MAX_ATTEMPTS, lastError);
}

/**
 * The first successful connection starts at the mailbox high-water mark so an
 * enable does not replay old mail. Later connections reuse that watermark and
 * therefore pick up mail delivered while the socket was reconnecting.
 * F111: a recreated mailbox (new UIDVALIDITY) restarts UIDs from scratch, so
 * the old numeric watermark would reject every replacement message until its
 * counter climbs back; re-anchor at the new generation's high-water mark.
 * F115: only the FIRST sight of a generation keeps the no-replay startup
 * behavior. When an already-observed mailbox changes UIDVALIDITY, the
 * replacement INBOX may already hold mail delivered during the disconnect —
 * treat every current UID as pending so reconnects still catch offline
 * deliveries.
 * F118: the replacement generation starts BELOW all pending UIDs (UIDs
 * restart at 1) instead of at the high-water mark, so the watcher's
 * per-message advancement only records mail that was actually processed — a
 * transient publish failure retries the remainder on reconnect rather than
 * losing it to a prematurely raised watermark.
 */
export function unseenWatcherUids(
  uids: number[],
  watermark: WatcherWatermark,
  uidValidity?: bigint,
): number[] {
  const currentHighWater = Math.max(0, ...uids);
  if (uidValidity !== undefined && watermark.uidValidity !== uidValidity) {
    const firstSight = watermark.uidValidity === undefined;
    // First sight of this mailbox generation, or a recreated INBOX: re-anchor
    // instead of comparing against the previous generation's UIDs.
    watermark.uidValidity = uidValidity;
    watermark.serviceFailure = undefined;
    if (firstSight) {
      watermark.uid = currentHighWater;
      return [];
    }
    watermark.uid = 0;
    return uids.slice();
  }
  if (watermark.uid === undefined) {
    watermark.uid = currentHighWater;
    return [];
  }
  return uids.filter((uid) => uid > watermark.uid!);
}

function formatAddressList(
  list: Array<{ name?: string | null; address?: string | null }> | undefined,
): string {
  if (!list?.length) return '';
  return list
    .map((entry) => {
      const address = (entry.address ?? '').trim();
      const name = (entry.name ?? '').trim();
      if (name && address) return `${name} <${address}>`;
      return address || name;
    })
    .filter(Boolean)
    .join(', ');
}

/** Cap list length and per-entry size for tier-3 OTP *code* fields. */
export function boundPushOtpEntries(items: string[]): string[] {
  return items.slice(0, PUSH_OTP_ITEM_MAX).map((item) => {
    if (item.length <= PUSH_OTP_ENTRY_CHARS) return item;
    return `${item.slice(0, PUSH_OTP_ENTRY_CHARS)}…`;
  });
}

/**
 * Tier-3 verification links must stay complete (F79) — truncating mid-token
 * yields unusable URLs. Keep full strings up to PUSH_OTP_ITEM_MAX; callers pack
 * under the total body byte budget and omit the tail with an honest note.
 */
export function boundPushLinkEntries(items: string[]): string[] {
  return items.slice(0, PUSH_OTP_ITEM_MAX);
}

const MORE_LINKS_NOTE = (n: number) =>
  `(+${n} more links, open the dashboard to view)`;

/**
 * Pack full verification links under the remaining **JSON-escaped** body budget
 * (F79/F88). Never mid-truncates a URL; drops the tail and appends a +N note.
 * Measure with jsonEscapedByteLength so packing matches ntfy publish framing.
 */
export function packPushLinkLines(
  baseBody: string,
  links: string[],
  maxEscapedBytes = PUSH_MESSAGE_MAX_BYTES,
  measure: (text: string) => number = jsonEscapedByteLength,
): string[] {
  if (links.length === 0) return [];
  const candidates = boundPushLinkEntries(links);
  let dropped = Math.max(0, links.length - candidates.length);
  const kept: string[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const tryKept = [...kept, candidates[i]!];
    const stillDrop = dropped + (candidates.length - tryKept.length);
    const note = stillDrop > 0 ? `\n${MORE_LINKS_NOTE(stillDrop)}` : '';
    const trial = `${baseBody}\nLinks:\n${tryKept.join('\n')}${note}`;
    if (measure(trial) <= maxEscapedBytes) {
      kept.push(candidates[i]!);
      continue;
    }
    dropped += candidates.length - kept.length;
    break;
  }

  if (kept.length === 0) {
    // Even one full link does not fit; prefer an honest note over a broken URL.
    if (links.length > 0) {
      const onlyNote = `${baseBody}\nLinks:\n${MORE_LINKS_NOTE(links.length)}`;
      if (measure(onlyNote) <= maxEscapedBytes) {
        return [`Links:\n${MORE_LINKS_NOTE(links.length)}`];
      }
    }
    return [];
  }

  const out = [`Links:\n${kept.join('\n')}`];
  // dropped already includes candidates not kept + beyond PUSH_OTP_ITEM_MAX.
  if (dropped > 0) out.push(MORE_LINKS_NOTE(dropped));
  return out;
}

/**
 * Truncate plain text so its JSON-escaped form is ≤ maxEscapedBytes (F88).
 * Prefer whole code points; used for Preview when packing under ntfy budget.
 */
export function boundPreviewByEscapedBytes(text: string, maxEscapedBytes: number): string {
  if (jsonEscapedByteLength(text) <= maxEscapedBytes) return text;
  if (maxEscapedBytes <= 0) return '';
  let used = 0;
  let end = 0;
  for (const point of text) {
    const cost = jsonEscapedByteLength(point);
    if (used + cost > maxEscapedBytes) break;
    used += cost;
    end += point.length;
  }
  return text.slice(0, end);
}

/**
 * Truncate `text` to at most `maxBytes` UTF-8 bytes on a code-point boundary
 * (never mid-surrogate or mid multi-byte sequence), reserving room for `…`.
 */
export function boundTextBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  if (maxBytes < PUSH_BODY_ELLIPSIS_BYTES) return '';
  const budget = maxBytes - PUSH_BODY_ELLIPSIS_BYTES;
  if (budget <= 0) return PUSH_BODY_ELLIPSIS;

  let used = 0;
  let end = 0;
  for (const point of text) {
    const cost = Buffer.byteLength(point, 'utf8');
    if (used + cost > budget) break;
    used += cost;
    end += point.length;
  }
  return `${text.slice(0, end)}${PUSH_BODY_ELLIPSIS}`;
}

/** Enforce the total-body UTF-8 byte cap (final backstop after field caps). */
export function boundPushMessage(body: string, maxBytes = PUSH_MESSAGE_MAX_BYTES): string {
  return boundTextBytes(body, maxBytes);
}

/**
 * Mask standalone and embedded code-shaped alnum runs (including overlong
 * space/tight/colon/underscore-delimited runs like `US-UK-CA-WX-12` or
 * `US UK CA ABCD YZ`) when oversized HTML was skipped. All candidate spans are
 * collected against the original text and merged before replacement so earlier
 * matches cannot destroy neighboring tokens and leave a partial code visible.
 * Used only for tier-2 masking, never for OTP classification.
 */
function maskOversizedAlnumRuns(metaText: string): string {
  if (!metaText) return metaText;
  const spans: Array<{ start: number; end: number }> = [];
  const addSpan = (start: number, end: number) => {
    if (end > start) spans.push({ start, end });
  };
  const ALNUM_TOK_RE = /[A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]+/g;
  // Unbounded-group-count run matchers per separator family so overlong chains
  // (5+ groups or 9+ single-char tokens) are scanned whole for qualifying subruns.
  const RUN_MATCHERS = [
    /[A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]+(?:[ \t\u00a0\u2009\u202f\u3000]+[A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]+)+/g,
    /[A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]+(?:[ \t]*[-–—\u2010-\u2015\u2212\u00b7•/.][ \t]*[A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]+)+/g,
    /[A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]+(?::+[A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]+)+/g,
    /[A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]+(?:_+[A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]+)+/g,
    /[A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]+(?:[ \t\u00a0\u2009\u202f\u3000]*[-–—\u2010-\u2015\u2212\u00b7•/.][ \t\u00a0\u2009\u202f\u3000]*|[ \t\u00a0\u2009\u202f\u3000]+)[A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]+(?:(?:[ \t\u00a0\u2009\u202f\u3000]*[-–—\u2010-\u2015\u2212\u00b7•/.][ \t\u00a0\u2009\u202f\u3000]*|[ \t\u00a0\u2009\u202f\u3000]+)[A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]+)*/g,
  ];
  const scanText = (
    text: string,
    mapSpan?: (start: number, end: number) => { start: number; end: number } | null,
  ) => {
    const consider = (start: number, end: number) => {
      const mapped = mapSpan ? mapSpan(start, end) : { start, end };
      if (!mapped) return;
      const slice = metaText.slice(mapped.start, mapped.end);
      if (isMetaAlnumOtpForm(slice) && isDisplayableAlnumCode(slice)) {
        addSpan(mapped.start, mapped.end);
      }
    };
    // 1. Standalone candidates (continuous + bounded delimited)
    collectMetaAlnumForms(text, (_form, start, end) => consider(start, end));
    // 2. Bounded subruns inside any delimited run (including overlong chains)
    for (const re of RUN_MATCHERS) {
      for (const m of text.matchAll(re)) {
        const run = m[0]!;
        const runStart = m.index ?? 0;
        const toks: Array<{ start: number; end: number }> = [];
        for (const tok of run.matchAll(ALNUM_TOK_RE)) {
          const s = runStart + (tok.index ?? 0);
          toks.push({ start: s, end: s + tok[0]!.length });
        }
        if (toks.length < 2) continue;
        for (let i = 0; i < toks.length; i += 1) {
          for (let len = 2; len <= 8 && i + len <= toks.length; len += 1) {
            // Delimited OTP groups are 1–4 chars each; longer words (e.g. "Reference")
            // are prose context, not part of a delimited code.
            let allShort = true;
            for (let k = i; k < i + len; k += 1) {
              if (toks[k]!.end - toks[k]!.start > 4) {
                allShort = false;
                break;
              }
            }
            if (!allShort) break;
            consider(toks[i]!.start, toks[i + len - 1]!.end);
          }
        }
      }
    }
  };
  // Numeric code runs join the same span set before merging, so an alnum
  // span cannot consume the tail of `123:456` and leave `123` visible.
  for (const m of metaText.matchAll(otpCodeRunRe())) {
    const start = m.index ?? 0;
    addSpan(start, start + m[0].length);
  }
  scanText(metaText);
  const { normalized, map } = nfkcWithSourceMap(metaText);
  if (normalized !== metaText) {
    scanText(normalized, (start, end) => {
      const sourceStart = map[start]!;
      const sourceEnd = end < normalized.length ? map[end]! : metaText.length;
      return sourceEnd > sourceStart ? { start: sourceStart, end: sourceEnd } : null;
    });
  }
  if (spans.length === 0) return metaText;
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Array<{ start: number; end: number }> = [spans[0]!];
  for (let i = 1; i < spans.length; i += 1) {
    const cur = spans[i]!;
    const prev = merged[merged.length - 1]!;
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push({ ...cur });
    }
  }
  let out = '';
  let cursor = 0;
  for (const span of merged) {
    out += metaText.slice(cursor, span.start) + '•••';
    cursor = span.end;
  }
  out += metaText.slice(cursor);
  return out;
}


/**
 * Mask already-extracted OTP codes/links in metadata text for tier-2 pushes.
 * Links: normalize via validatedHttpUrl then replace original spelling
 * (maskNormalizedHttpUrls). Alnum codes (F77/F83/F91/F95): exact-form
 * alternation before digit runs so `ABC-1234` is not half-masked to `ABC-•••`
 * when both spellings are in the code set, and letter-only `WXYZ` is bucketed
 * as exact alnum (not silently dropped via empty canonicalDigits). Digit codes:
 * otpCodeRunRe + canonicalDigits (F69/F75) after alnum.
 */
export function maskSensitiveFragments(
  text: string,
  codes: string[],
  links: string[],
): string {
  if (!text) return text;
  // URLs first so a full verify link is one unit before code scans.
  let result = maskNormalizedHttpUrls(text, links);
  const digitCanon = new Set<string>();
  const exactAlnum: string[] = [];
  for (const code of codes) {
    if (!code) continue;
    if (isMetaAlnumOtpForm(code)) {
      exactAlnum.push(code);
      continue;
    }
    const canon = canonicalDigits(code);
    if (canon) digitCanon.add(canon);
  }
  // F91: alnum spans before digit sub-runs — digit pass would otherwise rewrite
  // `ABC-1234` → `ABC-•••` and leave a non-matching `ABC-` prefix leak.
  const alnumRe = buildAlnumMaskRe(exactAlnum);
  if (alnumRe) {
    result = result.replace(alnumRe, '•••');
  }
  if (digitCanon.size > 0) {
    result = result.replace(otpCodeRunRe(), (run) =>
      digitCanon.has(canonicalDigits(run)) ? '•••' : run,
    );
  }
  return result;
}

/**
 * Truncate plain-text preview on a Unicode code-point boundary (F82).
 * Avoids lone surrogates from `String#slice` mid-emoji. Count is code points,
 * same numeric cap as PUSH_BODY_PREVIEW_CHARS.
 */
export function boundPreviewChars(text: string, maxChars = PUSH_BODY_PREVIEW_CHARS): string {
  if (!text) return text;
  let count = 0;
  let end = 0;
  for (const point of text) {
    if (count >= maxChars) break;
    count += 1;
    end += point.length;
  }
  return text.slice(0, end);
}

/**
 * Mask From/Subject for tier-2 pushes. Message-level only (depends on extras,
 * not the recipient) so processWatchedMessage can memoize once per mail.
 */
export function maskTier2Metadata(
  extras: MailContentExtras,
): { from: string; subject: string } {
  // Cap From/Subject independently so OTP/preview content still fits.
  // Tier 2 must not leak OTP/link strings in metadata. Codes: body extras +
  // numeric extraction over subject/from. Links in metadata: ALL http(s) URLs
  // (extractHttpLinks — no LINK_INTENT filter) so "Verify here: https://…"
  // still redacts; extras.links stay intent-filtered for policy/tier-3 only.
  //
  // F120: cap metadata BEFORE extraction/masking. Only the capped prefixes are
  // ever published (buildMailArrivalMessage re-caps at PUSH_META_FIELD_MAX_BYTES),
  // so scanning untrusted full-length headers just lets a strong-cue subject
  // with thousands of distinct tokens compile one enormous masking alternation
  // and stall the single watcher. The window keeps 64 extra code points so any
  // form starting inside the published prefix (max form ~30 chars) still ends
  // inside the window and gets masked — no half-form leak at the cut.
  let from = boundPreviewChars(extras.from, PUSH_META_FIELD_MAX_BYTES + 64);
  let subject = boundPreviewChars(extras.subject, PUSH_META_FIELD_MAX_BYTES + 64);
  const metaText = [from, subject].filter(Boolean).join('\n');
  const metaOtp = extractNumericOtp(metaText.trim());
  const metaHttpLinks = extractHttpLinks(metaText);
  // Body codes enter the mask list when their digit-only form appears as any
  // continuous/delimited meta run (F69: body `123456` ↔ subject `123-456`).
  // O(|meta|) collect + O(|codes|) filter — not a per-needle scan of meta.
  // otpCodeRunRe excludes newlines so from\nsubject cannot glue digits (F70).
  const metaCanonRuns = new Set<string>();
  // Surface spellings of meta digit runs (continuous + delimited shapes).
  const metaDigitSurfaces: string[] = [];
  for (const match of metaText.matchAll(otpCodeRunRe())) {
    const surface = match[0]!;
    const canon = canonicalDigits(surface);
    if (!canon) continue;
    metaCanonRuns.add(canon);
    metaDigitSurfaces.push(surface);
  }
  // F102: under a strong cue on joined meta, every meta digit run joins
  // maskCodes by surface form — no KEYWORD_WINDOW / body confirmation.
  // Side effects: strong-cue subject can mask years/order ids and a digit run
  // only in From when Subject carries the cue — privacy over readability.
  // Skipped HTML could have confirmed any code in either field, even with
  // a plain alternative. Relax cue checks only for masking, never classification.
  const maskAllDigits = extras.htmlOversized || hasStrongOtpCue(metaText);
  // When oversized HTML is excluded, conservatively mask code-shaped alnum
  // tokens (the exact set bodyAlnumCueWindows could have extracted) without
  // masking ordinary sender/subject words like `auth@example.net`.
  const maskCodes = [
    ...metaOtp.codes,
    // F138: code-shaped alnum extras enter by exact/normalized form too —
    // `Reference A1B2` has no cue and no digit run, so the digit-canon
    // filter alone published the repeated body code unchanged.
    ...extras.codes.filter(
      (code) => metaCanonRuns.has(canonicalDigits(code)) || isMetaAlnumOtpForm(code),
    ),
    ...extractMetaAlnumCodes(subject),
    ...extractMetaAlnumCodes(from),
    ...(maskAllDigits ? metaDigitSurfaces : []),
  ];
  const maskLinks = [...extras.links, ...metaHttpLinks];
  if (extras.htmlOversized) {
    // Mask URLs first, then collect & merge all overlapping alnum spans on the
    // intact metadata before digit/exact-code replacement runs.
    from = maskOversizedAlnumRuns(maskNormalizedHttpUrls(from, maskLinks));
    subject = maskOversizedAlnumRuns(maskNormalizedHttpUrls(subject, maskLinks));
  }
  from = maskSensitiveFragments(from, maskCodes, maskLinks);
  subject = maskSensitiveFragments(subject, maskCodes, maskLinks);
  return { from, subject };
}

/** Options for packing under the live ntfy JSON message budget (F88). */
export type BuildMailArrivalOptions = {
  /** When set, framing budget accounts for ntfy click (with click-drop). */
  clickUrl?: string;
};

/** How many input links were omitted from a packPushLinkLines result. */
function countDroppedPackedLinks(links: string[], linkLines: string[]): number {
  if (links.length === 0) return 0;
  let kept = 0;
  for (const line of linkLines) {
    if (!line.startsWith('Links:\n')) continue;
    for (const part of line.slice('Links:\n'.length).split('\n')) {
      // Note-only block is `Links:\n(+N more…)` — not a kept URL.
      if (part && !part.startsWith('(+')) kept += 1;
    }
  }
  return Math.max(0, links.length - kept);
}

/**
 * Pack tier-3 body under one escaped-byte budget (F88 order: links first,
 * preview eats remainder). Returns the body plus how many links were evicted.
 */
function packTier3ArrivalBody(
  head: string,
  codesLine: string,
  previewSource: string,
  links: string[],
  maxEscaped: number,
): { body: string; droppedLinks: number } {
  const baseNoPreview = head + (codesLine ? `\n${codesLine}` : '');
  const linkLines = packPushLinkLines(baseNoPreview, links, maxEscaped);
  const withLinks =
    linkLines.length > 0 ? `${baseNoPreview}\n${linkLines.join('\n')}` : baseNoPreview;

  let previewLine = '';
  if (previewSource) {
    const roomForPreview =
      maxEscaped -
      jsonEscapedByteLength(withLinks) -
      jsonEscapedByteLength('\nPreview: ');
    if (roomForPreview > 0) {
      const trimmed = boundPreviewByEscapedBytes(previewSource, roomForPreview);
      if (trimmed) previewLine = `Preview: ${trimmed}`;
    }
  }

  // Assembly: title/From/Subject → Preview → Codes → Links.
  const parts = [head];
  if (previewLine) parts.push(previewLine);
  if (codesLine) parts.push(codesLine);
  if (linkLines.length > 0) parts.push(...linkLines);
  return {
    body: parts.join('\n'),
    droppedLinks: countDroppedPackedLinks(links, linkLines),
  };
}

/** Build the human-facing push body for one identity's content tier. */
export function buildMailArrivalMessage(
  address: string,
  tier: PushContentTier,
  hasOtpOrLink: boolean,
  extras: MailContentExtras,
  maskedTier2Meta?: { from: string; subject: string },
  options: BuildMailArrivalOptions = {},
): string {
  // Pack under the JSON-escaped message budget so full links survive publish()
  // serialization (F88). Conservative max topic length matches ntfy cap.
  const level = hasOtpOrLink ? 'urgent' : 'normal';
  const frameBase = {
    title: 'openagent.email new mail',
    level: level as 'urgent' | 'normal',
    tags: ['email'],
  };
  const availableWithClick = notifyAvailableMessageBytes({
    ...frameBase,
    click: options.clickUrl,
  });
  const availableNoClick = notifyAvailableMessageBytes(frameBase);
  // F93 dual budgets for tier-3 packing: ntfy residual with/without click.
  // Both sides use the same residual source (notifyAvailableMessageBytes); we
  // deliberately do **not** min with historical PUSH_MESSAGE_MAX_BYTES (3500)
  // here — that undercut a larger no-click residual (~3846) and evicted links
  // that publish()'s click-drop could still deliver. Tier 1–2 still use the
  // historical raw-byte cap below.
  const maxWithClick = availableWithClick;
  const maxNoClick = availableNoClick;

  const lines: string[] = [
    hasOtpOrLink
      ? `${address} received new email (contains OTP or verification link)`
      : `${address} received new email`,
  ];

  if (tier >= 2) {
    let from = extras.from;
    let subject = extras.subject;
    if (tier < 3) {
      const masked = maskedTier2Meta ?? maskTier2Metadata(extras);
      from = masked.from;
      subject = masked.subject;
    }
    if (from) {
      lines.push(`From: ${boundTextBytes(from, PUSH_META_FIELD_MAX_BYTES)}`);
    }
    if (subject) {
      lines.push(`Subject: ${boundTextBytes(subject, PUSH_META_FIELD_MAX_BYTES)}`);
    }
  }

  if (tier >= 3) {
    const codes = boundPushOtpEntries(extras.codes);
    const codesLine = codes.length ? `Codes: ${codes.join(', ')}` : '';
    const head = lines.join('\n');
    // Prefer with-click packing so click survives when everything fits (F93).
    const packedWith = packTier3ArrivalBody(
      head,
      codesLine,
      extras.preview,
      extras.links,
      maxWithClick,
    );
    if (
      options.clickUrl &&
      maxNoClick > maxWithClick
    ) {
      // F125: when the head alone is over the with-click budget the click
      // cannot survive this payload at all — any with-click degradation
      // (omitted/truncated preview) was for nothing, so also repack no-click.
      const clickDoomed = jsonEscapedByteLength(packedWith.body) > maxWithClick;
      if (clickDoomed || packedWith.droppedLinks > 0) {
        const packedNo = packTier3ArrivalBody(
          head,
          codesLine,
          extras.preview,
          extras.links,
          maxNoClick,
        );
        // Click doomed → roomier pack retains more preview, publish()'s
        // click-drop (F76) delivers it minus the action. Otherwise prefer
        // fewer link evictions; equal eviction → keep with-click packing.
        if (clickDoomed || packedNo.droppedLinks < packedWith.droppedLinks) {
          return packedNo.body;
        }
      }
    }
    return packedWith.body;
  }

  // Tier 1–2: raw byte bound is fine (no long verify links).
  const body = lines.join('\n');
  const withClickCap = Math.min(PUSH_MESSAGE_MAX_BYTES, maxWithClick);
  // F123: never truncate the core alert to preserve the click action — a long
  // DASHBOARD_PUBLIC_URL would otherwise shrink the with-click budget below
  // the interrupt text itself (`fox@example.…`). When the body only fits
  // without the click, pack under the no-click budget; publish()'s click-drop
  // fallback (F76) delivers it minus the action.
  if (options.clickUrl && Buffer.byteLength(body, 'utf8') > withClickCap) {
    return boundPushMessage(body, Math.min(PUSH_MESSAGE_MAX_BYTES, maxNoClick));
  }
  return boundPushMessage(body, withClickCap);
}

/** Process one newly delivered message. Exported for policy/security tests. */
export async function processWatchedMessage(
  message: WatchedMessage,
  identities: Identity[],
  policy: 'otp' | 'all' | 'none',
  dispatch: WatcherDispatch,
  options: ProcessWatchedOptions = {},
): Promise<void> {
  if (policy === 'none') return;
  const recipients = messageRecipients(message as FetchMessageObject);
  const matched = identities.filter((identity) => recipients.has(identity.address));
  if (matched.length === 0) return;

  let hasOtpOrLink = false;
  let approvalPreview: string | null = null;
  let hasAuthenticatedApproval = false;
  const extras: MailContentExtras = {
    subject: typeof message.envelope?.subject === 'string' ? message.envelope.subject : '',
    from: formatAddressList(message.envelope?.from as Array<{ name?: string | null; address?: string | null }> | undefined),
    preview: '',
    codes: [],
    links: [],
  };

  if (message.source) {
    try {
      const { parsed, text: bodyText, html, htmlOversized } = await parseMailForExtraction(message.source);
      extras.htmlOversized = htmlOversized;
      if (!extras.subject && typeof parsed.subject === 'string') {
        extras.subject = parsed.subject;
      }
      if (!extras.from && parsed.from?.text) {
        extras.from = parsed.from.text;
      }
      const parsedText = bodyText.trim();
      const htmlText = html ? htmlToText(html) : '';
      const text = parsedText || htmlText;
      const effectiveText = [text.trim(), htmlText].filter(Boolean).join('\n');
      const otp = extractNumericOtp(effectiveText, html);
      hasOtpOrLink = otp.codes.length > 0 || otp.links.length > 0;
      extras.codes = otp.codes;
      extras.links = otp.links;
      for (const code of extractBodyAlnumCodes(text, htmlText)) {
        hasOtpOrLink = true;
        if (!extras.codes.includes(code)) extras.codes.push(code);
      }
      extras.preview = boundPreviewChars(text, PUSH_BODY_PREVIEW_CHARS);
      // 存在性预筛（headers.has）只是便宜闸门，不是认证：伪造 / 重复 /
      // header-array 形态只要带该头，必须进入下方完整签名解析器。#75 未再
      // 加 header-array/大小写负筛——无生产 profile 证明此处是热点。
      const approval = parsed.headers.has('x-oa-task-approval-event')
        ? await approvalEventForWatcher(message as FetchMessageObject)
        : null;
      if (approval) {
        hasAuthenticatedApproval = true;
        approvalPreview = approval.type === 'request'
          ? 'Approval request recorded. Open the task dashboard to review.'
          : approval.type === 'decision'
            ? `Approval decision recorded: ${approval.decision}.`
            : 'Approval expired.';
        // A trusted approval push is intentionally metadata-only. Do not let
        // arbitrary action arguments/body be reintroduced through OTP/links.
        extras.preview = approvalPreview;
        extras.codes = [];
        extras.links = [];
        hasOtpOrLink = false;
      }
    } catch {
      // A malformed message is never an OTP match. `all` policy still sends a
      // payload with no message content, which is safe and useful.
    }
  }
  // F110: classify on the subject too — a subject-only code or verify link
  // (`Subject: Your verification code is 123456` with a plain body) must still
  // pass the `otp` policy. The subject line itself shows at tier ≥2 (masked at
  // tier 2). F116/F119: ALWAYS merge subject credentials into extras (deduped)
  // — tier 3 would otherwise truncate a long signed subject URL at the
  // metadata cap and publish an unusable partial link, even when the body
  // independently matched.
  if (extras.subject && !approvalPreview) {
    const subjectOtp = extractNumericOtp(extras.subject.trim());
    hasOtpOrLink =
      hasOtpOrLink || subjectOtp.codes.length > 0 || subjectOtp.links.length > 0;
    for (const code of subjectOtp.codes) {
      if (!extras.codes.includes(code)) extras.codes.push(code);
    }
    for (const link of subjectOtp.links) {
      if (!extras.links.includes(link)) extras.links.push(link);
    }
    // F134/F136: scan the whole subject independently and only classify
    // displayable codes. Masking also covers ordinary words under a cue.
    const subjectAlnum = extractMetaAlnumCodes(extras.subject);
    // F136: classify only on code-shaped candidates — `Error code has
    // expired` over-extracts English words for masking but is not an OTP.
    if (subjectAlnum.some(isDisplayableAlnumCode)) hasOtpOrLink = true;
    for (const code of subjectAlnum) {
      if (!isDisplayableAlnumCode(code)) continue;
      if (!extras.codes.includes(code)) extras.codes.push(code);
    }
  }
  if (policy === 'otp' && !hasOtpOrLink && !hasAuthenticatedApproval) return;

  const clickUrl = options.clickUrl;
  // Tier-2 metadata mask is message-level; compute at most once per mail.
  let tier2Meta: { from: string; subject: string } | undefined;
  const maxAttempts = 3;

  for (const identity of matched) {
    // Re-read per identity after await simpleParser / previous publish so a
    // concurrent tier change or DELETE is visible before the next payload.
    const refreshed = options.refreshIdentity?.(identity.address);
    // findIdentity undefined = deleted (store corrupt throws). Do not fall back
    // to the pre-parse snapshot — that would still emit tier-3 OTP after DELETE.
    if (options.refreshIdentity && !refreshed) continue;
    let current = refreshed ?? identity;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const tier = resolvePushContentTier(current);
      if (tier === 2 && !tier2Meta) tier2Meta = maskTier2Metadata(extras);
      const level = hasOtpOrLink ? 'urgent' : 'normal';
      const body = buildMailArrivalMessage(
        current.address,
        tier,
        hasOtpOrLink,
        extras,
        tier === 2 ? tier2Meta : undefined,
        { clickUrl: options.clickUrl },
      );
      // Re-check at the publish fetch boundary (after publish's own awaits).
      // Abort only when privacy tightened (delete or downgrade); upgrades keep
      // the already-safe lower-tier body. `tier` is closed over per attempt.
      const beforeSend = options.refreshIdentity
        ? (): boolean => {
            const again = options.refreshIdentity!(identity.address);
            return again !== undefined && resolvePushContentTier(again) >= tier;
          }
        : undefined;
      try {
        await publishWithRetry(
          () => dispatch.publish({
            target: 'user',
            title: 'openagent.email new mail',
            message: body,
            level,
            tags: ['email'],
            // Truncate rather than throw: publish errors before UID advance stall
            // the watcher (F76). Manual /v1/notify keeps the default overflow=error.
            overflow: 'truncate',
            source: 'watcher',
            logicalChannel: 'user-alerts',
            // tier 3 才把正文/OTP 送出服务器；与 level 正交，供 UI 默认遮蔽。
            sensitive: tier === 3,
            identityAddress: current.address,
            ...(clickUrl ? { click: clickUrl } : {}),
            ...(beforeSend ? { beforeSend } : {}),
          }),
          options.wait ?? sleep,
        );
        break; // sent
      } catch (err) {
        if (err instanceof WatcherPublishError) {
          if (isNotifyServiceFailure(err.reason)) throw err;
          (options.error ?? console.error)(
            `[notify] IMAP watcher skipped identity ${current.address} after ${err.attempts} publish attempts:`,
            watcherErrorLogMessage(err.reason),
          );
          break;
        }
        if (!(err instanceof NotifyError && err.code === 'notify_cancelled')) throw err;
        if (!options.refreshIdentity) break;
        // Downgrade: rebuild at the safer tier. Delete: silent skip.
        const again = options.refreshIdentity(identity.address);
        if (!again) break;
        if (resolvePushContentTier(again) < tier) {
          current = again;
          continue;
        }
        break;
      }
    }
  }
}

type WatchConnectionRuntime = {
  identities: typeof listIdentities;
  identity: typeof findIdentity;
  wait: typeof sleep;
  error: typeof console.error;
  now: typeof Date.now;
};

/** @internal Exported so poison-message batch progression can be regression-tested. */
export function createNtfySink(
  publish: NotifyService['publish'] = notificationService().publish.bind(notificationService()),
  watermark: SinkWatermark = {},
): EventSink {
  return {
    id: 'ntfy',
    isEnabled: () => config.ntfy.enabled && config.ntfy.pushPolicy !== 'none',
    watermark,
    async handleMail(event, context) {
      await processWatchedMessage(
        event.message,
        context?.identities ?? listIdentities(),
        config.ntfy.pushPolicy,
        { publish },
        {
          clickUrl: context?.clickUrl ?? config.dashboardPublicUrl,
          refreshIdentity: context?.refreshIdentity ?? findIdentity,
          wait: context?.wait ?? sleep,
          error: context?.error ?? console.error,
        },
      );
    },
  };
}

/** @internal Exported so poison-message batch progression can be regression-tested. */
export async function watchConnection(
  signal: AbortSignal,
  client: ImapFlow,
  dispatch: WatcherDispatch | EventDispatcher,
  watermark: WatcherWatermark,
  runtime: WatchConnectionRuntime = {
    identities: listIdentities,
    identity: findIdentity,
    wait: sleep,
    error: console.error,
    now: Date.now,
  },
): Promise<void> {
  let lock: Awaited<ReturnType<ImapFlow['getMailboxLock']>> | undefined;
  let consecutivePublishSkips = 0;
  try {
    lock = await client.getMailboxLock('INBOX');
    // F111: track the selected mailbox generation so a recreated INBOX
    // re-anchors the watermark instead of starving notifications.
    // (client.mailbox is `false | MailboxObject` before/without selection.)
    const uidValidity = client.mailbox ? client.mailbox.uidValidity : undefined;

    if (isEventDispatcher(dispatch)) {
      const getActiveMailSinks = (): EventSink[] => {
        const sinks = dispatch.getMailSinks().filter((s) => {
          try {
            return s.isEnabled();
          } catch (err) {
            runtime.error(
              `[${s.id}] IMAP watcher skipped sink after isEnabled threw:`,
              watcherErrorLogMessage(err),
            );
            return false;
          }
        });
        for (const sink of sinks) {
          if (!sink.watermark) sink.watermark = {};
        }
        return sinks;
      };

      const reconcileServiceFailures = (sinks: EventSink[], currentUids: number[]): void => {
        const now = runtime.now();
        for (const sink of sinks) {
          const wm = sink.watermark!;
          if (!wm.serviceFailure) continue;
          const failedUid = wm.serviceFailure.uid;
          const isExpunged = !currentUids.includes(failedUid);
          const unavailableMs = Math.max(0, now - wm.serviceFailure.sinceMs);
          const isTimedOut = unavailableMs >= SERVICE_FAILURE_MAX_MS;

          if (isExpunged) {
            runtime.error(
              `[${sink.id}] CRITICAL IMAP watcher abandoned expunged UID ${failedUid} ` +
                `(deleted from mailbox before service recovery):`,
              watcherErrorLogMessage('message expunged during service failure'),
            );
            wm.uid = Math.max(wm.uid ?? 0, failedUid);
            wm.serviceFailure = undefined;
          } else if (isTimedOut) {
            runtime.error(
              `[${sink.id}] CRITICAL IMAP watcher abandoned UID ${failedUid} after service ` +
                `failure persisted for ${unavailableMs}ms (hard limit: ${SERVICE_FAILURE_MAX_MS}ms):`,
              watcherErrorLogMessage('service failure timeout'),
            );
            wm.uid = Math.max(wm.uid ?? 0, failedUid);
            wm.serviceFailure = undefined;
          }
        }
      };

      const getUnionPending = (sinks: EventSink[], allUids: number[]): number[] => {
        reconcileServiceFailures(sinks, allUids);
        const pendingSet = new Set<number>();
        for (const sink of sinks) {
          const unseen = unseenWatcherUids(allUids, sink.watermark!, uidValidity);
          for (const uid of unseen) {
            pendingSet.add(uid);
          }
        }
        return Array.from(pendingSet).sort((a, b) => a - b);
      };

      const initial = await client.search({ all: true }, { uid: true });
      const initialUids = Array.isArray(initial) ? initial : [];
      let pending = getUnionPending(getActiveMailSinks(), initialUids);
      if (watermark) {
        unseenWatcherUids(initialUids, watermark, uidValidity);
      }

      while (!signal.aborted) {
        if (pending.length > 0) {
          for await (const message of client.fetch(
            pending,
            {
              envelope: true,
              headers: ['delivered-to'],
              source: true,
              flags: true,
              internalDate: true,
            },
            { uid: true },
          )) {
            const currentMailSinks = getActiveMailSinks();
            let allFailedWithServiceFailure = currentMailSinks.length > 0;
            let lastServiceError: unknown = null;

            for (const sink of currentMailSinks) {
              const wm = sink.watermark!;
              if (wm.uid !== undefined && message.uid <= wm.uid && wm.serviceFailure?.uid !== message.uid) {
                allFailedWithServiceFailure = false;
                continue;
              }
              if (wm.serviceFailure && wm.serviceFailure.uid < message.uid) {
                continue;
              }

              try {
                await sink.handleMail!(
                  { type: 'mail.received', message, uidValidity },
                  {
                    clickUrl: config.dashboardPublicUrl,
                    refreshIdentity: (address) => runtime.identity(address),
                    wait: runtime.wait,
                    error: runtime.error,
                    identities: runtime.identities(),
                  },
                );
                wm.uid = Math.max(wm.uid ?? 0, message.uid);
                wm.serviceFailure = undefined;
                wm.consecutivePublishSkips = 0;
                allFailedWithServiceFailure = false;
              } catch (err) {
                const reason = err instanceof WatcherPublishError ? err.reason : err;
                if (isSinkServiceFailure(reason)) {
                  lastServiceError = reason;
                  const now = runtime.now();
                  const observed = wm.serviceFailure;
                  if (!observed || observed.uid !== message.uid) {
                    wm.serviceFailure = { uid: message.uid, sinceMs: now };
                  } else {
                    const unavailableMs = Math.max(0, now - observed.sinceMs);
                    if (unavailableMs >= SERVICE_FAILURE_MAX_MS) {
                      runtime.error(
                        `[${sink.id}] CRITICAL IMAP watcher abandoned UID ${message.uid} after service ` +
                          `failure persisted for ${unavailableMs}ms (hard limit: ${SERVICE_FAILURE_MAX_MS}ms):`,
                        watcherErrorLogMessage(reason),
                      );
                      wm.serviceFailure = undefined;
                      wm.uid = Math.max(wm.uid ?? 0, message.uid);
                      allFailedWithServiceFailure = false;
                    }
                  }
                } else {
                  allFailedWithServiceFailure = false;
                  wm.consecutivePublishSkips = (wm.consecutivePublishSkips ?? 0) + 1;
                  const attempts = err instanceof WatcherPublishError ? err.attempts : 1;
                  runtime.error(
                    `[${sink.id}] IMAP watcher skipped UID ${message.uid} after ${attempts} publish attempts ` +
                      `(consecutive skips: ${wm.consecutivePublishSkips}):`,
                    watcherErrorLogMessage(reason),
                  );
                  wm.serviceFailure = undefined;
                  wm.uid = Math.max(wm.uid ?? 0, message.uid);
                }
              }
            }

            if (allFailedWithServiceFailure && lastServiceError) {
              throw lastServiceError instanceof Error ? lastServiceError : new Error(String(lastServiceError));
            }

            if (watermark) {
              watermark.uidValidity = uidValidity;
              const maxSinkUid = Math.max(0, ...currentMailSinks.map((s) => s.watermark?.uid ?? 0));
              watermark.uid = Math.max(watermark.uid ?? 0, maxSinkUid);
            }
          }
        }
        pending = [];

        await Promise.race([client.idle(), runtime.wait(3_000)]);
        if (signal.aborted) break;
        const found = await client.search({ all: true }, { uid: true });
        const currentUids = Array.isArray(found) ? found : [];
        pending = getUnionPending(getActiveMailSinks(), currentUids);
      }
    } else {
      // Legacy single-sink dispatch path (100% backward compatible for tests)
      const initial = await client.search({ all: true }, { uid: true });
      let pending = unseenWatcherUids(Array.isArray(initial) ? initial : [], watermark, uidValidity);

      while (!signal.aborted) {
        if (pending.length > 0) {
          for await (const message of client.fetch(
            pending,
            {
              envelope: true,
              headers: ['delivered-to'],
              source: true,
              flags: true,
              internalDate: true,
            },
            { uid: true },
          )) {
            try {
              await processWatchedMessage(
                message,
                runtime.identities(),
                config.ntfy.pushPolicy,
                dispatch,
                {
                  clickUrl: config.dashboardPublicUrl,
                  // O(1) indexed lookup; mtime/invalidate cache still sees tier PUTs.
                  refreshIdentity: (address) => runtime.identity(address),
                  wait: runtime.wait,
                  error: runtime.error,
                },
              );
              consecutivePublishSkips = 0;
              watermark.serviceFailure = undefined;
            } catch (err) {
              if (!(err instanceof WatcherPublishError)) throw err;
              if (isNotifyServiceFailure(err.reason)) {
                const now = runtime.now();
                const observed = watermark.serviceFailure;
                if (!observed || observed.uid !== message.uid) {
                  watermark.serviceFailure = { uid: message.uid, sinceMs: now };
                  throw err;
                }
                const unavailableMs = Math.max(0, now - observed.sinceMs);
                if (unavailableMs < SERVICE_FAILURE_MAX_MS) throw err;
                runtime.error(
                  `[notify] CRITICAL IMAP watcher abandoned UID ${message.uid} after notification service ` +
                    `failure persisted for ${unavailableMs}ms (hard limit: ${SERVICE_FAILURE_MAX_MS}ms):`,
                  watcherErrorLogMessage(err.reason),
                );
              } else {
                consecutivePublishSkips += 1;
                runtime.error(
                  `[notify] IMAP watcher skipped UID ${message.uid} after ${err.attempts} publish attempts ` +
                    `(consecutive skips: ${consecutivePublishSkips}):`,
                  watcherErrorLogMessage(err.reason),
                );
              }
              watermark.serviceFailure = undefined;
            }
            watermark.uid = Math.max(watermark.uid ?? 0, message.uid);
          }
        }
        pending = [];

        await Promise.race([client.idle(), runtime.wait(3_000)]);
        if (signal.aborted) break;
        const found = await client.search({ all: true }, { uid: true });
        pending = unseenWatcherUids(Array.isArray(found) ? found : [], watermark, uidValidity);
      }
    }
  } finally {
    lock?.release();
    try {
      await client.logout();
    } catch {
      try {
        client.close();
      } catch {
        /* already closed */
      }
    }
  }
}

type WatcherRuntime = {
  connect: typeof connectImap;
  watch: typeof watchConnection;
  wait: typeof sleep;
  warn: typeof console.warn;
  connectionId: string;
  now: typeof Date.now;
};

/** @internal Exported so the reconnect/error boundary can be regression-tested. */
export async function runWatcher(
  signal: AbortSignal,
  dispatch: WatcherDispatch | EventDispatcher,
  runtime: WatcherRuntime = {
    connect: connectImap,
    watch: watchConnection,
    wait: sleep,
    warn: console.warn,
    connectionId: `${config.imap.host}:${config.imap.port}`,
    now: Date.now,
  },
): Promise<void> {
  const watermark: WatcherWatermark = {};
  let reconnectMs = RECONNECT_INITIAL_MS;
  while (!signal.aborted) {
    let connectedAt: number | undefined;
    try {
      const client = await runtime.connect();
      connectedAt = runtime.now();
      const onError = (err: unknown) => {
        runtime.warn(
          `[notify] IMAP watcher connection ${runtime.connectionId} error:`,
          watcherErrorLogMessage(err),
        );
        // ImapFlow emits connection errors outside the awaited command chain.
        // Closing makes the active IDLE/search fail into the reconnect guard.
        try {
          client.close();
        } catch {
          /* already closed */
        }
      };
      client.on('error', onError);
      try {
        await runtime.watch(signal, client, dispatch, watermark);
      } finally {
        client.off('error', onError);
      }
    } catch (err) {
      if (!signal.aborted) {
        runtime.warn(
          `[notify] IMAP watcher connection ${runtime.connectionId} reconnecting:`,
          watcherErrorLogMessage(err),
        );
      }
    }
    if (signal.aborted) break;
    if (connectedAt !== undefined && runtime.now() - connectedAt >= RECONNECT_STABLE_MS) {
      reconnectMs = RECONNECT_INITIAL_MS;
    }
    await waitForReconnect(runtime.wait, reconnectMs, signal);
    if (signal.aborted) break;
    reconnectMs = Math.min(reconnectMs * 2, RECONNECT_MAX_MS);
  }
}

let watcherAbort: AbortController | undefined;

/** Checks whether the notification watcher should run under the broadened startup gate (§11.4 item 1). */
export function isNotificationWatcherEnabled(cfg = config): boolean {
  return (cfg.ntfy.enabled && cfg.ntfy.pushPolicy !== 'none') || cfg.webhooks.enabled;
}

/** Start one process-wide watcher; calling it again returns the same stopper. */
export function startNotificationWatcher(cfg = config): () => void {
  if (!isNotificationWatcherEnabled(cfg)) return () => {};
  if (!watcherAbort) {
    watcherAbort = new AbortController();
    const dispatcher = getEventDispatcher();
    if (!dispatcher.getSink('ntfy')) {
      dispatcher.registerSink(createNtfySink());
    }
    if (!dispatcher.getSink('webhook')) {
      dispatcher.registerSink(createWebhookSink());
    }
    void runWatcher(watcherAbort.signal, dispatcher);
  }
  return () => {
    watcherAbort?.abort();
    watcherAbort = undefined;
  };
}


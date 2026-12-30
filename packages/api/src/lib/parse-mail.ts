import { simpleParser } from 'mailparser';
import { capEmailHtml, MAX_EMAIL_HTML_LENGTH } from './sanitize-email-html.ts';

const PROBE_OPTIONS = {
  skipHtmlToText: true,
  skipImageLinks: true,
} as const;

// Matches mailparser's MailParser.prototype.updateImageLinks rules verbatim:
// - exact `cid:` regex `/\bcid:([^'"\s]{1,256})/g`
// - exact CID string equality (first matching attachment wins)
// - image MIME types matching `/^image\/[\w]+$/i`
const MAILPARSER_CID_RE = /\bcid:([^'"\s]{1,256})/g;
const MAILPARSER_IMAGE_MIME_RE = /^image\/[\w]+$/i;

function estimateExpandedHtmlLength(
  html: string,
  attachments: readonly { cid?: string; contentType?: string; content?: Buffer; size?: number }[],
): number {
  if (!attachments.length || !html.includes('cid:')) return html.length;
  const cidDataUriLengths = new Map<string, number>();
  for (const att of attachments) {
    if (!att.cid || cidDataUriLengths.has(att.cid)) continue;
    if (!att.contentType || !MAILPARSER_IMAGE_MIME_RE.test(att.contentType)) continue;
    const rawBytes = att.content?.length ?? att.size ?? 0;
    const b64Len = Math.ceil(rawBytes / 3) * 4;
    // "data:<contentType>;base64,<b64>"
    cidDataUriLengths.set(att.cid, 13 + att.contentType.length + b64Len);
  }
  if (cidDataUriLengths.size === 0) return html.length;
  let total = html.length;
  for (const match of html.matchAll(MAILPARSER_CID_RE)) {
    const uriLen = cidDataUriLengths.get(match[1]!);
    if (uriLen !== undefined) {
      total += uriLen - match[0].length;
    }
  }
  return total;
}

export async function parseMailForExtraction(source: Buffer) {
  // Probe without HTML<->text conversions or CID Base64 expansion so oversized
  // HTML (raw or CID-expanded) is rejected before mailparser converts it or
  // allocates expanded image data URIs.
  const probe = await simpleParser(source, PROBE_OPTIONS);
  if (typeof probe.html !== 'string') {
    return { parsed: probe, htmlOversized: false, html: undefined, text: probe.text ?? '' };
  }
  if (
    probe.html.length > MAX_EMAIL_HTML_LENGTH ||
    estimateExpandedHtmlLength(probe.html, probe.attachments) > MAX_EMAIL_HTML_LENGTH
  ) {
    return { parsed: probe, htmlOversized: true, html: undefined, text: probe.text ?? '' };
  }
  // Within the cap: run full parse to preserve multipart/mixed composition,
  // HTML entity decoding, unquoted href fallback, and stamp verification.
  const parsed = await simpleParser(source);
  if (typeof parsed.html === 'string' && parsed.html.length > MAX_EMAIL_HTML_LENGTH) {
    return { parsed, htmlOversized: true, html: undefined, text: probe.text ?? '' };
  }
  return {
    parsed,
    htmlOversized: false,
    html: capEmailHtml(parsed.html),
    text: parsed.text ?? '',
  };
}

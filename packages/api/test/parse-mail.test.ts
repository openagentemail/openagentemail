// imap.ts 依赖 config 单例：必须先设 env 再动态 import，否则本文件若排在
// 全量测试前面，config 解析抛错会毒化后续所有文件（TDZ 级联）。
process.env.DOMAIN = 'test.example';
process.env.API_KEYS = 'admin-parse-mail-key';
process.env.IMAP_USER = 'agent@test.example';
process.env.IMAP_PASS = 'imap-secret';
process.env.SMTP_USER = 'agent@test.example';
process.env.SMTP_PASS = 'smtp-secret';
process.env.TASK_SIGNING_SECRET = 'parse-mail-task-signing-secret-32ch';
process.env.WEBHOOK_SIGNING_SECRET = 'parse-mail-webhook-signing-secret32';

const { expect, test } = await import('bun:test');
const { simpleParser } = await import('mailparser');
const { parseMailForExtraction } = await import('../src/lib/parse-mail.ts');
const { extractOtp } = await import('../src/lib/otp.ts');
const { toDetail } = await import('../src/lib/imap.ts');
const { MAX_EMAIL_HTML_LENGTH } = await import('../src/lib/sanitize-email-html.ts');

test('oversized HTML fallback preserves plain text with inline images', async () => {
  const source = Buffer.from([
    'Content-Type: multipart/related; boundary=parts', '',
    '--parts', 'Content-Type: text/plain; charset=utf-8', '',
    'Café & <tea>', 'https://example.net/path',
    '--parts', 'Content-Type: text/html', '',
    '<img src="cid:logo">' + 'x'.repeat(MAX_EMAIL_HTML_LENGTH),
    '--parts', 'Content-Type: image/png', 'Content-ID: <logo>',
    'Content-Transfer-Encoding: base64', '', 'iVBORw0KGgo=',
    '--parts--', '',
  ].join('\r\n'));
  const baseline = await simpleParser(source, { skipHtmlToText: true });
  const { htmlOversized, text } = await parseMailForExtraction(source);
  expect(htmlOversized).toBe(true);
  expect(text).toBe('Café & <tea>\nhttps://example.net/path\n');
  expect(baseline.text).toBe(text);
});

test('oversized HTML-only message skips HTML-to-text conversion', async () => {
  const source = Buffer.from(
    'Content-Type: text/html\r\n\r\n<p>Your code is 123456</p>' +
      'x'.repeat(MAX_EMAIL_HTML_LENGTH),
  );
  const { htmlOversized, html, text, parsed } = await parseMailForExtraction(source);
  expect(htmlOversized).toBe(true);
  expect(html).toBeUndefined();
  expect(text).toBe('');
  expect(typeof parsed.html === 'string' && parsed.html.length > MAX_EMAIL_HTML_LENGTH).toBe(true);
});

test('CID image expansion crossing the cap marks htmlOversized without expanding CID', async () => {
  const imgBytes = Buffer.alloc(64 * 1024, 0x41).toString('base64');
  const source = Buffer.from([
    'Content-Type: multipart/related; boundary=cid', '',
    '--cid', 'Content-Type: text/html', '',
    '<p>Code 654321</p>' + '<img src="cid:big">'.repeat(10),
    '--cid', 'Content-Type: image/png', 'Content-ID: <big>',
    'Content-Transfer-Encoding: base64', '', imgBytes,
    '--cid--', '',
  ].join('\r\n'));
  const { htmlOversized, text, parsed } = await parseMailForExtraction(source);
  expect(htmlOversized).toBe(true);
  expect(text).toBe('');
  // CID image was not expanded into a huge Base64 data URI in HTML
  expect(typeof parsed.html === 'string' && parsed.html.length < MAX_EMAIL_HTML_LENGTH).toBe(true);
  // Detail projection still carries htmlTooLarge so UI disables rendered preview
  const detail = toDetail(1, parsed, text, htmlOversized);
  expect(detail.htmlTooLarge).toBe(true);
  expect(detail.otp.codes).toEqual([]);
});

test('within-cap multipart/mixed, unquoted href, and named separator entities stay intact', async () => {
  const mixed = Buffer.from([
    'Content-Type: multipart/mixed; boundary=mix', '',
    '--mix', 'Content-Type: text/html', '',
    '<p>Your verification code is 12&thinsp;34&thinsp;56</p><a href=https://example.com/verify>Verify</a>',
    '--mix', 'Content-Type: text/plain', '',
    'Footer text',
    '--mix--', '',
  ].join('\r\n'));
  const { htmlOversized, text, parsed } = await parseMailForExtraction(mixed);
  expect(htmlOversized).toBe(false);
  expect(text).toContain('Footer text');
  expect(text).toContain('https://example.com/verify');
  const otp = extractOtp(text, typeof parsed.html === 'string' ? parsed.html : undefined);
  expect(otp.codes).toContain('12\u200934\u200956');
  expect(otp.links).toContain('https://example.com/verify');
});

test('non-image CID attachment is not counted toward CID image expansion cap', async () => {
  const pdfBytes = Buffer.alloc(450 * 1024, 0x25).toString('base64');
  const source = Buffer.from([
    'Content-Type: multipart/related; boundary=pdf', '',
    '--pdf', 'Content-Type: text/html', '',
    '<p>Your verification code is 654321</p><a href="cid:doc">Attachment</a>',
    '--pdf', 'Content-Type: application/pdf', 'Content-ID: <doc>',
    'Content-Transfer-Encoding: base64', '', pdfBytes,
    '--pdf--', '',
  ].join('\r\n'));
  const { htmlOversized, html, text } = await parseMailForExtraction(source);
  expect(htmlOversized).toBe(false);
  expect(html).toBeDefined();
  expect(extractOtp(text, html).codes).toContain('654321');
});

test('multipart/mixed plain-text CID references crossing the cap are caught before full parse', async () => {
  const imgBytes = Buffer.alloc(200 * 1024, 0x42).toString('base64');
  const source = Buffer.from([
    'Content-Type: multipart/mixed; boundary=mixcid', '',
    '--mixcid', 'Content-Type: text/html', '',
    '<p>Hello</p>',
    '--mixcid', 'Content-Type: text/plain', '',
    'cid:pic cid:pic cid:pic',
    '--mixcid', 'Content-Type: image/png', 'Content-ID: <pic>',
    'Content-Transfer-Encoding: base64', '', imgBytes,
    '--mixcid--', '',
  ].join('\r\n'));
  const { htmlOversized, html, parsed } = await parseMailForExtraction(source);
  expect(htmlOversized).toBe(true);
  expect(html).toBeUndefined();
  expect(typeof parsed.html === 'string' && parsed.html.length < MAX_EMAIL_HTML_LENGTH).toBe(true);
});

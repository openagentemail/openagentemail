import { describe, expect, test } from 'bun:test';
import { htmlToText } from '../src/lib/otp.ts';
import { capEmailHtml, MAX_EMAIL_HTML_LENGTH } from '../src/lib/sanitize-email-html.ts';

describe('htmlToText', () => {
  for (const token of ['<script>', '<style ', '<a ', '<div ', '<br', '<', '</p']) {
    test('320 KiB of ' + JSON.stringify(token), () => {
      const size = 320 * 1024;
      const input = token.repeat(Math.ceil(size / token.length)).slice(0, size);
      const start = performance.now();
      const output = htmlToText(input);
      expect(performance.now() - start).toBeLessThan(1500);
      expect(output === (token === '<script>' ? '' : input.trim())).toBe(true);
    });
  }

  test('non-content blocks end at the first matching close, even for prefix names', () => {
    expect(htmlToText('a<ScRiPtx>1</style>2</script>b<style>3</STYLE>c<head>4</head>d'))
      .toBe('a b c d');
    expect(htmlToText('<script>unclosed<style>gone</style>visible')).toBe('unclosed visible');
    expect(htmlToText('<head>one</style>two')).toBe('onetwo');
  });

  test('anchors separate, inline tags join, and entities decode after stripping', () => {
    expect(htmlToText('x<a href="url">77</a><span>4102</span>&nbsp;&lt;b&gt;&#x21;&#33;'))
      .toBe('x 774102 <b>!!');
    expect(htmlToText('x<a_>y<aİ>z<DİV>q<ſcript>w</script>')).toBe('xy zqw');
  });

  test('block boundaries and breaks preserve at most one blank line', () => {
    expect(htmlToText('a<DIV id=x>b</div><h6>c</h6>d<br\u00a0/>e<br><br><br>f'))
      .toBe('a\nb\n\nc\nd\ne\n\nf');
  });

  test('malformed tags consume delimiters in replacement order', () => {
    expect(htmlToText('a<div <a>>b')).toBe('a\nb');
    expect(htmlToText('a<br</p>/>b')).toBe('a\nb');
    expect(htmlToText('a<x<div>b>c<>d')).toBe('ac<>d');
  });
});

test('capEmailHtml keeps strings through 512 KiB inclusive', () => {
  const limit = 'x'.repeat(512 * 1024);
  expect(MAX_EMAIL_HTML_LENGTH).toBe(limit.length);
  expect(capEmailHtml(limit)).toBe(limit);
  expect(capEmailHtml(limit + 'x')).toBeUndefined();
  expect(capEmailHtml('')).toBe('');
  expect(capEmailHtml(false)).toBeUndefined();
  expect(capEmailHtml(undefined)).toBeUndefined();
});

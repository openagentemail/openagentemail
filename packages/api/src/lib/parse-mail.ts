import { simpleParser } from 'mailparser';
import { MAX_EMAIL_HTML_LENGTH } from './sanitize-email-html.ts';

export async function parseMailForExtraction(source: Buffer) {
  const parsed = await simpleParser(source);
  // mailparser may mix converted HTML into parsed.text. Keep the original
  // parse for stamp verification, but exclude that HTML from extraction.
  if (typeof parsed.html === 'string' && parsed.html.length > MAX_EMAIL_HTML_LENGTH) {
    try {
      const plain = await simpleParser(source, { skipHtmlToText: true });
      return { parsed, text: plain.text ?? '' };
    } catch {
      return { parsed, text: '' };
    }
  }
  return { parsed, text: parsed.text ?? '' };
}

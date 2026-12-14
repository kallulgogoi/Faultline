import { createHash } from 'node:crypto';
import { normalizeWhitespace } from './contracts';

export function computeContentHash(summary: string, descriptionText: string): string {
  const canonical = `${normalizeWhitespace(summary)}\n${normalizeWhitespace(descriptionText)}`;
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

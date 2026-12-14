const MAX_ADF_DEPTH = 100;

interface AdfNode {
  type?: unknown;
  text?: unknown;
  attrs?: Record<string, unknown>;
  content?: unknown;
}

const BLOCK_TYPES = new Set([
  'doc',
  'paragraph',
  'heading',
  'blockquote',
  'bulletList',
  'orderedList',
  'listItem',
  'codeBlock',
  'panel',
  'expand',
  'nestedExpand',
  'table',
  'tableRow',
  'tableCell',
  'tableHeader',
  'rule',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function collectAdfText(node: unknown, depth: number, out: string[]): void {
  if (depth > MAX_ADF_DEPTH || !isRecord(node)) {
    return;
  }

  const adf = node as AdfNode;
  const nodeType = typeof adf.type === 'string' ? adf.type : '';

  if (nodeType === 'text' && typeof adf.text === 'string') {
    out.push(adf.text);
    return;
  }

  if (nodeType === 'hardBreak') {
    out.push('\n');
    return;
  }

  if (nodeType === 'mention' && isRecord(adf.attrs)) {
    const label = adf.attrs.text;
    if (typeof label === 'string' && label.length > 0) {
      out.push(label);
    }
    return;
  }

  if (nodeType === 'emoji' && isRecord(adf.attrs)) {
    const emojiText = adf.attrs.text ?? adf.attrs.shortName;
    if (typeof emojiText === 'string' && emojiText.length > 0) {
      out.push(emojiText);
    }
    return;
  }

  if ((nodeType === 'inlineCard' || nodeType === 'blockCard') && isRecord(adf.attrs)) {
    const url = adf.attrs.url;
    if (typeof url === 'string' && url.length > 0) {
      out.push(url);
      if (nodeType === 'blockCard') {
        out.push('\n');
      }
    }
    return;
  }

  if (Array.isArray(adf.content)) {
    for (const child of adf.content) {
      collectAdfText(child, depth + 1, out);
    }
  }

  if (BLOCK_TYPES.has(nodeType) && out.length > 0) {
    const last = out[out.length - 1];
    if (last !== undefined && !last.endsWith('\n')) {
      out.push('\n');
    }
  }
}

export function adfToText(input: unknown): string {
  if (input === null || input === undefined) {
    return '';
  }
  if (typeof input === 'string') {
    return input.replace(/\r\n?/g, '\n').trim();
  }
  if (!isRecord(input)) {
    return '';
  }

  const parts: string[] = [];
  collectAdfText(input, 0, parts);
  return parts
    .join('')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

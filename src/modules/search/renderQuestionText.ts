/** A content block as stored in `questions.content` (see src/content/schema.ts). */
interface Block {
  type?: string;
  text?: string;
  value?: string;
  header?: string[];
  rows?: string[][];
  caption?: string;
  altText?: string;
}

/**
 * Flattens a question's content blocks into the plain text that gets embedded.
 *
 * Deliberately conservative, like the BEU server's stripper: only markers seen
 * in the corpus are removed (bold, inline code, `$` math delimiters). Runs of
 * underscores are fill-in-the-blank in GATE text and must survive.
 */
export function renderQuestionText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const raw of content as Block[]) {
    const text = renderBlock(raw);
    if (text) parts.push(text);
  }
  return parts.join('\n').trim();
}

function renderBlock(b: Block): string {
  switch (b.type) {
    case 'text':
      return clean(b.text);
    case 'markdown':
      return stripMarkers(b.text);
    case 'math':
    case 'code':
    case 'pseudocode':
      return clean(b.value);
    case 'table':
      return [b.header ?? [], ...(b.rows ?? [])]
        .map((row) => row.map(clean).filter(Boolean).join(' '))
        .filter(Boolean)
        .join('\n');
    case 'image':
      return clean(b.caption);
    case 'svg':
      return clean(b.altText ?? b.caption);
    default:
      return '';
  }
}

const clean = (s: string | undefined) => (s ?? '').replace(/\r\n?/g, '\n').trim();

function stripMarkers(s: string | undefined) {
  return clean(s)
    .replace(/\$\$([\s\S]+?)\$\$/g, '$1')
    .replace(/(?<!\\)\$([^$\n]+?)(?<!\\)\$/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
}

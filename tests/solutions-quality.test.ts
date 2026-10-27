import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadContent, type LoadedEdition, type LoadedSolution } from '@/content/load';
import type { Block, QuestionInput } from '@/content/schema';

const root = path.join(__dirname, '..', 'content');
const editionFolder = 'CS-2026-set-1';

let edition: LoadedEdition;
let byNumber: Map<number, LoadedSolution>;

beforeAll(async () => {
  const content = await loadContent(root);
  const found = content.editions.find((e) => e.folder === editionFolder);
  if (!found) throw new Error(`edition folder ${editionFolder} not found`);
  edition = found;
  byNumber = new Map(found.solutions.map((s) => [s.n, s]));
}, 60_000);

function blockText(b: Block): string {
  switch (b.type) {
    case 'text':
    case 'markdown':
      return b.text;
    case 'math':
    case 'code':
    case 'pseudocode':
      return b.value;
    case 'table':
      return [...b.header, ...b.rows.flat()].join(' ');
    case 'image':
      return b.caption ?? '';
    case 'svg':
      return [b.altText, b.caption ?? ''].join(' ');
    default:
      return '';
  }
}

const blocksText = (blocks: Block[] | null | undefined) => (blocks ?? []).map(blockText).join('\n');

const solutionOf = (n: number) => {
  const s = byNumber.get(n);
  if (!s) throw new Error(`no solution for Q${n}`);
  return s;
};

const countType = (type: Block['type']) =>
  [...byNumber.values()].reduce(
    (sum, s) => sum + (s.solution ?? []).filter((b) => b.type === type).length,
    0,
  );

describe(`${editionFolder} solutions`, () => {
  it('covers every question with hints and a worked solution', () => {
    expect(edition.questions).toHaveLength(65);
    expect(byNumber.size).toBe(65);
    for (const q of edition.questions) {
      const s = solutionOf(q.n);
      expect(s.hints.length, `Q${q.n} hint count`).toBe(3);
      for (const [i, hint] of s.hints.entries()) {
        expect(blocksText(hint).trim().length, `Q${q.n} hint ${i + 1}`).toBeGreaterThan(0);
      }
      expect((s.solution ?? []).length, `Q${q.n} solution blocks`).toBeGreaterThan(0);
    }
  });

  it('does not label sections as numbered steps', () => {
    const heading = /(?:^|\n)\s*(?:#{1,6}\s*|\*\*|\*)?step\s*\d/i;
    for (const q of edition.questions) {
      const s = solutionOf(q.n);
      const text = [blocksText(s.solution), ...s.hints.map(blocksText)].join('\n');
      expect(text, `Q${q.n}`).not.toMatch(heading);
    }
  });

  it('mixes block types instead of prose-only answers', () => {
    for (const q of edition.questions) {
      const types = new Set((solutionOf(q.n).solution ?? []).map((b) => b.type));
      expect(types.size, `Q${q.n} uses only ${[...types].join(', ')}`).toBeGreaterThanOrEqual(2);
    }
  });

  it('keeps enough structured blocks across the edition', () => {
    expect(countType('svg')).toBeGreaterThanOrEqual(10);
    expect(countType('table')).toBeGreaterThanOrEqual(18);
    expect(countType('code')).toBeGreaterThanOrEqual(6);
    expect(
      [...byNumber.values()].reduce(
        (sum, s) =>
          sum + (s.solution ?? []).filter((b) => b.type === 'math' && b.display).length,
        0,
      ),
    ).toBeGreaterThanOrEqual(25);
  });

  it('uses safe, self-contained SVG diagrams', () => {
    for (const q of edition.questions) {
      for (const b of solutionOf(q.n).solution ?? []) {
        if (b.type !== 'svg') continue;
        const where = `Q${q.n} svg`;
        const markup = b.value.trim();
        expect(markup, where).toMatch(/^<svg[\s>]/i);
        expect(markup, where).toMatch(/<\/svg>$/i);
        expect(markup, where).not.toMatch(/<!\s*(doctype|entity)|<\?xml/i);
        expect(markup, where).not.toMatch(
          /<\s*(script|foreignObject|iframe|object|embed|style)\b/i,
        );
        expect(markup, where).not.toMatch(/\son[a-z]+\s*=/i);
        expect(markup, where).not.toMatch(
          /\b(?:xlink:)?href\s*=\s*(?:"(?!#)|'(?!#)|[^"'#\s>])/i,
        );
        expect(markup, where).not.toMatch(/javascript\s*:|url\s*\(|@import/i);
        expect(b.altText.trim().length, `${where} altText`).toBeGreaterThan(0);
        expect(
          b.width === undefined,
          `${where} width/height must be given together`,
        ).toBe(b.height === undefined);
      }
    }
  });

  it('does not leak the answer through a hint', () => {
    const stemOf = (q: QuestionInput) => blocksText(q.content);

    for (const q of edition.questions) {
      const stem = stemOf(q).toLowerCase();
      const hints = solutionOf(q.n).hints.map(blocksText).join('\n').toLowerCase();

      if (q.answer.options) {
        for (const label of q.answer.options) {
          const option = (q.options ?? []).find((o) => o.label === label);
          const text = blocksText(option?.content).trim().toLowerCase();
          if (text.length < 12 || stem.includes(text)) continue;
          expect(hints, `Q${q.n} hint quotes the correct option ${label}`).not.toContain(text);
        }
      } else if (q.answer.exact !== undefined) {
        const value = String(q.answer.exact);
        if (stem.includes(value)) continue;
        const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        expect(hints, `Q${q.n} hint states the answer ${value}`).not.toMatch(
          new RegExp(`(?:^|[^0-9.])${escaped}(?:$|[^0-9])`),
        );
      }
    }
  });
});

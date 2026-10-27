import { describe, expect, it } from 'vitest';
import { parseTextToBlocks, questionsFile } from '@/content/schema';

describe('parseTextToBlocks', () => {
  it('parses plain text without math or tables', () => {
    const blocks = parseTextToBlocks('Just a simple text sentence.');
    expect(blocks).toEqual([{ type: 'text', text: 'Just a simple text sentence.' }]);
  });

  it('parses inline math ($..$)', () => {
    const blocks = parseTextToBlocks('A sphere of radius $r\\text{ cm}$ is packed in a box.');
    expect(blocks).toEqual([
      { type: 'text', text: 'A sphere of radius ' },
      { type: 'math', value: 'r\\text{ cm}', display: false },
      { type: 'text', text: ' is packed in a box.' },
    ]);
  });

  it('parses pure math option', () => {
    const blocks = parseTextToBlocks('$\\frac{r^3}{8}$');
    expect(blocks).toEqual([{ type: 'math', value: '\\frac{r^3}{8}', display: false }]);
  });

  it('parses display math ($$..$$)', () => {
    const blocks = parseTextToBlocks('The formula is:\n$$E = mc^2$$\nWhere E is energy.');
    expect(blocks).toEqual([
      { type: 'text', text: 'The formula is:\n' },
      { type: 'math', value: 'E = mc^2', display: true },
      { type: 'text', text: '\nWhere E is energy.' },
    ]);
  });

  it('parses markdown tables', () => {
    const input = `Here is a table:

| Name | Score |
|---|---|
| Alice | 100 |
| Bob | 95 |

End of table.`;

    const blocks = parseTextToBlocks(input);
    expect(blocks).toEqual([
      { type: 'text', text: 'Here is a table:\n' },
      {
        type: 'table',
        header: ['Name', 'Score'],
        rows: [
          ['Alice', '100'],
          ['Bob', '95'],
        ],
      },
      { type: 'text', text: '\nEnd of table.' },
    ]);
  });

  it('does not confuse solitary dollar signs with math', () => {
    const blocks = parseTextToBlocks('Let a, b, d, and $ be indexed.');
    expect(blocks).toEqual([{ type: 'text', text: 'Let a, b, d, and $ be indexed.' }]);
  });

  it('normalizes in questionsFile schema', () => {    const parsed = questionsFile.parse([
      {
        n: 1,
        type: 'MCQ',
        marks: 1,
        content: 'Solve for $x$: $2x + 1 = 5$',
        options: {
          A: '$x = 2$',
          B: '$x = 3$',
        },
        topics: ['ga-numerical-computation-and-estimation'],
        answer: 'A',
      },
    ]);

    expect(parsed[0]?.content).toEqual([
      { type: 'text', text: 'Solve for ' },
      { type: 'math', value: 'x', display: false },
      { type: 'text', text: ': ' },
      { type: 'math', value: '2x + 1 = 5', display: false },
    ]);

    expect(parsed[0]?.options).toEqual([
      { label: 'A', content: [{ type: 'math', value: 'x = 2', display: false }] },
      { label: 'B', content: [{ type: 'math', value: 'x = 3', display: false }] },
    ]);
  });
});

describe('svg blocks', () => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 24"><rect width="48" height="24" fill="#0f766e"/></svg>';
  const questions = (content: unknown) => [
    {
      n: 1,
      type: 'MCQ',
      marks: 1,
      content,
      options: { A: 'x', B: 'y' },
      topics: ['ga-basic-vocabulary-words-idioms-and-phrases-in-context'],
      answer: 'A',
    },
  ];

  it('parses an inline svg with alt text, size and caption', () => {
    const [q] = questionsFile.parse(
      questions([
        {
          type: 'svg',
          value: svg,
          altText: 'A teal rectangle',
          width: 96,
          height: 48,
          caption: 'Figure 1',
        },
      ]),
    );
    expect(q?.content).toEqual([
      {
        type: 'svg',
        value: svg,
        altText: 'A teal rectangle',
        width: 96,
        height: 48,
        caption: 'Figure 1',
      },
    ]);
  });

  it('requires alt text', () => {
    expect(() => questionsFile.parse(questions([{ type: 'svg', value: svg }]))).toThrow();
  });

  it('caps the markup size', () => {
    const huge = `<svg viewBox="0 0 10 10">${'x'.repeat(20_000)}</svg>`;
    expect(() =>
      questionsFile.parse(questions([{ type: 'svg', value: huge, altText: 'Too big' }])),
    ).toThrow();
  });
});

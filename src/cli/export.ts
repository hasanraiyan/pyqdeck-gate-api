import { writeFile } from 'node:fs/promises';
import { loadContent } from '@/content/load';
import { resolveEdition } from '@/cli/ops';

type Block = { type: string; [key: string]: unknown };

function renderBlockMarkdown(b: Block, assetsMap: Map<string, { url: string; altText?: string }>): string {
  switch (b.type) {
    case 'text':
      return String(b.text ?? '');
    case 'markdown':
      return String(b.text ?? '');
    case 'math':
      return b.display ? `\n\n$$\n${b.value}\n$$\n\n` : `$${b.value}$`;
    case 'code':
      return `\n\n\`\`\`${b.language ?? ''}\n${b.value}\n\`\`\`\n\n`;
    case 'pseudocode':
      return `\n\n\`\`\`\n${b.value}\n\`\`\`\n\n`;
    case 'table': {
      const header = (b.header as string[]) ?? [];
      const rows = (b.rows as string[][]) ?? [];
      if (header.length === 0 && rows.length === 0) return '';
      const cols = Math.max(header.length, ...rows.map((r) => r.length));
      const padRow = (r: string[]) => {
        const padded = [...r];
        while (padded.length < cols) padded.push('');
        return `| ${padded.join(' | ')} |`;
      };
      const sep = `| ${Array(cols).fill('---').join(' | ')} |`;
      const lines = [padRow(header), sep, ...rows.map(padRow)];
      return `\n\n${lines.join('\n')}\n\n`;
    }
    case 'image': {
      const asset = assetsMap.get(String(b.assetId));
      const url = asset?.url ?? `/static/images/${b.assetId}.png`;
      const alt = asset?.altText ?? b.caption ?? String(b.assetId);
      return `\n\n![${alt}](${url})\n\n`;
    }
    case 'svg':
      return `\n\n> [diagram: ${String(b.altText ?? b.caption ?? 'see the app')}]\n\n`;
    default:
      return String(b.text ?? '');
  }
}

function renderContentMarkdown(
  blocks: unknown[],
  assetsMap: Map<string, { url: string; altText?: string }>,
): string {
  if (!Array.isArray(blocks)) return String(blocks ?? '');
  return blocks
    .map((b) => renderBlockMarkdown(b as Block, assetsMap))
    .join(' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface ExportMarkdownOptions {
  out?: string;
  answers?: boolean;
}

export async function exportEditionMarkdown(
  root: string,
  editionRef: string,
  options: ExportMarkdownOptions = {},
): Promise<{ markdown: string; file?: string }> {
  const content = await loadContent(root);
  const { folder } = await resolveEdition(root, editionRef);
  const ed = content.editions.find((e) => e.folder === folder);
  if (!ed) throw new Error(`Edition "${folder}" not found.`);

  const paper = content.papers.find((p) => p.code === ed.paper);
  const assetsMap = new Map(content.assets.map((a) => [a.id, a]));

  const lines: string[] = [];
  lines.push(`# GATE ${ed.file.year} — ${paper?.name ?? ed.paper} (${ed.folder})`);
  lines.push('');
  lines.push(`**Total Questions:** ${ed.file.totalQuestions}  |  **Total Marks:** ${ed.file.totalMarks}`);
  if (ed.file.organisingInstitute) {
    lines.push(`**Organising Institute:** ${ed.file.organisingInstitute}`);
  }
  lines.push('');
  lines.push('---');
  lines.push('');

  for (const q of ed.questions) {
    lines.push(`### Question ${q.n}  \`[${q.type} | ${q.marks} Mark${q.marks === 1 ? '' : 's'}]\``);
    lines.push('');
    lines.push(renderContentMarkdown(q.content as unknown[], assetsMap));
    lines.push('');

    // Options
    if (q.options) {
      for (const opt of q.options) {
        const optText = renderContentMarkdown(opt.content as unknown[], assetsMap);
        lines.push(`- **(${opt.label})** ${optText}`);
      }
      lines.push('');
    }

    if (options.answers) {
      const a = q.answer;
      let ansStr = '';
      if (a.options) ansStr = a.options.join(', ');
      else if (a.exact !== undefined) ansStr = String(a.exact);
      else if (a.min !== undefined && a.max !== undefined) ansStr = `${a.min} to ${a.max}`;
      if (a.unit) ansStr += ` ${a.unit}`;

      lines.push(`> **Answer:** ${ansStr}  |  **Topics:** \`${q.topics.join('`, `')}\``);
      lines.push('');
    }

    lines.push('---');
    lines.push('');
  }

  // Answer key table at the bottom if answers requested
  if (options.answers) {
    lines.push('## Answer Key & Topic Breakdown');
    lines.push('');
    lines.push('| Q.No | Type | Marks | Answer | Topics |');
    lines.push('| :---: | :---: | :---: | :---: | :--- |');
    for (const q of ed.questions) {
      const a = q.answer;
      let ansStr = '';
      if (a.options) ansStr = a.options.join(', ');
      else if (a.exact !== undefined) ansStr = String(a.exact);
      else if (a.min !== undefined && a.max !== undefined) ansStr = `${a.min} to ${a.max}`;
      if (a.unit) ansStr += ` ${a.unit}`;
      lines.push(
        `| ${q.n} | ${q.type} | ${q.marks} | ${ansStr} | ${q.topics.join(', ')} |`,
      );
    }
    lines.push('');
  }

  const markdown = lines.join('\n');
  if (options.out) {
    await writeFile(options.out, markdown, 'utf8');
  }

  return { markdown, file: options.out };
}

import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { loadContent } from '@/content/load';
import { listTopics } from '@/cli/ops';

export interface AuditIssue {
  severity: 'error' | 'warning' | 'info';
  category: 'asset' | 'math' | 'formatting' | 'topic' | 'marks' | 'answer';
  location: string;
  message: string;
}

export interface AuditSummary {
  ok: boolean;
  totalEditions: number;
  totalQuestions: number;
  totalAssets: number;
  orphanAssets: string[];
  missingAssets: string[];
  issues: AuditIssue[];
  byCategory: Record<string, number>;
}

export async function auditContent(
  root: string,
  targetEdition?: string,
): Promise<AuditSummary> {
  const content = await loadContent(root);
  const issues: AuditIssue[] = [];

  const publicDir = path.resolve('public', 'images');
  const existingFiles = new Set(
    await readdir(publicDir).catch(() => [] as string[]),
  );

  const assetsMap = new Map(content.assets.map((a) => [a.id, a]));
  const referencedAssetIds = new Set<string>();

  // Collect all valid syllabus topics
  const allTopics = await listTopics(root);
  const topicsByPaper = new Map<string, Set<string>>();
  for (const t of allTopics) {
    if (!topicsByPaper.has(t.paper)) topicsByPaper.set(t.paper, new Set());
    topicsByPaper.get(t.paper)!.add(t.id);
  }

  // Filter editions if targetEdition specified
  const editions = targetEdition
    ? content.editions.filter(
        (e) =>
          e.folder.toLowerCase() === targetEdition.toLowerCase() ||
          e.id.toLowerCase() === targetEdition.toLowerCase() ||
          e.folder.toLowerCase() === targetEdition.toLowerCase().replace(/^ed_/, '').replaceAll('_', '-'),
      )
    : content.editions;

  if (targetEdition && editions.length === 0) {
    throw new Error(`Edition "${targetEdition}" not found in content.`);
  }

  let totalQuestionsCount = 0;

  for (const ed of editions) {
    const validTopics = topicsByPaper.get(ed.paper) ?? new Set<string>();
    const seenNumbers = new Set<number>();
    let editionMarks = 0;

    for (const q of ed.questions) {
      totalQuestionsCount++;
      const loc = `${ed.folder} > Q${q.n}`;

      // Duplicate question number check
      if (seenNumbers.has(q.n)) {
        issues.push({
          severity: 'error',
          category: 'marks',
          location: loc,
          message: `Question number ${q.n} appears more than once in ${ed.folder}.`,
        });
      }
      seenNumbers.add(q.n);
      editionMarks += q.marks;

      // Page check
      if (q.page === undefined) {
        issues.push({
          severity: 'warning',
          category: 'formatting',
          location: loc,
          message: 'Question does not specify a PDF page number.',
        });
      }

      // Topics check
      if (!q.topics || q.topics.length === 0) {
        issues.push({
          severity: 'error',
          category: 'topic',
          location: loc,
          message: 'Question has no topics assigned.',
        });
      } else {
        for (const tid of q.topics) {
          // General Aptitude topics start with ga-, paper technical topics usually match paper syllabus
          if (!validTopics.has(tid) && !tid.startsWith('ga-')) {
            issues.push({
              severity: 'warning',
              category: 'topic',
              location: loc,
              message: `Topic "${tid}" is not defined in the ${ed.paper} syllabus.`,
            });
          }
        }
      }

      // Check blocks for assets and formatting
      const inspectBlocks = (blocks: unknown[], context: string) => {
        if (!Array.isArray(blocks)) return;
        for (const b of blocks) {
          if (!b || typeof b !== 'object') continue;
          const block = b as Record<string, unknown>;

          if (block.type === 'image' && typeof block.assetId === 'string') {
            referencedAssetIds.add(block.assetId);
            const assetEntry = assetsMap.get(block.assetId);
            if (!assetEntry) {
              issues.push({
                severity: 'error',
                category: 'asset',
                location: `${loc} (${context})`,
                message: `Referenced asset "${block.assetId}" is missing from assets.json.`,
              });
            } else if (!assetEntry.url.startsWith('http://') && !assetEntry.url.startsWith('https://')) {
              // Check if physical file exists for local static assets
              const filename = path.basename(new URL(assetEntry.url, 'http://dummy.local').pathname);
              if (!existingFiles.has(filename)) {
                issues.push({
                  severity: 'warning',
                  category: 'asset',
                  location: `${loc} (${context})`,
                  message: `Local asset file "${filename}" for asset "${block.assetId}" not found in public/images.`,
                });
              }
            }
          }

          if (block.type === 'text' && typeof block.text === 'string') {
            const txt = block.text;

            // Raw HTML check
            if (/<(u|b|i|br|table|tr|td|div|p)\b[^>]*>/i.test(txt)) {
              issues.push({
                severity: 'error',
                category: 'formatting',
                location: `${loc} (${context})`,
                message: `Text contains raw HTML tags. Prefer markdown formatting or explicit blocks.`,
              });
            }

            // Unbalanced inline math $
            const dollarCount = (txt.match(/(?<!\\)\$/g) || []).length;
            if (dollarCount % 2 !== 0) {
              issues.push({
                severity: 'warning',
                category: 'math',
                location: `${loc} (${context})`,
                message: `Possible unbalanced '$' inline math delimiter in text block.`,
              });
            }

            // Double escaped backslashes
            if (/\\\\(dots|\{|\}|frac|sum|prod)/.test(txt)) {
              issues.push({
                severity: 'error',
                category: 'math',
                location: `${loc} (${context})`,
                message: `Contains double-escaped LaTeX (e.g. \\\\dots or \\\\{).`,
              });
            }
          }

          if (block.type === 'math' && typeof block.value === 'string') {
            const val = block.value;
            // Display math with $ inside
            if (val.includes('$')) {
              issues.push({
                severity: 'warning',
                category: 'math',
                location: `${loc} (${context})`,
                message: `Math block value contains unnecessary '$' symbol: "${val}".`,
              });
            }
          }
        }
      };

      inspectBlocks(q.content as unknown[], 'content');

      // Options check
      const optionLabels = new Set<string>();
      if (q.options && Array.isArray(q.options)) {
        for (const opt of q.options) {
          optionLabels.add(opt.label);
          inspectBlocks(opt.content as unknown[], `option ${opt.label}`);
        }
      }

      // Answer type sanity
      if (q.type === 'NAT') {
        if (optionLabels.size > 0) {
          issues.push({
            severity: 'error',
            category: 'answer',
            location: loc,
            message: 'NAT question must not define options.',
          });
        }
        if (q.answer.min !== undefined && q.answer.max !== undefined) {
          if (q.answer.min > q.answer.max) {
            issues.push({
              severity: 'error',
              category: 'answer',
              location: loc,
              message: `NAT range is inverted: min (${q.answer.min}) > max (${q.answer.max}).`,
            });
          }
        }
      } else if (q.type === 'MCQ') {
        if (optionLabels.size === 0) {
          issues.push({
            severity: 'error',
            category: 'answer',
            location: loc,
            message: 'MCQ question must provide options.',
          });
        }
        if (q.answer.options) {
          if (q.answer.options.length !== 1) {
            issues.push({
              severity: 'error',
              category: 'answer',
              location: loc,
              message: `MCQ answer must have exactly 1 option, got ${q.answer.options.length}.`,
            });
          }
          for (const opt of q.answer.options) {
            if (!optionLabels.has(opt)) {
              issues.push({
                severity: 'error',
                category: 'answer',
                location: loc,
                message: `MCQ answer "${opt}" does not exist in options (${[...optionLabels].join(', ')}).`,
              });
            }
          }
        }
      } else if (q.type === 'MSQ') {
        if (optionLabels.size === 0) {
          issues.push({
            severity: 'error',
            category: 'answer',
            location: loc,
            message: 'MSQ question must provide options.',
          });
        }
        if (q.answer.options) {
          for (const opt of q.answer.options) {
            if (!optionLabels.has(opt)) {
              issues.push({
                severity: 'error',
                category: 'answer',
                location: loc,
                message: `MSQ answer "${opt}" does not exist in options (${[...optionLabels].join(', ')}).`,
              });
            }
          }
        }
      }
    }

    // Marks check per edition
    if (editionMarks !== ed.file.totalMarks) {
      issues.push({
        severity: 'warning',
        category: 'marks',
        location: ed.folder,
        message: `Sum of question marks is ${editionMarks}, expected ${ed.file.totalMarks}.`,
      });
    }

    // Missing numbers check
    const missingNumbers: number[] = [];
    for (let n = 1; n <= ed.file.totalQuestions; n++) {
      if (!seenNumbers.has(n)) missingNumbers.push(n);
    }
    if (missingNumbers.length > 0) {
      issues.push({
        severity: missingNumbers.length > 5 ? 'warning' : 'info',
        category: 'formatting',
        location: ed.folder,
        message: `Missing ${missingNumbers.length} question(s): ${missingNumbers.slice(0, 15).join(', ')}${missingNumbers.length > 15 ? '...' : ''}.`,
      });
    }
  }

  // Find orphan assets (only if auditing whole content)
  const orphanAssets: string[] = [];
  const missingAssets: string[] = [];

  if (!targetEdition) {
    for (const a of content.assets) {
      if (!referencedAssetIds.has(a.id)) {
        orphanAssets.push(a.id);
      }
      const isCloudUrl = a.url.startsWith('https://') || a.url.startsWith('http://');
      if (!isCloudUrl) {
        const filename = path.basename(new URL(a.url, 'http://dummy.local').pathname);
        if (!existingFiles.has(filename)) {
          missingAssets.push(a.id);
        }
      }
    }
  }

  const byCategory: Record<string, number> = {};
  for (const i of issues) {
    byCategory[i.category] = (byCategory[i.category] ?? 0) + 1;
  }

  const hasErrors = issues.some((i) => i.severity === 'error');

  return {
    ok: !hasErrors,
    totalEditions: editions.length,
    totalQuestions: totalQuestionsCount,
    totalAssets: content.assets.length,
    orphanAssets,
    missingAssets,
    issues,
    byCategory,
  };
}

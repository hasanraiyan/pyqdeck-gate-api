import { loadContent } from '@/content/load';
import { type TopicNode } from '@/content/schema';

export interface TopicStat {
  id: string;
  name: string;
  paper: string;
  subjectId: string;
  subjectName: string;
  depth: number;
  questionCount: number;
}

export interface SyllabusTreeOutput {
  paper: string;
  version: string;
  label: string;
  tree: string;
  totalTopics: number;
  zeroCountTopics: number;
  stats: TopicStat[];
}

export async function syllabusTree(
  root: string,
  paperCode?: string,
): Promise<SyllabusTreeOutput[]> {
  const content = await loadContent(root);

  // Count question occurrences per topic
  const topicCounts = new Map<string, number>();
  for (const ed of content.editions) {
    if (paperCode && ed.paper !== paperCode.toUpperCase()) continue;
    for (const q of ed.questions) {
      for (const t of q.topics) {
        topicCounts.set(t, (topicCounts.get(t) ?? 0) + 1);
      }
    }
  }

  const results: SyllabusTreeOutput[] = [];

  for (const s of content.syllabi) {
    if (paperCode && s.paper !== paperCode.toUpperCase()) continue;

    const stats: TopicStat[] = [];
    const lines: string[] = [];
    lines.push(`${s.paper} (${s.label ?? s.id})`);

    let totalTopics = 0;
    let zeroCountTopics = 0;

    for (const sec of s.sections) {
      lines.push(`├── [Section] ${sec.name}`);
      for (let subjIdx = 0; subjIdx < sec.subjects.length; subjIdx++) {
        const subj = sec.subjects[subjIdx]!;
        const isLastSubj = subjIdx === sec.subjects.length - 1;
        const subjPrefix = isLastSubj ? '│   └── ' : '│   ├── ';
        lines.push(`${subjPrefix}${subj.name} (${subj.id})`);

        const walk = (nodes: TopicNode[], depth: number, parentPrefix: string) => {
          for (let idx = 0; idx < nodes.length; idx++) {
            const node = nodes[idx]!;
            const isLast = idx === nodes.length - 1;
            const branch = isLast ? '└── ' : '├── ';
            const count = topicCounts.get(node.id) ?? 0;
            totalTopics++;
            if (count === 0) zeroCountTopics++;

            stats.push({
              id: node.id,
              name: node.name,
              paper: s.paper,
              subjectId: subj.id,
              subjectName: subj.name,
              depth,
              questionCount: count,
            });

            const countBadge = count > 0 ? `[${count} Q]` : '[0 Q]';
            lines.push(
              `${parentPrefix}${branch}${node.name} (${node.id}) ${countBadge}`,
            );

            if (node.subtopics && node.subtopics.length > 0) {
              const nextPrefix = parentPrefix + (isLast ? '    ' : '│   ');
              walk(node.subtopics, depth + 1, nextPrefix);
            }
          }
        };

        const subTreePrefix = isLastSubj ? '│       ' : '│   │   ';
        walk(subj.topics, 0, subTreePrefix);
      }
    }

    results.push({
      paper: s.paper,
      version: s.id,
      label: s.label ?? s.id,
      tree: lines.join('\n'),
      totalTopics,
      zeroCountTopics,
      stats,
    });
  }

  return results;
}

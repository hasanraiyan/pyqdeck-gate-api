import path from 'node:path';
import { isProduction } from '@/config/env';
import { closeDb, getDb } from '@/db/db';
import { contentCounts, importContent, resetContent, setEditionStatus } from '@/content/import';
import { loadContent, type Content } from '@/content/load';

const USAGE = `Usage: pnpm content <command> [folder] [options]

  validate [folder]        check the files, change nothing      (default folder: content)
  import   [folder]        validate, then write to the database
             --publish       make the questions visible in the app
             --prune         delete questions missing from the files
             --dry-run       validate and show what would be written
  publish   <edition id>   make an edition visible, e.g. ed_cs_2025
  unpublish <edition id>   hide an edition again
  stats                    what the database holds now
  reset --yes              DELETE all content (papers, syllabus, questions, answers)
`;

function report(content: Content) {
  const errors = content.issues.filter((i) => i.level === 'error');
  const warnings = content.issues.filter((i) => i.level === 'warning');
  for (const i of content.issues)
    console.log(`${i.level === 'error' ? 'ERROR  ' : 'warning'} ${i.where}: ${i.message}`);
  const qs = content.editions.reduce((n, e) => n + e.questions.length, 0);
  console.log(
    `\n${content.papers.length} papers, ${content.syllabi.length} syllabus files, ` +
      `${content.editions.length} editions, ${qs} questions, ${errors.length} errors, ${warnings.length} warnings`,
  );
  return errors.length === 0;
}

function host() {
  try {
    return new URL(process.env.DATABASE_URL ?? '').host || 'unknown host';
  } catch {
    return 'unknown host';
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const flags = new Set(rest.filter((a) => a.startsWith('--')));
  const args = rest.filter((a) => !a.startsWith('--'));
  const folder = path.resolve(args[0] ?? 'content');

  switch (command) {
    case 'validate': {
      process.exitCode = report(await loadContent(folder)) ? 0 : 1;
      return;
    }
    case 'import': {
      const content = await loadContent(folder);
      if (!report(content)) {
        console.log('Nothing was written: fix the errors first.');
        process.exitCode = 1;
        return;
      }
      if (flags.has('--dry-run')) {
        console.log('Dry run: nothing was written.');
        return;
      }
      const s = await importContent(getDb(), content, {
        publish: flags.has('--publish'),
        prune: flags.has('--prune'),
      });
      console.log(`Written to ${host()}:`, s);
      if (!flags.has('--publish'))
        console.log(
          'New questions are drafts. Run "pnpm content publish <edition id>" to show them.',
        );
      return;
    }
    case 'publish':
    case 'unpublish': {
      if (!args[0]) throw new Error('Give an edition id, for example ed_cs_2025');
      const n = await setEditionStatus(
        getDb(),
        args[0],
        command === 'publish' ? 'published' : 'draft',
      );
      console.log(
        `${n} questions of ${args[0]} are now ${command === 'publish' ? 'published' : 'drafts'}.`,
      );
      return;
    }
    case 'stats': {
      console.log(host(), await contentCounts(getDb()));
      return;
    }
    case 'reset': {
      if (isProduction) throw new Error('Refusing to reset with NODE_ENV=production.');
      const db = getDb();
      console.log(`Database ${host()} holds`, await contentCounts(db));
      if (!flags.has('--yes')) {
        console.log('\nThis deletes all of it. Run again with --yes to confirm.');
        process.exitCode = 1;
        return;
      }
      await resetContent(db);
      console.log('Content deleted. Now holds', await contentCounts(db));
      return;
    }
    default:
      console.log(USAGE);
      process.exitCode = command ? 1 : 0;
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());

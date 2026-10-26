import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import path from 'node:path';
import { Command } from 'commander';
import { isProduction } from '@/config/env';
import { closeDb, getDb } from '@/db/db';
import { migrate } from '@/db/migrate';
import {
  contentCounts,
  importContent,
  pendingChanges,
  resetContent,
  setEditionStatus,
} from '@/content/import';
import { loadContent, type Content } from '@/content/load';
import {
  addAsset,
  addQuestions,
  editionStatus,
  initEdition,
  listTopics,
  removeQuestions,
  showQuestions,
} from '@/cli/ops';
import { providerEmbedder } from '@/modules/search/embeddings';
import { syncEmbeddings } from '@/modules/search/sync';
import { formatMetrics, readMetrics } from '@/cli/metrics';
import { AppConfigRepository } from '@/modules/app-config/app-config.repository';
import { policyVersion } from '@/modules/app-config/app-config.schema';
import { downloadPdf, imageCrop, parsePages, pdfImage, pdfInfo, pdfText, uploadPdf } from '@/cli/pdf';

/**
 * `pnpm gate ...`: one tool for loading content into PYQDeck Gate. Every
 * command can print JSON (`--json`) so a script or an assistant can read it.
 */

const program = new Command('gate')
  .description('Prepare, check and load PYQDeck Gate content (see CONTENT.md)')
  .option('--root <folder>', 'the content folder', 'content')
  .option('--json', 'print JSON instead of text')
  .showHelpAfterError();

const opts = () => program.opts<{ root: string; json?: boolean }>();
const root = () => path.resolve(opts().root);

function print(data: unknown, text?: string) {
  if (opts().json) console.log(JSON.stringify(data, null, 2));
  else console.log(text ?? (typeof data === 'string' ? data : JSON.stringify(data, null, 2)));
}

/** Runs a command; any error becomes a message and exit code 1. */
function run<A extends unknown[]>(fn: (...args: A) => Promise<void>) {
  return async (...args: A) => {
    try {
      await fn(...args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (opts().json) console.log(JSON.stringify({ error: message }));
      else console.error(`Error: ${message}`);
      process.exitCode = 1;
    } finally {
      await closeDb();
    }
  };
}

function host() {
  try {
    return new URL(process.env.DATABASE_URL ?? '').host || 'unknown host';
  } catch {
    return 'unknown host';
  }
}

/**
 * Brings the search index up to date after content went live. A failure never
 * blocks publishing: the content is live, and "gate embed" catches up later.
 */
async function embedAfterPublish() {
  try {
    const r = await syncEmbeddings(getDb(), providerEmbedder, (m) => console.error(m));
    if (!opts().json) console.log(`Search index: ${JSON.stringify(r)}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`warning: search index not updated (${message}). Run "gate embed" later.`);
  }
}

function summarise(content: Content) {
  const errors = content.issues.filter((i) => i.level === 'error');
  const warnings = content.issues.filter((i) => i.level === 'warning');
  const questions = content.editions.reduce((n, e) => n + e.questions.length, 0);
  const lines = content.issues.map(
    (i) => `${i.level === 'error' ? 'ERROR  ' : 'warning'} ${i.where}: ${i.message}`,
  );
  lines.push(
    `${lines.length ? '\n' : ''}${content.papers.length} papers, ${content.syllabi.length} syllabus files, ` +
      `${content.editions.length} editions, ${questions} questions, ${errors.length} errors, ${warnings.length} warnings`,
  );
  return {
    ok: errors.length === 0,
    data: {
      ok: errors.length === 0,
      papers: content.papers.length,
      syllabus: content.syllabi.length,
      editions: content.editions.length,
      questions,
      errors,
      warnings,
    },
    text: lines.join('\n'),
  };
}

// --- check and load --------------------------------------------------------

program
  .command('validate')
  .description('check the content files, change nothing')
  .action(
    run(async () => {
      const r = summarise(await loadContent(root()));
      print(r.data, r.text);
      if (!r.ok) process.exitCode = 1;
    }),
  );

program
  .command('import')
  .description('validate, then write to the database (new questions stay drafts)')
  .option('--publish', 'make the questions visible in the app')
  .option('--prune', 'delete questions of an edition that are no longer in its file')
  .option('--edition <name...>', 'only these editions, e.g. DA-2024 or ed_da_2024')
  .option('--force', 'write everything again, even what did not change since the last import')
  .option('--dry-run', 'validate, list what would be written, and stop')
  .action(
    run(
      async (o: {
        publish?: boolean;
        prune?: boolean;
        dryRun?: boolean;
        force?: boolean;
        edition?: string[];
      }) => {
        const content = await loadContent(root());
        const r = summarise(content);
        if (!r.ok) {
          print(r.data, `${r.text}\nNothing was written: fix the errors first.`);
          process.exitCode = 1;
          return;
        }
        const options = {
          publish: o.publish,
          prune: o.prune,
          force: o.force,
          editions: o.edition,
        };
        if (o.dryRun) {
          const p = await pendingChanges(getDb(), content, options);
          const list =
            p.changed.length > 0 ? p.changed.map((c) => `  ${c}`).join('\n') : '  (nothing)';
          print(
            { ...r.data, ...p },
            `${r.text}\nWould write ${p.changed.length}, skip ${p.unchanged} unchanged:\n${list}\nDry run: nothing was written.`,
          );
          return;
        }
        const summary = await importContent(getDb(), content, options);
        if (o.publish) await embedAfterPublish();
        print(
          { database: host(), ...summary },
          `${r.text}\nWritten to ${host()}: ${JSON.stringify(summary)}${o.publish ? '' : '\nNew questions are drafts: run "gate publish <edition>" to show them.'}`,
        );
      },
    ),
  );

for (const status of ['publish', 'unpublish'] as const) {
  program
    .command(`${status} <edition>`)
    .description(`${status === 'publish' ? 'show' : 'hide'} an edition in the app, e.g. ed_cs_2025`)
    .action(
      run(async (edition: string) => {
        const id = edition.startsWith('ed_')
          ? edition
          : `ed_${edition.toLowerCase().replaceAll('-', '_')}`;
        const n = await setEditionStatus(getDb(), id, status === 'publish' ? 'published' : 'draft');
        await embedAfterPublish();
        print(
          { edition: id, questions: n },
          `${n} questions of ${id} are now ${status === 'publish' ? 'published' : 'drafts'}.`,
        );
      }),
    );
}

program
  .command('embed')
  .description('bring the search index in step with the published questions')
  .action(
    run(async () => {
      const r = await syncEmbeddings(getDb(), providerEmbedder, (m) => console.error(m));
      print(
        { database: host(), ...r },
        `${host()}: ${r.added} added, ${r.refreshed} refreshed, ${r.dropped} dropped, ${r.total} published questions.`,
      );
    }),
  );

// --- files -----------------------------------------------------------------

program
  .command('topics [paper]')
  .description('the topic ids a question may use, from the syllabus files')
  .action(
    run(async (paper?: string) => {
      const rows = await listTopics(root(), paper);
      const text = rows.length
        ? rows
            .map(
              (r) =>
                `${r.paper}  ${r.subject}${' '.repeat(Math.max(1, 28 - r.subject.length))}${'  '.repeat(r.depth)}${r.id}  (${r.name})`,
            )
            .join('\n')
        : 'No syllabus files yet (content/syllabus/<PAPER>/<year>.json).';
      print(rows, text);
    }),
  );

const edition = program.command('edition').description('editions (one paper of one year)');
edition
  .command('init <paper> <year>')
  .option('--session <name>', 'for papers held in several sets, e.g. set1')
  .description('create content/editions/<PAPER>-<year> with empty files')
  .action(
    run(async (paper: string, year: string, o: { session?: string }) => {
      const r = await initEdition(root(), paper, Number(year), o.session);
      print(
        r,
        `Created ${path.relative(process.cwd(), r.dir)} (edition ${r.id}). Fill in edition.json, then add questions.`,
      );
    }),
  );
edition
  .command('status')
  .description('per edition: how many questions, which numbers are missing, errors')
  .action(
    run(async () => {
      const { editions } = await editionStatus(root());
      const text = editions.length
        ? editions
            .map(
              (e) =>
                `${e.folder.padEnd(16)} ${String(e.questions).padStart(3)}/${e.expected} questions  marks ${e.marks}/${e.expectedMarks}  ` +
                `${
                  Object.entries(e.byType)
                    .map(([t, n]) => `${t} ${n}`)
                    .join(', ') || 'empty'
                }  errors ${e.errors}` +
                (e.missing.length && e.missing.length < 20
                  ? `\n${' '.repeat(17)}missing: ${e.missing.join(', ')}`
                  : ''),
            )
            .join('\n')
        : 'No editions yet.';
      print(editions, text);
    }),
  );

const question = program.command('q').description('questions of an edition');
question
  .command('add <edition> [file]')
  .description(
    'add questions from a JSON file (a list or one object), or from stdin when no file is given',
  )
  .option('--replace', 'overwrite questions with the same number')
  .action(
    run(async (ref: string, file: string | undefined, o: { replace?: boolean }) => {
      const raw = file ? await readFile(file, 'utf8') : await readStdin();
      const r = await addQuestions(root(), ref, JSON.parse(raw), { replace: o.replace });
      print(
        r,
        `Added ${r.added} (${r.replaced} replaced) to ${r.folder}; it now has ${r.total}.${r.warnings.map((w) => `\nwarning ${w.where}: ${w.message}`).join('')}`,
      );
    }),
  );
question
  .command('show <edition> [numbers...]')
  .description('print questions as text, to check them against the paper')
  .action(
    run(async (ref: string, numbers: string[]) => {
      const out = await showQuestions(root(), ref, numbers.map(Number));
      print(out, out.join('\n\n'));
    }),
  );
question
  .command('rm <edition> <numbers...>')
  .description('remove questions by number')
  .action(
    run(async (ref: string, numbers: string[]) => {
      const r = await removeQuestions(root(), ref, numbers.map(Number));
      print(r, `Removed ${r.removed}; ${r.total} left.`);
    }),
  );

program
  .command('crop <file>')
  .requiredOption('--clip <x0,y0,x1,y1>', 'rectangle in pixels from top-left: x0,y0,x1,y1')
  .option('--out <file>', 'where to save (default work/<name>.png)')
  .option(
    '--asset <id>',
    'also add it as an asset (public/images + assets.json) for use in questions',
  )
  .option('--alt <text>', 'description when used with --asset')
  .description('crop a rectangle in pixels from an image file (e.g. CS/<paper>/page-NN.png) and optionally add as asset')
  .action(
    run(
      async (
        file: string,
        o: {
          clip: string;
          out?: string;
          asset?: string;
          alt?: string;
        },
      ) => {
        const clip = o.clip.split(',').map(Number);
        if (clip.length !== 4 || clip.some(Number.isNaN))
          throw new Error('--clip needs four numbers: x0,y0,x1,y1');
        const out = o.out ?? path.join('work', o.asset ? `${o.asset}.png` : 'crop.png');
        const r = await imageCrop(file, {
          clip: clip as [number, number, number, number],
          out,
        });
        if (o.asset) {
          const entry = await addAsset(root(), path.resolve('public'), o.asset, out, {
            width: r.width,
            height: r.height,
            altText: o.alt,
          });
          print(
            { ...r, asset: entry },
            `Saved ${r.file} (${r.width}x${r.height}) and added asset ${entry.id}.`,
          );
        } else {
          print(r, `Saved ${r.file} (${r.width}x${r.height}).`);
        }
      },
    ),
  );

program
  .command('detect <image>')
  .description('detect diagrams in a page image with YOLO model and save annotated box image')
  .option('--grid', 'overlay coordinate grid on the annotated image')
  .option('--conf <n>', 'confidence threshold', '0.25')
  .option('--out <file>', 'where to save annotated image (default work/detected/...)')
  .option('--model <path>', 'path to YOLO model file (default D:/model/best.pt)')
  .action(
    run(async (image: string, o: { grid?: boolean; conf: string; out?: string; model?: string }) => {
      const args = [path.resolve('scripts', 'detect_diagrams.py'), path.resolve(image), '--conf', o.conf];
      if (o.grid) args.push('--grid');
      if (o.out) args.push('--out', path.resolve(o.out));
      if (o.model) args.push('--model', path.resolve(o.model));
      if (opts().json) args.push('--json');
      const { stdout } = await execFileAsync('python', args);
      if (opts().json) {
        console.log(stdout.trim());
      } else {
        print(stdout.trim(), stdout.trim());
      }
    }),
  );

program
  .command('grid <image>')
  .description('overlay coordinate grid on an image for precise pixel measurement')
  .option('--out <file>', 'where to save grid image (default work/detected/...)')
  .option('--step <n>', 'grid minor step in pixels', '50')
  .action(
    run(async (image: string, o: { out?: string; step: string }) => {
      const args = [
        path.resolve('scripts', 'detect_diagrams.py'),
        path.resolve(image),
        '--grid-only',
        '--step',
        o.step,
      ];
      if (o.out) args.push('--out', path.resolve(o.out));
      if (opts().json) args.push('--json');
      const { stdout } = await execFileAsync('python', args);
      if (opts().json) {
        console.log(stdout.trim());
      } else {
        print(stdout.trim(), stdout.trim());
      }
    }),
  );

program
  .command('asset <id> <file>')
  .description('copy an image into public/images, upload to UploadThing, and list it in assets.json')
  .option('--alt <text>', 'description for screen readers')
  .option('--width <px>', 'width in pixels')
  .option('--height <px>', 'height in pixels')
  .option('--no-upload', 'skip uploading to UploadThing and keep local static URL')
  .action(
    run(
      async (
        id: string,
        file: string,
        o: { alt?: string; width?: string; height?: string; upload?: boolean },
      ) => {
        const entry = await addAsset(root(), path.resolve('public'), id, file, {
          altText: o.alt,
          width: o.width ? Number(o.width) : undefined,
          height: o.height ? Number(o.height) : undefined,
          upload: o.upload,
        });
        print(
          entry,
          `Added ${entry.id} -> ${entry.url}. Use it in a question as { "type": "image", "assetId": "${entry.id}" }.`,
        );
      },
    ),
  );

program
  .command('assets:upload')
  .alias('asset:upload-all')
  .description('upload all remaining local static images to UploadThing and sync with database')
  .action(
    run(async () => {
      const { spawn } = await import('node:child_process');
      await new Promise<void>((resolve, reject) => {
        const child = spawn('npx', ['tsx', 'scripts/upload_existing_assets.ts'], {
          stdio: 'inherit',
          shell: true,
        });
        child.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`Upload process exited with code ${code}`));
        });
      });
    }),
  );

// --- pdf -------------------------------------------------------------------

const pdf = program
  .command('pdf')
  .description('read the official PDFs (pages are numbered from 1)');
pdf
  .command('upload <file-or-url>')
  .alias('push')
  .option('--name <filename>', 'override the file name stored online')
  .description('upload a PDF to UploadThing (online storage) and print its URL')
  .action(
    run(async (fileOrUrl: string, o: { name?: string }) => {
      const r = await uploadPdf(fileOrUrl, { name: o.name });
      print(r, 'Uploaded: ' + r.ufsUrl + ' (' + r.size + ' bytes, key: ' + r.key + ')');
    }),
  );
pdf
  .command('fetch <url> [out]')
  .description('download a PDF (default: work/<name>.pdf)')
  .action(
    run(async (url: string, out?: string) => {
      const target =
        out ?? path.join('work', path.basename(new URL(url).pathname) || 'download.pdf');
      const r = await downloadPdf(url, target);
      print(r, `Saved ${r.file} (${r.bytes} bytes).`);
    }),
  );
pdf
  .command('info <file>')
  .description('number of pages and their size in points')
  .action(
    run(async (file: string) => {
      const r = await pdfInfo(file);
      print(r, `${r.pages} pages. First page ${r.sizes[0]?.width} x ${r.sizes[0]?.height} points.`);
    }),
  );
pdf
  .command('text <file>')
  .option('--pages <list>', 'for example 1-3,7 (default: all)')
  .description('the text of pages; an empty page is a scan, so read it with "pdf image"')
  .action(
    run(async (file: string, o: { pages?: string }) => {
      const r = await pdfText(file, o.pages);
      print(
        r,
        r
          .map((p) => `--- page ${p.page} ---\n${p.text || '(no text: scanned page?)'}`)
          .join('\n\n'),
      );
    }),
  );
pdf
  .command('render <file>')
  .option('--pages <list>', 'for example 1-5,9 (default: all)')
  .option('--scale <n>', 'zoom, default 1.5', '1.5')
  .option('--outdir <folder>', 'where to save page-NN.png files', 'work/pages')
  .description('render pages to PNG files, to read them as pictures (math, figures, tables)')
  .action(
    run(async (file: string, o: { pages?: string; scale: string; outdir: string }) => {
      const info = await pdfInfo(file);
      const pages = parsePages(o.pages, info.pages);
      const written = [];
      for (const page of pages) {
        const out = path.join(o.outdir, `page-${String(page).padStart(2, '0')}.png`);
        const r = await pdfImage(file, { page, scale: Number(o.scale), out });
        written.push({ page, file: out, width: r.width, height: r.height });
      }
      print(
        written,
        `Saved ${written.length} pages in ${o.outdir} (${written[0]?.width}x${written[0]?.height} each).`,
      );
    }),
  );
pdf
  .command('image <file>')
  .requiredOption('--page <n>', 'page number')
  .option('--clip <x0,y0,x1,y1>', 'only this rectangle, in points from the top-left')
  .option('--scale <n>', 'zoom, default 2', '2')
  .option('--out <file>', 'where to save (default work/page-<n>.png)')
  .option(
    '--asset <id>',
    'also add it as an asset (public/images + assets.json) for use in questions',
  )
  .option('--alt <text>', 'description when used with --asset')
  .description('render a page, or a part of it, as a PNG')
  .action(
    run(
      async (
        file: string,
        o: {
          page: string;
          clip?: string;
          scale: string;
          out?: string;
          asset?: string;
          alt?: string;
        },
      ) => {
        const clip = o.clip?.split(',').map(Number);
        if (clip && (clip.length !== 4 || clip.some(Number.isNaN)))
          throw new Error('--clip needs four numbers: x0,y0,x1,y1');
        const page = Number(o.page);
        const out = o.out ?? path.join('work', o.asset ? `${o.asset}.png` : `page-${page}.png`);
        const r = await pdfImage(file, {
          page,
          clip: clip as [number, number, number, number] | undefined,
          scale: Number(o.scale),
          out,
        });
        if (o.asset) {
          const entry = await addAsset(root(), path.resolve('public'), o.asset, out, {
            width: r.width,
            height: r.height,
            altText: o.alt,
          });
          print(
            { ...r, asset: entry },
            `Saved ${r.file} (${r.width}x${r.height}) and added asset ${entry.id}.`,
          );
        } else {
          print(r, `Saved ${r.file} (${r.width}x${r.height}).`);
        }
      },
    ),
  );

// --- database --------------------------------------------------------------

const db = program.command('db').description('the database in DATABASE_URL');
db.command('migrate')
  .description('apply new migrations')
  .action(
    run(async () => {
      const ran = await migrate(getDb());
      print({ applied: ran }, ran.length ? `Applied: ${ran.join(', ')}` : 'Nothing to apply');
    }),
  );
db.command('stats')
  .description('what the database holds')
  .action(
    run(async () => {
      const counts = await contentCounts(getDb());
      print(
        { database: host(), ...counts },
        `${host()}\n${Object.entries(counts)
          .map(([k, v]) => `  ${k}: ${v}`)
          .join('\n')}`,
      );
    }),
  );
db.command('reset')
  .option('--yes', 'confirm: delete ALL content')
  .description('delete all content (papers, syllabus, questions, answers)')
  .action(
    run(async (o: { yes?: boolean }) => {
      if (isProduction) throw new Error('Refusing to reset with NODE_ENV=production.');
      const conn = getDb();
      const before = await contentCounts(conn);
      if (!o.yes) {
        print(
          { database: host(), ...before, reset: false },
          `${host()} holds ${JSON.stringify(before)}\nThis deletes all of it. Run again with --yes to confirm.`,
        );
        process.exitCode = 1;
        return;
      }
      await resetContent(conn);
      const after = await contentCounts(conn);
      print(
        { database: host(), before, after },
        `Content deleted from ${host()}. Now holds ${JSON.stringify(after)}`,
      );
    }),
  );

// --- app versions ------------------------------------------------------------

program
  .command('metrics [days]')
  .description('requests per day and per app version (default: the last 7 days)')
  .action(
    run(async (days?: string) => {
      const n = days === undefined ? 7 : Number(days);
      if (!Number.isInteger(n) || n < 1) throw new Error('days must be a whole number, 1 or more');
      const summary = await readMetrics(getDb(), n);
      print(summary, formatMetrics(summary));
    }),
  );

const appConfig = program
  .command('app-config')
  .description('the update policy the app checks on start');

appConfig
  .command('show')
  .description('print the minimum and the recommended app version')
  .action(
    run(async () => {
      const c = await new AppConfigRepository(getDb()).get();
      print(
        c,
        `minimum: ${c.minAppVersion || '(none)'}\nrecommended: ${c.recommendedAppVersion || '(none)'}`,
      );
    }),
  );

appConfig
  .command('set')
  .description('set the policy; an empty value ("") switches that part off')
  .option('--min <version>', 'oldest version that may still be used (blocks older ones)')
  .option('--recommended <version>', 'version the app suggests updating to (dismissible)')
  .action(
    run(async (o: { min?: string; recommended?: string }) => {
      if (o.min === undefined && o.recommended === undefined) {
        throw new Error('Give --min and/or --recommended (x.y.z, or "" for none).');
      }
      const change: { minAppVersion?: string; recommendedAppVersion?: string } = {};
      if (o.min !== undefined) change.minAppVersion = policyVersion.parse(o.min);
      if (o.recommended !== undefined) {
        change.recommendedAppVersion = policyVersion.parse(o.recommended);
      }
      const c = await new AppConfigRepository(getDb()).set(change);
      print(
        c,
        `minimum: ${c.minAppVersion || '(none)'}\nrecommended: ${c.recommendedAppVersion || '(none)'}`,
      );
    }),
  );

async function readStdin() {
  if (process.stdin.isTTY) throw new Error('Give a file, or pipe JSON in.');
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

void program.parseAsync(process.argv);

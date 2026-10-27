import { startStudio } from './server';

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

const port = Number(arg('--port', process.env.STUDIO_PORT ?? '4317'));
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Port must be a whole number between 1 and 65535.');
  process.exit(1);
}

const host = arg('--host', '127.0.0.1');
if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
  console.error('Gate Studio is local-only. Use 127.0.0.1, localhost or ::1.');
  process.exit(1);
}
const open = process.argv.includes('--open');

void startStudio({ port, host, open }).catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});

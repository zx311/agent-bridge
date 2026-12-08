import {spawn} from 'node:child_process';
import {startDashboard} from './dashboard-server.ts';

const args = process.argv.slice(2);
const noOpen = args.includes('--no-open');
const portIndex = args.indexOf('--port');
const port = portIndex >= 0 ? Number(args[portIndex + 1]) : 0;
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('Invalid --port value (expected 0-65535).');
  process.exit(1);
}

const {url: launchUrl, close} = await startDashboard({port});
console.log('Local Agent Bridge Dashboard listening on:');
console.log(launchUrl);
console.log('Press Ctrl+C to stop.');

if (!noOpen) {
  if (process.platform === 'win32') {
    spawn('rundll32.exe', ['url.dll,FileProtocolHandler', launchUrl], {detached: true, stdio: 'ignore', windowsHide: true}).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [launchUrl], {detached: true, stdio: 'ignore'}).unref();
  } else {
    spawn('xdg-open', [launchUrl], {detached: true, stdio: 'ignore'}).unref();
  }
}

const shutdown = async () => {
  await close();
  process.exit(0);
};
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });

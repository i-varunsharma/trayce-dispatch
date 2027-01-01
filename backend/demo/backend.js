// Child process entry. One disposable Trayce backend, running the normal server
// unchanged on its own database, secrets and loopback port.
import {isSample,removeSample} from './folder.js';

const file=process.env.DB_FILE;
// It deletes its database at the end, so it must never open anyone else's.
if(!isSample(file)) {
  console.error('This is not a sample folder, so nothing was started. Use npm run demo:live.');
  process.exit(1);
}
// A runner that is killed cannot clean up after itself. Losing its channel stops
// this process, and the synthetic database goes with it.
process.once('disconnect',()=>process.kill(process.pid,'SIGTERM'));
process.channel?.unref();
process.once('exit',()=>removeSample(file));
await import('../server.js');

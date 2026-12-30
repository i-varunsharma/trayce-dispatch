// Child process entry. One disposable Trayce backend, running the normal server
// unchanged on its own database, secrets and loopback port.
import {rmSync} from 'node:fs';
import {dirname} from 'node:path';

// A runner that is killed cannot clean up after itself. Losing its channel stops
// this process, and the synthetic database goes with it.
process.once('disconnect',()=>process.kill(process.pid,'SIGTERM'));
process.channel?.unref();
process.once('exit',()=>rmSync(dirname(process.env.DB_FILE),{recursive:true,force:true}));
await import('../server.js');

// npm run demo:live. Serves "Try live demo" to a dashboard on this computer.
import {createRunner} from './runner.js';

const port=Number(process.env.DEMO_PORT??3100);
if(!Number.isInteger(port) || port<0 || port>65535) throw Error('Invalid DEMO_PORT');
// Faster samples for a quick check. Offers still last 30 real seconds.
const pace=Number(process.env.DEMO_PACE??1);
if(!(pace>=0.5 && pace<=20)) throw Error('Invalid DEMO_PACE');
const runner=createRunner({pace});
try {
  console.log('Live demo runner on http://127.0.0.1:'+await runner.listen(port));
} catch(err) {
  console.error(err.code==='EADDRINUSE'?'Port '+port+' is in use. Set DEMO_PORT to another one.':err.message);
  process.exit(1);
}
console.log('Open the dashboard and choose "Try live demo". Press Ctrl+C to stop and delete all sample data.');
let stopping=false;
for(const signal of ['SIGINT','SIGTERM']) process.on(signal,async()=>{
  if(stopping) return;
  stopping=true;
  await runner.close();
  process.exit(0);
});

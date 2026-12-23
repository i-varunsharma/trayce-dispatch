import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {isolated} from '../tests/helpers.js';

const args=process.argv.slice(2);
if(args.length>3 || args.some(v=>!Number.isSafeInteger(Number(v)) || Number(v)<1))
  throw Error('Expected positive integers for orders, riders and seconds');
const c=await isolated({QUEUE_WORKERS:'1',RADIUS_M:'5000',SURGE_RADIUS_M:'8000'});
try {
  const sim=spawn(process.execPath,['scripts/simulate.js',...args],{
    stdio:'inherit',env:{BASE_URL:c.base,WEBHOOK_SECRET:c.env.WEBHOOK_SECRET}
  });
  const [code]=await once(sim,'exit');
  process.exitCode=code??1;
} finally { await c.close(); }

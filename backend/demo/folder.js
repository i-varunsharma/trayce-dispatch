// The temporary folder of one sample. Deleting names the database files one by one and never
// goes into a folder, so a wrong path cannot take anything else with it.
import {mkdtempSync,realpathSync,rmdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';

const PREFIX='trayce-sample-',FILE='sample.sqlite';
const home=()=>realpathSync(tmpdir());

export const createSample=()=>join(mkdtempSync(join(home(),PREFIX)),FILE);

/** True only for a path that createSample() made and that still exists, with no link on the way. */
export function isSample(file) {
  const dir=dirname(file??'');
  try {
    return file===join(dir,FILE) && dirname(dir)===home() && /^trayce-sample-\w{6}$/.test(basename(dir)) &&
      realpathSync(dir)===dir;
  } catch { return false; }
}
/** Safe to call twice. The runner and its backend both clean up, in case the other one was killed. */
export function removeSample(file) {
  if(!isSample(file)) return;
  for(const end of ['','-wal','-shm','-journal']) rmSync(file+end,{force:true});
  try { rmdirSync(dirname(file)); } catch(err) {
    if(err.code!=='ENOENT') console.error('Left in place, because it holds more than the sample: '+dirname(file));
  }
}

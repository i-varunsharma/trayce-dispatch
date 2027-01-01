// npm run admin -- you@example.com
// Creates an admin login. Admins cannot sign up on the website, because they see every order.
import {createInterface} from 'node:readline';
import {Writable} from 'node:stream';
import {connect} from '../../database/db.js';
import {createAccount} from '../api/accounts.js';

/** Never an argument, because the shell would keep it in its history. */
function askPassword() {
  const hidden=process.stdin.isTTY;
  const silent=new Writable({write:(chunk,encoding,done)=>done()});
  const input=createInterface({input:process.stdin,output:silent,terminal:hidden});
  if(hidden) process.stdout.write('Password (8 or more characters, not shown): ');
  return new Promise(resolve=>{
    let answer='';
    input.once('line',line=>{ answer=line; input.close(); });
    input.once('close',()=>{ if(hidden) process.stdout.write('\n'); resolve(answer); });
  });
}
const [email,...extra]=process.argv.slice(2);
if(!email || extra.length) {
  console.error('Usage: npm run admin -- you@example.com');
  process.exit(1);
}
const db=connect(process.env.DB_FILE||'data/trayce.sqlite',true);
try {
  const admin=await createAccount(db,'admin',{email,name:email.split('@')[0],password:await askPassword()});
  console.log('Admin '+admin.email+' created. Log in on the website.');
} catch(err) {
  console.error(err.message);
  process.exitCode=1;
} finally { db.close(); }

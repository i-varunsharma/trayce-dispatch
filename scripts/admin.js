import {issue} from '../worker/auth.js';
if(!process.env.JWT_SECRET) throw Error('Run npm run setup first');
console.log(await issue(process.env.JWT_SECRET,'ops','admin',3600));

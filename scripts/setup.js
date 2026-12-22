import {writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
const env = [
  'JWT_SECRET=' + randomBytes(48).toString('hex'),
  'WEBHOOK_SECRET=' + randomBytes(32).toString('hex'),
  'EVAL_ENABLED=true',
  'PORT=3000',
  'DB_FILE=data/trayce.sqlite',
  'RADIUS_M=5000',
  'SURGE_RADIUS_M=8000'
];
try {
  writeFileSync('.env', env.join('\n') + '\n', {flag:'wx', mode:0o600});
  console.log('Created local .env with random test secrets. Start with npm start.');
} catch (err) {
  if (err.code !== 'EEXIST') throw err;
  console.log('Kept existing .env');
}

import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,readdirSync,readFileSync} from 'node:fs';
import {dirname} from 'node:path';

// Minimal D1-compatible adapter. SQLite WAL keeps readers independent of one writer.
export function connect(file, migrate=false, timings=null) {
  mkdirSync(dirname(file),{recursive:true});
  const db=new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;');
  // Only the isolated benchmark collects timings. No SQL, parameters or keys.
  function timed(name,operation) {
    if(!timings) return operation();
    const start=performance.now();
    try { return operation(); }
    finally {
      const ms=performance.now()-start;
      const stat=timings[name]??={n:0,total_ms:0,max_ms:0,over_20ms:0};
      stat.n++;
      stat.total_ms+=ms;
      stat.max_ms=Math.max(stat.max_ms,ms);
      if(ms>20) stat.over_20ms++;
    }
  }
  function transaction(fn) {
    timed('begin',()=>db.exec('BEGIN IMMEDIATE'));
    try {
      const result=fn();
      timed('commit',()=>db.exec('COMMIT'));
      return result;
    } catch(err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  if(migrate) transaction(()=>{
    db.exec('CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY)');
    const folder=new URL('./migrations/',import.meta.url);
    for (const name of readdirSync(folder).filter(n=>n.endsWith('.sql')).sort()) {
      if(db.prepare('SELECT 1 FROM migrations WHERE name=?').get(name)) continue;
      db.exec(readFileSync(new URL(name,folder),'utf8'));
      db.prepare('INSERT INTO migrations VALUES (?)').run(name);
    }
  });
  const cache=new Map();
  function prepare(query,params=[]) {
    let stmt=cache.get(query);
    if(!stmt) {
      if(cache.size>150) cache.clear();
      stmt=db.prepare(query);
      cache.set(query,stmt);
    }
    return {
      bind:(...vals)=>prepare(query,vals),
      first:()=>timed(query.includes('UPDATE actors')?'location':'single',()=>stmt.get(...params)??null),
      all:()=>({results:stmt.all(...params)})
    };
  }
  return {prepare,batch:stmts=>transaction(()=>stmts.map(s=>s.all())),close:()=>db.close()};
}

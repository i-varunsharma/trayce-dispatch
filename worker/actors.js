import {check, coords, int, uid, xyz, one, sql, NOW} from './common.js';
import {issue} from './auth.js';

export async function provision(env,body) {
  const origin=coords(body.near);
  const capacity=int(body.rider_capacity===undefined?2:body.rider_capacity,1,10,'rider_capacity');
  const out={riders:[],restaurants:[],customers:[]};
  const inserts=[], tokens=[];
  for (const role of ['rider','restaurant','customer']) {
    const plural=role+'s';
    const count=int(body[plural],0,500,plural);
    for (let i=0;i<count;i++) {
      const id=uid();
      const cap=role==='rider'?capacity:0;
      // Deterministic offsets make an unmodified evaluation fixture reproducible.
      const p={lat:Math.min(90,Math.max(-90,origin.lat+(i%21)*0.0001)),
        lng:Math.min(180,origin.lng+Math.floor(i/21)*0.0001)};
      const actor={id};
      if (cap) actor.capacity=cap;
      out[plural].push(actor);
      tokens.push(issue(env.JWT_SECRET,id,role).then(t=>actor.token=t));
      inserts.push([id,role,cap,p.lat,p.lng,...xyz(p)]);
    }
  }
  // Each insert binds at most 96 parameters.
  const jobs=[];
  for(let i=0;i<inserts.length;i+=12) {
    const chunk=inserts.slice(i,i+12);
    jobs.push(sql(env.DB,'INSERT INTO actors(id,role,capacity,lat,lng,x,y,z,seen_ms) VALUES '+
      chunk.map(()=>`(?,?,?,?,?,?,?,?,${NOW})`).join(','),...chunk.flat()));
  }
  await Promise.all(tokens);
  for(let i=0;i<jobs.length;i+=40) await env.DB.batch(jobs.slice(i,i+40));
  return out;
}
export async function ping(db,id,body,onCapacity) {
  const p=coords(body);
  // Read the prior timestamp within the same write. Ordinary pings send no hint.
  const a=await one(db,`WITH prior AS MATERIALIZED (
    SELECT id,seen_ms FROM actors WHERE id=? AND role='rider'
  ) UPDATE actors SET lat=?,lng=?,x=?,y=?,z=?,seen_ms=max(${NOW},seen_ms+1)
    WHERE id=(SELECT id FROM prior)
    RETURNING seen_ms,(SELECT seen_ms FROM prior)<=${NOW}-60000 AS reconnected`,id,p.lat,p.lng,...xyz(p));
  check(a,404,'NOT_FOUND','Unknown rider');
  if(a.reconnected) onCapacity?.();
  return {id,online:true,...p,seen_ms:a.seen_ms};
}

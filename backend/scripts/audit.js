// For complete synthetic histories with fixed rider capacities. SQLite row IDs
// give the serialized write order, including ties and wall-clock corrections.
export function replay(events,capacities) {
  const orders=new Map(),offers=new Map(),loads=new Map(),peaks=new Map();
  let duplicates=0,capacityViolations=0,previous=0,invalid=0;
  const errors=[];
  function check(ok,message) {
    if(!ok) {
      invalid++;
      if(errors.length<10) errors.push(message+' at event '+previous);
    }
  }
  for(const e of events) {
    check(e.id>previous,'out of sequence');
    previous=e.id;
    const {order_id:id,rider_id:r,offer_id:p,event_type:type}=e;
    if(type==='ORDER_PLACED') {
      check(!orders.has(id),'duplicate creation');
      orders.set(id,{status:'PLACED',paid:false,rider:null,offer:null,count:0,active:false});
      continue;
    }
    const o=orders.get(id);
    if(!o) { check(false,'missing creation'); continue; }
    const offer=offers.get(p);
    const matches=offer && offer.rider===r && offer.order===id;
    function release() {
      if(!o.active || o.rider!==r || o.offer!==p || !matches) {
        check(false,'invalid release');
        return;
      }
      o.active=false;
      loads.set(r,loads.get(r)-1);
    }
    switch(type) {
      case 'PAYMENT_CONFIRMED':
        check(!o.paid && ['PLACED','CANCELLED'].includes(o.status),'invalid payment');
        o.paid=true;
        break;
      case 'RESTAURANT_ACCEPTED':
        check(o.paid && o.status==='PLACED','invalid restaurant acceptance');
        o.status='ACCEPTED';
        break;
      case 'FOOD_READY':
        check(o.status==='ACCEPTED','invalid readiness');
        o.status='READY';
        o.ready=e.occurred_ms;
        break;
      case 'OFFER_CREATED':
        check(p && !offer && !o.pending && !o.active && o.status==='READY' && capacities.has(r),'invalid offer');
        offers.set(p,{order:id,rider:r,state:'PENDING'});
        o.pending=p;
        o.firstOffer??=e.occurred_ms;
        break;
      case 'OFFER_CANCELLED':
      case 'OFFER_EXPIRED':
        check(matches && offer.state==='PENDING' && o.pending===p,'inactive offer');
        if(matches) offer.state=type==='OFFER_CANCELLED'?'CANCELLED':'EXPIRED';
        o.pending=null;
        break;
      case 'RIDER_ASSIGNED': {
        if(o.active) duplicates++;
        check(!o.active && o.status==='READY' && o.pending===p && matches && offer.state==='PENDING','invalid assignment');
        if(matches) offer.state='ACCEPTED';
        o.pending=null;
        o.rider=r;
        o.offer=p;
        o.firstAccept??=e.occurred_ms;
        o.active=true;
        o.count++;
        const load=(loads.get(r)??0)+1;
        loads.set(r,load);
        peaks.set(r,Math.max(peaks.get(r)??0,load));
        if(!(load<=capacities.get(r))) capacityViolations++;
        break;
      }
      case 'RIDER_ASSIGNMENT_REVOKED':
        check(o.status==='READY','invalid revocation');
        release();
        if(matches) offer.state='CANCELLED';
        o.rider=o.offer=null;
        break;
      case 'ORDER_PICKED_UP':
        check(o.status==='READY' && o.active && r===o.rider && p===o.offer,'invalid pickup');
        o.status='PICKED_UP';
        break;
      case 'ORDER_DELIVERED':
        check(o.status==='PICKED_UP','invalid delivery');
        release();
        o.status='DELIVERED';
        break;
      case 'ORDER_CANCELLED':
        check(['PLACED','ACCEPTED','READY'].includes(o.status) && o.rider===r && o.offer===p,'invalid cancellation');
        if(o.active) release();
        o.status='CANCELLED';
        break;
      default: check(false,'unknown event');
    }
  }
  return {orders,offers,peaks,loads,duplicates,capacity_violations:capacityViolations,invalid,errors};
}

export function distribution(values) {
  if(!values.length) return null;
  values.sort((a,b)=>a-b);
  const percentile=p=>Number(values[Math.ceil(values.length*p)-1].toFixed(2));
  return {n:values.length,p50:percentile(.50),p95:percentile(.95),p99:percentile(.99),max:percentile(1)};
}

export function audit(db) {
  const all=q=>db.prepare(q).all().results;
  const capacities=new Map(all("SELECT id,capacity FROM actors WHERE role='rider'").map(r=>[r.id,r.capacity]));
  const events=all('SELECT * FROM order_events ORDER BY id');
  const {orders,offers,peaks,loads,...report}=replay(events,capacities);
  const rows=all('SELECT id,status,rider_id,accepted_offer,payment_id,due_ms FROM orders');
  const issued=all('SELECT id,state,order_id,rider_id FROM offers');
  const byOrder=[...orders.values()];
  const count=type=>events.filter(e=>e.event_type===type).length;
  const mismatches=rows.filter(row=>{
    const o=orders.get(row.id);
    return !o || row.status!==o.status || !!row.payment_id!==o.paid ||
      row.rider_id!==o.rider || row.accepted_offer!==o.offer ||
      o.active!==!!(row.rider_id && ['READY','PICKED_UP'].includes(row.status));
  }).length+issued.filter(row=>{
    const p=offers.get(row.id);
    return !p || p.order!==row.order_id || p.rider!==row.rider_id || p.state!==row.state;
  }).length+Math.abs(orders.size-rows.length)+Math.abs(offers.size-issued.length);
  return {...report,mismatches,events:events.length,created:count('ORDER_PLACED'),paid:count('PAYMENT_CONFIRMED'),
    restaurant_accepted:count('RESTAURANT_ACCEPTED'),ready:count('FOOD_READY'),offers:issued.length,
    assigned:byOrder.filter(o=>o.count).length,picked_up:count('ORDER_PICKED_UP'),delivered:count('ORDER_DELIVERED'),
    unassigned:byOrder.filter(o=>o.status==='READY' && !o.active).length,expired:count('OFFER_EXPIRED'),
    reassigned:byOrder.filter(o=>o.count>1).length,distinct_riders:peaks.size,
    peak_load:Math.max(0,...peaks.values()),peak_distribution:Object.fromEntries([...new Set(peaks.values())]
      .map(n=>[n,[...peaks.values()].filter(v=>v===n).length])),
    remaining_load:[...loads.values()].reduce((a,b)=>a+b,0),
    jobs:rows.filter(o=>o.due_ms!=null).length,pending:issued.filter(p=>p.state==='PENDING').length,
    ready_to_first_offer_ms:distribution(byOrder.filter(o=>o.firstOffer!=null).map(o=>o.firstOffer-o.ready)),
    first_offer_to_accept_ms:distribution(byOrder.filter(o=>o.firstAccept!=null).map(o=>o.firstAccept-o.firstOffer)),
    ready_to_accept_ms:distribution(byOrder.filter(o=>o.firstAccept!=null).map(o=>o.firstAccept-o.ready))};
}

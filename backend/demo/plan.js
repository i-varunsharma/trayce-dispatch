// What the sample order needs next. Pure rules over backend state, so automation
// and a visitor's own clicks always work from the same facts.

// Seconds a step stays on screen before automation takes it.
export const WAIT={place:1.5,pay:3,accept:4,ready:5,accept_offer:4,pickup:1,deliver:1};
export const RIDE={shop:9,customer:18};
export const ROLES=['customer','restaurant','rider','operations'];
export const ACTION_ROLE={
  place:'customer',pay:'customer',accept:'restaurant',ready:'restaurant',
  accept_offer:'rider',pickup:'rider',deliver:'rider',rider_offline:'rider',rider_online:'rider'
};

/** The one permitted step. Assignment is separate from status, as it is in the API. */
export function nextStep(order,offer) {
  if(!order) return {role:'customer',action:'place'};
  switch(order.status) {
    case 'PLACED': return order.paid?{role:'restaurant',action:'accept'}:{role:'customer',action:'pay'};
    case 'ACCEPTED': return {role:'restaurant',action:'ready'};
    case 'READY':
      if(order.rider_id) return {role:'rider',action:'pickup'};
      // Only the dispatch worker can create an offer. Nobody here may skip it.
      return offer?{role:'rider',action:'accept_offer'}:{role:'dispatch',action:null};
    case 'PICKED_UP': return {role:'rider',action:'deliver'};
    default: return null;
  }
}

/**
 * Who takes the next step. With no role chosen everything is automatic. Otherwise
 * the visitor owns their role, and `assist` decides whether the others wait.
 */
export function actor(step,{role,assist}) {
  if(step.role==='dispatch') return 'dispatch';
  if(role===null) return 'auto';
  if(step.role===role) return 'you';
  return assist?'auto':'nobody';
}

export function along(from,to,t) {
  const f=Math.min(1,Math.max(0,t));
  return {lat:from.lat+(to.lat-from.lat)*f,lng:from.lng+(to.lng-from.lng)*f};
}

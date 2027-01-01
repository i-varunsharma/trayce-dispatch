// What each restaurant sells, and what it costs. Only people with a login have menus.
// A customer sends dish IDs and quantities. priceOrder() is the only place an account order gets its price.
import {check,field,int,money,one,rows,sql,str,uid,valid} from './common.js';
import {accountOnly,allow} from './auth.js';

const MAX_DISHES=100;
const itemJson=i=>({id:i.id,name:i.name,price:i.price/100,available:!!i.available});

export async function restaurantExists(db,id) {
  check(await one(db,"SELECT 1 FROM accounts WHERE id=? AND role='restaurant'",id),404,'NOT_FOUND','Unknown restaurant');
}
function ownMenu(a,restaurant) {
  allow(a,'restaurant');
  accountOnly(a);
  check(a.sub===restaurant,403,'FORBIDDEN','This menu belongs to another restaurant');
}

/** Customers see what they can order now. The restaurant and an admin see the whole menu. */
export async function menuOf(db,a,restaurant) {
  allow(a,'customer','restaurant','admin');
  if(a.role==='restaurant') ownMenu(a,restaurant);
  accountOnly(a);
  await restaurantExists(db,restaurant);
  const items=await rows(db,'SELECT * FROM menu_items WHERE restaurant_id=? AND available>=? ORDER BY name',
    restaurant,+(a.role==='customer'));
  return {restaurant_id:restaurant,items:items.map(itemJson)};
}
export async function addMenuItem(db,a,restaurant,body) {
  ownMenu(a,restaurant);
  const name=str(body.name,'name',60).trim(),price=money(body.price);
  // One statement checks the name and the size, so two requests at once cannot both pass.
  const added=await one(db,`INSERT INTO menu_items(id,restaurant_id,name,price) SELECT ?,?,?,?
    WHERE (SELECT count(*) FROM menu_items WHERE restaurant_id=?)<${MAX_DISHES}
    ON CONFLICT(restaurant_id,name) DO NOTHING RETURNING *`,uid(),restaurant,name,price,restaurant);
  if(added) return itemJson(added);
  check(!await one(db,'SELECT 1 FROM menu_items WHERE restaurant_id=? AND name=?',restaurant,name),
    409,'ITEM_EXISTS','That dish is already on the menu');
  check(false,409,'MENU_FULL',`A menu can have ${MAX_DISHES} dishes`);
}
export async function updateMenuItem(db,a,restaurant,id,body) {
  ownMenu(a,restaurant);
  const {price,available}=body;
  valid(price!==undefined || available!==undefined,'Provide price or available');
  valid(available===undefined || typeof available==='boolean','Invalid available');
  const changed=await one(db,`UPDATE menu_items SET price=coalesce(?,price),available=coalesce(?,available)
    WHERE id=? AND restaurant_id=? RETURNING *`,
    price===undefined?null:money(price),available===undefined?null:+available,id,restaurant);
  check(changed,404,'NOT_FOUND','Unknown dish');
  return itemJson(changed);
}

/** The dishes a customer can order now, as priceOrder() needs them. */
export const onSale=(db,restaurant)=>
  sql(db,'SELECT id,name,price FROM menu_items WHERE restaurant_id=? AND available=1',restaurant);
/** The customer may send the total they saw. It is only compared, never used as the price. */
export function priceOrder(dishes,body) {
  const lines=body.items;
  valid(Array.isArray(lines) && lines.length>0 && lines.length<=100,'Provide 1 to 100 items');
  const menu=new Map(dishes.map(dish=>[dish.id,dish])),sold=[];
  let sum=0;
  const items=lines.map(line=>{
    valid(line && typeof line==='object' && !Array.isArray(line),'Invalid item');
    valid(!('price' in line) && !('unit_price' in line),'The menu sets the price. Send menu_item_id and quantity');
    const dish=menu.get(str(line.menu_item_id,'menu_item_id')),quantity=int(field(line,'quantity','qty',1),1,1000,'quantity');
    check(dish,409,'ITEM_UNAVAILABLE','A dish is no longer on this menu');
    sum+=dish.price*quantity;
    sold.push({id:dish.id,price:dish.price});
    return {menu_item_id:dish.id,name:dish.name,quantity,price:dish.price/100};
  });
  const total=int(sum,1,1000000000,'total'),seen=field(body,'total','amount');
  check(seen===undefined || money(seen)===total,409,'PRICE_CHANGED','A price on this menu has changed');
  return {items,total,sold};
}
/** SQL for the insertion of an order at restaurant r. Binds `sold` as JSON. True while each of those dishes is
 *  still on sale there at the price that was read. The write lock is held, so the menu cannot change any more. */
export const stillOnSale=`NOT EXISTS (SELECT 1 FROM json_each(?) sold WHERE NOT EXISTS (SELECT 1 FROM menu_items m
  WHERE m.id=sold.value->>'id' AND m.restaurant_id=r.id AND m.price=sold.value->>'price' AND m.available=1))`;

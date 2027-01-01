import { Minus, Plus, ShoppingBag, UtensilsCrossed } from 'lucide-react';
import { useState } from 'react';
import type { Account, CartLine, Dish } from '../account/client';
import type { AccountStore } from '../account/store';
import { formatMoney } from '../domain/format';
import { Field, values } from './AccountForms';
import { StepButton } from './ui';

const MAX_QUANTITY = 20;
const PRICE = { type: 'number', min: 0.01, max: 10_000_000, step: 0.01, inputMode: 'decimal', autoComplete: 'off' } as const;

/** Chooses dishes. The prices are the server's, and it refuses a total that is out of date. */
function Cart(props: { dishes: Dish[]; busy: boolean; onPlace: (lines: CartLine[], total: number) => Promise<boolean> }) {
  const { dishes, busy } = props;
  const [chosen, setChosen] = useState<Partial<Record<string, number>>>({});
  // Starting from the menu drops a dish that has just left it.
  const lines = dishes.flatMap(({ id }) => (chosen[id] ? [{ dishId: id, quantity: chosen[id] }] : []));
  const total = dishes.reduce((sum, { id, price }) => sum + Math.round(price * 100) * (chosen[id] ?? 0), 0) / 100;
  const change = (id: string, by: number) => {
    setChosen((now) => ({ ...now, [id]: Math.min(MAX_QUANTITY, Math.max(0, (now[id] ?? 0) + by)) }));
  };
  return (
    <div className="max-w-xl space-y-3">
      <ul className="divide-y divide-line border-y border-line">
        {dishes.map(({ id, name, price }) => {
          const quantity = chosen[id] ?? 0;
          return (
            <li key={id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2 text-sm">
              <span className="mr-auto min-w-0 font-medium break-words">{name}</span>
              <span className="num">{formatMoney(price)}</span>
              <span className="flex items-center gap-1">
                <button type="button" className="btn btn-icon" aria-disabled={quantity === 0} onClick={() => { change(id, -1); }}>
                  <Minus size={14} aria-hidden="true" />
                  <span className="sr-only">Remove one {name}</span>
                </button>
                <output className="num w-7 text-center" aria-label={`${name} in your order`}>{quantity}</output>
                <button type="button" className="btn btn-icon" aria-disabled={quantity === MAX_QUANTITY} onClick={() => { change(id, 1); }}>
                  <Plus size={14} aria-hidden="true" />
                  <span className="sr-only">Add one {name}</span>
                </button>
              </span>
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <StepButton
          busy={busy || !lines.length}
          onStep={() => {
            void props.onPlace(lines, total).then((placed) => {
              if (placed) setChosen({});
            });
          }}
        >
          <ShoppingBag size={14} aria-hidden="true" />
          {lines.length ? `Order for ${formatMoney(total)}` : 'Order'}
        </StepButton>
        <p className="text-sm text-ink-2">
          {lines.length ? 'This is a test payment, so no money moves.' : 'Choose at least one dish.'}
        </p>
      </div>
    </div>
  );
}

export function PlaceOrder(props: { store: AccountStore; account: Account; shopId: string | null; menu: Dish[] | null; busy: boolean }) {
  const { store, account, shopId, menu, busy } = props;
  const shop = account.restaurants.find(({ id }) => id === shopId);
  if (!account.testPayments) return <p className="text-sm text-ink-2">This server cannot take payments yet, so ordering is off.</p>;
  if (!shop) return <p className="text-sm text-ink-2">No restaurant has joined yet. The first one appears here once the admin adds it.</p>;
  return (
    <section aria-labelledby="order-food" className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h3 id="order-food" className="font-semibold">Order from {shop.name}</h3>
        {account.restaurants.length > 1 && (
          <label className="flex items-center gap-2 text-sm">
            Restaurant
            <select
              className="field w-auto"
              value={shop.id}
              onChange={(event) => {
                store.choose(event.target.value);
              }}
            >
              {account.restaurants.map(({ id, name }) => (
                <option key={id} value={id}>{name}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      {!menu ? (
        <p className="text-sm text-ink-2">Loading the menu…</p>
      ) : menu.length ? (
        <Cart key={shop.id} dishes={menu} busy={busy} onPlace={(lines, total) => store.place(shop.id, lines, total)} />
      ) : (
        <p className="text-sm text-ink-2">This restaurant has no dishes on its menu right now.</p>
      )}
    </section>
  );
}

/** A restaurant's own menu. Orders already placed keep the price they were placed at. */
export function MenuEditor({ store, menu, busy }: { store: AccountStore; menu: Dish[] | null; busy: boolean }) {
  const [saved, setSaved] = useState<string | null>(null);
  if (!menu) return <p className="text-sm text-ink-2">Loading your menu…</p>;
  return (
    <details>
      <summary className="btn w-fit list-none">
        <UtensilsCrossed size={14} aria-hidden="true" />
        {menu.length ? 'Edit your menu' : 'Add your first dish, so customers can order'}
      </summary>
      <p className="mt-3 max-w-prose text-sm text-ink-2">A new price counts for new orders only. Customers do not see a dish that is switched off.</p>
      <ul className="mt-3 max-w-xl divide-y divide-line border-y border-line">
        {menu.map(({ id, name, price, available }) => (
          <li key={id}>
            <form
              method="post"
              aria-label={name}
              className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2 text-sm"
              onSubmit={(event) => {
                const next = Number(values(event)('price'));
                if (!busy) void store.changeDish(id, { price: next });
              }}
            >
              <span className="mr-auto min-w-0 font-medium break-words">{name}</span>
              <label className="flex min-h-8 cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  className="size-4"
                  checked={available}
                  onChange={(event) => {
                    if (!busy) void store.changeDish(id, { available: event.target.checked });
                  }}
                />
                On the menu
              </label>
              <label className="flex items-center gap-2">
                Price ₹
                <input name="price" className="field num w-28" required defaultValue={price} {...PRICE} />
              </label>
              <button type="submit" className="btn" aria-disabled={busy}>
                Save price<span className="sr-only"> of {name}</span>
              </button>
            </form>
          </li>
        ))}
      </ul>
      <form
        method="post"
        className="mt-4 flex max-w-xl flex-wrap items-end gap-4"
        onSubmit={(event) => {
          const form = event.currentTarget;
          const value = values(event);
          if (busy) return;
          const name = value('dish').trim();
          setSaved(null);
          void store.addDish(name, Number(value('new-price'))).then((ok) => {
            if (!ok) return;
            form.reset();
            setSaved(`${name} is on your menu.`);
          });
        }}
      >
        <Field id="dish" label="New dish" autoComplete="off" maxLength={60} />
        <Field id="new-price" label="Price in ₹" {...PRICE} />
        <button type="submit" className="btn btn-primary" aria-disabled={busy}>
          Add dish
        </button>
      </form>
      <p role="status" className="mt-3 text-sm text-accent empty:hidden">{saved}</p>
    </details>
  );
}

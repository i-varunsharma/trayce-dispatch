import { LogIn, UserPlus } from 'lucide-react';
import { useState, type ComponentProps, type SubmitEvent } from 'react';
import { AREAS } from '../account/areas';
import type { NewAccount, StaffRole } from '../account/client';
import type { AccountStore } from '../account/store';
import { useFocusOnMount } from '../state/hooks';
import { Notice } from './ui';

const MIN_PASSWORD = 8;

export function Field({ label, hint, id, ...input }: { label: string; hint?: string; id: string } & ComponentProps<'input'>) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      {/* Above the input, where a phone keyboard or a password manager does not cover it. */}
      {hint && (
        <p id={`${id}-hint`} className="text-sm text-ink-2">
          {hint}
        </p>
      )}
      <input id={id} name={id} className="field" required aria-describedby={hint && `${id}-hint`} {...input} />
    </div>
  );
}
const Email = (props: { autoComplete: string }) => (
  <Field id="email" label="Email" type="email" spellCheck={false} enterKeyHint="next" maxLength={254} {...props} />
);
/** `isNew` lets the browser suggest a strong password instead of filling in an old one. */
function Password({ isNew }: { isNew: boolean }) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      <Field
        id={isNew ? 'new-password' : 'current-password'}
        label="Password"
        type={visible ? 'text' : 'password'}
        autoComplete={isNew ? 'new-password' : 'current-password'}
        spellCheck={false}
        maxLength={128}
        {...(isNew ? { minLength: MIN_PASSWORD, hint: `At least ${MIN_PASSWORD} characters.` } : {})}
      />
      <button
        type="button"
        className="absolute top-0 right-0 text-sm text-ink-2 underline underline-offset-4 hover:text-ink"
        aria-pressed={visible}
        onClick={() => {
          setVisible(!visible);
        }}
      >
        Show password
      </button>
    </div>
  );
}
function Area({ label }: { label: string }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor="area" className="block text-sm font-medium">
        {label}
      </label>
      <select id="area" name="area" className="field">
        {AREAS.map(({ name }) => (
          <option key={name}>{name}</option>
        ))}
      </select>
    </div>
  );
}

export function values(event: SubmitEvent<HTMLFormElement>): (name: string) => string {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  return (name) => {
    const entry = form.get(name);
    return typeof entry === 'string' ? entry : '';
  };
}
function person(value: (name: string) => string): NewAccount {
  const area = AREAS.find(({ name }) => name === value('area')) ?? AREAS[0];
  if (!area) throw new Error('No areas');
  return { name: value('name'), email: value('email'), password: value('new-password'), location: area.location };
}

function Enter({ store, busy, problem, signUp }: { store: AccountStore; busy: boolean; problem: string | null; signUp: boolean }) {
  const title = useFocusOnMount();
  const Icon = signUp ? UserPlus : LogIn;
  const [idle, working] = signUp ? ['Create account', 'Creating your account…'] : ['Log in', 'Logging in…'];
  return (
    // The method matters only if scripts fail: a GET would put the password in the address.
    <form
      method="post"
      className="space-y-5"
      onSubmit={(event) => {
        const value = values(event);
        void (signUp ? store.signUp(person(value)) : store.logIn(value('email'), value('current-password')));
      }}
    >
      <div>
        <h2 ref={title} tabIndex={-1} className="text-xl font-semibold tracking-tight outline-none">
          {signUp ? 'Create your account' : 'Log in to Trayce'}
        </h2>
        <p className="mt-1.5 text-ink-2">
          {signUp ? 'Order food and follow it live on the map.' : 'You see only your own orders, by your role.'}
        </p>
      </div>
      {problem && <Notice>{problem}</Notice>}
      {signUp && <Field id="name" label="Name" autoComplete="name" enterKeyHint="next" maxLength={60} />}
      <Email autoComplete="username" />
      <Password isNew={signUp} />
      {signUp && <Area label="Delivery area" />}
      <button
        type="submit"
        className="btn btn-primary"
        aria-disabled={busy}
        onClick={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <Icon size={14} aria-hidden="true" />
        {busy ? working : idle}
      </button>
    </form>
  );
}

export function EntryForms({ store, busy, problem }: { store: AccountStore; busy: boolean; problem: string | null }) {
  const [signUp, setSignUp] = useState(false);
  return (
    <main className="mx-auto grid max-w-4xl gap-10 px-5 py-12 md:grid-cols-[1fr_17rem]">
      <div className="max-w-md">
        <Enter key={String(signUp)} store={store} busy={busy} problem={problem} signUp={signUp} />
        <p className="mt-6 text-sm text-ink-2">
          {signUp ? 'Already have an account?' : 'New to Trayce?'}{' '}
          <button
            type="button"
            className="text-ink underline underline-offset-4 hover:text-accent"
            onClick={() => {
              store.forgetProblem();
              setSignUp(!signUp);
            }}
          >
            {signUp ? 'Log in' : 'Create an account'}
          </button>
        </p>
      </div>
      <div className="space-y-5 text-sm md:border-l md:border-line md:pl-8">
        <div>
          <h3 className="font-semibold">Restaurant or rider?</h3>
          <p className="mt-1.5 text-ink-2">The Trayce admin creates your account. Log in with the email and password you were given.</p>
        </div>
        <div>
          <h3 className="font-semibold">Just looking?</h3>
          <p className="mt-1.5 text-ink-2">
            The{' '}
            <a className="text-ink underline underline-offset-4 hover:text-accent" href="#demo">
              browser simulation
            </a>{' '}
            needs no account.
          </p>
        </div>
      </div>
    </main>
  );
}

/** Admin only. The backend refuses anyone else. */
export function AddStaff({ store, busy }: { store: AccountStore; busy: boolean }) {
  const [added, setAdded] = useState<string | null>(null);
  return (
    <details className="group">
      <summary className="btn w-fit list-none">
        <UserPlus size={14} aria-hidden="true" />
        Add a restaurant or rider
      </summary>
      <form
        method="post"
        className="mt-4 grid max-w-3xl items-end gap-4 sm:grid-cols-2"
        onSubmit={(event) => {
          const form = event.currentTarget;
          const value = values(event);
          if (busy) return;
          const role: StaffRole = value('role') === 'rider' ? 'rider' : 'restaurant';
          const who = person(value);
          setAdded(null);
          void store.addStaff(role, who).then((ok) => {
            if (!ok) return;
            form.reset();
            setAdded(`${who.name} can now log in as a ${role} with ${who.email}.`);
          });
        }}
      >
        <div className="space-y-1.5">
          <label htmlFor="role" className="block text-sm font-medium">
            Role
          </label>
          <select id="role" name="role" className="field">
            <option value="restaurant">Restaurant</option>
            <option value="rider">Rider</option>
          </select>
        </div>
        <Field id="name" label="Name" autoComplete="off" maxLength={60} />
        <Email autoComplete="off" />
        <Area label="Area" />
        <Password isNew />
        <button type="submit" className="btn btn-primary justify-self-start" aria-disabled={busy}>
          Add account
        </button>
      </form>
      <p role="status" className="mt-3 text-sm text-accent empty:hidden">
        {added}
      </p>
    </details>
  );
}

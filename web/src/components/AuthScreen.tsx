import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ApiError, api, errorMessage } from '../api';
import { inr, parseBudget } from '../format';
import type { Meta, PublicUser } from '../types';
import { AlertIcon, GenieMark, ReceiptIcon, ScooterIcon, ShieldIcon, Spinner } from './Icons';
import { AllergenPicker, BudgetInput, CitySelect, DEFAULT_DIETS, DietPicker, Field } from './ProfileFields';

interface Props {
  meta: Meta | null;
  /** Shown when the app dropped back here because the session ended. */
  notice?: string | null;
  onAuthenticated: (user: PublicUser) => void;
}

type Tab = 'signin' | 'signup';

function FormError({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <div className="form-error" role="alert">
      <AlertIcon size={16} />
      <span>{error}</span>
    </div>
  );
}

function describe(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.problems.length) return err.problems.join(' · ');
    return err.hint && err.code === 'EMAIL_TAKEN' ? `${err.message} ${err.hint}` : err.message;
  }
  return errorMessage(err);
}

// ---------------------------------------------------------------------- demo
function DemoCard({ meta, onAuthenticated }: { meta: Meta | null; onAuthenticated: (user: PublicUser) => void }) {
  const cities = meta?.cities ?? [];
  const [diet, setDiet] = useState('veg');
  const [allergens, setAllergens] = useState<string[]>(['peanut']);
  const [city, setCity] = useState('');
  const [budget, setBudget] = useState('500');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const chosenCity = city || cities[0] || '';
  const budgetValue = parseBudget(budget);

  const start = async () => {
    if (busy) return;
    if (budgetValue === undefined) {
      setError('Enter the budget as a whole number of rupees, or leave it blank.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onAuthenticated(await api.demo({ diet, allergens, budget: budgetValue, ...(chosenCity ? { city: chosenCity } : {}) }));
    } catch (err) {
      setError(describe(err));
      setBusy(false);
    }
  };

  return (
    <section className="demo-card" aria-labelledby="demo-title">
      <div className="demo-head">
        <h2 id="demo-title">Try the demo</h2>
        <p>One click, no sign-up. You get a fresh account with this profile:</p>
      </div>
      <DietPicker diets={meta?.diets ?? DEFAULT_DIETS} value={diet} onChange={setDiet} disabled={busy} />
      <AllergenPicker allergens={meta?.allergens ?? []} value={allergens} onChange={setAllergens} disabled={busy} />
      <div className="field-grid">
        {cities.length ? <CitySelect cities={cities} value={chosenCity} onChange={setCity} disabled={busy} /> : null}
        <BudgetInput value={budget} onChange={setBudget} disabled={busy} hint="Blank means no budget." />
      </div>
      <FormError error={error} />
      <button type="button" className="button button-primary button-lg button-block" onClick={() => void start()} disabled={busy}>
        {busy ? <Spinner size={16} /> : null}
        <span>{busy ? 'Setting up your demo…' : 'Try the demo'}</span>
      </button>
    </section>
  );
}

// ------------------------------------------------------------------- sign in
function SignInForm({ onAuthenticated }: { onAuthenticated: (user: PublicUser) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      onAuthenticated(await api.login(email.trim(), password));
    } catch (err) {
      setError(describe(err));
      setBusy(false);
    }
  };

  return (
    <form className="form" onSubmit={(e) => void submit(e)}>
      <Field label="Email">
        {({ id }) => (
          <input id={id} className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" maxLength={254} required disabled={busy} />
        )}
      </Field>
      <Field label="Password">
        {({ id }) => (
          <input id={id} className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" maxLength={200} required disabled={busy} />
        )}
      </Field>
      <FormError error={error} />
      <button type="submit" className="button button-secondary button-block" disabled={busy}>
        {busy ? <Spinner size={16} /> : null}
        <span>{busy ? 'Signing in…' : 'Sign in'}</span>
      </button>
    </form>
  );
}

// ------------------------------------------------------------ create account
function SignUpForm({ meta, onAuthenticated }: { meta: Meta | null; onAuthenticated: (user: PublicUser) => void }) {
  const cities = meta?.cities ?? [];
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [city, setCity] = useState('');
  const [address, setAddress] = useState('');
  const [diet, setDiet] = useState('nonveg');
  const [allergens, setAllergens] = useState<string[]>([]);
  const [budget, setBudget] = useState('500');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);

  const chosenCity = city || cities[0] || '';
  const budgetValue = parseBudget(budget);
  const passwordError = touched && password.length < 8 ? 'Use at least 8 characters.' : null;
  const addressError = touched && address.trim().length < 3 ? 'Enter the address we should deliver to.' : null;
  const budgetError = budgetValue === undefined ? 'Enter a whole number of rupees, or leave it blank.' : null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (busy || password.length < 8 || address.trim().length < 3 || budgetValue === undefined || !chosenCity) return;
    setBusy(true);
    setError(null);
    try {
      onAuthenticated(
        await api.signup({ name: name.trim(), email: email.trim(), password, city: chosenCity, address: address.trim(), diet, allergens, budget: budgetValue }),
      );
    } catch (err) {
      setError(describe(err));
      setBusy(false);
    }
  };

  const threshold = meta?.rules.second_confirmation_above;

  return (
    <form className="form" onSubmit={(e) => void submit(e)}>
      <div className="field-grid">
        <Field label="Name">
          {({ id }) => <input id={id} className="input" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" maxLength={80} required disabled={busy} />}
        </Field>
        <Field label="Email">
          {({ id }) => (
            <input id={id} className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" maxLength={254} required disabled={busy} />
          )}
        </Field>
      </div>
      <Field label="Password" hint="At least 8 characters." error={passwordError}>
        {({ id, describedBy }) => (
          <input
            id={id}
            className="input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
            minLength={8}
            maxLength={200}
            required
            aria-describedby={describedBy}
            aria-invalid={passwordError ? true : undefined}
            disabled={busy}
          />
        )}
      </Field>
      <div className="field-grid field-grid-city">
        {cities.length ? (
          <CitySelect cities={cities} value={chosenCity} onChange={setCity} disabled={busy} />
        ) : (
          <Field label="City">
            {({ id }) => <input id={id} className="input" value={city} onChange={(e) => setCity(e.target.value)} maxLength={60} required disabled={busy} />}
          </Field>
        )}
        <Field label="Delivery address" error={addressError}>
          {({ id, describedBy }) => (
            <input
              id={id}
              className="input"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              autoComplete="street-address"
              maxLength={240}
              required
              aria-describedby={describedBy}
              aria-invalid={addressError ? true : undefined}
              disabled={busy}
            />
          )}
        </Field>
      </div>
      <DietPicker diets={meta?.diets ?? DEFAULT_DIETS} value={diet} onChange={setDiet} disabled={busy} />
      <AllergenPicker allergens={meta?.allergens ?? []} value={allergens} onChange={setAllergens} disabled={busy} />
      <BudgetInput
        value={budget}
        onChange={setBudget}
        error={budgetError}
        disabled={busy}
        hint={
          threshold !== undefined
            ? `Blank means no budget. Going over it, or above ${inr(threshold)}, needs a second confirmation.`
            : undefined
        }
      />
      <FormError error={error} />
      <button type="submit" className="button button-secondary button-block" disabled={busy}>
        {busy ? <Spinner size={16} /> : null}
        <span>{busy ? 'Creating your account…' : 'Create account'}</span>
      </button>
    </form>
  );
}

// -------------------------------------------------------------------- screen
export function AuthScreen({ meta, notice, onAuthenticated }: Props) {
  const [tab, setTab] = useState<Tab>('signin');
  const tabsId = useId();
  const tabRefs = useRef<Record<Tab, HTMLButtonElement | null>>({ signin: null, signup: null });

  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next: Tab = tab === 'signin' ? 'signup' : 'signin';
    setTab(next);
    tabRefs.current[next]?.focus();
  };

  const tabButton = (id: Tab, label: string) => (
    <button
      type="button"
      role="tab"
      id={`${tabsId}-${id}-tab`}
      aria-selected={tab === id}
      aria-controls={`${tabsId}-${id}-panel`}
      tabIndex={tab === id ? 0 : -1}
      className={`tab${tab === id ? ' tab-on' : ''}`}
      onClick={() => setTab(id)}
      ref={(node) => {
        tabRefs.current[id] = node;
      }}
    >
      {label}
    </button>
  );

  return (
    <div className="auth">
      <div className="auth-inner">
        <section className="auth-intro">
          <div className="brand brand-lg">
            <GenieMark size={40} />
            <div className="brand-text">
              <span className="brand-name">Genie</span>
              <span className="brand-by">by {meta?.name ?? 'Twiggy'}</span>
            </div>
          </div>
          <h1 className="auth-title">Say what you feel like eating. Genie handles the rest.</h1>
          <p className="auth-lede">
            It finds the dish, builds your cart, shows you the bill and waits for your yes. Nothing is ordered until you confirm.
          </p>
          <ul className="auth-points">
            <li>
              <span className="auth-point-icon">
                <ShieldIcon size={18} />
              </span>
              <span>
                <strong>Your diet and allergens are hard rules.</strong> They are checked in code on every dish, not left to the assistant.
              </span>
            </li>
            <li>
              <span className="auth-point-icon">
                <ReceiptIcon size={18} />
              </span>
              <span>
                <strong>Preview, then confirm.</strong> You see the restaurant, items, total and arrival time before anything is placed
                {meta ? `; orders above ${inr(meta.rules.second_confirmation_above)} ask twice` : ''}.
              </span>
            </li>
            <li>
              <span className="auth-point-icon">
                <ScooterIcon size={18} />
              </span>
              <span>
                <strong>Live from kitchen to door.</strong> The cart and the order tracker update on their own as things change.
              </span>
            </li>
          </ul>
          {meta?.cities.length ? <p className="auth-cities">Delivering in {meta.cities.join(' · ')}</p> : null}
        </section>

        <div className="auth-card">
          {notice ? (
            <div className="notice notice-info" role="status">
              {notice}
            </div>
          ) : null}
          <DemoCard meta={meta} onAuthenticated={onAuthenticated} />

          <div className="auth-divider">
            <span>or use your own account</span>
          </div>

          <div className="tabs" role="tablist" aria-label="Account" onKeyDown={onTabKey}>
            {tabButton('signin', 'Sign in')}
            {tabButton('signup', 'Create account')}
          </div>
          <div role="tabpanel" id={`${tabsId}-${tab}-panel`} aria-labelledby={`${tabsId}-${tab}-tab`} className="tab-panel">
            {tab === 'signin' ? <SignInForm onAuthenticated={onAuthenticated} /> : <SignUpForm meta={meta} onAuthenticated={onAuthenticated} />}
          </div>
        </div>
      </div>
    </div>
  );
}

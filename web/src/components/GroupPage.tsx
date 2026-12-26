import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, errorMessage } from '../api';
import { inr, plural, timeOfDay, vegTypeLabel } from '../format';
import type { GroupMenuItem, GroupView } from '../types';
import { AlertIcon, BagIcon, FoodMark, GenieMark, MinusIcon, PlusIcon, ShieldIcon, Spinner, StoreIcon } from './Icons';
import { useToast } from './Toasts';

const NAME_KEY = 'genie.group.name';
const POLL_MS = 4000;

function storedName(): string {
  try {
    return window.localStorage.getItem(NAME_KEY) ?? '';
  } catch {
    return '';
  }
}

/** The server accepts letters, digits, spaces and . ' - only. Mirror that here so the field never holds something it will reject. */
const cleanName = (raw: string) => raw.replace(/[^\p{L}\p{M}\p{N} .'-]/gu, '').replace(/\s+/g, ' ').slice(0, 24);

type State =
  | { status: 'loading' }
  | { status: 'gone'; message: string }
  | { status: 'error'; message: string }
  | { status: 'ready'; view: GroupView };

interface RowProps {
  dish: GroupMenuItem;
  max: number;
  busy: boolean;
  onAdd: (dish: GroupMenuItem, quantity: number) => void;
}

function MenuRow({ dish, max, busy, onAdd }: RowProps) {
  const [quantity, setQuantity] = useState(1);
  const spice = dish.spice_level >= 4 ? 'Spicy' : dish.spice_level <= 1 ? 'Mild' : 'Medium';
  return (
    <li className={`group-dish${dish.available ? '' : ' group-dish-off'}`}>
      <FoodMark type={dish.veg_type} title={vegTypeLabel(dish.veg_type)} />
      <div className="group-dish-main">
        <span className="group-dish-name">{dish.name}</span>
        <span className="group-dish-meta">
          <span className="num">{inr(dish.price)}</span> · {spice} · <span className="num">{dish.rating.toFixed(1)}</span> rating
        </span>
        {dish.available ? null : <span className="group-dish-note">Not available for this order</span>}
      </div>
      {dish.available ? (
        <div className="group-dish-actions">
          <div className="stepper-input" role="group" aria-label={`How many ${dish.name}`}>
            <button type="button" className="stepper-btn" onClick={() => setQuantity((q) => Math.max(1, q - 1))} disabled={busy || quantity <= 1} aria-label="One less">
              <MinusIcon size={14} />
            </button>
            <span className="stepper-value num" aria-live="polite">
              {quantity}
            </span>
            <button type="button" className="stepper-btn" onClick={() => setQuantity((q) => Math.min(max, q + 1))} disabled={busy || quantity >= max} aria-label="One more">
              <PlusIcon size={14} />
            </button>
          </div>
          <button
            type="button"
            className="button button-primary button-sm"
            disabled={busy}
            onClick={() => {
              onAdd(dish, quantity);
              setQuantity(1);
            }}
            aria-label={`Add ${quantity} ${dish.name}`}
          >
            Add
          </button>
        </div>
      ) : null}
    </li>
  );
}

/**
 * The page a friend opens from a group-order link. Public: there is no sign-in,
 * the code in the address is what lets them look at the cart and add to it.
 * They cannot remove, preview or place anything; that stays with the host.
 */
export function GroupPage({ code }: { code: string }) {
  const toast = useToast();
  const [state, setState] = useState<State>({ status: 'loading' });
  const [name, setName] = useState(() => cleanName(storedName()));
  const [nameError, setNameError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const stopped = useRef(false);

  const apply = useCallback((view: GroupView) => setState({ status: 'ready', view }), []);

  const fail = useCallback((err: unknown, quiet: boolean) => {
    if (err instanceof ApiError && err.code === 'GROUP_ORDER_NOT_FOUND') {
      stopped.current = true;
      setState({ status: 'gone', message: err.message });
      return;
    }
    // A failed background refresh keeps what is on screen; only the first load shows an error page.
    if (!quiet) setState((current) => (current.status === 'ready' ? current : { status: 'error', message: errorMessage(err) }));
  }, []);

  const load = useCallback(
    (quiet: boolean, signal?: AbortSignal) =>
      api.group(code, signal).then(apply, (err: unknown) => {
        if (!signal?.aborted) fail(err, quiet);
      }),
    [apply, code, fail],
  );

  useEffect(() => {
    const controller = new AbortController();
    stopped.current = false;
    void load(false, controller.signal);
    const timer = window.setInterval(() => {
      if (!stopped.current && document.visibilityState === 'visible') void load(true, controller.signal);
    }, POLL_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [load]);

  useEffect(() => {
    document.title = state.status === 'ready' ? `${state.view.host}'s group order · Twiggy` : 'Group order · Twiggy';
  }, [state]);

  const onName = (raw: string) => {
    const next = cleanName(raw);
    setName(next);
    if (next.trim()) setNameError(null);
    try {
      window.localStorage.setItem(NAME_KEY, next.trim());
    } catch {
      /* private mode: the name just is not remembered */
    }
  };

  const add = async (dish: GroupMenuItem, quantity: number) => {
    const guest = name.trim();
    if (!/\p{L}/u.test(guest)) {
      setNameError('Add your name first, so the host knows who ordered what.');
      nameInput.current?.focus();
      return;
    }
    setAdding(true);
    try {
      apply(await api.groupAdd(code, { name: guest, dish_id: dish.dish_id, quantity }));
      toast.success(`Added ${quantity} × ${dish.name}`);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'GROUP_ORDER_NOT_FOUND') fail(err, false);
      else {
        toast.error(errorMessage(err));
        void load(true); // the menu or cart may have changed under us
      }
    } finally {
      setAdding(false);
    }
  };

  const menu = useMemo(() => {
    if (state.status !== 'ready') return [];
    return [...state.view.menu].sort((a, b) => Number(b.available) - Number(a.available) || a.name.localeCompare(b.name));
  }, [state]);

  if (state.status === 'loading') {
    return (
      <div className="splash" role="status">
        <GenieMark size={44} />
        <Spinner size={18} />
        <span className="visually-hidden">Loading the group order</span>
      </div>
    );
  }

  if (state.status === 'gone' || state.status === 'error') {
    return (
      <div className="splash" role="alert">
        <GenieMark size={44} />
        <h1 className="group-gone-title">{state.status === 'gone' ? 'This group order link is no longer active' : 'Could not open this group order'}</h1>
        <p className="splash-text">
          {state.status === 'gone' ? 'The order may already have been placed, or the host stopped sharing. Ask them for a new link.' : state.message}
        </p>
        {state.status === 'error' ? (
          <button type="button" className="button button-primary" onClick={() => void load(false)}>
            Try again
          </button>
        ) : null}
      </div>
    );
  }

  const { view } = state;
  return (
    <div className="group-page">
      <header className="group-head">
        <GenieMark size={34} />
        <div>
          <h1 className="group-title">{view.host}'s group order</h1>
          <p className="group-sub">
            {view.restaurant ? (
              <>
                <StoreIcon size={14} /> {view.restaurant.name} · {view.restaurant.cuisine} · {view.city}
              </>
            ) : (
              view.city
            )}
          </p>
        </div>
      </header>

      <p className="notice notice-info group-note">
        <ShieldIcon size={15} />
        <span>
          {view.note} Open until <span className="num">{timeOfDay(view.expires_at)}</span>.
        </span>
      </p>

      <div className="group-grid">
        <main className="group-main">
          <form className="panel" onSubmit={(e: FormEvent) => e.preventDefault()}>
            <label className={`field${nameError ? ' field-invalid' : ''}`}>
              <span className="field-label">Your name</span>
              <input
                ref={nameInput}
                className="input"
                value={name}
                onChange={(e) => onName(e.target.value)}
                placeholder="So the host knows who added what"
                autoComplete="given-name"
                maxLength={24}
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? 'group-name-error' : undefined}
              />
              {nameError ? (
                <span id="group-name-error" className="field-error" role="alert">
                  {nameError}
                </span>
              ) : null}
            </label>
          </form>

          {view.restaurant ? (
            <section className="panel" aria-labelledby="group-menu-title">
              <header className="panel-head">
                <h2 id="group-menu-title" className="panel-title">
                  <StoreIcon size={17} />
                  <span>Menu</span>
                </h2>
                {view.restaurant.is_open ? null : <span className="badge badge-warn">Closed now</span>}
              </header>
              <ul className="group-menu">
                {menu.map((dish) => (
                  <MenuRow key={dish.dish_id} dish={dish} max={view.max_quantity_per_add} busy={adding} onAdd={(d, q) => void add(d, q)} />
                ))}
              </ul>
            </section>
          ) : (
            <section className="panel group-waiting">
              <AlertIcon size={18} />
              <p>{view.note}</p>
            </section>
          )}
        </main>

        <aside className="group-side" aria-label="The order so far">
          <section className="panel">
            <header className="panel-head">
              <h2 className="panel-title">
                <BagIcon size={17} />
                <span>The order so far</span>
              </h2>
              {view.item_count > 0 ? <span className="badge badge-accent num">{plural(view.item_count, 'item')}</span> : null}
            </header>
            {view.items.length === 0 ? (
              <p className="panel-empty">Nothing in the cart yet.</p>
            ) : (
              <>
                <ul className="group-items">
                  {view.items.map((item) => (
                    <li key={item.dish_id}>
                      <FoodMark type={item.veg_type} title={vegTypeLabel(item.veg_type)} />
                      <span className="group-item-name">
                        <span className="num">{item.quantity}</span> × {item.name}
                      </span>
                      <span className="num">{inr(item.line_total)}</span>
                    </li>
                  ))}
                </ul>
                <div className="group-total">
                  <span>Total</span>
                  <span className="num">{inr(view.total)}</span>
                </div>
              </>
            )}
            <p className="cart-note">Only {view.host} can review and place the order.</p>
          </section>

          {view.activity.length > 0 ? (
            <section className="panel">
              <h2 className="panel-title">Added by friends</h2>
              <ul className="group-activity">
                {view.activity.slice(0, 12).map((a) => (
                  <li key={`${a.at}|${a.guest}|${a.dish_id}`}>
                    <strong>{a.guest}</strong> added <span className="num">{a.quantity}</span> × {a.dish}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </aside>
      </div>
    </div>
  );
}

import { memo, useState } from 'react';
import { api, errorMessage } from '../api';
import { allergenLabel, inr, plural, secondPerson, vegTypeLabel } from '../format';
import type { CartItemView, CartView, GroupActivity } from '../types';
import { GroupShare } from './GroupShare';
import { AlertIcon, BagIcon, BowlIcon, ClockIcon, FoodMark, MinusIcon, PlusIcon, TrashIcon } from './Icons';
import { useToast } from './Toasts';

const MAX_QUANTITY = 50;

interface RowProps {
  item: CartItemView;
  pending: boolean;
  onQuantity: (item: CartItemView, quantity: number) => void;
  onRemove: (item: CartItemView) => void;
}

function CartRow({ item, pending, onQuantity, onRemove }: RowProps) {
  return (
    <li className={`cart-item${pending ? ' cart-item-pending' : ''}${item.issues?.length ? ' cart-item-issue' : ''}`}>
      <FoodMark type={item.veg_type} title={vegTypeLabel(item.veg_type)} />
      <div className="cart-item-main">
        <span className="cart-item-name">{item.name}</span>
        <span className="cart-item-meta">
          <span className="num">{inr(item.unit_price)}</span> each
          {item.allergens.length ? <> · contains {item.allergens.map(allergenLabel).join(', ').toLowerCase()}</> : null}
        </span>
        {item.issues?.map((issue) => (
          <span key={issue} className="cart-item-problem">
            <AlertIcon size={13} />
            {secondPerson(issue)}
          </span>
        ))}
        <div className="cart-item-controls">
          <div className="stepper-input" role="group" aria-label={`Quantity of ${item.name}`}>
            <button
              type="button"
              className="stepper-btn"
              onClick={() => onQuantity(item, item.quantity - 1)}
              disabled={pending}
              aria-label={item.quantity <= 1 ? `Remove ${item.name}` : `One less ${item.name}`}
            >
              <MinusIcon size={14} />
            </button>
            <span className="stepper-value num" aria-live="polite">
              {item.quantity}
            </span>
            <button
              type="button"
              className="stepper-btn"
              onClick={() => onQuantity(item, item.quantity + 1)}
              disabled={pending || item.quantity >= MAX_QUANTITY}
              aria-label={`One more ${item.name}`}
            >
              <PlusIcon size={14} />
            </button>
          </div>
          <button type="button" className="icon-button icon-button-sm cart-item-remove" onClick={() => onRemove(item)} disabled={pending} aria-label={`Remove ${item.name} from the cart`}>
            <TrashIcon size={15} />
          </button>
        </div>
      </div>
      <span className="cart-item-total num">{inr(item.line_total)}</span>
    </li>
  );
}

function BudgetLine({ cart }: { cart: CartView }) {
  const { budget, total } = cart;
  if (budget.limit === null) return <p className="budget budget-none">No default budget set. Add one in your profile to get a warning before overspending.</p>;
  const ratio = budget.limit > 0 ? Math.min(1, total / budget.limit) : 1;
  const label = budget.source === 'request' ? 'Limit for this order' : 'Your budget';
  return (
    <div className={`budget${budget.within_budget ? '' : ' budget-over'}`}>
      <div className="budget-row">
        <span>
          {label} <span className="num">{inr(budget.limit)}</span>
        </span>
        <span className="budget-state num">{budget.within_budget ? `${inr(Math.max(0, budget.limit - total))} left` : `${inr(budget.exceeded_by)} over`}</span>
      </div>
      <div
        className="budget-bar"
        role="progressbar"
        aria-label={`${label} used`}
        aria-valuemin={0}
        aria-valuemax={budget.limit}
        aria-valuenow={Math.min(total, budget.limit)}
        aria-valuetext={budget.within_budget ? `${inr(total)} of ${inr(budget.limit)}` : `${inr(budget.exceeded_by)} over ${inr(budget.limit)}`}
      >
        <span style={{ width: `${Math.round(ratio * 100)}%` }} />
      </div>
    </div>
  );
}

interface Props {
  /** null until the first cart has arrived. */
  cart: CartView | null;
  /** A chat turn is streaming, so "Checkout" (a chat message) has to wait. */
  chatBusy: boolean;
  onCartChange: (cart: CartView) => void;
  /** Sends the chat message that starts checkout. */
  onCheckout: () => void;
  /** The newest dish a friend added through the share link, pushed by the server. */
  groupAdd: GroupActivity | null;
}

/**
 * The live cart. Genie fills it through the chat; the +/- and remove controls
 * here call the cart API directly. "Checkout" does not place anything: it asks
 * Genie for an order preview, which still needs an explicit yes.
 */
export const CartPanel = memo(function CartPanel({ cart, chatBusy, onCartChange, onCheckout, groupAdd }: Props) {
  const toast = useToast();
  const [pending, setPending] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);

  const run = async (key: string, action: () => Promise<CartView>) => {
    if (pending || clearing) return;
    setPending(key);
    try {
      onCartChange(await action());
    } catch (err) {
      toast.error(errorMessage(err));
      // The cart on screen may be stale (e.g. Genie changed it meanwhile): show what the server has.
      api.cart().then(onCartChange, () => undefined);
    } finally {
      setPending(null);
    }
  };

  const setQuantity = (item: CartItemView, quantity: number) => void run(item.dish_id, () => api.setCartQuantity(item.dish_id, Math.max(0, Math.min(MAX_QUANTITY, quantity))));
  const remove = (item: CartItemView) => void run(item.dish_id, () => api.removeCartItem(item.dish_id));

  const clear = async () => {
    if (pending || clearing) return;
    setClearing(true);
    try {
      onCartChange(await api.clearCart());
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setClearing(false);
    }
  };

  const empty = !cart || cart.items.length === 0;
  const blocked = Boolean(cart && (cart.items.some((i) => i.issues?.length) || cart.restaurant?.is_open === false));

  return (
    <section className="panel cart" aria-labelledby="cart-title">
      <header className="panel-head">
        <h2 id="cart-title" className="panel-title">
          <BagIcon size={17} />
          <span>Your cart</span>
        </h2>
        {cart && cart.item_count > 0 ? <span className="badge badge-accent num">{plural(cart.item_count, 'item')}</span> : null}
      </header>

      {!cart ? (
        <div className="skeleton-block" role="status" aria-label="Loading your cart" />
      ) : empty ? (
        <div className="cart-empty">
          <BowlIcon size={30} />
          <p className="cart-empty-title">Your cart is empty</p>
          <p className="cart-empty-text">Ask Genie for something to eat and it will appear here as it is added.</p>
          <BudgetLine cart={cart} />
        </div>
      ) : (
        <>
          {cart.restaurant ? (
            <div className="cart-restaurant">
              <div>
                <p className="cart-restaurant-name">{cart.restaurant.name}</p>
                <p className="cart-restaurant-meta">
                  {cart.restaurant.cuisine} · {cart.restaurant.city}
                </p>
              </div>
              {cart.restaurant.is_open ? null : <span className="badge badge-warn">Closed now</span>}
            </div>
          ) : null}

          <ul className="cart-items">
            {cart.items.map((item) => (
              <CartRow key={item.dish_id} item={item} pending={pending === item.dish_id || clearing} onQuantity={setQuantity} onRemove={remove} />
            ))}
          </ul>

          <dl className="totals">
            <div className="totals-row">
              <dt>Subtotal</dt>
              <dd className="num">{inr(cart.subtotal)}</dd>
            </div>
            <div className="totals-row">
              <dt>Delivery</dt>
              <dd className="num">{cart.delivery_fee > 0 ? inr(cart.delivery_fee) : 'Free'}</dd>
            </div>
            <div className="totals-row totals-grand">
              <dt>Total</dt>
              <dd className="num">{inr(cart.total)}</dd>
            </div>
          </dl>

          {cart.eta_minutes !== null ? (
            <p className="cart-eta">
              <ClockIcon size={15} />
              <span>
                Arrives in about <strong className="num">{cart.eta_minutes} min</strong>
              </span>
            </p>
          ) : null}

          <BudgetLine cart={cart} />

          {cart.warnings.length > 0 ? (
            <ul className="cart-warnings" aria-label="Cart warnings">
              {cart.warnings.map((warning) => (
                <li key={warning}>
                  <AlertIcon size={14} />
                  <span>{secondPerson(warning)}</span>
                </li>
              ))}
            </ul>
          ) : null}

          <div className="cart-actions">
            <button type="button" className="button button-primary button-block" onClick={onCheckout} disabled={chatBusy || clearing || pending !== null}>
              Checkout · <span className="num">{inr(cart.total)}</span>
            </button>
            <button type="button" className="button button-ghost button-block" onClick={() => void clear()} disabled={clearing || pending !== null}>
              {clearing ? 'Clearing…' : 'Clear cart'}
            </button>
          </div>
          <p className="cart-note">
            {blocked
              ? 'Genie will tell you what has to change before this can be ordered.'
              : cart.requires_second_confirmation
                ? 'Checkout shows a preview first. This order will ask you to confirm twice.'
                : 'Checkout shows a preview first. Nothing is ordered until you say yes.'}
          </p>
          {cart.restaurant ? <GroupShare restaurantName={cart.restaurant.name} lastAdd={groupAdd} /> : null}
        </>
      )}
    </section>
  );
});

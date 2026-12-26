import { inr, plural } from '../format';
import type { OrderView } from '../types';
import { CheckIcon } from './Icons';
import { OrderStepper } from './OrderStepper';
import { OrderHeadline } from './OrderTracker';

interface Props {
  /** The order as it is right now (kept live by the push stream), not as it was when the message was written. */
  order: OrderView;
  /** Opens the cart and tracker sheet; only offered on narrow screens, where the rail is hidden. */
  onOpenTracker?: () => void;
}

/** The receipt that appears in the conversation when Genie places an order, with its live status. */
export function OrderCard({ order, onOpenTracker }: Props) {
  const count = order.items.reduce((n, i) => n + i.quantity, 0);
  return (
    <section className="card order-card" aria-label={`Order ${order.order_id}`}>
      <header className="card-head">
        <div>
          <p className="eyebrow eyebrow-ok">
            <CheckIcon size={13} /> Order placed
          </p>
          <h3 className="card-title">{order.restaurant.name}</h3>
          <p className="card-sub">
            <span className="mono">{order.order_id}</span> · {plural(count, 'item')} · <span className="num">{inr(order.total)}</span>
          </p>
        </div>
      </header>
      <OrderHeadline order={order} />
      <OrderStepper order={order} />
      {onOpenTracker ? (
        <footer className="card-actions rail-hidden-only">
          <button type="button" className="button button-ghost button-sm" onClick={onOpenTracker}>
            Open order tracker
          </button>
        </footer>
      ) : null}
    </section>
  );
}

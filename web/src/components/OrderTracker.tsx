import { memo, useState } from 'react';
import { api, errorMessage } from '../api';
import { dateTime, inr, isActiveOrder, minutesRemaining, plural, statusLabel, timeOfDay } from '../format';
import type { StreamStatus } from '../hooks/useEventStream';
import { useNow } from '../hooks/useNow';
import type { CancelResult, OrderStatus, OrderView } from '../types';
import { PinIcon, ScooterIcon } from './Icons';
import { ConfirmDialog } from './Modal';
import { OrderStepper } from './OrderStepper';
import { useToast } from './Toasts';

const PILL: Record<OrderStatus, string> = {
  PLACED: 'badge-info',
  ACCEPTED: 'badge-info',
  PREPARING: 'badge-info',
  OUT_FOR_DELIVERY: 'badge-accent',
  DELIVERED: 'badge-ok',
  CANCELLED: 'badge-muted',
};

export function StatusPill({ status }: { status: OrderStatus }) {
  return <span className={`badge ${PILL[status] ?? ''}`}>{statusLabel(status)}</span>;
}

/** "Arriving in about 12 min", kept ticking between server pushes. */
export function OrderHeadline({ order }: { order: OrderView }) {
  const active = isActiveOrder(order);
  const now = useNow(2000, active);
  if (order.status === 'CANCELLED') {
    return <p className="order-headline">Cancelled{order.cancelled_at ? ` at ${timeOfDay(order.cancelled_at)}` : ''} · refund of {inr(order.total)} initiated</p>;
  }
  if (order.status === 'DELIVERED') {
    const delivered = order.timeline.find((t) => t.status === 'DELIVERED');
    return <p className="order-headline">Delivered{delivered ? ` at ${timeOfDay(delivered.at)}` : ''}</p>;
  }
  const minutes = minutesRemaining(order, now);
  return (
    <p className="order-headline" aria-live="off">
      <strong>{statusLabel(order.status)}</strong>
      <span className="order-headline-eta">
        {minutes > 0 ? (
          <>
            {' '}
            · arriving in about <span className="num">{minutes} min</span>
          </>
        ) : (
          ' · arriving any moment'
        )}
      </span>
    </p>
  );
}

function TrackerCard({ order, onCancelRequest }: { order: OrderView; onCancelRequest: (order: OrderView) => void }) {
  const realSecondsPerMinute = order.simulation_speed > 0 ? Math.round(60 / order.simulation_speed) : 60;
  return (
    <article className="card tracker" aria-label={`Order ${order.order_id} from ${order.restaurant.name}`}>
      <header className="card-head">
        <div>
          <h3 className="card-title">{order.restaurant.name}</h3>
          <p className="card-sub">
            <span className="mono">{order.order_id}</span> · <span className="num">{inr(order.total)}</span>
          </p>
        </div>
        <StatusPill status={order.status} />
      </header>
      <OrderHeadline order={order} />
      <OrderStepper order={order} />
      <ul className="tracker-items">
        {order.items.map((item) => (
          <li key={item.dish_id}>
            <span className="num">{item.quantity} ×</span> {item.name}
          </li>
        ))}
      </ul>
      <p className="tracker-address">
        <PinIcon size={14} />
        <span>
          {order.delivery_address.address}, {order.delivery_address.city}
        </span>
      </p>
      <footer className="tracker-foot">
        {order.can_cancel && order.status !== 'CANCELLED' ? (
          <button type="button" className="button button-ghost button-sm button-danger-text" onClick={() => onCancelRequest(order)}>
            Cancel order
          </button>
        ) : (
          <span className="tracker-note">
            {order.status === 'OUT_FOR_DELIVERY' ? 'The rider has picked it up, so it can no longer be cancelled.' : ''}
          </span>
        )}
        {order.simulation_speed !== 1 && isActiveOrder(order) ? (
          <span className="tracker-note" title="Delivery is simulated so you can watch a whole order in a few minutes.">
            Simulated: 1 min = {realSecondsPerMinute} s
          </span>
        ) : null}
      </footer>
    </article>
  );
}

interface Props {
  /** Orders shown with the full stepper: active ones, plus any that finished while this page was open. */
  tracked: OrderView[];
  /** Other recent orders, shown compactly. */
  recent: OrderView[];
  loading: boolean;
  stream: StreamStatus;
  onCancelled: (result: CancelResult) => void;
}

export const OrderTracker = memo(function OrderTracker({ tracked, recent, loading, stream, onCancelled }: Props) {
  const toast = useToast();
  const [confirming, setConfirming] = useState<OrderView | null>(null);
  const [cancelling, setCancelling] = useState(false);

  const cancel = async () => {
    if (!confirming || cancelling) return;
    setCancelling(true);
    try {
      const result = await api.cancelOrder(confirming.order_id, 'Cancelled by the customer in the app');
      onCancelled(result);
      toast.success(`Order ${result.order.order_id} cancelled. Refund of ${inr(result.refund.amount)} initiated.`);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setCancelling(false);
      setConfirming(null);
    }
  };

  const empty = tracked.length === 0 && recent.length === 0;

  return (
    <section className="panel" aria-labelledby="orders-title">
      <header className="panel-head">
        <h2 id="orders-title" className="panel-title">
          <ScooterIcon size={17} />
          <span>Orders</span>
        </h2>
        <span className={`live live-${stream}`} role="status">
          <span className="live-dot" aria-hidden="true" />
          {stream === 'live' ? 'Live' : stream === 'connecting' ? 'Connecting…' : 'Reconnecting…'}
        </span>
      </header>

      {loading && empty ? (
        <div className="skeleton-block" aria-hidden="true" />
      ) : empty ? (
        <p className="panel-empty">No orders yet. Once you place one, you can follow it here as it moves from the kitchen to your door.</p>
      ) : null}

      {tracked.map((order) => (
        <TrackerCard key={order.order_id} order={order} onCancelRequest={setConfirming} />
      ))}

      {recent.length > 0 ? (
        <div className="recent">
          <h3 className="recent-title">Recent orders</h3>
          <ul className="recent-list">
            {recent.map((order) => (
              <li key={order.order_id} className="recent-row">
                <div className="recent-main">
                  <span className="recent-name">{order.restaurant.name}</span>
                  <span className="recent-meta">
                    <span className="mono">{order.order_id}</span> · {dateTime(order.placed_at)} · {plural(order.items.reduce((n, i) => n + i.quantity, 0), 'item')}
                  </span>
                </div>
                <div className="recent-side">
                  <span className="num recent-total">{inr(order.total)}</span>
                  <StatusPill status={order.status} />
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <ConfirmDialog
        open={confirming !== null}
        title="Cancel this order?"
        message={
          confirming ? (
            <>
              <p>
                Order <span className="mono">{confirming.order_id}</span> from <strong>{confirming.restaurant.name}</strong> will be cancelled and{' '}
                <span className="num">{inr(confirming.total)}</span> refunded.
              </p>
              <p>This cannot be undone.</p>
            </>
          ) : null
        }
        confirmLabel="Cancel order"
        cancelLabel="Keep order"
        danger
        busy={cancelling}
        onConfirm={() => void cancel()}
        onCancel={() => (cancelling ? undefined : setConfirming(null))}
      />
    </section>
  );
});

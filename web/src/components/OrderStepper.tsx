import { ORDER_STEPS, statusLabel, statusShort, timeOfDay } from '../format';
import type { OrderStatus, OrderView } from '../types';
import { BagIcon, CheckIcon, CloseIcon, ReceiptIcon, ScooterIcon, StoreIcon } from './Icons';

function StepGlyph({ status }: { status: OrderStatus }) {
  switch (status) {
    case 'PLACED':
      return <ReceiptIcon size={13} />;
    case 'ACCEPTED':
      return <StoreIcon size={13} />;
    case 'PREPARING':
      return <BagIcon size={13} />;
    case 'OUT_FOR_DELIVERY':
      return <ScooterIcon size={13} />;
    case 'DELIVERED':
      return <CheckIcon size={13} />;
    default:
      return <CloseIcon size={13} />;
  }
}

/**
 * PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED, driven by
 * the order's `timeline`. A cancelled order keeps the steps it reached and
 * ends in a "Cancelled" marker.
 */
export function OrderStepper({ order }: { order: OrderView }) {
  const reachedAt = new Map(order.timeline.filter((t) => t.reached).map((t) => [t.status, t.at]));
  const cancelled = order.status === 'CANCELLED';
  const steps: OrderStatus[] = cancelled ? [...ORDER_STEPS.filter((s) => reachedAt.has(s)), 'CANCELLED'] : ORDER_STEPS;
  const currentIndex = steps.reduce((last, status, index) => (reachedAt.has(status) ? index : last), 0);

  return (
    <ol className={`stepper${cancelled ? ' stepper-cancelled' : ''}`} aria-label={`Order progress: ${statusLabel(order.status)}`}>
      {steps.map((status, index) => {
        const at = reachedAt.get(status);
        const done = at !== undefined;
        const current = index === currentIndex;
        const state = status === 'CANCELLED' ? 'cancelled' : done ? (current && status !== 'DELIVERED' ? 'current' : 'done') : 'todo';
        return (
          <li key={status} className={`stepper-step is-${state}`} aria-current={current ? 'step' : undefined}>
            <span className="stepper-node">
              <StepGlyph status={status} />
            </span>
            <span className="stepper-label">{statusShort(status)}</span>
            <span className="stepper-time num">{at ? timeOfDay(at) : '\u00a0'}</span>
          </li>
        );
      })}
    </ol>
  );
}

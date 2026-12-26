import { useEffect, useState } from 'react';
import { api, errorMessage } from '../api';
import { timeOfDay } from '../format';
import type { GroupActivity, ShareLink } from '../types';
import { CopyButton } from './CopyButton';
import { UserIcon } from './Icons';
import { useToast } from './Toasts';

interface Props {
  /** The restaurant the cart is built from: friends can only add from its menu. */
  restaurantName: string;
  /** The newest dish a friend added, pushed by the server; null until one arrives. */
  lastAdd: GroupActivity | null;
}

const activityKey = (a: GroupActivity) => `${a.at}|${a.guest}|${a.dish_id}|${a.quantity}`;

/**
 * "Order with friends": the host shares a link, friends add dishes to this cart.
 * The link only lets people add. Previewing and placing stay with the host, in the chat.
 */
export function GroupShare({ restaurantName, lastAdd }: Props) {
  const toast = useToast();
  const [share, setShare] = useState<ShareLink | null>(null);
  const [activity, setActivity] = useState<GroupActivity[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [working, setWorking] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    api
      .share(controller.signal)
      .then((state) => {
        setShare(state.share);
        setActivity(state.activity);
        setLoaded(true);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoaded(true); // sharing is optional: the cart still works without it
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!lastAdd) return;
    setActivity((list) => (list.some((a) => activityKey(a) === activityKey(lastAdd)) ? list : [lastAdd, ...list].slice(0, 30)));
  }, [lastAdd]);

  const start = async () => {
    setWorking(true);
    try {
      setShare(await api.startShare());
      setActivity([]);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setWorking(false);
    }
  };

  const stop = async () => {
    setWorking(true);
    try {
      await api.stopShare();
      setShare(null);
      setActivity([]);
      toast.info('The link no longer works. Your cart is unchanged.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setWorking(false);
    }
  };

  if (!loaded) return null;

  if (!share) {
    return (
      <div className="group-share">
        <button type="button" className="button button-secondary button-block" onClick={() => void start()} disabled={working}>
          <UserIcon size={15} />
          <span>{working ? 'Creating a link…' : 'Order with friends'}</span>
        </button>
        <p className="group-share-hint">Get a link friends can use to add their own dishes to this cart.</p>
      </div>
    );
  }

  return (
    <div className="group-share group-share-on" aria-label="Group order">
      <p className="group-share-title">
        <UserIcon size={15} />
        <span>Ordering with friends</span>
      </p>
      <div className="group-link">
        <input className="input group-link-input" readOnly value={share.url} aria-label="Group order link" onFocus={(e) => e.currentTarget.select()} />
        <CopyButton text={share.url} label="Copy the group order link" />
      </div>
      <p className="group-share-hint">
        Friends can add dishes from {restaurantName} until <span className="num">{timeOfDay(share.expires_at)}</span>. Only you can place the order.
      </p>
      {activity.length > 0 ? (
        <ul className="group-activity" aria-label="Added by friends">
          {activity.slice(0, 6).map((a) => (
            <li key={activityKey(a)}>
              <strong>{a.guest}</strong> added <span className="num">{a.quantity}</span> × {a.dish}
            </li>
          ))}
        </ul>
      ) : (
        <p className="group-share-hint">Nobody has added anything yet.</p>
      )}
      <button type="button" className="button button-ghost button-sm" onClick={() => void stop()} disabled={working}>
        Stop sharing
      </button>
    </div>
  );
}

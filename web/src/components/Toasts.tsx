import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertIcon, CheckIcon, CloseIcon, InfoIcon } from './Icons';

type Tone = 'info' | 'success' | 'error';

interface Toast {
  id: number;
  tone: Tone;
  message: string;
}

interface ToastApi {
  info: (message: string) => void;
  success: (message: string) => void;
  error: (message: string) => void;
}

const noop = () => undefined;
const ToastContext = createContext<ToastApi>({ info: noop, success: noop, error: noop });

/** Short, non-blocking messages: "Profile saved", "Could not update the cart". */
export function useToast(): ToastApi {
  return useContext(ToastContext);
}

const LIFETIME: Record<Tone, number> = { info: 4500, success: 4000, error: 7000 };

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const counter = useRef(0);
  const timers = useRef(new Map<number, number>());

  const dismiss = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) window.clearTimeout(timer);
    timers.current.delete(id);
    setToasts((list) => list.filter((t) => t.id !== id));
  }, []);

  const push = useCallback(
    (tone: Tone, message: string) => {
      counter.current += 1;
      const id = counter.current;
      // Repeating the same message (e.g. several failed clicks) replaces the old toast instead of stacking.
      setToasts((list) => [...list.filter((t) => t.message !== message).slice(-2), { id, tone, message }]);
      timers.current.set(id, window.setTimeout(() => dismiss(id), LIFETIME[tone]));
    },
    [dismiss],
  );

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) window.clearTimeout(timer);
      pending.clear();
    };
  }, []);

  const value = useMemo<ToastApi>(
    () => ({
      info: (m) => push('info', m),
      success: (m) => push('success', m),
      error: (m) => push('error', m),
    }),
    [push],
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toasts" role="region" aria-label="Notifications">
        {toasts.map((toast) => (
          <div key={toast.id} className={`toast toast-${toast.tone}`} role={toast.tone === 'error' ? 'alert' : 'status'}>
            <span className="toast-icon">
              {toast.tone === 'error' ? <AlertIcon size={16} /> : toast.tone === 'success' ? <CheckIcon size={16} /> : <InfoIcon size={16} />}
            </span>
            <span className="toast-text">{toast.message}</span>
            <button type="button" className="icon-button icon-button-sm" onClick={() => dismiss(toast.id)} aria-label="Dismiss notification">
              <CloseIcon size={14} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

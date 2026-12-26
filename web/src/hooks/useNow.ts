import { useEffect, useState } from 'react';
import { serverNow } from '../api';

/** The server's clock, re-read every `intervalMs` while `active`. Drives countdowns and "minutes left". */
export function useNow(intervalMs: number, active = true): number {
  const [now, setNow] = useState(() => serverNow());
  useEffect(() => {
    if (!active) return;
    setNow(serverNow());
    const timer = window.setInterval(() => setNow(serverNow()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs, active]);
  return now;
}

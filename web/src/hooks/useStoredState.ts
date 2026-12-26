import { useCallback, useState } from 'react';

/**
 * useState that remembers a UI preference in localStorage (voice language,
 * auto-send, read-aloud). Only harmless settings go here: never anything
 * about the user or their session.
 */
export function useStoredState<T extends string | boolean>(key: string, initial: T, isValid: (value: unknown) => value is T): [T, (value: T) => void] {
  const [state, setState] = useState<T>(() => {
    try {
      const raw = window.localStorage.getItem(key);
      if (raw === null) return initial;
      const parsed: unknown = JSON.parse(raw);
      return isValid(parsed) ? parsed : initial;
    } catch {
      return initial;
    }
  });

  const update = useCallback(
    (value: T) => {
      setState(value);
      try {
        window.localStorage.setItem(key, JSON.stringify(value));
      } catch {
        /* storage may be unavailable (private mode): the setting still applies for this visit */
      }
    },
    [key],
  );

  return [state, update];
}

export const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';

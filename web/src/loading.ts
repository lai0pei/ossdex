import { useEffect, useState } from "react";

/** Turns true only after `on` stays true for `ms`; flips false synchronously when `on` clears. */
export function useDelayedFlag(on: boolean, ms = 300): boolean {
  const [shown, setShown] = useState(false);

  useEffect(() => {
    if (!on) {
      setShown(false);
      return;
    }
    const t = setTimeout(() => setShown(true), ms);
    return () => clearTimeout(t);
  }, [on, ms]);

  return on && shown;
}

/** Seconds elapsed since `on` became true (resets when `resetKey` changes; 0 immediately when off). */
export function useElapsed(on: boolean, resetKey?: string | number): number {
  const [ms, setMs] = useState(0);

  useEffect(() => {
    setMs(0);
    if (!on) return;
    const start = Date.now();
    const id = setInterval(() => setMs(Date.now() - start), 500);
    return () => clearInterval(id);
  }, [on, resetKey]);

  return on ? ms / 1000 : 0;
}

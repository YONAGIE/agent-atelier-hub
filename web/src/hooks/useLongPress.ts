import { useCallback, useEffect, useRef, useState } from 'react';

export interface LongPressOptions {
  enabled?: boolean;
  delayMs?: number;
  moveThresholdPx?: number;
  vibrateMs?: number;
  onLongPress: (pos: { x: number; y: number }) => void;
}

/**
 * Reusable pointer-based long-press helper with movement cancellation,
 * automatic cleanup on unmount, and click-suppression after firing.
 */
export function useLongPress({
  enabled = true,
  delayMs = 420,
  moveThresholdPx = 8,
  vibrateMs = 12,
  onLongPress,
}: LongPressOptions) {
  const timerRef = useRef<number | null>(null);
  const firedRef = useRef(false);
  const originRef = useRef<{ x: number; y: number } | null>(null);
  const [pressing, setPressing] = useState(false);

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    originRef.current = null;
    setPressing(false);
  }, []);

  useEffect(() => cancel, [cancel]);

  const start = useCallback(
    (x: number, y: number) => {
      if (!enabled) return;
      cancel();
      firedRef.current = false;
      originRef.current = { x, y };
      setPressing(true);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        firedRef.current = true;
        setPressing(false);
        if (vibrateMs > 0) {
          try {
            navigator.vibrate?.(vibrateMs);
          } catch {
            // Ignore unsupported vibration API
          }
        }
        onLongPress({ x, y });
      }, delayMs);
    },
    [enabled, cancel, delayMs, vibrateMs, onLongPress],
  );

  const move = useCallback(
    (x: number, y: number) => {
      const origin = originRef.current;
      if (!origin || timerRef.current === null) return;
      if (Math.hypot(x - origin.x, y - origin.y) > moveThresholdPx) {
        cancel();
      }
    },
    [moveThresholdPx, cancel],
  );

  const consumeFired = useCallback(() => {
    if (!firedRef.current) return false;
    firedRef.current = false;
    return true;
  }, []);

  const isActiveOrFired = useCallback(
    () => timerRef.current !== null || firedRef.current,
    [],
  );

  return {
    pressing,
    start,
    move,
    cancel,
    consumeFired,
    isActiveOrFired,
  };
}

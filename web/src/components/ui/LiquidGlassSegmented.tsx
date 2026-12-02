import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { motion, useMotionValue, useSpring, useTransform } from 'motion/react';
import { cn } from '@/lib/utils';

export interface LiquidSegmentOption<T extends string> {
  id: T;
  label: string;
  dotClass?: string;
  badge?: number;
}

interface LiquidGlassSegmentedProps<T extends string> {
  options: Array<LiquidSegmentOption<T>>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  size?: 'sm' | 'md';
  fullWidth?: boolean;
  className?: string;
}

/**
 * Apple Liquid Glass Draggable Segmented Control.
 * Supports continuous pointer drag with velocity stretch, rubber-band overscroll,
 * crystal-clear refractive droplet elevation (sharp text!), mid-flight grab,
 * click-to-spring, and Left/Right arrow keyboard navigation.
 */
export function LiquidGlassSegmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  size = 'md',
  fullWidth = false,
  className,
}: LiquidGlassSegmentedProps<T>) {
  const trackRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [metrics, setMetrics] = useState<Array<{ left: number; width: number }>>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [isPressed, setIsPressed] = useState(false);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);

  const activeIndex = Math.max(
    0,
    options.findIndex((o) => o.id === value),
  );

  const rawX = useMotionValue(0);
  const rawW = useMotionValue(0);
  const springX = useSpring(rawX, { stiffness: 460, damping: 34, mass: 0.72 });
  const springW = useSpring(rawW, { stiffness: 460, damping: 34, mass: 0.72 });

  const dragVelocity = useMotionValue(0);
  const smoothVel = useSpring(dragVelocity, { stiffness: 300, damping: 24 });
  const liquidStretchX = useTransform(smoothVel, [-1400, 0, 1400], [1.14, 1, 1.14]);
  const liquidStretchY = useTransform(smoothVel, [-1400, 0, 1400], [0.92, 1, 0.92]);

  const dragStateRef = useRef<{
    active: boolean;
    pointerId: number | null;
    startClientX: number;
    startLensX: number;
    lastClientX: number;
    lastTime: number;
    moved: boolean;
    targetIdxOnDown: number;
  }>({
    active: false,
    pointerId: null,
    startClientX: 0,
    startLensX: 0,
    lastClientX: 0,
    lastTime: 0,
    moved: false,
    targetIdxOnDown: 0,
  });

  const optionsKey = options.map((o) => `${o.id}:${o.label}:${o.badge ?? ''}`).join('|');

  const measure = useCallback(() => {
    const track = trackRef.current;
    if (!track) return;
    const trackRect = track.getBoundingClientRect();
    const next = options.map((_, i) => {
      const el = itemRefs.current[i];
      if (!el) return { left: 3, width: 48 };
      const r = el.getBoundingClientRect();
      return { left: r.left - trackRect.left, width: r.width };
    });
    setMetrics(next);
  }, [optionsKey]);

  useLayoutEffect(() => {
    measure();
    const track = trackRef.current;
    if (!track) return;
    const ro = new ResizeObserver(measure);
    ro.observe(track);
    return () => ro.disconnect();
  }, [measure]);

  useEffect(() => {
    if (isDragging || metrics.length === 0) return;
    const m = metrics[activeIndex];
    if (!m) return;
    rawX.set(m.left);
    rawW.set(m.width);
  }, [activeIndex, metrics, isDragging, rawX, rawW]);

  const findNearestIndex = useCallback(
    (lensLeft: number, lensWidth: number) => {
      if (metrics.length === 0) return activeIndex;
      const center = lensLeft + lensWidth / 2;
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < metrics.length; i++) {
        const segCenter = metrics[i].left + metrics[i].width / 2;
        const d = Math.abs(center - segCenter);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      return bestIdx;
    },
    [metrics, activeIndex],
  );

  const rubberBand = (val: number, min: number, max: number) => {
    if (val < min) return min - (min - val) * 0.24;
    if (val > max) return max + (val - max) * 0.24;
    return val;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || metrics.length === 0) return;
    const track = trackRef.current;
    if (!track) return;
    track.setPointerCapture(e.pointerId);

    const trackRect = track.getBoundingClientRect();
    const relX = e.clientX - trackRect.left;

    let downIdx = activeIndex;
    for (let i = 0; i < metrics.length; i++) {
      if (relX >= metrics[i].left && relX <= metrics[i].left + metrics[i].width) {
        downIdx = i;
        break;
      }
    }

    const currentVisualX = springX.get();
    const currentVisualW = springW.get() || metrics[activeIndex]?.width || 48;
    const insideLens = relX >= currentVisualX - 6 && relX <= currentVisualX + currentVisualW + 6;
    const startLensX = insideLens
      ? currentVisualX
      : Math.max(metrics[0].left, Math.min(metrics[metrics.length - 1].left, relX - metrics[downIdx].width / 2));

    dragStateRef.current = {
      active: true,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startLensX,
      lastClientX: e.clientX,
      lastTime: performance.now(),
      moved: false,
      targetIdxOnDown: downIdx,
    };

    setIsPressed(true);
    setPreviewIndex(insideLens ? activeIndex : downIdx);

    if (insideLens) {
      rawX.jump(currentVisualX);
      rawW.set(metrics[activeIndex].width);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragStateRef.current;
    if (!st.active || st.pointerId !== e.pointerId || metrics.length === 0) return;

    const dx = e.clientX - st.startClientX;
    if (!st.moved && Math.abs(dx) > 4) {
      st.moved = true;
      setIsDragging(true);
    }

    if (st.moved) {
      const now = performance.now();
      const dt = Math.max(8, now - st.lastTime);
      const vel = ((e.clientX - st.lastClientX) / dt) * 1000;
      dragVelocity.set(Math.max(-1400, Math.min(1400, vel)));
      st.lastClientX = e.clientX;
      st.lastTime = now;

      const minLeft = metrics[0].left;
      const last = metrics[metrics.length - 1];
      const currentW = rawW.get() || metrics[activeIndex].width;
      const maxLeft = last.left + last.width - currentW;
      const nextLeft = rubberBand(st.startLensX + dx, minLeft, maxLeft);

      rawX.set(nextLeft);
      const nearest = findNearestIndex(nextLeft, currentW);
      rawW.set(metrics[nearest].width);
      setPreviewIndex(nearest);
    }
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>, cancelled = false) => {
    const st = dragStateRef.current;
    if (!st.active || st.pointerId !== e.pointerId) return;
    st.active = false;
    st.pointerId = null;

    if (trackRef.current?.hasPointerCapture(e.pointerId)) {
      trackRef.current.releasePointerCapture(e.pointerId);
    }

    dragVelocity.set(0);
    setIsPressed(false);
    setIsDragging(false);

    if (cancelled || metrics.length === 0) {
      setPreviewIndex(null);
      if (metrics[activeIndex]) {
        rawX.set(metrics[activeIndex].left);
        rawW.set(metrics[activeIndex].width);
      }
      return;
    }

    const finalIdx = st.moved
      ? findNearestIndex(rawX.get(), rawW.get() || metrics[activeIndex].width)
      : st.targetIdxOnDown;

    setPreviewIndex(null);
    const targetMetric = metrics[finalIdx];
    if (targetMetric) {
      rawX.set(targetMetric.left);
      rawW.set(targetMetric.width);
    }
    if (options[finalIdx] && options[finalIdx].id !== value) {
      onChange(options[finalIdx].id);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (options.length <= 1) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      const next = (activeIndex + 1) % options.length;
      onChange(options[next].id);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const prev = (activeIndex - 1 + options.length) % options.length;
      onChange(options[prev].id);
    }
  };

  const effectiveIdx = previewIndex !== null ? previewIndex : activeIndex;
  const lensActive = isPressed || isDragging;

  return (
    <div
      ref={trackRef}
      role="tablist"
      aria-label={ariaLabel}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishDrag(e, false)}
      onPointerCancel={(e) => finishDrag(e, true)}
      className={cn(
        'relative inline-flex items-center rounded-full p-[3px] touch-none select-none cursor-grab active:cursor-grabbing',
        'bg-[var(--bg-subtle)] border border-[var(--border-hairline)] shadow-[inset_0_1px_2px_rgba(15,23,42,0.05)]',
        fullWidth && 'w-full grid',
        className,
      )}
      style={fullWidth ? { gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` } : undefined}
    >
      {metrics.length > 0 && (
        <motion.div
          aria-hidden="true"
          style={{
            x: springX,
            width: springW,
            scaleX: isDragging ? liquidStretchX : 1,
            scaleY: isDragging ? liquidStretchY : 1,
          }}
          animate={{ scale: lensActive ? 1.07 : 1 }}
          transition={{ type: 'spring', stiffness: 480, damping: 30 }}
          className={cn(
            'pointer-events-none absolute top-[3px] bottom-[3px] left-0 rounded-full transition-[background,box-shadow,border-color,backdrop-filter] duration-150',
            lensActive ? 'liquid-lens-lifted z-20' : 'liquid-lens-rest z-10',
          )}
        />
      )}

      {options.map((opt, idx) => {
        const isSelected = idx === effectiveIdx;
        return (
          <button
            key={opt.id}
            ref={(el) => {
              itemRefs.current[idx] = el;
            }}
            role="tab"
            aria-selected={opt.id === value}
            type="button"
            tabIndex={-1}
            className={cn(
              'relative z-10 inline-flex items-center justify-center gap-1.5 rounded-full font-medium transition-all duration-150 whitespace-nowrap',
              size === 'sm' ? 'px-2.5 py-1 text-[11.5px]' : 'px-3.5 py-1.5 text-[12.5px]',
              isSelected
                ? 'text-[var(--text-primary)] font-semibold'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
              lensActive && isSelected && 'scale-[1.03]',
            )}
          >
            {opt.dotClass && <span className={cn('h-2 w-2 shrink-0 rounded-full', opt.dotClass)} />}
            <span className="truncate max-w-[92px] sm:max-w-[120px]">{opt.label}</span>
            {typeof opt.badge === 'number' && opt.badge > 0 && (
              <span className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-rose-500 px-1 text-[10px] font-semibold text-white tabular-nums">
                {opt.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

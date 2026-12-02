import React, { useRef, useState } from 'react';
import { motion } from 'motion/react';
import { SPRING_SNAPPY, cn } from '@/lib/utils';

interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  ariaLabel: string;
  disabled?: boolean;
}

/**
 * Apple Liquid Glass Elastic Switch:
 * Supports both click and continuous horizontal drag, lifting into a translucent refractive droplet while pressed.
 */
export function Switch({ checked, onCheckedChange, ariaLabel, disabled = false }: SwitchProps) {
  const [pressed, setPressed] = useState(false);
  const [dragOffset, setDragOffset] = useState<number | null>(null);
  const startXRef = useRef(0);
  const movedRef = useRef(false);

  const maxTravel = 20;

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (disabled || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setPressed(true);
    startXRef.current = e.clientX;
    movedRef.current = false;
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!pressed || disabled) return;
    const dx = e.clientX - startXRef.current;
    if (Math.abs(dx) > 3) movedRef.current = true;
    if (movedRef.current) {
      const base = checked ? maxTravel : 0;
      setDragOffset(Math.max(0, Math.min(maxTravel, base + dx)));
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!pressed) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setPressed(false);
    if (movedRef.current && dragOffset !== null) {
      const next = dragOffset > maxTravel / 2;
      if (next !== checked) onCheckedChange(next);
    } else if (!disabled) {
      onCheckedChange(!checked);
    }
    setDragOffset(null);
  };

  const visualChecked = dragOffset !== null ? dragOffset > maxTravel / 2 : checked;
  const thumbX = dragOffset !== null ? dragOffset : checked ? maxTravel : 0;

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => {
        setPressed(false);
        setDragOffset(null);
      }}
      onKeyDown={(e) => {
        if (!disabled && (e.key === ' ' || e.key === 'Enter')) {
          e.preventDefault();
          onCheckedChange(!checked);
        }
      }}
      className={cn(
        'relative inline-flex h-[28px] w-[48px] shrink-0 cursor-pointer items-center rounded-full p-[3px] touch-none transition-colors duration-200 shadow-[inset_0_1px_3px_rgba(0,0,0,0.12)]',
        visualChecked ? 'bg-[#34C759]' : 'bg-zinc-300/85 dark:bg-zinc-700/90',
        disabled && 'opacity-50 cursor-not-allowed',
      )}
    >
      <motion.span
        animate={{
          x: thumbX,
          width: pressed ? 28 : 22,
          scale: pressed ? 1.08 : 1,
        }}
        transition={dragOffset !== null ? { type: 'spring', stiffness: 700, damping: 38 } : SPRING_SNAPPY}
        className={cn(
          'block h-[22px] rounded-full transition-[background,box-shadow,backdrop-filter] duration-150',
          pressed
            ? 'bg-white/55 backdrop-blur-[3px] shadow-[0_3px_12px_rgba(0,0,0,0.18),inset_0_1.5px_1px_rgba(255,255,255,0.95),inset_0_-1px_1px_rgba(0,0,0,0.08)] ring-1 ring-white/80'
            : 'bg-white shadow-[0_2px_6px_rgba(0,0,0,0.16),inset_0_1px_0_rgba(255,255,255,0.95)]',
        )}
      />
    </button>
  );
}

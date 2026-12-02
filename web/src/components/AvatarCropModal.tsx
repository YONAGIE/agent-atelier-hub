import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as RadixDialog from '@radix-ui/react-dialog';
import { AnimatePresence, motion } from 'motion/react';
import { Check, Move, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react';
import { APPLE_EASE, cn } from '@/lib/utils';

const STAGE_SIZE = 304;
const CROP_SIZE = 240;
const OUTPUT_SIZE = 256;
const MIN_ZOOM = 1;
const MAX_ZOOM = 3.5;

interface AvatarCropModalProps {
  file: File | null;
  onCancel: () => void;
  onConfirm: (dataUrl: string) => void;
  onError?: (msg: string) => void;
}

export function AvatarCropModal({ file, onCancel, onConfirm, onError }: AvatarCropModalProps) {
  const [imgSrc, setImgSrc] = useState<string | null>(null);
  const [natSize, setNatSize] = useState<{ w: number; h: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [exporting, setExporting] = useState(false);

  const imgElRef = useRef<HTMLImageElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    active: boolean;
    pointerId: number | null;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  }>({
    active: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    originX: 0,
    originY: 0,
  });

  // Load selected file into object/data URL
  useEffect(() => {
    if (!file) {
      setImgSrc(null);
      setNatSize(null);
      setZoom(1);
      setOffset({ x: 0, y: 0 });
      return;
    }
    if (file.type && !file.type.startsWith('image/')) {
      onError?.('请选择图片文件（JPG / PNG / WebP / GIF）');
      onCancel();
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      onError?.('图片过大，请选择 15MB 以内的图片');
      onCancel();
      return;
    }

    let cancelled = false;
    const reader = new FileReader();
    reader.onerror = () => {
      if (!cancelled) {
        onError?.('读取图片失败');
        onCancel();
      }
    };
    reader.onload = () => {
      if (!cancelled) {
        setImgSrc(String(reader.result || ''));
        setNatSize(null);
        setZoom(1);
        setOffset({ x: 0, y: 0 });
      }
    };
    reader.readAsDataURL(file);

    return () => {
      cancelled = true;
    };
  }, [file]);

  const baseScale = natSize ? Math.max(CROP_SIZE / natSize.w, CROP_SIZE / natSize.h) : 1;

  const clampOffset = useCallback(
    (x: number, y: number, targetZoom: number) => {
      if (!natSize) return { x: 0, y: 0 };
      const scale = Math.max(CROP_SIZE / natSize.w, CROP_SIZE / natSize.h) * targetZoom;
      const dispW = natSize.w * scale;
      const dispH = natSize.h * scale;
      const maxX = Math.max(0, (dispW - CROP_SIZE) / 2);
      const maxY = Math.max(0, (dispH - CROP_SIZE) / 2);
      return {
        x: Math.max(-maxX, Math.min(maxX, x)),
        y: Math.max(-maxY, Math.min(maxY, y)),
      };
    },
    [natSize],
  );

  const applyZoom = useCallback(
    (nextZoomRaw: number) => {
      const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(nextZoomRaw.toFixed(3))));
      setZoom((prevZoom) => {
        const ratio = prevZoom > 0 ? nextZoom / prevZoom : 1;
        setOffset((prev) => clampOffset(prev.x * ratio, prev.y * ratio, nextZoom));
        return nextZoom;
      });
    },
    [clampOffset],
  );

  // Non-passive wheel zoom on the crop stage
  useEffect(() => {
    const el = stageRef.current;
    if (!el || !file) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const delta = -e.deltaY * 0.0022;
      setZoom((prev) => {
        const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number((prev + delta).toFixed(3))));
        const ratio = prev > 0 ? next / prev : 1;
        setOffset((o) => clampOffset(o.x * ratio, o.y * ratio, next));
        return next;
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [file, clampOffset]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !natSize) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: offset.x,
      originY: offset.y,
    };
    setDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragRef.current;
    if (!st.active || st.pointerId !== e.pointerId) return;
    const dx = e.clientX - st.startX;
    const dy = e.clientY - st.startY;
    setOffset(clampOffset(st.originX + dx, st.originY + dy, zoom));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragRef.current;
    if (!st.active || st.pointerId !== e.pointerId) return;
    st.active = false;
    st.pointerId = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDragging(false);
  };

  const handleConfirm = () => {
    const img = imgElRef.current;
    if (!img || !natSize) return;
    setExporting(true);
    try {
      const totalScale = baseScale * zoom;
      const dispW = natSize.w * totalScale;
      const dispH = natSize.h * totalScale;
      const imgLeft = CROP_SIZE / 2 + offset.x - dispW / 2;
      const imgTop = CROP_SIZE / 2 + offset.y - dispH / 2;

      const sx = (0 - imgLeft) / totalScale;
      const sy = (0 - imgTop) / totalScale;
      const sw = CROP_SIZE / totalScale;
      const sh = CROP_SIZE / totalScale;

      const canvas = document.createElement('canvas');
      canvas.width = OUTPUT_SIZE;
      canvas.height = OUTPUT_SIZE;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('浏览器不支持画布裁剪');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, OUTPUT_SIZE, OUTPUT_SIZE);

      let quality = 0.88;
      let out = canvas.toDataURL('image/jpeg', quality);
      while (out.length > 260 * 1024 && quality > 0.4) {
        quality -= 0.08;
        out = canvas.toDataURL('image/jpeg', quality);
      }
      onConfirm(out);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : '裁剪导出失败');
    } finally {
      setExporting(false);
    }
  };

  const dispW = natSize ? natSize.w * baseScale * zoom : 0;
  const dispH = natSize ? natSize.h * baseScale * zoom : 0;

  return (
    <RadixDialog.Root
      open={Boolean(file)}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AnimatePresence>
        {Boolean(file) && (
          <RadixDialog.Portal forceMount>
            <RadixDialog.Overlay asChild>
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.16, ease: APPLE_EASE }}
                className="fixed inset-0 z-[70] bg-black/42 dark:bg-black/68 backdrop-blur-[5px]"
              />
            </RadixDialog.Overlay>
            <div className="fixed inset-0 z-[75] flex items-center justify-center p-4 pointer-events-none">
              <RadixDialog.Content asChild>
                <motion.div
                  initial={{ opacity: 0, scale: 0.96, y: 10 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.97, y: 6 }}
                  transition={{ duration: 0.2, ease: APPLE_EASE }}
                  style={{ boxShadow: 'var(--shadow-modal)' }}
                  className="pointer-events-auto w-full max-w-[388px] rounded-[24px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] apple-glass text-[var(--text-primary)] overflow-hidden focus:outline-none"
                >
                  {/* Header */}
                  <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
                    <div>
                      <RadixDialog.Title className="text-[15.5px] font-semibold tracking-[-0.02em]">
                        裁剪头像
                      </RadixDialog.Title>
                      <RadixDialog.Description className="text-[12px] text-[var(--text-secondary)]">
                        拖拽调整位置，滚轮或滑块缩放（固定 1:1 框）
                      </RadixDialog.Description>
                    </div>
                    <button
                      type="button"
                      onClick={onCancel}
                      aria-label="取消裁剪"
                      className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>

                  {/* Fixed-Frame Interactive Crop Stage */}
                  <div className="flex flex-col items-center px-5 pt-5 pb-4 space-y-4">
                    <div
                      ref={stageRef}
                      data-testid="avatar-crop-stage"
                      onPointerDown={handlePointerDown}
                      onPointerMove={handlePointerMove}
                      onPointerUp={handlePointerUp}
                      onPointerCancel={handlePointerUp}
                      style={{ width: STAGE_SIZE, height: STAGE_SIZE }}
                      className={cn(
                        'relative overflow-hidden rounded-[20px] bg-zinc-900 select-none touch-none ring-1 ring-black/15 dark:ring-white/15',
                        dragging ? 'cursor-grabbing' : 'cursor-grab',
                      )}
                    >
                      {/* Draggable & Zoomable Source Image */}
                      {imgSrc && (
                        <img
                          ref={imgElRef}
                          src={imgSrc}
                          alt="待裁剪头像"
                          draggable={false}
                          onLoad={(e) => {
                            const el = e.currentTarget;
                            const w = el.naturalWidth || el.width;
                            const h = el.naturalHeight || el.height;
                            if (w > 0 && h > 0) {
                              setNatSize({ w, h });
                            } else {
                              onError?.('无法解析该图片格式，请换一张 JPG / PNG / WebP 图片');
                              onCancel();
                            }
                          }}
                          onError={() => {
                            onError?.('无法解析该图片格式，请换一张 JPG / PNG / WebP 图片');
                            onCancel();
                          }}
                          style={
                            natSize
                              ? {
                                  width: dispW,
                                  height: dispH,
                                  left: STAGE_SIZE / 2 + offset.x - dispW / 2,
                                  top: STAGE_SIZE / 2 + offset.y - dispH / 2,
                                }
                              : { opacity: 0 }
                          }
                          className="pointer-events-none absolute max-w-none select-none"
                        />
                      )}

                      {/* Fixed 1:1 Selection Frame with Dark Exterior Mask */}
                      <div
                        data-testid="avatar-crop-frame"
                        style={{
                          width: CROP_SIZE,
                          height: CROP_SIZE,
                          left: (STAGE_SIZE - CROP_SIZE) / 2,
                          top: (STAGE_SIZE - CROP_SIZE) / 2,
                          boxShadow: '0 0 0 9999px rgba(0, 0, 0, 0.54)',
                        }}
                        className="pointer-events-none absolute rounded-[30px] border-[1.5px] border-white/90"
                      >
                        {/* Subtle Rule-of-Thirds Alignment Guides */}
                        <div
                          className={cn(
                            'absolute inset-0 rounded-[28px] overflow-hidden transition-opacity duration-150',
                            dragging ? 'opacity-75' : 'opacity-25',
                          )}
                        >
                          <div className="absolute inset-y-0 left-1/3 w-px bg-white/70" />
                          <div className="absolute inset-y-0 left-2/3 w-px bg-white/70" />
                          <div className="absolute inset-x-0 top-1/3 h-px bg-white/70" />
                          <div className="absolute inset-x-0 top-2/3 h-px bg-white/70" />
                        </div>

                        {/* Crisp Apple Corner Reticles hugging the 30px frame radius */}
                        <span className="absolute -top-[1.5px] -left-[1.5px] h-8 w-8 rounded-tl-[30px] border-t-[2.5px] border-l-[2.5px] border-white" />
                        <span className="absolute -top-[1.5px] -right-[1.5px] h-8 w-8 rounded-tr-[30px] border-t-[2.5px] border-r-[2.5px] border-white" />
                        <span className="absolute -bottom-[1.5px] -left-[1.5px] h-8 w-8 rounded-bl-[30px] border-b-[2.5px] border-l-[2.5px] border-white" />
                        <span className="absolute -bottom-[1.5px] -right-[1.5px] h-8 w-8 rounded-br-[30px] border-b-[2.5px] border-r-[2.5px] border-white" />
                      </div>

                      {/* Subtle Drag Hint Chip */}
                      {!dragging && natSize && (
                        <div className="pointer-events-none absolute bottom-2.5 left-1/2 -translate-x-1/2 inline-flex items-center gap-1 rounded-full bg-black/50 px-2.5 py-0.5 text-[11px] text-white/90 backdrop-blur-sm">
                          <Move className="h-3 w-3" />
                          拖动图片调整取景
                        </div>
                      )}
                    </div>

                    {/* Zoom Controls + Reset */}
                    <div className="flex w-full items-center gap-2.5">
                      <button
                        type="button"
                        aria-label="缩小"
                        onClick={() => applyZoom(zoom - 0.15)}
                        disabled={zoom <= MIN_ZOOM}
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-35 cursor-pointer"
                      >
                        <ZoomOut className="h-4 w-4" />
                      </button>

                      <input
                        type="range"
                        aria-label="缩放比例"
                        min={MIN_ZOOM}
                        max={MAX_ZOOM}
                        step={0.01}
                        value={zoom}
                        onChange={(e) => applyZoom(Number(e.target.value))}
                        className="h-1.5 flex-1 cursor-pointer accent-[var(--accent)]"
                      />

                      <button
                        type="button"
                        aria-label="放大"
                        onClick={() => applyZoom(zoom + 0.15)}
                        disabled={zoom >= MAX_ZOOM}
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-35 cursor-pointer"
                      >
                        <ZoomIn className="h-4 w-4" />
                      </button>

                      <button
                        type="button"
                        title="重置位置与缩放"
                        onClick={() => {
                          setZoom(1);
                          setOffset({ x: 0, y: 0 });
                        }}
                        className="flex h-7 items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer tabular-nums"
                      >
                        <RotateCcw className="h-3 w-3" />
                        {Math.round(zoom * 100)}%
                      </button>
                    </div>
                  </div>

                  {/* Footer */}
                  <div className="flex items-center justify-end gap-2 border-t border-[var(--border-hairline)] px-5 py-3.5">
                    <button
                      type="button"
                      onClick={onCancel}
                      className="rounded-full px-4 py-1.5 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={!natSize || exporting}
                      onClick={handleConfirm}
                      style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
                      className="inline-flex items-center gap-1.5 rounded-full px-5 py-1.5 text-[13px] font-medium cursor-pointer disabled:opacity-50"
                    >
                      <Check className="h-4 w-4" />
                      {exporting ? '裁剪中…' : '确认裁剪'}
                    </button>
                  </div>
                </motion.div>
              </RadixDialog.Content>
            </div>
          </RadixDialog.Portal>
        )}
      </AnimatePresence>
    </RadixDialog.Root>
  );
}

import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PaletteMode } from '@/types/hub';
import type { UiPrefs } from '@/components/SettingsModal';
import { useMediaQuery } from '@/hooks/useMediaQuery';

function readStoredPalette(): PaletteMode {
  try {
    const p = localStorage.getItem('hub_palette');
    if (p === 'glass' || p === 'studio' || p === 'midnight') return p;
  } catch {}
  return 'glass';
}

function readStoredNumber(key: string, fallback: number, min: number, max: number): number {
  try {
    const v = Number(localStorage.getItem(key));
    if (Number.isFinite(v) && v >= min && v <= max) return v;
  } catch {}
  return fallback;
}

function readUiPrefs(): UiPrefs {
  try {
    const raw = localStorage.getItem('hub_ui_prefs');
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        autoCollapseLong: parsed.autoCollapseLong !== false,
        soundNotify: parsed.soundNotify !== false,
      };
    }
  } catch {}
  return { autoCollapseLong: true, soundNotify: true };
}

export function useWorkspaceLayout() {
  const [palette, setPalette] = useState<PaletteMode>(readStoredPalette);
  const [uiPrefs, setUiPrefs] = useState<UiPrefs>(readUiPrefs);
  const uiPrefsRef = useRef(uiPrefs);
  uiPrefsRef.current = uiPrefs;

  const isDesktopMd = useMediaQuery('(min-width: 768px)');
  const isDesktopLg = useMediaQuery('(min-width: 1024px)');
  const [sidebarWidth, setSidebarWidth] = useState(() => readStoredNumber('hub_sidebar_w', 276, 220, 380));
  const [inspectorWidth, setInspectorWidth] = useState(() => readStoredNumber('hub_inspector_w', 292, 240, 400));
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(() => window.innerWidth >= 1080);
  const [mobileView, setMobileView] = useState<'list' | 'chat'>('list');

  useEffect(() => {
    if (!isDesktopLg) setInspectorOpen(false);
  }, [isDesktopLg]);

  // Sync palette CSS attribute & dark class
  useEffect(() => {
    document.documentElement.setAttribute('data-palette', palette);
    if (palette === 'midnight') document.documentElement.classList.add('dark');
    else document.documentElement.classList.remove('dark');
    try {
      localStorage.setItem('hub_palette', palette);
    } catch {}
  }, [palette]);

  // Lock mobile viewport height to visualViewport so virtual keyboard & URL bar never cause layout jumps
  useEffect(() => {
    const root = document.documentElement;
    let rafId: number | null = null;
    const syncViewport = () => {
      rafId = null;
      const vv = window.visualViewport;
      if (vv && window.innerWidth < 768) {
        root.style.setProperty('--app-vh', `${Math.round(vv.height)}px`);
        if (window.scrollY !== 0 || window.scrollX !== 0) window.scrollTo(0, 0);
      } else {
        root.style.removeProperty('--app-vh');
      }
    };
    const scheduleSync = () => {
      if (rafId === null) rafId = requestAnimationFrame(syncViewport);
    };
    syncViewport();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', scheduleSync);
    vv?.addEventListener('scroll', scheduleSync);
    window.addEventListener('resize', scheduleSync);
    window.addEventListener('orientationchange', scheduleSync);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      vv?.removeEventListener('resize', scheduleSync);
      vv?.removeEventListener('scroll', scheduleSync);
      window.removeEventListener('resize', scheduleSync);
      window.removeEventListener('orientationchange', scheduleSync);
      root.style.removeProperty('--app-vh');
    };
  }, []);

  const handleUiPrefsChange = useCallback((next: UiPrefs) => {
    setUiPrefs(next);
    try {
      localStorage.setItem('hub_ui_prefs', JSON.stringify(next));
    } catch {}
  }, []);

  const startResize = useCallback(
    (side: 'left' | 'right', e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = side === 'left' ? sidebarWidth : inspectorWidth;
      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        if (side === 'left') {
          const next = Math.max(220, Math.min(380, startW + dx));
          setSidebarWidth(next);
          try {
            localStorage.setItem('hub_sidebar_w', String(next));
          } catch {}
        } else {
          const next = Math.max(240, Math.min(400, startW - dx));
          setInspectorWidth(next);
          try {
            localStorage.setItem('hub_inspector_w', String(next));
          } catch {}
        }
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [sidebarWidth, inspectorWidth],
  );

  return {
    palette,
    setPalette,
    uiPrefs,
    uiPrefsRef,
    handleUiPrefsChange,
    isDesktopMd,
    isDesktopLg,
    sidebarWidth,
    inspectorWidth,
    sidebarOpen,
    setSidebarOpen,
    inspectorOpen,
    setInspectorOpen,
    mobileView,
    setMobileView,
    startResize,
  };
}

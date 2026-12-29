import React, { useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';

type ColorScheme = 'light' | 'dark';

const STORAGE_KEY = 'color-scheme';

function getSystemScheme(): ColorScheme {
  if (typeof window === 'undefined' || !window.matchMedia) return 'dark';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function getStoredScheme(): ColorScheme | null {
  try {
    const val = localStorage.getItem(STORAGE_KEY);
    return val === 'light' || val === 'dark' ? val : null;
  } catch {
    return null;
  }
}

function applySchemeMeta(stored: ColorScheme | null): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (meta) {
    meta.content = stored ?? 'light dark';
  }
}

export function ThemeToggle(): React.JSX.Element {
  const [storedScheme, setStoredScheme] = useState<ColorScheme | null>(() => getStoredScheme());
  const [systemScheme, setSystemScheme] = useState<ColorScheme>(() => getSystemScheme());

  const resolvedScheme: ColorScheme = storedScheme ?? systemScheme;

  // Keep <meta name="color-scheme"> synced and listen to OS preference & cross-tab storage changes
  useEffect(() => {
    applySchemeMeta(storedScheme);

    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const handleMediaChange = (e: MediaQueryListEvent) => {
      setSystemScheme(e.matches ? 'dark' : 'light');
    };
    media.addEventListener('change', handleMediaChange);

    const handleStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) {
        const next = e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : null;
        setStoredScheme(next);
        applySchemeMeta(next);
      }
    };
    window.addEventListener('storage', handleStorage);

    return () => {
      media.removeEventListener('change', handleMediaChange);
      window.removeEventListener('storage', handleStorage);
    };
  }, [storedScheme]);

  const handleToggle = () => {
    // Two-state toggle per Modern Web Guidance:
    // Target = opposite of currently rendered scheme.
    // If target matches current system preference, remove stored override so it follows system again.
    const currentSystem = getSystemScheme();
    const target: ColorScheme = resolvedScheme === 'dark' ? 'light' : 'dark';

    let nextStored: ColorScheme | null;
    if (target === currentSystem) {
      nextStored = null;
      try {
        localStorage.removeItem(STORAGE_KEY);
      } catch {
        // Ignore storage errors (e.g. blocked storage) and still apply to DOM
      }
    } else {
      nextStored = target;
      try {
        localStorage.setItem(STORAGE_KEY, target);
      } catch {
        // Ignore storage errors
      }
    }

    setStoredScheme(nextStored);
    applySchemeMeta(nextStored);
  };

  const nextLabel = resolvedScheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';

  return (
    <button
      type="button"
      className="theme-toggle-btn"
      onClick={handleToggle}
      aria-label={nextLabel}
      title={nextLabel}
    >
      {resolvedScheme === 'dark' ? (
        <Sun size={18} aria-hidden="true" />
      ) : (
        <Moon size={18} aria-hidden="true" />
      )}
    </button>
  );
}

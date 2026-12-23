'use client';

import { useEffect, useState } from 'react';
import { Palette } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import { useThemeStore, type Accent, type DarkMode } from '@/store/themeStore';

const DARK_CHOICES: { id: DarkMode; label: string; dot: string }[] = [
  { id: 'midnight', label: 'Midnight', dot: '#0A0A0A' },
  { id: 'long', label: 'Long hours', dot: '#161614' },
  { id: 'dusk', label: 'Dusk', dot: '#21211F' },
];

const ACCENT_CHOICES: { id: Accent; label: string; light: string; dark: string }[] = [
  { id: 'ink', label: 'Ink', light: '#0A0A0A', dark: '#F2F2F2' },
  { id: 'blue', label: 'Blue', light: '#1F5FA8', dark: '#6CADF5' },
  { id: 'teal', label: 'Teal', light: '#00756C', dark: '#36AEA4' },
  { id: 'purple', label: 'Purple', light: '#6B46C9', dark: '#A77DFF' },
];

/** Per-user dark surface and interaction accent picker (persisted in theme-storage). */
export function AppearanceMenu() {
  const [mounted, setMounted] = useState(false);
  const { theme, darkMode, accent, setTheme, setDarkMode, setAccent } = useThemeStore();
  useEffect(() => setMounted(true), []);

  const isDark = mounted && theme === 'dark';

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Appearance settings"
          title="Appearance"
          className="h-8 w-8 rounded-none text-muted-foreground hover:bg-accent hover:text-foreground sm:h-9 sm:w-9"
        >
          <Palette className="h-[1.05rem] w-[1.05rem]" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-60 space-y-3 p-3 font-mono text-xs">
        <div className="space-y-1.5">
          <p className="text-[10px] uppercase text-tertiary-foreground">Surface</p>
          <div className="grid grid-cols-2 gap-1">
            <button
              type="button"
              aria-pressed={mounted && theme === 'light'}
              onClick={() => setTheme('light')}
              className={cn(
                'flex items-center gap-2 border px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                mounted && theme === 'light'
                  ? 'border-foreground bg-accent text-foreground'
                  : 'border-border text-muted-foreground hover:bg-accent/50 hover:text-foreground',
              )}
            >
              <span className="h-2.5 w-2.5 shrink-0 border border-border bg-[#f2f2f2]" aria-hidden="true" />
              Light
            </button>
            {DARK_CHOICES.map((d) => (
              <button
                key={d.id}
                type="button"
                aria-pressed={isDark && darkMode === d.id}
                onClick={() => setDarkMode(d.id)}
                className={cn(
                  'flex items-center gap-2 border px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  isDark && darkMode === d.id
                    ? 'border-foreground bg-accent text-foreground'
                    : 'border-border text-muted-foreground hover:bg-accent/50 hover:text-foreground',
                )}
              >
                <span className="h-2.5 w-2.5 shrink-0 border border-border" style={{ background: d.dot }} aria-hidden="true" />
                <span className="truncate">{d.label}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="space-y-1.5">
          <p className="text-[10px] uppercase text-tertiary-foreground">Accent</p>
          <div className="grid grid-cols-2 gap-1">
            {ACCENT_CHOICES.map((a) => (
              <button
                key={a.id}
                type="button"
                aria-pressed={mounted && accent === a.id}
                onClick={() => setAccent(a.id)}
                className={cn(
                  'flex items-center gap-2 border px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  mounted && accent === a.id
                    ? 'border-foreground bg-accent text-foreground'
                    : 'border-border text-muted-foreground hover:bg-accent/50 hover:text-foreground',
                )}
              >
                <span
                  className="h-2.5 w-2.5 shrink-0 border border-border"
                  style={{ background: isDark ? a.dark : a.light }}
                  aria-hidden="true"
                />
                {a.label}
              </button>
            ))}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}


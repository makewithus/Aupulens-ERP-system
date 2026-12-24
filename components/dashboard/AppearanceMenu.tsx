'use client';

import { Palette } from 'lucide-react';
import {
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import { useThemeStore, type Accent, type DarkMode } from '@/store/themeStore';

const SURFACES: { id: 'light' | DarkMode; label: string; dot: string }[] = [
  { id: 'light', label: 'Light', dot: '#F2F2F2' },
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

const keepOpen = (e: Event) => e.preventDefault();
const Dot = ({ color }: { color: string }) => (
  <span className="mr-2 h-2.5 w-2.5 shrink-0 border border-border" style={{ background: color }} aria-hidden="true" />
);

/** Light or dark surface and accent colour, inside the avatar menu (saved per user in theme-storage). */
export function AppearanceMenu() {
  const { theme, darkMode, accent, setTheme, setDarkMode, setAccent } = useThemeStore();
  const isDark = theme === 'dark';

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger className="rounded-none px-3 py-2">
        <span className="flex items-center gap-2">
          <span className="bg-muted p-1.5"><Palette className="h-3.5 w-3.5 text-muted-foreground" /></span>
          <span className="text-sm font-medium">Appearance</span>
        </span>
      </DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent className="w-48">
          <DropdownMenuLabel className="text-xs text-muted-foreground">Theme</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={isDark ? darkMode : 'light'}
            onValueChange={(v) => (v === 'light' ? setTheme('light') : setDarkMode(v as DarkMode))}
          >
            {SURFACES.map((s) => (
              <DropdownMenuRadioItem key={s.id} value={s.id} onSelect={keepOpen}><Dot color={s.dot} />{s.label}</DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="text-xs text-muted-foreground">Accent</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={accent} onValueChange={(v) => setAccent(v as Accent)}>
            {ACCENT_CHOICES.map((a) => (
              <DropdownMenuRadioItem key={a.id} value={a.id} onSelect={keepOpen}><Dot color={isDark ? a.dark : a.light} />{a.label}</DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  );
}

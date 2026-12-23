import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';

type Theme = 'light' | 'dark';
// Per-user appearance. Values must match the [data-dark] / [data-accent] rules in app/globals.css
// and the allowlist in the pre-paint script in app/layout.tsx.
export const DARK_MODES = ['midnight', 'long', 'dusk'] as const;
export const ACCENTS = ['ink', 'blue', 'teal', 'purple'] as const;
export type DarkMode = (typeof DARK_MODES)[number];
export type Accent = (typeof ACCENTS)[number];

interface ThemeStore {
  theme: Theme;
  darkMode: DarkMode;
  accent: Accent;
  toggleTheme: () => void;
  setTheme: (theme: Theme) => void;
  setDarkMode: (darkMode: DarkMode) => void;
  setAccent: (accent: Accent) => void;
}

export const useThemeStore = create<ThemeStore>()(
  persist(
    (set) => ({
      theme: 'dark',
      darkMode: 'midnight',
      accent: 'ink',
      toggleTheme: () =>
        set((state) => ({
          theme: state.theme === 'light' ? 'dark' : 'light',
        })),
      setTheme: (theme) => set({ theme }),
      // Picking a dark mode switches to dark so the choice is visible straight away.
      setDarkMode: (darkMode) => set({ darkMode, theme: 'dark' }),
      setAccent: (accent) => set({ accent }),
    }),
    {
      name: 'theme-storage',
      storage: createJSONStorage(() => localStorage),
    }
  )
);

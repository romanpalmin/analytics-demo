/**
 * Переключатель темы без мерцания (skill vue-theme-toggle-view-transitions):
 * выбор сохраняется в localStorage, переключение через startViewTransition —
 * без CSS-переходов на *, из-за которых текст и фон «разъезжаются» и чипы мигают.
 */
import { ref } from 'vue';

export type Theme = 'light' | 'dark';

const STORAGE_KEY = 'analytics-demo-theme';

export const theme = ref<Theme>('light');

function systemTheme(): Theme {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function apply(t: Theme): void {
  document.documentElement.dataset.theme = t;
}

export function initTheme(): void {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(STORAGE_KEY);
  } catch {
    /* приватное окно — живём на системной теме */
  }
  theme.value = saved === 'light' || saved === 'dark' ? saved : systemTheme();
  apply(theme.value);
}

export function toggleTheme(): void {
  const next: Theme = theme.value === 'dark' ? 'light' : 'dark';
  const change = async () => {
    theme.value = next;
    apply(next);
    await Promise.resolve();
  };
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!reduceMotion && typeof document.startViewTransition === 'function') {
    document.startViewTransition(change);
  } else {
    void change();
  }
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* нет хранилища — тема просто не переживёт перезагрузку */
  }
}

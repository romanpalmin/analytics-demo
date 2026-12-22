/** Форматирование для UI. */

export const fmtMoney = (v: number): string =>
  new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', maximumFractionDigits: 0 }).format(v);

export const fmtPct = (v: number): string => `${new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(v)}%`;

export const fmtDate = (iso: string): string => {
  const [y, m, d] = iso.split('-');
  return `${d}.${m}.${y}`;
};

export const fmtSigned = (v: number): string => (v > 0 ? `+${fmtMoney(v)}` : fmtMoney(v));

/** Тест ключевого SQL-отчёта: sql/reports.sql выполняется как есть,
 *  итоги сверяются с контрольными числами JOURNAL.md. Ловит регрессии
 *  в файле, который работодатель читает без запуска приложения. */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDb } from './helpers';
import { recalculateFifo } from '../src/core/fifo';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const reportSql = () => readFileSync(join(root, 'sql/reports.sql'), 'utf8');

interface ReportRow {
  product: string;
  marketplace: string;
  units_sold: number;
  revenue: number;
  cogs: number;
  gross_profit: number;
  gross_margin_pct: number;
  marketplace_expenses: number;
  net_profit: number;
  net_margin_pct: number;
}

function runReport(db: ReturnType<typeof makeDb>, from: string, to: string): ReportRow[] {
  // Параметры :date_from/:date_to — именованные; better-sqlite3 принимает объект.
  return db
    .prepare(reportSql())
    .all({ date_from: from, date_to: to }) as unknown as ReportRow[];
}

describe('sql/reports.sql на тестовых данных задания', () => {
  it('три строки товар·площадка с контрольными числами', () => {
    const db = makeDb();
    const rows = runReport(db, '2026-12-01', '2026-12-31');

    expect(rows).toHaveLength(3);

    const byKey = new Map(rows.map((r) => [`${r.product}·${r.marketplace}`, r]));

    const ozonA = byKey.get('Товар А·Ozon')!;
    expect(ozonA.revenue).toBe(3000);
    expect(ozonA.cogs).toBe(1800); // 800 + 1000 (списания продажи 05.12)
    expect(ozonA.gross_profit).toBe(1200);
    expect(ozonA.marketplace_expenses).toBe(550);
    expect(ozonA.net_profit).toBe(650);

    const wbA = byKey.get('Товар А·Wildberries')!;
    expect(wbA.revenue).toBe(1500);
    expect(wbA.cogs).toBe(1000);
    expect(wbA.net_profit).toBe(200);

    const ozonB = byKey.get('Товар Б·Ozon')!;
    expect(ozonB.revenue).toBe(2400);
    expect(ozonB.cogs).toBe(1200);
    expect(ozonB.net_profit).toBe(760);
  });

  it('итоги по всем строкам: 6900 / 4000 / 2900 / 1290 / 1610', () => {
    const db = makeDb();
    const rows = runReport(db, '2026-12-01', '2026-12-31');
    const sum = (k: keyof ReportRow) => rows.reduce((s, r) => s + (r[k] as number), 0);

    expect(sum('revenue')).toBe(6900);
    expect(sum('cogs')).toBe(4000);
    expect(sum('gross_profit')).toBe(2900);
    expect(sum('marketplace_expenses')).toBe(1290);
    expect(sum('net_profit')).toBe(1610);
  });

  it('маржа — число, не NULL/NaN, даже у пары без расходов или без cogs', () => {
    const db = makeDb();
    // Пара Б·WB: продажа без расходов; cogs появляется после пересчёта FIFO.
    db.prepare(
      `INSERT INTO sales (product_id, marketplace_id, sold_on, qty, unit_price)
       VALUES (2, 2, '2026-12-08', 1, 1100)`,
    ).run();
    // Пересчёт, как его делает UI после добавления продажи (await: без него
    // ассерты выполнялись бы до пересчёта — проверено ревью на итерации 2).
    recalculateFifo(db, 2);

    const rows = runReport(db, '2026-12-01', '2026-12-31');
    for (const r of rows) {
      expect(Number.isFinite(r.gross_margin_pct)).toBe(true);
      expect(Number.isFinite(r.net_margin_pct)).toBe(true);
    }
    // Новая пара Б·WB обязана получить ненулевой cogs из FIFO: без этого
    // ассерта тест проходил бы и на сломанном пересчёте (cogs 0).
    const wbB = rows.find((r) => r.product === 'Товар Б' && r.marketplace === 'Wildberries');
    expect(wbB, 'пара Б·WB должна попасть в отчёт').toBeDefined();
    expect(wbB!.cogs).toBe(600); // лот @600, единственный
    expect(wbB!.net_profit).toBe(1100 - 600);
  });

  it('фильтр по периоду: январь пуст (нет операций)', () => {
    const db = makeDb();
    const rows = runReport(db, '2027-01-01', '2027-01-31');
    expect(rows).toEqual([]);
  });

  it('расходы периода без продаж не теряются (драйвер — UNION трёх агрегатов)', () => {
    const db = makeDb();
    // Расход по паре Б·WB в январе — продаж в январе нет, но расход обязан показаться.
    db.prepare(
      `INSERT INTO expenses (marketplace_id, product_id, expense_type_id, amount, expense_date)
       VALUES (2, 2, 1, 500, '2027-01-05')`,
    ).run();
    const rows = runReport(db, '2027-01-01', '2027-01-31');
    expect(rows).toHaveLength(1);
    const only = rows[0]!;
    expect(only.marketplace_expenses).toBe(500);
    expect(only.revenue).toBe(0);
    expect(only.net_profit).toBe(-500);
    expect(only.net_margin_pct).toBe(0); // деление на нулевую выручку → 0, не NULL
  });
});

/** Контрольные числа из JOURNAL.md — эталон, посчитанный вручную. */

import { describe, it, expect } from 'vitest';
import type Database from 'better-sqlite3';
import { makeDb } from './helpers';
import { recalculateFifo, recalculateAllFifo, FifoShortageError } from '../src/core/fifo';
import { rebuildFinancialJournal } from '../src/core/seed';

type Row = Record<string, unknown>;
const get1 = (db: Database.Database, sql: string, ...params: unknown[]): Row =>
  db.prepare(sql).get(...params) as Row;
const num = (v: unknown): number => v as number;

describe('FIFO на тестовых данных задания', () => {
  it('себестоимость по контрольным числам: А 2800, Б 1200', () => {
    const db = makeDb();
    const cogs = (sku: string) =>
      num(
        get1(
          db,
          `SELECT SUM(a.allocated_qty * a.unit_cost_at_sale) AS c
             FROM sale_allocations a
             JOIN sales s ON s.id = a.sale_id
             JOIN products p ON p.id = s.product_id
            WHERE p.sku = ?`,
          sku,
        ).c,
      );

    expect(cogs('A')).toBe(2800);
    expect(cogs('B')).toBe(1200);
  });

  it('остатки: А 1 шт × 1000, Б 3 шт × 600, всего 2800', () => {
    const db = makeDb();
    const rows = db
      .prepare(
        `SELECT p.sku, SUM(pi.remaining_qty) AS qty, SUM(pi.remaining_qty * pi.unit_cost) AS value
           FROM purchase_items pi JOIN products p ON p.id = pi.product_id
          GROUP BY p.id ORDER BY p.sku`,
      )
      .all() as { sku: string; qty: number; value: number }[];

    expect(rows).toEqual([
      { sku: 'A', qty: 1, value: 1000 },
      { sku: 'B', qty: 3, value: 1800 },
    ]);
    expect(rows.reduce((s, r) => s + r.value, 0)).toBe(2800);
  });

  it('аллокация продажи 1: 1 шт из лота @800 + 1 шт из лота @1000', () => {
    const db = makeDb();
    const rows = db
      .prepare(
        `SELECT purchase_item_id AS lot, allocated_qty AS q, unit_cost_at_sale AS cost
           FROM sale_allocations WHERE sale_id = 1 ORDER BY lot`,
      )
      .all();
    expect(rows).toEqual([
      { lot: 1, q: 1, cost: 800 },
      { lot: 2, q: 1, cost: 1000 },
    ]);
  });

  it('инварианты: сумма аллокаций = qty продажи, остатки лотов корректны', () => {
    const db = makeDb();
    const bad = db
      .prepare(
        `SELECT s.id FROM sales s
          LEFT JOIN (SELECT sale_id, SUM(allocated_qty) q FROM sale_allocations GROUP BY sale_id) a
            ON a.sale_id = s.id
          WHERE COALESCE(a.q, 0) != s.qty`,
      )
      .all();
    expect(bad).toEqual([]);

    const badLots = db
      .prepare(
        `SELECT pi.id FROM purchase_items pi
          LEFT JOIN (SELECT purchase_item_id, SUM(allocated_qty) q FROM sale_allocations GROUP BY purchase_item_id) a
            ON a.purchase_item_id = pi.id
          WHERE pi.remaining_qty != pi.qty - COALESCE(a.q, 0)`,
      )
      .all();
    expect(badLots).toEqual([]);
  });
});

describe('Обновление задним числом (Д6)', () => {
  it('закупка ДО существующих продаж меняет списания и себестоимость', () => {
    const db = makeDb();

    // Дешёвая закупка А задним числом: до 01.12, 2 шт × 500
    db.prepare(
      `INSERT INTO purchases (supplier_name, purchased_on) VALUES ('Ретро', '2026-11-20')`,
    ).run();
    const purchaseId = num(get1(db, 'SELECT last_insert_rowid() AS id').id);
    db.prepare(
      `INSERT INTO purchase_items (purchase_id, product_id, qty, unit_cost, remaining_qty)
       VALUES (?, 1, 2, 500, 2)`,
    ).run(purchaseId);
    // вставка задним числом мутует только товар 1
    recalculateFifo(db, 1);

    // Новый порядок лотов: 2 шт @500 → продажа 1 (2 шт) целиком из него
    const rows = db
      .prepare(
        `SELECT pi.unit_cost, a.allocated_qty
           FROM sale_allocations a JOIN purchase_items pi ON pi.id = a.purchase_item_id
          WHERE a.sale_id = 1 ORDER BY pi.unit_cost`,
      )
      .all();
    expect(rows).toEqual([{ unit_cost: 500, allocated_qty: 2 }]);

    // FIFO по А стал: 2×500 (продажа 1) + 1×800 (продажа 2, лот @800 ещё жив)
    // = 1000 + 800 = 1800. Дешёвая заднечисловая закупка ПОНИЗИЛА себестоимость.
    const cogsA = num(
      get1(
        db,
        'SELECT SUM(a.allocated_qty * a.unit_cost_at_sale) AS c FROM sale_allocations a WHERE a.product_id = 1',
      ).c,
    );
    expect(cogsA).toBe(1800);

    // Товар Б не тронут
    const cogsB = num(
      get1(
        db,
        'SELECT SUM(a.allocated_qty * a.unit_cost_at_sale) AS c FROM sale_allocations a WHERE a.product_id = 2',
      ).c,
    );
    expect(cogsB).toBe(1200);
  });

  it('пересчёт всех товаров идемпотентен (повторный вызов не меняет числа)', () => {
    const db = makeDb();
    const snapshot = () =>
      db
        .prepare('SELECT sale_id, purchase_item_id, allocated_qty FROM sale_allocations ORDER BY sale_id, purchase_item_id')
        .all();
    const before = snapshot();
    recalculateAllFifo(db);
    recalculateAllFifo(db);
    expect(snapshot()).toEqual(before);
  });
});

describe('Финансовый журнал (Д10)', () => {
  it('журнал сходится с отчётом: выручка 6900, cogs −4000, расходы −1290', () => {
    const db = makeDb();
    const byKind = (k: string) =>
      num(get1(db, 'SELECT SUM(amount) AS s FROM financial_transactions WHERE kind = ?', k).s);

    expect(byKind('revenue')).toBe(6900);
    expect(byKind('cogs')).toBe(-4000);
    expect(byKind('marketplace_expense')).toBe(-1290);
  });

  it('пересборка журнала после правки продажи сохраняет сходимость', () => {
    const db = makeDb();
    // Добавляем продажу Б на WB — журнал устарел
    db.prepare(
      `INSERT INTO sales (product_id, marketplace_id, sold_on, qty, unit_price)
       VALUES (2, 2, '2026-12-08', 1, 1100)`,
    ).run();
    recalculateFifo(db, 2);
    rebuildFinancialJournal(db);

    const byKind = (k: string) =>
      num(get1(db, 'SELECT SUM(amount) AS s FROM financial_transactions WHERE kind = ?', k).s);
    expect(byKind('revenue')).toBe(6900 + 1100);
    // FIFO для Б: 2×600 (продажа 3) + 1×600 (новая) = 1800, cogs всего 4000+600=4600
    expect(byKind('cogs')).toBe(-4600);
  });
});

describe('Крайний случай', () => {
  it('продажа больше закупки → FifoShortageError, БД не меняется', () => {
    const db = makeDb();
    const before = num(get1(db, 'SELECT COUNT(*) AS n FROM sale_allocations').n);

    db.prepare(
      `INSERT INTO sales (product_id, marketplace_id, sold_on, qty, unit_price)
       VALUES (1, 1, '2026-12-09', 999, 1500)`,
    ).run();

    expect(() => recalculateFifo(db, 1)).toThrow(FifoShortageError);

    // ROLLBACK: аллокации и остатки не тронуты
    const after = num(get1(db, 'SELECT COUNT(*) AS n FROM sale_allocations').n);
    expect(after).toBe(before);
    const remaining = num(
      get1(db, 'SELECT remaining_qty FROM purchase_items WHERE id = 2').remaining_qty,
    );
    expect(remaining).toBe(1);
  });

  it('смена product_id у продажи не оставляет осиротевших аллокаций', () => {
    // Защита второго DELETE (sale_id IN ...): после переезда А→Б→А и ОДНОГО
    // пересчёта товара 1 у продажи остаётся ровно одна аллокация с верным
    // product_id. Финального recalculateFifo(db, 2) здесь нет намеренно:
    // он сам пересоздал бы аллокации и стёр проверяемое состояние
    // (проверено ревью мутацией на итерации 3).
    const db = makeDb();
    db.prepare('UPDATE sales SET product_id = 2 WHERE id = 2').run();
    recalculateFifo(db, 1);
    recalculateFifo(db, 2);
    db.prepare('UPDATE sales SET product_id = 1 WHERE id = 2').run();
    recalculateFifo(db, 1);

    const sale2 = db.prepare('SELECT qty FROM sales WHERE id = 2').get() as { qty: number };
    const allocSum = num(
      get1(db, 'SELECT SUM(allocated_qty) AS q FROM sale_allocations WHERE sale_id = 2').q ?? 0,
    );
    expect(allocSum).toBe(sale2.qty);

    const mismatch = db
      .prepare(
        'SELECT COUNT(*) AS n FROM sale_allocations a JOIN sales s ON s.id = a.sale_id WHERE a.product_id != s.product_id',
      )
      .get() as { n: number };
    expect(mismatch.n).toBe(0);
  });

  it('нулевые суммы не ломают журнал и не попадают в него', () => {
    // Защита WHERE ... != 0: схема разрешает закупку по 0 и расход 0,
    // журнал обязан пересобраться без ошибки и без нулевых строк.
    const db = makeDb();
    db.prepare(
      `INSERT INTO purchase_items (purchase_id, product_id, qty, unit_cost, remaining_qty)
       VALUES (3, 1, 1, 0, 1)`, // бесплатный образец — легальные по схеме данные
    ).run();
    db.prepare(
      `INSERT INTO expenses (marketplace_id, product_id, expense_type_id, amount, expense_date)
       VALUES (1, 1, 1, 0, '2026-12-09')`,
    ).run();

    expect(() => rebuildFinancialJournal(db)).not.toThrow();

    const zeroRows = num(
      get1(db, 'SELECT COUNT(*) AS n FROM financial_transactions WHERE amount = 0').n,
    );
    expect(zeroRows).toBe(0);
    // Прежние контрольные не изменились
    const revenue = num(get1(db, "SELECT SUM(amount) AS s FROM financial_transactions WHERE kind = 'revenue'").s!);
    expect(revenue).toBe(6900);
  });
});

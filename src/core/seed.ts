/**
 * Загрузка тестовых данных из data/seed.json в БД.
 * Используется локальным запуском (better-sqlite3), тестами
 * и браузерным демо (sql.js) — одна и та же логика.
 */

import type { FifoDatabase } from './fifo';
import { recalculateAllFifo } from './fifo';

export interface SeedData {
  products: { sku: string; name: string }[];
  marketplaces: { code: string; name: string }[];
  listings: { productSku: string; marketplaceCode: string; externalId: string }[];
  purchases: {
    supplierName: string;
    purchasedOn: string;
    items: { productSku: string; qty: number; unitCost: number }[];
  }[];
  sales: {
    soldOn: string;
    marketplaceCode: string;
    productSku: string;
    qty: number;
    unitPrice: number;
  }[];
  expenses: {
    marketplaceCode: string;
    productSku: string;
    type: string;
    amount: number;
    expenseDate: string;
  }[];
}

/** Залить сид в пустую БД (схема должна быть применена заранее) и пересчитать FIFO.
 *  Атомарно через SAVEPOINT (единый стиль с fifo.ts и rebuildFinancialJournal:
 *  композируется с внешней транзакцией, упавший сид не оставляет половину данных). */
export function loadSeed(db: FifoDatabase, seed: SeedData): void {
  db.run('SAVEPOINT load_seed');
  try {
    loadSeedInner(db, seed);
    db.run('RELEASE SAVEPOINT load_seed');
  } catch (e) {
    db.run('ROLLBACK TO SAVEPOINT load_seed');
    db.run('RELEASE SAVEPOINT load_seed');
    throw e;
  }
}

function loadSeedInner(db: FifoDatabase, seed: SeedData): void {
  const productIds = new Map<string, number>();
  for (const p of seed.products) {
    db.run('INSERT INTO products (sku, name) VALUES (?, ?)', [p.sku, p.name]);
    productIds.set(p.sku, lastId(db));
  }

  const mpIds = new Map<string, number>();
  for (const m of seed.marketplaces) {
    db.run('INSERT INTO marketplaces (code, name) VALUES (?, ?)', [m.code, m.name]);
    mpIds.set(m.code, lastId(db));
  }

  for (const l of seed.listings) {
    db.run(
      `INSERT INTO marketplace_listings (product_id, marketplace_id, external_id)
       VALUES (?, ?, ?)`,
      [productIds.get(l.productSku), mpIds.get(l.marketplaceCode), l.externalId],
    );
  }

  for (const pu of seed.purchases) {
    db.run('INSERT INTO purchases (supplier_name, purchased_on) VALUES (?, ?)', [
      pu.supplierName,
      pu.purchasedOn,
    ]);
    const purchaseId = lastId(db);
    for (const it of pu.items) {
      db.run(
        `INSERT INTO purchase_items (purchase_id, product_id, qty, unit_cost, remaining_qty)
         VALUES (?, ?, ?, ?, ?)`,
        [purchaseId, productIds.get(it.productSku), it.qty, it.unitCost, it.qty],
      );
    }
  }

  for (const s of seed.sales) {
    // listing_id в сиде не задаём — он нужен только при интеграции с API площадок;
    // UNIQUE (product, marketplace) позволяет восстановить листинг при необходимости.
    db.run(
      `INSERT INTO sales (product_id, marketplace_id, sold_on, qty, unit_price)
       VALUES (?, ?, ?, ?, ?)`,
      [productIds.get(s.productSku), mpIds.get(s.marketplaceCode), s.soldOn, s.qty, s.unitPrice],
    );
  }

  const typeIds = new Map<string, number>();
  const seedTypes = [...new Set(seed.expenses.map((e) => e.type))];
  for (const code of seedTypes) {
    db.run('INSERT INTO expense_types (code, name) VALUES (?, ?)', [code, code]);
    typeIds.set(code, lastId(db)); // фактический id, не «1..N подряд»
  }

  for (const e of seed.expenses) {
    db.run(
      `INSERT INTO expenses (marketplace_id, product_id, expense_type_id, amount, expense_date)
       VALUES (?, ?, ?, ?, ?)`,
      [mpIds.get(e.marketplaceCode), productIds.get(e.productSku), typeIds.get(e.type), e.amount, e.expenseDate],
    );
  }

  // Сначала FIFO (аллокации), потом журнал: cogs-записи строятся из sale_allocations.
  recalculateAllFifo(db);
  rebuildFinancialJournal(db);
}

/**
 * Пересобрать финансовый журнал из фактов (после массовых операций).
 * В прототипе журнал ведётся транзакционно; эта функция — для импорта
 * и восстановления целостности.
 */
export function rebuildFinancialJournal(db: FifoDatabase): void {
  // SAVEPOINT, а не BEGIN: вызывается и внутри loadSeed (который уже
  // в транзакции), и самостоятельно. Стиль тот же, что в fifo.ts.
  db.run('SAVEPOINT rebuild_journal');
  try {
    db.run('DELETE FROM financial_transactions');

    // Нулевые суммы (закупка по 0, бесплатный расход — схема их разрешает)
    // в журнал не попадают: CHECK amount != 0 трактовал бы их как битые данные,
    // а финансово они пусты. Правило: журнал — только реальные движения денег.
    db.run(
      `INSERT INTO financial_transactions (kind, amount, occurred_on, source_type, source_id, product_id, marketplace_id)
       SELECT 'purchase', -(pi.qty * pi.unit_cost), pu.purchased_on, 'purchase_item', pi.id, pi.product_id, NULL
         FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
        WHERE pi.qty * pi.unit_cost != 0`,
    );

    db.run(
      `INSERT INTO financial_transactions (kind, amount, occurred_on, source_type, source_id, product_id, marketplace_id)
       SELECT 'revenue', s.qty * s.unit_price, s.sold_on, 'sale', s.id, s.product_id, s.marketplace_id
         FROM sales s
        WHERE s.qty * s.unit_price != 0`,
    );

    db.run(
      `INSERT INTO financial_transactions (kind, amount, occurred_on, source_type, source_id, product_id, marketplace_id)
       SELECT 'cogs', -SUM(a.allocated_qty * a.unit_cost_at_sale), s.sold_on, 'sale', s.id, s.product_id, s.marketplace_id
         FROM sales s JOIN sale_allocations a ON a.sale_id = s.id
        GROUP BY s.id
       HAVING SUM(a.allocated_qty * a.unit_cost_at_sale) != 0`,
    );

    db.run(
      `INSERT INTO financial_transactions (kind, amount, occurred_on, source_type, source_id, product_id, marketplace_id)
       SELECT 'marketplace_expense', -e.amount, e.expense_date, 'expense', e.id, e.product_id, e.marketplace_id
         FROM expenses e
        WHERE e.amount != 0`,
    );

    db.run('RELEASE SAVEPOINT rebuild_journal');
  } catch (err) {
    db.run('ROLLBACK TO SAVEPOINT rebuild_journal');
    db.run('RELEASE SAVEPOINT rebuild_journal');
    throw err;
  }
}

function lastId(db: FifoDatabase): number {
  const rows = db.all<{ id: number }>('SELECT last_insert_rowid() AS id');
  const row = rows[0];
  if (!row) throw new Error('last_insert_rowid() не вернул строку');
  return row.id;
}

/**
 * FIFO-движок: пересчёт списаний по одному товару.
 *
 * Материализованная модель (Д2): таблицы stock_lots (purchase_items)
 * и sale_allocations пересчитываются целиком по затронутому товару
 * после любой мутации закупок или продаж. Это делает вставку задним
 * числом (Д6) тривиальной: пересчитали товар — данные снова сходятся.
 *
 * Порядок списания: (дата закупки, id закупки, id позиции) —
 * детерминированный, не зависит от порядка вставки строк.
 */

export interface FifoDatabase {
  /** Выполнить SQL без результата. */
  run(sql: string, params?: unknown[]): void;
  /** Выполнить SQL и вернуть все строки. */
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): T[];
}

/**
 * Полный пересчёт FIFO для одного товара:
 *   1) remaining_qty всех его лотов сбрасывается к qty;
 *   2) его аллокации удаляются;
 *   3) продажи товара сортируются по (sold_on, id), лоты —
 *      по (purchased_on, purchase_id, purchase_item_id);
 *   4) каждая продажа списывает лоты по порядку до полного qty.
 *
 * Возвращает число списанных единиц (для тестов/логов).
 * Бросает ошибку, если продаж больше, чем есть на складе, —
 * отрицательные остатки в финансовой системе недопустимы.
 *
 * Атомарность через SAVEPOINT, а не BEGIN: вызов допустим и внутри
 * внешней транзакции (композиция «вставить продажу + пересчитать»
 * в блоке 3), и как самостоятельная операция.
 */
export function recalculateFifo(db: FifoDatabase, productId: number): number {
  const sp = `fifo_${productId}`;
  db.run(`SAVEPOINT ${sp}`);
  try {
    db.run('DELETE FROM sale_allocations WHERE product_id = ?', [productId]);
    db.run('DELETE FROM sale_allocations WHERE sale_id IN (SELECT id FROM sales WHERE product_id = ?)', [productId]);
    db.run(
      'UPDATE purchase_items SET remaining_qty = qty WHERE product_id = ?',
      [productId],
    );

    const sales = db.all<{ id: number; qty: number }>(
      `SELECT id, qty FROM sales
        WHERE product_id = ?
        ORDER BY sold_on, id`,
      [productId],
    );

    // Лоты в памяти: перечитываем остаток локально, чтобы не гонять
    // UPDATE на каждое частичное списание.
    const lots = db.all<{
      id: number;
      qty: number;
      unit_cost: number;
      remaining: number;
    }>(
      `SELECT pi.id,
              pi.qty,
              pi.unit_cost,
              pi.qty AS remaining
         FROM purchase_items pi
        WHERE pi.product_id = ?
        ORDER BY pi.id`,
      [productId],
    );
    // Порядок лотов — по дате закупки, затем по id (детерминированно);
    // для этого подтягиваем дату закупки отдельным запросом-картой.
    const lotOrder = db.all<{ id: number; purchased_on: string; purchase_id: number }>(
      `SELECT pi.id, pu.purchased_on, pi.purchase_id
         FROM purchase_items pi
         JOIN purchases pu ON pu.id = pi.purchase_id
        WHERE pi.product_id = ?`,
      [productId],
    );
    const orderByLot = new Map(
      lotOrder.map((r) => [r.id, [r.purchased_on, r.purchase_id] as const]),
    );
    lots.sort((a, b) => {
      const oa = orderByLot.get(a.id)!;
      const ob = orderByLot.get(b.id)!;
      return (
        oa[0].localeCompare(ob[0]) ||
        oa[1] - ob[1] ||
        a.id - b.id
      );
    });

    let lotIdx = 0;
    let allocatedTotal = 0;

    for (const sale of sales) {
      let need = sale.qty;
      while (need > 0) {
        const lot = lots[lotIdx];
        if (!lot) {
          throw new FifoShortageError(
            `Недостаточно закупленного товара (id=${productId}) ` +
              `для продажи #${sale.id}: не хватает ${need} шт.`,
          );
        }
        const take = Math.min(lot.remaining, need);
        if (take > 0) {
          db.run(
            `INSERT INTO sale_allocations
               (sale_id, purchase_item_id, product_id, allocated_qty, unit_cost_at_sale)
             VALUES (?, ?, ?, ?, ?)`,
            [sale.id, lot.id, productId, take, lot.unit_cost],
          );
          lot.remaining -= take;
          need -= take;
          allocatedTotal += take;
        }
        if (lot.remaining === 0) lotIdx++;
      }
    }

    for (const lot of lots) {
      db.run('UPDATE purchase_items SET remaining_qty = ? WHERE id = ?', [
        lot.remaining,
        lot.id,
      ]);
    }

    db.run(`RELEASE SAVEPOINT ${sp}`);
    return allocatedTotal;
  } catch (e) {
    db.run(`ROLLBACK TO SAVEPOINT ${sp}`);
    db.run(`RELEASE SAVEPOINT ${sp}`);
    throw e;
  }
}

/** Продаж больше, чем закуплено: финансовые показатели были бы лживыми. */
export class FifoShortageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FifoShortageError';
  }
}

/**
 * Пересчитать все товары, у которых есть продажи или закупки.
 * Вызывается после массовых операций (импорт, сброс к сиду).
 * Каждый товар — в своём SAVEPOINT; если у одного товара продаж
 * больше, чем закупок, ошибка уходит наружу, но товары, где всё
 * сошлось, уже сохранены (осознанный выбор: частично годный импорт
 * лучше потери всего пересчёта на одном битом товаре).
 */
export function recalculateAllFifo(db: FifoDatabase): void {
  const ids = db.all<{ id: number }>(
    `SELECT id FROM products
      WHERE id IN (SELECT DISTINCT product_id FROM purchase_items)
         OR id IN (SELECT DISTINCT product_id FROM sales)`,
  );
  for (const { id } of ids) recalculateFifo(db, id);
}

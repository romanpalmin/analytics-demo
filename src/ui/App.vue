<script setup lang="ts">
/**
 * Утренний экран собственника (ТЗ: «открывает систему утром и хочет за несколько
 * минут понять»: сколько заработали / какие товары приносят прибыль / где расходы /
 * сколько денег в остатках / из каких операций сложился показатель).
 *
 * Слои сверху вниз: сводка → разбивка по товарам и площадкам → операции →
 * детализация расчёта (аллокации FIFO) по клику на строку отчёта.
 */
import { computed, onMounted, ref } from 'vue';
import { WasmDb, afterMutation, recalculateAllFifo } from './wasmDb';
import { loadSeed } from '../core/seed';
import { transactMutation } from './mutations';
import { saveDump, loadDump, clearDump, persistenceAvailable } from './persistence';
import { theme, toggleTheme } from './theme';
import { fmtMoney, fmtPct, fmtDate, fmtSigned } from './format';
import schema from '../../sql/schema.sql?raw';
import seedJson from '../../data/seed.json';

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
interface Operation {
  id: number;
  kind: 'purchase' | 'sale';
  date: string;
  product: string;
  marketplace?: string;
  qty: number;
  price: number;
  total: number;
}
interface AllocationRow {
  sale_date: string;
  product: string;
  marketplace: string;
  sale_qty: number;
  sale_price: number;
  lot_date: string;
  unit_cost: number;
  allocated_qty: number;
  cost_total: number;
}

const db = ref<WasmDb | null>(null);
const ready = ref(false);
const persistent = ref(persistenceAvailable);
const notice = ref('');

const dateFrom = ref('2026-12-01');
const dateTo = ref('2026-12-31');

const report = ref<ReportRow[]>([]);
const operations = ref<Operation[]>([]);
const stock = ref<{ product: string; qty: number; value: number }[]>([]);
const detail = ref<AllocationRow[]>([]);
const detailTitle = ref('');

const totals = computed(() => {
  const t = { revenue: 0, cogs: 0, gross: 0, expenses: 0, net: 0, stock: 0 };
  for (const r of report.value) {
    t.revenue += r.revenue;
    t.cogs += r.cogs;
    t.gross += r.gross_profit;
    t.expenses += r.marketplace_expenses;
    t.net += r.net_profit;
  }
  t.stock = stock.value.reduce((s, r) => s + r.value, 0);
  return t;
});

const topProducts = computed(() => {
  // Прибыль по товарам независимо от площадки — вопрос «какие товары приносят прибыль»
  const byProduct = new Map<string, number>();
  for (const r of report.value) byProduct.set(r.product, (byProduct.get(r.product) ?? 0) + r.net_profit);
  return [...byProduct.entries()].sort((a, b) => b[1] - a[1]);
});

const topExpenses = computed(() => {
  // «Где наиболее высокие расходы»: сумма расходов по товару·площадке, убывание
  return report.value
    .filter((r) => r.marketplace_expenses > 0)
    .map((r) => ({ where: `${r.product} · ${r.marketplace}`, amount: r.marketplace_expenses }))
    .sort((a, b) => b.amount - a.amount);
});

async function refresh() {
  if (!db.value) return;
  const sql = await import('../../sql/reports.sql?raw');
  report.value = db.value.all<ReportRow>(sql.default, [dateFrom.value, dateTo.value]).map((r) => ({
    ...r,
  }));
  stock.value = db.value.all(
    `SELECT p.name AS product, SUM(pi.remaining_qty) AS qty, SUM(pi.remaining_qty * pi.unit_cost) AS value
       FROM purchase_items pi JOIN products p ON p.id = pi.product_id
      WHERE pi.remaining_qty > 0
      GROUP BY p.id ORDER BY value DESC`,
  );
  // Операции фильтруются по периоду — раздел называется «Операции за период»
  operations.value = [
    ...db.value.all<Operation>(
      `SELECT 'purchase' AS kind, pu.purchased_on AS date, pr.name AS product,
              '' AS marketplace, pi.qty AS qty, pi.unit_cost AS price,
              pi.qty * pi.unit_cost AS total, pi.id AS id
         FROM purchase_items pi
         JOIN purchases pu ON pu.id = pi.purchase_id
         JOIN products pr ON pr.id = pi.product_id
        WHERE pu.purchased_on BETWEEN ? AND ?`,
      [dateFrom.value, dateTo.value],
    ),
    ...db.value.all<Operation>(
      `SELECT 'sale' AS kind, s.sold_on AS date, pr.name AS product,
              m.name AS marketplace, s.qty AS qty, s.unit_price AS price,
              s.qty * s.unit_price AS total, s.id AS id
         FROM sales s
         JOIN products pr ON pr.id = s.product_id
         JOIN marketplaces m ON m.id = s.marketplace_id
        WHERE s.sold_on BETWEEN ? AND ?`,
      [dateFrom.value, dateTo.value],
    ),
  ].sort((a, b) => a.date.localeCompare(b.date));
  // Детализация от старого периода не должна висеть под новым (иначе отчёт
  // противоречит сам себе: строки нет, а расшифровка есть)
  if (detail.value.length > 0) {
    const stillThere = report.value.some(
      (r) => `${r.product} · ${r.marketplace}` === detailTitle.value,
    );
    if (!stillThere) {
      detail.value = [];
      detailTitle.value = '';
    }
  }
  await persist();
}

async function persist() {
  if (!db.value || !persistent.value) return;
  try {
    await saveDump(db.value.export());
  } catch {
    persistent.value = false;
  }
}

function showDetail(row: ReportRow) {
  if (!db.value) return;
  // Детализация: из каких лотов сложился cogs конкретной пары товар·площадка
  detail.value = db.value.all<AllocationRow>(
    `SELECT s.sold_on AS sale_date, p.name AS product, m.name AS marketplace,
            s.qty AS sale_qty, s.unit_price AS sale_price,
            pu.purchased_on AS lot_date, pi.unit_cost AS unit_cost,
            a.allocated_qty AS allocated_qty,
            a.allocated_qty * a.unit_cost_at_sale AS cost_total
       FROM sale_allocations a
       JOIN sales s ON s.id = a.sale_id
       JOIN products p ON p.id = s.product_id
       JOIN marketplaces m ON m.id = s.marketplace_id
       JOIN purchase_items pi ON pi.id = a.purchase_item_id
       JOIN purchases pu ON pu.id = pi.purchase_id
      WHERE s.sold_on BETWEEN ? AND ?
        AND p.name = ? AND m.name = ?
      ORDER BY s.sold_on, pu.purchased_on`,
    [dateFrom.value, dateTo.value, row.product, row.marketplace],
  );
  detailTitle.value = `${row.product} · ${row.marketplace}`;
}

async function addSale(e: Event) {
  const form = e.target as HTMLFormElement;
  const fd = new FormData(form);
  if (!db.value) return;
  try {
    const productId = Number(fd.get('product_id'));
    transactMutation(db.value, () => {
      db.value!.run(
        `INSERT INTO sales (product_id, marketplace_id, sold_on, qty, unit_price)
         VALUES (?, ?, ?, ?, ?)`,
        [
          productId,
          Number(fd.get('marketplace_id')),
          String(fd.get('date')),
          Number(fd.get('qty')),
          Number(fd.get('price')),
        ],
      );
      afterMutation(db.value!, productId);
    });
    notice.value = 'Продажа добавлена, показатели пересчитаны';
    form.reset();
    await refresh();
  } catch (err) {
    notice.value = `Ошибка: ${(err as Error).message}`;
    await refresh(); // перерисовать из БД: состояние после отката
  }
}

async function addPurchase(e: Event) {
  const form = e.target as HTMLFormElement;
  const fd = new FormData(form);
  if (!db.value) return;
  try {
    const productId = Number(fd.get('product_id'));
    transactMutation(db.value, () => {
      db.value!.run('INSERT INTO purchases (supplier_name, purchased_on) VALUES (?, ?)', [
        String(fd.get('supplier') || 'Поставщик'),
        String(fd.get('date')),
      ]);
      const purchaseId = db.value!.all<{ id: number }>('SELECT last_insert_rowid() AS id')[0]!.id;
      const qty = Number(fd.get('qty'));
      db.value!.run(
        `INSERT INTO purchase_items (purchase_id, product_id, qty, unit_cost, remaining_qty)
         VALUES (?, ?, ?, ?, ?)`,
        [purchaseId, productId, qty, Number(fd.get('cost')), qty],
      );
      afterMutation(db.value!, productId);
    });
    notice.value = 'Поступление добавлено, показатели пересчитаны';
    form.reset();
    await refresh();
  } catch (err) {
    notice.value = `Ошибка: ${(err as Error).message}`;
    await refresh();
  }
}

async function resetToSeed() {
  if (!db.value) return;
  db.value.run('DELETE FROM sale_allocations');
  db.value.run('DELETE FROM financial_transactions');
  db.value.run('DELETE FROM expenses');
  db.value.run('DELETE FROM returns');
  db.value.run('DELETE FROM sales');
  db.value.run('DELETE FROM purchase_items');
  db.value.run('DELETE FROM purchases');
  db.value.run('DELETE FROM marketplace_listings');
  db.value.run('DELETE FROM expense_types');
  db.value.run('DELETE FROM marketplaces');
  db.value.run('DELETE FROM products');
  loadSeed(db.value, structuredClone(seedJson) as never);
  recalculateAllFifo(db.value);
  detail.value = [];
  notice.value = 'Данные сброшены к тестовым';
  await refresh();
}

onMounted(async () => {
  db.value = await (async () => {
    if (persistent.value) {
      try {
        const dump = await loadDump();
        if (dump) {
          const restored = await WasmDb.createFromDump(dump);
          // Проверяем, что дамп живой: простой запрос. Битый дамп (урезанный
          // файл, случайные байты) может открыться, но не отвечать — тогда
          // сеем заново, иначе пользователь получит пустой экран навсегда.
          restored.all('SELECT COUNT(*) AS n FROM products');
          notice.value = 'Данные восстановлены из прошлого сеанса';
          return restored;
        }
      } catch {
        try {
          await clearDump();
        } catch {
          /* ignore */
        }
        notice.value = 'Локальная копия повреждена — данные сброшены к тестовым';
      }
    }
    const fresh = await WasmDb.create(schema);
    loadSeed(fresh, structuredClone(seedJson) as never);
    return fresh;
  })();
  ready.value = true;
  await refresh();
});
</script>

<template>
  <main class="wrap">
    <header class="head">
      <h1>Управленческая аналитика</h1>
      <div class="head-controls">
        <div class="period">
          <label>с <input type="date" v-model="dateFrom" @change="refresh" /></label>
          <label>по <input type="date" v-model="dateTo" @change="refresh" /></label>
          <button class="ghost" @click="resetToSeed">Сбросить к тестовым данным</button>
        </div>
        <button
          class="ghost icon-btn"
          :aria-label="theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'"
          :title="theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'"
          @click="toggleTheme"
        >
          <!-- солнце в тёмной теме (переключает на светлую), луна в светлой -->
          <svg v-if="theme === 'dark'" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
          </svg>
          <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
          </svg>
        </button>
      </div>
    </header>

    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="!persistent" class="warning">
      Постоянное хранение недоступно (приватное окно?) — изменения живут до перезагрузки.
    </p>

    <template v-if="ready">
      <!-- 1. Сводка: сколько заработали, где деньги в остатках -->
      <section class="cards">
        <div class="card primary">
          <span class="card-label">Чистая прибыль за период</span>
          <span class="card-value">{{ fmtMoney(totals.net) }}</span>
          <span class="card-sub">выручка {{ fmtMoney(totals.revenue) }} − себестоимость {{ fmtMoney(totals.cogs) }} − расходы {{ fmtMoney(totals.expenses) }}</span>
        </div>
        <div class="card">
          <span class="card-label">Валовая прибыль</span>
          <span class="card-value">{{ fmtMoney(totals.gross) }}</span>
          <span class="card-sub">до расходов маркетплейсов</span>
        </div>
        <div class="card">
          <span class="card-label">Деньги в остатках</span>
          <span class="card-value">{{ fmtMoney(totals.stock) }}</span>
          <span class="card-sub">себестоимость непроданного</span>
        </div>
      </section>

      <!-- 2. Прибыль по товарам и где расходы -->
      <section class="two-col">
        <div class="panel">
          <h2>Какие товары приносят прибыль</h2>
          <div class="scroll"><table>
            <thead><tr><th>Товар</th><th class="num">Чистая прибыль</th></tr></thead>
            <tbody>
              <tr v-for="[name, profit] in topProducts" :key="name">
                <td>{{ name }}</td>
                <td class="num" :class="profit < 0 ? 'neg' : 'pos'">{{ fmtSigned(profit) }}</td>
              </tr>
            </tbody>
          </table></div>
        </div>
        <div class="panel">
          <h2>Где наиболее высокие расходы</h2>
          <div class="scroll"><table>
            <thead><tr><th>Товар · площадка</th><th class="num">Расходы</th></tr></thead>
            <tbody>
              <tr v-for="r in topExpenses" :key="r.where">
                <td>{{ r.where }}</td>
                <td class="num neg">{{ fmtMoney(r.amount) }}</td>
              </tr>
            </tbody>
          </table></div>
        </div>
      </section>

      <!-- Остатки товаров: пункт ТЗ «видеть остатки товаров и их стоимость» -->
      <section class="panel">
        <h2>Остатки товаров</h2>
        <div class="scroll"><table>
          <thead><tr><th>Товар</th><th class="num">Количество</th><th class="num">Стоимость</th></tr></thead>
          <tbody>
            <tr v-for="r in stock" :key="r.product">
              <td>{{ r.product }}</td>
              <td class="num">{{ r.qty }}</td>
              <td class="num">{{ fmtMoney(r.value) }}</td>
            </tr>
          </tbody>
        </table></div>
      </section>

      <!-- 3. Отчёт по товарам и площадкам (клик — детализация) -->
      <section class="panel">
        <h2>Прибыль по товарам и площадкам <small>(клик по строке — детализация расчёта)</small></h2>
        <div class="scroll"><table class="report">
          <thead>
            <tr>
              <th>Товар</th><th>Площадка</th>
              <th class="num">Продано</th><th class="num">Выручка</th>
              <th class="num">Себестоимость</th><th class="num">Валовая</th>
              <th class="num">Маржа</th><th class="num">Расходы</th>
              <th class="num">Чистая</th><th class="num">Ч. маржа</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in report" :key="r.product + r.marketplace" @click="showDetail(r)" class="clickable" :title="'Детализация: ' + r.product + ' · ' + r.marketplace">
              <td>{{ r.product }}</td><td>{{ r.marketplace }}</td>
              <td class="num">{{ r.units_sold }}</td>
              <td class="num">{{ fmtMoney(r.revenue) }}</td>
              <td class="num">{{ fmtMoney(r.cogs) }}</td>
              <td class="num">{{ fmtMoney(r.gross_profit) }}</td>
              <td class="num">{{ fmtPct(r.gross_margin_pct) }}</td>
              <td class="num neg">{{ fmtMoney(r.marketplace_expenses) }}</td>
              <td class="num" :class="r.net_profit < 0 ? 'neg' : 'pos'">{{ fmtMoney(r.net_profit) }}</td>
              <td class="num">{{ fmtPct(r.net_margin_pct) }}</td>
            </tr>
          </tbody>
        </table></div>
      </section>

      <!-- 4. Детализация расчёта -->
      <section v-if="detailTitle" class="panel">
        <h2>Детализация: {{ detailTitle }} <small>(из каких лотов FIFO сложилась себестоимость)</small></h2>
        <div class="scroll"><table>
          <thead>
            <tr>
              <th>Дата продажи</th><th>Площадка</th>
              <th class="num">Продано</th><th class="num">Цена</th>
              <th>Лот закупки</th><th class="num">Себест. ед.</th>
              <th class="num">Взято из лота</th><th class="num">Стоимость</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(d, i) in detail" :key="i">
              <td>{{ fmtDate(d.sale_date) }}</td><td>{{ d.marketplace }}</td>
              <td class="num">{{ d.sale_qty }}</td><td class="num">{{ fmtMoney(d.sale_price) }}</td>
              <td>{{ fmtDate(d.lot_date) }}</td><td class="num">{{ fmtMoney(d.unit_cost) }}</td>
              <td class="num">{{ d.allocated_qty }}</td>
              <td class="num">{{ fmtMoney(d.cost_total) }}</td>
            </tr>
          </tbody>
        </table></div>
      </section>

      <!-- 5. Операции -->
      <section class="panel">
        <h2>Операции за период</h2>
        <div class="scroll"><table>
          <thead>
            <tr><th>Дата</th><th>Тип</th><th>Товар</th><th>Площадка</th><th class="num">Кол-во</th><th class="num">Цена</th><th class="num">Сумма</th></tr>
          </thead>
          <tbody>
            <tr v-for="op in operations" :key="op.kind + op.id">
              <td>{{ fmtDate(op.date) }}</td>
              <td>{{ op.kind === 'purchase' ? 'Поступление' : 'Продажа' }}</td>
              <td>{{ op.product }}</td>
              <td>{{ op.marketplace || '—' }}</td>
              <td class="num">{{ op.qty }}</td>
              <td class="num">{{ fmtMoney(op.price) }}</td>
              <td class="num">{{ fmtMoney(op.total) }}</td>
            </tr>
          </tbody>
        </table></div>
      </section>

      <!-- 6. Добавление операций -->
      <section class="two-col">
        <form class="panel" @submit.prevent="addPurchase">
          <h2>Новое поступление</h2>
          <label>Дата <input name="date" type="date" required /></label>
          <label>Товар
            <select name="product_id" required>
              <option v-for="p in db!.all('SELECT id, name FROM products')" :key="String(p.id)" :value="p.id">{{ p.name }}</option>
            </select>
          </label>
          <label>Кол-во <input name="qty" type="number" min="1" required /></label>
          <label>Цена за единицу, ₽ <input name="cost" type="number" min="0" step="0.01" required /></label>
          <label>Поставщик <input name="supplier" placeholder="необязательно" /></label>
          <button type="submit">Добавить поступление</button>
        </form>
        <form class="panel" @submit.prevent="addSale">
          <h2>Новая продажа</h2>
          <label>Дата <input name="date" type="date" required /></label>
          <label>Товар
            <select name="product_id" required>
              <option v-for="p in db!.all('SELECT id, name FROM products')" :key="String(p.id)" :value="p.id">{{ p.name }}</option>
            </select>
          </label>
          <label>Площадка
            <select name="marketplace_id" required>
              <option v-for="m in db!.all('SELECT id, name FROM marketplaces')" :key="String(m.id)" :value="m.id">{{ m.name }}</option>
            </select>
          </label>
          <label>Кол-во <input name="qty" type="number" min="1" required /></label>
          <label>Цена за единицу, ₽ <input name="price" type="number" min="0" step="0.01" required /></label>
          <button type="submit">Добавить продажу</button>
        </form>
      </section>
    </template>
    <p v-else>Загрузка…</p>
  </main>
</template>

<style>
:root {
  color-scheme: light;
  --bg: #f6f7f9;
  --panel: #ffffff;
  --text: #1a2233;
  --muted: #6b7686;
  --line: #e3e7ee;
  --accent: #2f6fed;
  --pos: #1a7f4b;
  --neg: #c23a3a;
}
:root[data-theme='dark'] {
  color-scheme: dark;
  --bg: #14181f; --panel: #1d232c; --text: #e8ecf2; --muted: #94a0b0; --line: #2c3542;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme='light']):not([data-theme='dark']) {
    --bg: #14181f; --panel: #1d232c; --text: #e8ecf2; --muted: #94a0b0; --line: #2c3542;
  }
}
/* Переключение темы через View Transition API: без transition на *,
   иначе текст и фон анимируются в разные стороны и чипы мигают */
::view-transition-old(root),
::view-transition-new(root) {
  animation-duration: 0.35s;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 system-ui, -apple-system, sans-serif; }
.wrap { max-width: 1080px; margin: 0 auto; padding: 24px 16px 64px; }
.head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; }
.head-controls { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
h1 { font-size: 20px; margin: 0; }
h2 { font-size: 15px; margin: 0 0 12px; }
h2 small { color: var(--muted); font-weight: 400; }
.period { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
/* «с/по» в строку с инпутом: глобальный label ниже — колонкой (для форм),
   а в периоде он давал неравномерную разметку */
.period label { flex-direction: row; align-items: center; gap: 6px; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; margin: 16px 0; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; display: flex; flex-direction: column; gap: 4px; }
.card.primary { border-color: var(--accent); }
.card-label { color: var(--muted); font-size: 12px; }
.card-value { font-size: 26px; font-weight: 650; }
.card-sub { color: var(--muted); font-size: 12px; }
.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
@media (max-width: 800px) { .two-col { grid-template-columns: 1fr; } }
.panel { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 16px; margin: 12px 0; }
.scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 6px 8px; border-bottom: 1px solid var(--line); text-align: left; white-space: nowrap; }
th { color: var(--muted); font-weight: 500; font-size: 12px; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.pos { color: var(--pos); }
.neg { color: var(--neg); }
.clickable { cursor: pointer; }
.clickable:hover { background: color-mix(in srgb, var(--accent) 7%, transparent); }
.notice { background: color-mix(in srgb, var(--pos) 12%, transparent); border: 1px solid var(--pos); border-radius: 8px; padding: 8px 12px; }
.warning { background: color-mix(in srgb, #c28a2a 12%, transparent); border: 1px solid #c28a2a; border-radius: 8px; padding: 8px 12px; }
form.panel { display: flex; flex-direction: column; gap: 8px; }
label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: var(--muted); }
input, select { padding: 7px 9px; border: 1px solid var(--line); border-radius: 7px; background: var(--bg); color: var(--text); font: inherit; }
button { padding: 8px 14px; border: none; border-radius: 7px; background: var(--accent); color: #fff; font: inherit; cursor: pointer; }
button.ghost { background: transparent; color: var(--muted); border: 1px solid var(--line); }
button.icon-btn { display: inline-flex; align-items: center; justify-content: center; padding: 8px; }
button.icon-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
input[type='date'] { color-scheme: inherit; }
</style>

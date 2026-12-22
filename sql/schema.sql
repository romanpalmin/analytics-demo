-- ============================================================
-- Схема БД: прототип управленческой аналитики для e-commerce
-- SQLite. Одна схема используется и в браузере (sql.js WASM),
-- и локально (better-sqlite3) — единственный источник истины.
--
-- Принцип: операции (закупки, продажи, расходы) — факты;
-- stock_lots + sale_allocations — материализованный FIFO;
-- financial_transactions — единый журнал для отчётности.
-- ============================================================

PRAGMA foreign_keys = ON;

-- ------------------------------------------------------------
-- Справочники
-- ------------------------------------------------------------

-- Товары. Один товар — одна строка; различия площадок живут
-- в marketplace_listings, а не в этой таблице.
CREATE TABLE products (
    id          INTEGER PRIMARY KEY,
    sku         TEXT    NOT NULL UNIQUE,
    name        TEXT    NOT NULL
);

-- Площадки (Ozon, Wildberries, ...). Справочник, а не enum:
-- новый маркетплейс — строка, а не миграция.
CREATE TABLE marketplaces (
    id   INTEGER PRIMARY KEY,
    code TEXT    NOT NULL UNIQUE,   -- 'ozon', 'wb'
    name TEXT    NOT NULL
);

-- Идентификаторы одного товара на разных площадках.
-- Задание: «на разных маркетплейсах у одного товара могут быть
-- разные идентификаторы» — поэтому отдельная таблица, а не
-- колонки ozon_sku/wb_sku: третий маркетплейс = строка, не ALTER.
CREATE TABLE marketplace_listings (
    id            INTEGER PRIMARY KEY,
    product_id    INTEGER NOT NULL REFERENCES products(id),
    marketplace_id INTEGER NOT NULL REFERENCES marketplaces(id),
    external_id   TEXT    NOT NULL,             -- SKU/артикул площадки
    UNIQUE (marketplace_id, external_id),
    UNIQUE (product_id, marketplace_id)         -- один товар — один листинг на площадке
);

-- ------------------------------------------------------------
-- Закупки
-- ------------------------------------------------------------

CREATE TABLE purchases (
    id            INTEGER PRIMARY KEY,
    supplier_name TEXT,
    purchased_on  TEXT    NOT NULL,              -- ISO дата
    created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Позиция закупки = лот FIFO. unit_cost — цена ЗА ЕДИНИЦУ (Д3).
-- remaining_qty — сколько штук лота ещё не продано; 0 после
-- полного списания. Списание идёт в порядке (purchased_on, id).
CREATE TABLE purchase_items (
    id           INTEGER PRIMARY KEY,
    purchase_id  INTEGER NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
    product_id   INTEGER NOT NULL REFERENCES products(id),
    qty          INTEGER NOT NULL CHECK (qty > 0),
    unit_cost    REAL    NOT NULL CHECK (unit_cost >= 0),
    remaining_qty INTEGER NOT NULL CHECK (remaining_qty >= 0),  -- остаток лота
    CHECK (remaining_qty <= qty)
);

CREATE INDEX idx_purchase_items_product_date
    ON purchase_items (product_id, purchase_id);

CREATE INDEX idx_purchases_date ON purchases (purchased_on);

-- ------------------------------------------------------------
-- Продажи
-- ------------------------------------------------------------

CREATE TABLE sales (
    id             INTEGER PRIMARY KEY,
    product_id     INTEGER NOT NULL REFERENCES products(id),
    marketplace_id INTEGER NOT NULL REFERENCES marketplaces(id),
    listing_id     INTEGER REFERENCES marketplace_listings(id), -- каким артикулом продано
    sold_on        TEXT    NOT NULL,
    qty            INTEGER NOT NULL CHECK (qty > 0),
    unit_price     REAL    NOT NULL CHECK (unit_price >= 0),
    created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_sales_date ON sales (sold_on);
CREATE INDEX idx_sales_product ON sales (product_id, sold_on);
CREATE INDEX idx_sales_marketplace ON sales (marketplace_id, sold_on);

-- ------------------------------------------------------------
-- FIFO: материализованные списания (Д2)
-- ------------------------------------------------------------
-- Какая продажа сколько взяла из какого лота.
-- Пересчитывается целиком по затронутому товару функцией
-- recalculateFifo(productId) при любой мутации закупок/продаж —
-- это и есть ответ на «данные обновляются задним числом».
-- Инварианты (проверяются тестами):
--   SUM(allocated_qty) по продаже = sales.qty
--   SUM(allocated_qty) по лоту  <= purchase_items.qty
--   remaining_qty лота = qty - SUM(allocated_qty по лоту)
CREATE TABLE sale_allocations (
    id                INTEGER PRIMARY KEY,
    sale_id           INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    purchase_item_id  INTEGER NOT NULL REFERENCES purchase_items(id),
    product_id        INTEGER NOT NULL REFERENCES products(id),
    allocated_qty     INTEGER NOT NULL CHECK (allocated_qty > 0),
    unit_cost_at_sale REAL    NOT NULL,   -- unit_cost лота на момент списания (история цен)
    UNIQUE (sale_id, purchase_item_id)
);

CREATE INDEX idx_allocations_sale ON sale_allocations (sale_id);
CREATE INDEX idx_allocations_lot ON sale_allocations (purchase_item_id);

-- ------------------------------------------------------------
-- Возвраты (Д5: в схеме заложены, в интерфейсе прототипа не реализованы)
-- ------------------------------------------------------------
-- Возврат продажи: товар возвращается на склад и восстанавливает
-- remaining_qty лота, из которого был списан (по той же цене
-- unit_cost_at_sale из sale_allocations), после чего пересчёт FIFO.
CREATE TABLE returns (
    id          INTEGER PRIMARY KEY,
    sale_id     INTEGER NOT NULL REFERENCES sales(id),
    qty         INTEGER NOT NULL CHECK (qty > 0),
    returned_on TEXT    NOT NULL,
    reason      TEXT
);

-- ------------------------------------------------------------
-- Расходы площадок (Д4)
-- ------------------------------------------------------------
-- Комиссия, логистика, реклама. Тип — справочник, чтобы новый вид
-- расхода (хранение, эквайринг) добавлялся строкой.
-- Дата: в исходных данных задания её нет; вносим expense_date,
-- по умолчанию = дата соответствующей продажи (Д4).
CREATE TABLE expense_types (
    id   INTEGER PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,   -- 'commission', 'logistics', 'advertising'
    name TEXT NOT NULL
);

CREATE TABLE expenses (
    id             INTEGER PRIMARY KEY,
    marketplace_id INTEGER NOT NULL REFERENCES marketplaces(id),
    product_id     INTEGER NOT NULL REFERENCES products(id),
    expense_type_id INTEGER NOT NULL REFERENCES expense_types(id),
    amount         REAL    NOT NULL CHECK (amount >= 0),
    expense_date   TEXT    NOT NULL
);

CREATE INDEX idx_expenses_date ON expenses (expense_date);
CREATE INDEX idx_expenses_product_mp ON expenses (product_id, marketplace_id);

-- ------------------------------------------------------------
-- Единый финансовый журнал (Д10)
-- ------------------------------------------------------------
-- Каждая операция системы отражается записью здесь: закупка —
-- outflow, продажа — inflow (выручка) и cost (себестоимость),
-- расход площадки — outflow. Отчётность строится из этого журнала,
-- а не из трёх разрозненных таблиц; сверка «журнал = отчёт» — тест.
CREATE TABLE financial_transactions (
    id          INTEGER PRIMARY KEY,
    kind        TEXT    NOT NULL CHECK (kind IN ('revenue', 'cogs', 'purchase', 'marketplace_expense')),
    amount      REAL    NOT NULL CHECK (amount != 0),
    occurred_on TEXT    NOT NULL,
    source_type TEXT    NOT NULL,   -- 'sale' | 'purchase_item' | 'expense'
    source_id   INTEGER NOT NULL,
    product_id  INTEGER REFERENCES products(id),
    marketplace_id INTEGER REFERENCES marketplaces(id)
);

CREATE INDEX idx_ft_date ON financial_transactions (occurred_on);
CREATE INDEX idx_ft_source ON financial_transactions (source_type, source_id);

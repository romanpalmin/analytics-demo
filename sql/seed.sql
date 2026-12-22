-- ============================================================
-- Тестовые данные задания (дословно из ТЗ) в SQLite.
-- Используется для локального запуска (better-sqlite3) и тестов.
-- В браузерном демо тот же сид живёт в data/seed.json.
--
-- Контрольные числа (проверены вручную, см. JOURNAL.md):
--   выручка 6900 / себестоимость FIFO 4000 / валовая 2900
--   расходы 1290 / чистая прибыль 1610 / в остатках 2800
-- ============================================================

PRAGMA foreign_keys = ON;

INSERT INTO products (id, sku, name) VALUES
  (1, 'A', 'Товар А'),
  (2, 'B', 'Товар Б');

INSERT INTO marketplaces (id, code, name) VALUES
  (1, 'ozon', 'Ozon'),
  (2, 'wb',   'Wildberries');

-- Разные идентификаторы одного товара на разных площадках (условие ТЗ)
INSERT INTO marketplace_listings (id, product_id, marketplace_id, external_id) VALUES
  (1, 1, 1, 'OZ-100001'),
  (2, 1, 2, 'WB-200001'),
  (3, 2, 1, 'OZ-100002'),
  (4, 2, 2, 'WB-200002');

-- Закупки: один товар закупается несколько раз по разным ценам (условие ТЗ)
INSERT INTO purchases (id, supplier_name, purchased_on) VALUES
  (1, 'Поставщик 1', '2026-12-01'),
  (2, 'Поставщик 1', '2026-12-03'),
  (3, 'Поставщик 2', '2026-12-04');

-- unit_cost — цена за единицу (Д3). remaining_qty = qty до продаж.
INSERT INTO purchase_items (id, purchase_id, product_id, qty, unit_cost, remaining_qty) VALUES
  (1, 1, 1, 1, 800,  1),   -- А: 1 шт × 800
  (2, 2, 1, 3, 1000, 3),   -- А: 3 шт × 1000
  (3, 3, 2, 5, 600,  5);   -- Б: 5 шт × 600

INSERT INTO sales (id, product_id, marketplace_id, listing_id, sold_on, qty, unit_price) VALUES
  (1, 1, 1, 1, '2026-12-05', 2, 1500),   -- А, Ozon
  (2, 1, 2, 2, '2026-12-06', 1, 1500),   -- А, WB
  (3, 2, 1, 3, '2026-12-07', 2, 1200);   -- Б, Ozon

-- FIFO-списания — заполняются recalculateFifo(), здесь — ожидаемый
-- результат для сид-данных:
--   продажа 1 (А, 2 шт): лот 1 → 1 шт @800, лот 2 → 1 шт @1000
--   продажа 2 (А, 1 шт): лот 2 → 1 шт @1000
--   продажа 3 (Б, 2 шт): лот 3 → 2 шт @600
INSERT INTO sale_allocations (id, sale_id, purchase_item_id, product_id, allocated_qty, unit_cost_at_sale) VALUES
  (1, 1, 1, 1, 1, 800),
  (2, 1, 2, 1, 1, 1000),
  (3, 2, 2, 1, 1, 1000),
  (4, 3, 3, 2, 2, 600);

UPDATE purchase_items SET remaining_qty = 0 WHERE id IN (1);
UPDATE purchase_items SET remaining_qty = 1 WHERE id = 2;  -- 3 − 2 = 1 шт × 1000
UPDATE purchase_items SET remaining_qty = 3 WHERE id = 3;  -- 5 − 2 = 3 шт × 600

-- Расходы относятся к указанным продажам (ТЗ); дата = дата продажи (Д4)
INSERT INTO expense_types (id, code, name) VALUES
  (1, 'commission',  'Комиссия'),
  (2, 'logistics',   'Логистика'),
  (3, 'advertising', 'Реклама');

INSERT INTO expenses (id, marketplace_id, product_id, expense_type_id, amount, expense_date) VALUES
  (1, 1, 1, 1, 300, '2026-12-05'),   -- Ozon, А, комиссия
  (2, 1, 1, 2, 100, '2026-12-05'),   -- Ozon, А, логистика
  (3, 1, 1, 3, 150, '2026-12-05'),   -- Ozon, А, реклама
  (4, 2, 1, 1, 150, '2026-12-06'),   -- WB, А, комиссия
  (5, 2, 1, 2, 50,  '2026-12-06'),   -- WB, А, логистика
  (6, 2, 1, 3, 100, '2026-12-06'),   -- WB, А, реклама
  (7, 1, 2, 1, 240, '2026-12-07'),   -- Ozon, Б, комиссия
  (8, 1, 2, 2, 120, '2026-12-07'),   -- Ozon, Б, логистика
  (9, 1, 2, 3, 80,  '2026-12-07');   -- Ozon, Б, реклама

-- Единый финансовый журнал (Д10): та же информация слоем для отчётности.
INSERT INTO financial_transactions (id, kind, amount, occurred_on, source_type, source_id, product_id, marketplace_id) VALUES
  -- закупки (outflow отрицательной суммой)
  (1,  'purchase', -800, '2026-12-01', 'purchase_item', 1, 1, NULL),
  (2,  'purchase', -3000, '2026-12-03', 'purchase_item', 2, 1, NULL),
  (3,  'purchase', -3000, '2026-12-04', 'purchase_item', 3, 2, NULL),
  -- выручка продаж
  (4,  'revenue', 3000, '2026-12-05', 'sale', 1, 1, 1),
  (5,  'revenue', 1500, '2026-12-06', 'sale', 2, 1, 2),
  (6,  'revenue', 2400, '2026-12-07', 'sale', 3, 2, 1),
  -- себестоимость реализованных товаров (FIFO)
  (7,  'cogs', -1800, '2026-12-05', 'sale', 1, 1, 1),   -- 800 + 1000
  (8,  'cogs', -1000, '2026-12-06', 'sale', 2, 1, 2),   -- 1000
  (9,  'cogs', -1200, '2026-12-07', 'sale', 3, 2, 1),   -- 600 × 2
  -- расходы площадок
  (10, 'marketplace_expense', -550, '2026-12-05', 'expense', 1, 1, 1),
  (11, 'marketplace_expense', -300, '2026-12-06', 'expense', 4, 1, 2),
  (12, 'marketplace_expense', -440, '2026-12-07', 'expense', 7, 2, 1);

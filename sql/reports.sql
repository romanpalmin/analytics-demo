-- ============================================================
-- Ключевой SQL-запрос отчётности (требование ТЗ: минимум один).
-- Отчёт «прибыль по товару и площадке за период».
--
-- Источник истины — материализованный FIFO (sale_allocations):
-- себестоимость продажи = SUM(allocated_qty * unit_cost_at_sale).
-- Единый журнал financial_transactions используется для сверки.
--
-- Драйвер — UNION трёх агрегатов (продажи, cogs, расходы): пара
-- «товар·площадка» попадает в отчёт, даже если за период у неё
-- только расходы и нет продаж (иначе отчёт молча терял бы расходы
-- периода — проверено ревью на расходе без продажи).
--
-- Данные для проверки (тестовые из ТЗ, период 2026-12-01..31):
--   Ozon · А: выручка 3000, cogs 1800, валовая 1200, расходы 550, чистая 650
--   WB   · А: выручка 1500, cogs 1000, валовая 500, расходы 300, чистая 200
--   Ozon · Б: выручка 2400, cogs 1200, валовая 1200, расходы 440, чистая 760
--   ИТОГО:    выручка 6900, cogs 4000, валовая 2900, расходы 1290, чистая 1610
-- (Разбивка cogs по площадкам: Ozon 05.12 списал 800+1000=1800,
--  WB 06.12 — 1000; итого по товару А 2800. Проверено тестом.)
-- ============================================================

WITH sales_agg AS (
    SELECT
        s.product_id,
        s.marketplace_id,
        SUM(s.qty)                       AS units_sold,
        SUM(s.qty * s.unit_price)        AS revenue
    FROM sales s
    WHERE s.sold_on BETWEEN :date_from AND :date_to
    GROUP BY s.product_id, s.marketplace_id
),
cogs_agg AS (
    SELECT
        s.product_id,
        s.marketplace_id,
        SUM(a.allocated_qty * a.unit_cost_at_sale) AS cogs
    FROM sales s
    JOIN sale_allocations a ON a.sale_id = s.id
    WHERE s.sold_on BETWEEN :date_from AND :date_to
    GROUP BY s.product_id, s.marketplace_id
),
expenses_agg AS (
    SELECT
        e.product_id,
        e.marketplace_id,
        SUM(e.amount) AS expenses
    FROM expenses e
    WHERE e.expense_date BETWEEN :date_from AND :date_to
    GROUP BY e.product_id, e.marketplace_id
),
-- Полный драйвер: каждая пара «товар·площадка», у которой в периоде
-- есть хотя бы продажа, себестоимость или расход.
driver AS (
    SELECT product_id, marketplace_id FROM sales_agg
    UNION
    SELECT product_id, marketplace_id FROM cogs_agg
    UNION
    SELECT product_id, marketplace_id FROM expenses_agg
)
SELECT
    p.name                                        AS product,
    m.name                                        AS marketplace,
    COALESCE(sa.units_sold, 0)                    AS units_sold,
    COALESCE(sa.revenue, 0)                       AS revenue,
    COALESCE(c.cogs, 0)                           AS cogs,
    COALESCE(sa.revenue, 0) - COALESCE(c.cogs, 0) AS gross_profit,
    ROUND(
        CASE WHEN COALESCE(sa.revenue, 0) = 0
             THEN 0
             ELSE 100.0 * (sa.revenue - COALESCE(c.cogs, 0)) / sa.revenue END
    , 1)                                          AS gross_margin_pct,
    COALESCE(e.expenses, 0)                       AS marketplace_expenses,
    COALESCE(sa.revenue, 0) - COALESCE(c.cogs, 0)
        - COALESCE(e.expenses, 0)                 AS net_profit,
    ROUND(
        CASE WHEN COALESCE(sa.revenue, 0) = 0
             THEN 0
             ELSE 100.0 * (sa.revenue - COALESCE(c.cogs, 0) - COALESCE(e.expenses, 0)) / sa.revenue END
    , 1)                                          AS net_margin_pct
FROM driver d
JOIN products p        ON p.id = d.product_id
JOIN marketplaces m    ON m.id = d.marketplace_id
LEFT JOIN sales_agg sa     ON sa.product_id = d.product_id
                          AND sa.marketplace_id = d.marketplace_id
LEFT JOIN cogs_agg c       ON c.product_id = d.product_id
                          AND c.marketplace_id = d.marketplace_id
LEFT JOIN expenses_agg e   ON e.product_id = d.product_id
                          AND e.marketplace_id = d.marketplace_id
ORDER BY net_profit DESC;

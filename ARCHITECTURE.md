# Архитектура

## Общая схема

```mermaid
flowchart LR
    subgraph browser ["Браузер (стенд)"]
        UI["Vue 3 UI<br/>App.vue: сводка, отчёт,<br/>операции, формы"]
        DBW["sql.js (SQLite → WASM)<br/> FifoDatabase { run, all }"]
        IDX[("IndexedDB<br/>дамп БД")]
        UI <--> DBW
        DBW -- "export() после мутаций" --> IDX
    end

    subgraph core ["Ядро логики"]
        FIFO["fifo.ts<br/>recalculateFifo(productId)<br/>материализованные sale_allocations"]
        SEED["seed.ts<br/>loadSeed, rebuildFinancialJournal"]
    end

    subgraph node ["Node (тесты, локально)"]
        TST["vitest + better-sqlite3<br/>тот же интерфейс FifoDatabase"]
    end

    SCHEMA["sql/schema.sql<br/>единая схема (10 таблиц)"]
    REPORTS["sql/reports.sql<br/>отчёт товар×площадка (CTE + UNION)"]
    SEEDJ["data/seed.json<br/>тестовые данные задания"]

    SCHEMA --> DBW
    SCHEMA --> TST
    REPORTS --> UI
    SEEDJ --> SEED
    FIFO --> DBW
    FIFO --> TST
    SEED --> DBW
```

Ядро логики рантайм-независимо: **одно ядро, два рантайма SQLite**: better-sqlite3 в тестах
(Node) и sql.js (WASM) в браузере реализуют один интерфейс `FifoDatabase { run, all }`,
схема — один файл `sql/schema.sql`. Логика (`src/core/`) не знает, под каким рантаймом
работает, поэтому тесты гоняют ровно тот код, который исполняется на стенде.

## Данные: материализованный FIFO

Себестоимость продаж не пересчитывается на лету — списания фиксируются в таблице
`sale_allocations` (какая продажа сколько взяла из какого закупочного лота), у лотов
есть `remaining_qty`. Отсюда:

- детализация «из каких лотов сложилась себестоимость» — один SELECT из аллокаций;
- вставка задним числом = `recalculateFifo(productId)` по одному товару, не перепроведение
  всей истории;
- финансовый журнал `financial_transactions` собирается отдельно (`rebuildFinancialJournal`)
  и сверяется с отчётом тестом.

## ER-диаграмма схемы БД

![ER-диаграмма схемы БД](diagrams/er-diagram.png)

<details>
<summary>Mermaid-исходник (GitHub рендерит сам)</summary>

```mermaid
erDiagram
    products ||--o{ marketplace_listings : "листинги"
    marketplaces ||--o{ marketplace_listings : "листинги"
    products ||--o{ purchase_items : "лоты закупок"
    purchases ||--o{ purchase_items : "состав закупки"
    products ||--o{ sales : "продажи"
    marketplaces ||--o{ sales : "продажи"
    marketplace_listings |o--o{ sales : "каким артикулом"
    sales ||--o{ sale_allocations : "списания FIFO"
    purchase_items ||--o{ sale_allocations : "из какого лота"
    products ||--o{ sale_allocations : "денормализация товара"
    sales ||--o{ returns : "возвраты"
    marketplaces ||--o{ expenses : "расходы"
    products ||--o{ expenses : "расходы"
    expense_types ||--o{ expenses : "тип расхода"
    products |o--o{ financial_transactions : "финжурнал"
    marketplaces |o--o{ financial_transactions : "финжурнал"

    products {
        INTEGER id PK
        TEXT name UK
    }
    marketplaces {
        INTEGER id PK
        TEXT name UK
    }
    marketplace_listings {
        INTEGER id PK
        INTEGER product_id FK
        INTEGER marketplace_id FK
        TEXT external_id "артикул на площадке"
    }
    purchases {
        INTEGER id PK
        TEXT supplier_name "nullable"
        TEXT purchased_on
    }
    purchase_items {
        INTEGER id PK
        INTEGER purchase_id FK
        INTEGER product_id FK
        INTEGER qty "штук в лоте"
        REAL unit_cost "цена за единицу"
        INTEGER remaining_qty "остаток лота"
    }
    sales {
        INTEGER id PK
        INTEGER product_id FK
        INTEGER marketplace_id FK
        INTEGER listing_id FK "nullable"
        TEXT sold_on
        INTEGER qty
        REAL unit_price
    }
    sale_allocations {
        INTEGER id PK
        INTEGER sale_id FK
        INTEGER purchase_item_id FK
        INTEGER product_id FK
        INTEGER allocated_qty
        REAL unit_cost_at_sale "цена лота на момент продажи"
    }
    returns {
        INTEGER id PK
        INTEGER sale_id FK
        INTEGER qty
        TEXT return_date
    }
    expense_types {
        INTEGER id PK
        TEXT name UK "комиссия, логистика, реклама"
    }
    expenses {
        INTEGER id PK
        INTEGER marketplace_id FK
        INTEGER product_id FK
        INTEGER expense_type_id FK
        REAL amount
        TEXT expense_date "дата продажи, к которой отнесён"
    }
    financial_transactions {
        INTEGER id PK
        TEXT source_type "purchase_item, sale, expense"
        INTEGER source_id
        TEXT kind "revenue, cogs, expense"
        REAL amount
        TEXT occurred_on
        INTEGER product_id FK "nullable"
        INTEGER marketplace_id FK "nullable"
    }
```

</details>

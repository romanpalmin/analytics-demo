/**
 * SQLite-WASM (sql.js): тот же интерфейс FifoDatabase, что у better-sqlite3
 * в тестах и локальном запуске. Схема одна (sql/schema.sql) — это страховка
 * от расхождения двух рантаймов (Д1).
 */

import initSqlJs, { type Database as SqlJsDatabase, type SqlJsStatic } from 'sql.js';
// Единственный нужный wasm-файл как URL-ассет: Vite кладёт его в dist/assets
// и подставляет хеш-ссылку. Импорт каталога node_modules целиком (прежний
// new URL('../../node_modules/sql.js/dist', …)) раздувал dist до 29 МБ —
// Vite копировал ВСЕ варианты сборок sql.js (asm/debug/worker/zip).
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url';
import { recalculateAllFifo, recalculateFifo, type FifoDatabase } from '../core/fifo';
import { rebuildFinancialJournal } from '../core/seed';

let sqlJsPromise: Promise<SqlJsStatic> | null = null;

function loadSqlJs(): Promise<SqlJsStatic> {
  if (!sqlJsPromise) {
    sqlJsPromise = initSqlJs({
      locateFile: () => wasmUrl,
    }) as unknown as Promise<SqlJsStatic>;
  }
  return sqlJsPromise;
}

export class WasmDb implements FifoDatabase {
  private constructor(private raw: SqlJsDatabase) {}

  static async create(schemaSql: string): Promise<WasmDb> {
    const SQL = await loadSqlJs();
    const raw = new SQL.Database();
    raw.exec(schemaSql);
    return new WasmDb(raw);
  }

  run(sql: string, params: unknown[] = []): void {
    // Всегда через prepare — семантика единообразна с better-sqlite3
    // (exec для параметризованного DML имел бы другую семантику экранирования).
    const stmt = this.raw.prepare(sql);
    try {
      if (params.length > 0) stmt.bind(params as (string | number | null)[]);
      stmt.step();
    } finally {
      stmt.free();
    }
  }

  all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
    const stmt = this.raw.prepare(sql);
    try {
      if (params.length > 0) stmt.bind(params as (string | number | null)[]);
      const rows: T[] = [];
      while (stmt.step()) rows.push(stmt.getAsObject() as T);
      return rows;
    } finally {
      stmt.free();
    }
  }

  /** Дамп БД (Uint8Array) — для IndexedDB-персистентности (Д7). */
  export(): Uint8Array {
    return this.raw.export();
  }

  /** Загрузить дамп обратно (после получения из IndexedDB). */
  static async createFromDump(dump: Uint8Array): Promise<WasmDb> {
    const SQL = await loadSqlJs();
    const raw = new SQL.Database(dump);
    // PRAGMA foreign_keys не хранится в дампе: соединение из дампа поднимается
    // без защиты схемы (блокер ревью блока 3). Включаем явно.
    raw.exec('PRAGMA foreign_keys = ON;');
    return new WasmDb(raw);
  }
}

/** Пересчёт после мутации из UI: FIFO по товару + журнал. Одна функция на все случаи. */
export function afterMutation(db: FifoDatabase, productId: number): void {
  recalculateFifo(db, productId);
  rebuildFinancialJournal(db);
}

export { recalculateAllFifo };

/** Тестовая БД: чистая схема + сид на каждый тест. */

import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadSeed, type SeedData } from '../src/core/seed';
import type { FifoDatabase } from '../src/core/fifo';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export function schemaSql(): string {
  return readFileSync(join(root, 'sql/schema.sql'), 'utf8');
}

export function seedJson(): SeedData {
  return JSON.parse(readFileSync(join(root, 'data/seed.json'), 'utf8'));
}

/** Новая in-memory БД со схемой и сидом задания, адаптированная к интерфейсу FifoDatabase. */
export function makeDb(): Database.Database & FifoDatabase {
  const raw = new Database(':memory:');
  const db = raw as unknown as Database.Database & FifoDatabase;
  db.run = (sql: string, params?: unknown[]) => {
    // exec — для DDL без параметров; prepare().run — для параметризованных DML
    if (params === undefined) raw.exec(sql);
    else raw.prepare(sql).run(...params);
  };
  db.all = <T>(sql: string, params?: unknown[]): T[] =>
    (params === undefined ? raw.prepare(sql).all() : raw.prepare(sql).all(...params)) as T[];
  db.exec(schemaSql());
  loadSeed(db, seedJson());
  return db;
}

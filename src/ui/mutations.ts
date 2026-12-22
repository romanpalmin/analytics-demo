/**
 * Операционный примитив UI: атомарная мутация через SAVEPOINT.
 * Вынесен из App.vue — <script setup> не допускает export, а примитив
 * нужен и блоку 4 (импорт операций / API-мок). Место — рядом с
 * afterMutation по смыслу: обе функции — «как UI меняет данные».
 */

import type { FifoDatabase } from '../core/fifo';

/**
 * Мутация из UI атомарна: INSERT + пересчёт FIFO + журнал в одном SAVEPOINT.
 * Без этого неудавшаяся мутация (продажа без складского покрытия) оставляла
 * бы строку в БД — финансово ложные данные, которые потом уезжали бы в дамп
 * (блокер ревью блока 3, итерация 1).
 */
export function transactMutation(db: FifoDatabase, fn: () => void): void {
  db.run('SAVEPOINT ui_mutation');
  try {
    fn();
    db.run('RELEASE SAVEPOINT ui_mutation');
  } catch (e) {
    db.run('ROLLBACK TO SAVEPOINT ui_mutation');
    db.run('RELEASE SAVEPOINT ui_mutation');
    throw e;
  }
}

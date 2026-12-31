import { createHash } from 'node:crypto';
import type { Knex } from 'knex';

export class IdempotencyConflictError extends Error {
  readonly code = 'IDEMPOTENCY_CONFLICT';
}
export async function withImportReceipt<S, T>(conn: Knex, input: { userId: string; operation: string; key: string; payload: unknown }, prepare: () => Promise<S>, run: (trx: Knex.Transaction, snapshot: S) => Promise<T>) {
  const canonical = JSON.stringify(input.payload, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  const hash = createHash('sha256').update(canonical).digest('hex');
  const identity = { user_id: input.userId, operation: input.operation, key: input.key };
  function replay(row: { hash: string; result: string }): T {
    if (row.hash !== hash) throw new IdempotencyConflictError('Key already used for another import.');
    return JSON.parse(row.result) as T;
  }
  const existing = await conn('planner_import_receipts').where(identity).first();
  if (existing) return replay(existing);
  const snapshot = await prepare();
  return conn.transaction(async trx => {
    const inserted = await trx('planner_import_receipts').insert({ ...identity, hash }).onConflict(['user_id','operation','key']).ignore().returning('key');
    if (!inserted.length) {
      const row = await trx('planner_import_receipts').where(identity).first();
      return replay(row);
    }
    const result = await run(trx, snapshot);
    await trx('planner_import_receipts').where(identity).update({ result: JSON.stringify(result) });
    return result;
  });
}

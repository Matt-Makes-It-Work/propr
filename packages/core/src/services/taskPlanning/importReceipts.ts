import { createHash } from 'node:crypto';
import type { Knex } from 'knex';

export class IdempotencyConflictError extends Error {
  readonly code = 'IDEMPOTENCY_CONFLICT';
}
export async function withImportReceipt<T>(conn: Knex, input: { userId: string; operation: string; key: string; payload: unknown }, run: (trx: Knex.Transaction) => Promise<T>) {
  const canonical = JSON.stringify(input.payload, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  const hash = createHash('sha256').update(canonical).digest('hex');
  const identity = { user_id: input.userId, operation: input.operation, key: input.key };
  return conn.transaction(async trx => {
    const inserted = await trx('planner_import_receipts').insert({ ...identity, hash }).onConflict(['user_id','operation','key']).ignore().returning('key');
    if (!inserted.length) {
      const row = await trx('planner_import_receipts').where(identity).first();
      if (row.hash !== hash) throw new IdempotencyConflictError('Key already used for another import.');
      return JSON.parse(row.result) as T;
    }
    const result = await run(trx);
    await trx('planner_import_receipts').where(identity).update({ result: JSON.stringify(result) });
    return result;
  });
}

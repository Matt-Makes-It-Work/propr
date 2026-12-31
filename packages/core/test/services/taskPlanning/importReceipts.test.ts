import assert from 'node:assert/strict';
import { test } from 'node:test';
import knex from 'knex';
import { withImportReceipt, IdempotencyConflictError } from '../../../src/services/taskPlanning/importReceipts.js';

test('receipt canonicalization, rollback and caller isolation', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await (await import('../../../src/db/migrations/20261231083000_planner_import_receipts.js')).up(db);
  const input = {userId:'u',operation:'import',key:'key',payload:{ settings:{a:1,b:2} }};
  await assert.rejects(withImportReceipt(db,input,async () => undefined, async () => { throw new Error('failed'); }));
  assert.deepEqual(await db('planner_import_receipts'),[]);
  await withImportReceipt(db,input,async () => undefined, async () => 'first');
  assert.equal(await withImportReceipt(db,{...input,payload:{settings:{b:2,a:1}}},async () => undefined, async () => 'second'),'first');
  await assert.rejects(withImportReceipt(db,{...input,payload:{}},async () => undefined, async () => 'second'),IdempotencyConflictError);
  assert.equal(await withImportReceipt(db,{...input,userId:'other'},async () => undefined, async () => 'second'),'second');
});

test('a receipt committed during preparation settles the pending import', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await (await import('../../../src/db/migrations/20261231083000_planner_import_receipts.js')).up(db);

  for (const matching of [true, false]) {
    const input = { userId: 'u', operation: 'import', key: String(matching), payload: 1 };
    const pending = withImportReceipt(db, input, async () => {
      await withImportReceipt(db, { ...input, payload: matching ? 1 : 2 }, async () => undefined, async () => 'winner');
    }, async () => assert.fail('Only the receipt owner may persist'));
    if (matching) assert.equal(await pending, 'winner');
    else await assert.rejects(pending, IdempotencyConflictError);
  }
});

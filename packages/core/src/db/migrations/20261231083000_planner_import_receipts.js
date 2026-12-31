export async function up(knex) {
  await knex.schema.createTable('planner_import_receipts', table => {
    for (const column of ['user_id', 'operation', 'key', 'hash']) table.text(column).notNullable();
    table.text('result');
    table.primary(['user_id', 'operation', 'key']);
  });
}
export async function down(knex) {
  await knex.schema.dropTable('planner_import_receipts');
}

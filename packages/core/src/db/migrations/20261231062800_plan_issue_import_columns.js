export async function up(knex) {
  await knex.schema.alterTable('plan_issues', table => {
    table.text('import_disposition').nullable();
    table.text('skip_reason').nullable();
    table.text('external_blockers').nullable();
    table.boolean('dependency_read_complete').nullable();
  });
}
export async function down(knex) {
  await knex.schema.alterTable('plan_issues', table => table.dropColumns('import_disposition', 'skip_reason', 'external_blockers', 'dependency_read_complete'));
}

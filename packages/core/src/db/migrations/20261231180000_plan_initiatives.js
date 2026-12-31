export async function up(knex) {
  await knex.schema.createTable('plan_initiatives', t => {
    t.string('id').primary();
    for (const key of ['repository', 'name', 'integration_branch', 'target_branch', 'created_by']) t.text(key).notNullable();
    t.integer('root_issue').notNullable();
    t.enum('status', ['imported', 'running', 'landed', 'merged', 'closed', 'abandoned']).notNullable().defaultTo('imported');
    t.string('active_root_key').unique();
    t.integer('initiative_pr_number');
    t.boolean('initiative_pr_is_draft');
    t.boolean('landed_notification_owed').notNullable().defaultTo(false);
    t.json('execution_settings');
    t.string('start_claim');
    t.bigInteger('start_claim_until');
    t.timestamps(true, true);
  });
  await knex.raw('CREATE UNIQUE INDEX plan_initiatives_active_branch ON plan_initiatives (lower(repository), integration_branch) WHERE active_root_key IS NOT NULL');
  await knex.schema.createTable('plan_initiative_members', t => {
    t.string('id').primary();
    t.string('initiative_id').notNullable().references('id').inTable('plan_initiatives').onDelete('CASCADE');
    t.string('draft_id').unique();
    t.json('adoption');
    t.text('name').notNullable();
    t.string('group_key').notNullable();
    t.integer('epic_issue');
    t.integer('position').notNullable();
    t.boolean('already_done').notNullable();
    t.enum('start_outcome', ['started', 'waiting', 'refused']);
    t.json('start_detail_json');
    t.timestamp('started_at');
    t.unique(['initiative_id', 'position']);
  });
}
export async function down(knex) {
  await knex.schema.dropTable('plan_initiative_members');
  await knex.schema.dropTable('plan_initiatives');
}

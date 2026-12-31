export async function up(knex) {
  await knex.schema.createTable('reviewed_plan_dispatches', table => {
    table.string('repository').notNullable();
    table.integer('issue').notNullable();
    table.string('branch').notNullable();
    table.integer('pr');
    table.text('checkpoint').notNullable();
    table.primary(['repository', 'issue']);
    table.unique(['repository', 'pr']);
  });
  // Earlier durable jobs already own their plan ref and PR. Index the latest
  // checkpoint per issue so a relabel after upgrading can adopt a held run.
  await knex.raw(`
    INSERT INTO reviewed_plan_dispatches(repository, issue, branch, pr, checkpoint)
    SELECT json_extract(plan, '$.repository'), json_extract(plan, '$.issue'),
           json_extract(plan, '$.branch'), json_extract(plan, '$.pr'), plan
      FROM (
        SELECT json_extract(j.runtime_payload, '$.reviewedPlan') AS plan,
               row_number() OVER (PARTITION BY json_extract(j.runtime_payload, '$.reviewedPlan.repository'),
                   json_extract(j.runtime_payload, '$.reviewedPlan.issue') ORDER BY a.generation DESC) AS newest
          FROM issue_dispatch_jobs j
          JOIN issue_dispatch_attempts a ON a.id = j.dispatch_id
         WHERE j.kind = 'parent' AND json_type(j.runtime_payload, '$.reviewedPlan') = 'object'
      )
     WHERE newest = 1
  `);
}

export async function down(knex) {
  await knex.schema.dropTable('reviewed_plan_dispatches');
}

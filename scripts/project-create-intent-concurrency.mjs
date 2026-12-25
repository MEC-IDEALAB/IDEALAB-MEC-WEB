import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// Runs only inside db-runtime's disposable PostgreSQL cluster.
export async function checkProjectCreateIntentConcurrency(sql) {
  const actor = '00000000-0000-4000-8000-000000000007';
  const marker = 'project_create_race_' + randomUUID().replaceAll('-', '');
  const tag = 'create_intent_' + randomUUID().replaceAll('-', '').slice(0, 12);
  const command = () => randomUUID();
  const payload = title => `jsonb_build_object('kind','create','title','${title}',` +
    "'description','Disposable two-session project-create fixture.','visibility','private')";

  async function waitForSession(application, waitType) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const result = await sql(`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE application_name='${application}' AND state='active'
          AND wait_event_type='${waitType}'
      );`);
      if (result.stdout.trim() === 't') return;
      await delay(25);
    }
    assert.fail(`Did not observe ${application} waiting on ${waitType}`);
  }

  const observe = request => request.then(
    value => ({ ok: true, value }),
    error => ({ ok: false, error }),
  );
  const state = async () => {
    const result = await sql(`SET ROLE authenticated;
      SET request.jwt.claim.sub='${actor}';
      SELECT public.get_own_project_create_intent_v1();`);
    return JSON.parse(result.stdout.trim());
  };
  const createAnchor = async (id, title) => {
    const result = await sql(`BEGIN;
      SET LOCAL ROLE authenticated;
      SET LOCAL request.jwt.claim.sub='${actor}';
      SELECT (public.mutate_project_v1(${payload(title)},'${id}',
        (public.get_own_project_create_intent_v1()->>'generation')::bigint)->>'status');
      COMMIT;`);
    assert(result.stdout.trim().endsWith('saved'), 'anchor create saves with the current server generation');
  };

  const first = command();
  await createAnchor(first, `${marker}_ack_wins`);
  const firstIntent = await state();
  assert.equal(firstIntent.status, 'unresolved');
  assert.equal(firstIntent.command_id, first);
  const oldGeneration = BigInt(firstIntent.generation);

  const ackFirstApp = `${tag}_ack_first`;
  const delayedCreateApp = `${tag}_delayed_create`;
  const ackFirst = observe(sql(`BEGIN;
    SET LOCAL statement_timeout='12s';
    SET LOCAL lock_timeout='10s';
    SET LOCAL application_name='${ackFirstApp}';
    SELECT id FROM public.users WHERE id='${actor}' FOR UPDATE;
    SELECT pg_sleep(3);
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub='${actor}';
    SELECT 'ack:' || (public.ack_own_project_create_v1('${first}')->>'status');
    COMMIT;`));
  let delayedCreate;
  let waitFailure;
  try {
    await waitForSession(ackFirstApp, 'Timeout');
    delayedCreate = observe(sql(`BEGIN;
      SET LOCAL statement_timeout='12s';
      SET LOCAL lock_timeout='10s';
      SET LOCAL application_name='${delayedCreateApp}';
      SET LOCAL ROLE authenticated;
      SET LOCAL request.jwt.claim.sub='${actor}';
      SELECT 'create:' || (public.mutate_project_v1(${payload(`${marker}_late_after_ack`)},
        '${command()}',${oldGeneration})->>'status');
      COMMIT;`));
    await waitForSession(delayedCreateApp, 'Lock');
  } catch (error) {
    waitFailure = error;
  }
  const ackFirstResults = await Promise.all([ackFirst, ...(delayedCreate ? [delayedCreate] : [])]);
  if (waitFailure) throw waitFailure;
  for (const result of ackFirstResults) if (!result.ok) throw result.error;
  assert(ackFirstResults[0].value.stdout.includes('ack:acknowledged'), 'ack commits while holding the account lock');
  assert(ackFirstResults[1].value.stdout.includes('create:stale_create'),
    'a delayed create with the old generation is rejected after ack wins');

  const second = command();
  await createAnchor(second, `${marker}_create_first`);
  const secondIntent = await state();
  assert.equal(secondIntent.status, 'unresolved');
  const currentGeneration = BigInt(secondIntent.generation);
  const createFirstApp = `${tag}_create_first`;
  const ackAfterCreateApp = `${tag}_ack_after_create`;
  const createFirst = observe(sql(`BEGIN;
    SET LOCAL statement_timeout='12s';
    SET LOCAL lock_timeout='10s';
    SET LOCAL application_name='${createFirstApp}';
    SELECT id FROM public.users WHERE id='${actor}' FOR UPDATE;
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub='${actor}';
    SELECT 'create:' || (public.mutate_project_v1(${payload(`${marker}_blocked_by_intent`)},
      '${command()}',${currentGeneration})->>'status');
    SELECT pg_sleep(3);
    COMMIT;`));
  let ackAfterCreate;
  try {
    await waitForSession(createFirstApp, 'Timeout');
    ackAfterCreate = observe(sql(`BEGIN;
      SET LOCAL statement_timeout='12s';
      SET LOCAL lock_timeout='10s';
      SET LOCAL application_name='${ackAfterCreateApp}';
      SET LOCAL ROLE authenticated;
      SET LOCAL request.jwt.claim.sub='${actor}';
      SELECT 'ack:' || (public.ack_own_project_create_v1('${second}')->>'status');
      COMMIT;`));
    await waitForSession(ackAfterCreateApp, 'Lock');
  } catch (error) {
    waitFailure = error;
  }
  const createFirstResults = await Promise.all([createFirst, ...(ackAfterCreate ? [ackAfterCreate] : [])]);
  if (waitFailure) throw waitFailure;
  for (const result of createFirstResults) if (!result.ok) throw result.error;
  assert(createFirstResults[0].value.stdout.includes('create:unresolved_create'),
    'a competing create that locks first observes the unresolved intent');
  assert(createFirstResults[1].value.stdout.includes('ack:acknowledged'),
    'ack proceeds after the competing create commits without creating another project');

  const totals = await sql(`SELECT count(*) FROM public.projects
    WHERE created_by='${actor}' AND title LIKE '${marker}_%';`);
  assert.equal(totals.stdout.trim(), '2', 'both race orderings create only the two acknowledged anchor projects');
  const finalState = await state();
  assert.equal(finalState.status, 'clear', 'both race orderings leave no unresolved project-create slot');
}

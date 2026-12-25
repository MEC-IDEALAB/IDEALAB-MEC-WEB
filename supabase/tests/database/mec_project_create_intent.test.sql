-- Isolated validation only. All project, command and intent writes roll back.
BEGIN;
SET LOCAL plpgsql.check_asserts=on;
DO $setup$
DECLARE actor uuid; other uuid:='00000000-0000-4000-8000-000000000005';
BEGIN
  SELECT user_id INTO STRICT actor FROM idealab_private.lab_opening_permissions_v1 WHERE is_active;
  ASSERT actor<>other,'distinct identities';
  PERFORM set_config('request.jwt.claim.sub',actor::text,true);
  PERFORM set_config('idealab_test.actor',actor::text,true);
  PERFORM set_config('idealab_test.other',other::text,true);
END; $setup$;

DO $acl$
DECLARE f text; r text;
BEGIN
  ASSERT (SELECT relrowsecurity AND relforcerowsecurity
    FROM pg_catalog.pg_class WHERE oid='idealab_private.project_create_intents_v1'::regclass),'intent table forced RLS';
  ASSERT (SELECT relrowsecurity AND relforcerowsecurity
    FROM pg_catalog.pg_class WHERE oid='idealab_private.project_create_generations_v1'::regclass),'generation table forced RLS';
  ASSERT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='idealab_private.project_commands_v1'::regclass
    AND tgname='project_commands_create_generation_v1' AND tgenabled='O' AND NOT tgisinternal),'create receipt write gate enabled';
  ASSERT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='idealab_private.project_create_intents_v1'::regclass
    AND tgname='project_create_intent_generation_v1' AND tgenabled='O' AND NOT tgisinternal),'intent delete advances generation';
  ASSERT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='idealab_private.project_create_intents_v1'::regclass
    AND tgname='project_create_intent_generation_v1' AND tgdeferrable AND tginitdeferred),'intent generation reconciler is deferred';
  ASSERT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='idealab_private.project_create_intents_v1'::regclass
    AND tgname='project_create_intent_stamp_generation_v1' AND tgenabled='O' AND NOT tgisinternal),'intent generation is stamped';
  ASSERT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index i
      JOIN pg_catalog.pg_class idx ON idx.oid=i.indexrelid
      JOIN pg_catalog.pg_am am ON am.oid=idx.relam
    WHERE i.indrelid='idealab_private.project_create_intents_v1'::regclass
      AND idx.relname='project_create_intents_v1_command_v1'
      AND i.indisvalid AND i.indisready AND i.indpred IS NULL AND i.indexprs IS NULL
      AND i.indnkeyatts=2 AND i.indnatts=2 AND am.amname='btree'
      AND pg_get_indexdef(i.indexrelid,1,true)='user_id'
      AND pg_get_indexdef(i.indexrelid,2,true)='command_id'
  ),'intent receipt FK has a valid covering index';
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    ASSERT NOT has_table_privilege(r,'idealab_private.project_create_intents_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'raw intent table privileges denied';
    ASSERT NOT has_table_privilege(r,'idealab_private.project_create_generations_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'raw generation table privileges denied';
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'idealab_private.get_own_project_create_intent_v1()',
    'idealab_private.ack_own_project_create_v1(uuid)',
    'idealab_private.mutate_project_guard_v1(jsonb,uuid,bigint)',
    'public.mutate_project_v1(jsonb,uuid)',
    'public.mutate_project_v1(jsonb,uuid,bigint)',
    'public.mutate_project_for_account_v1(jsonb,uuid,bigint,uuid)',
    'public.get_own_project_create_intent_v1()',
    'public.ack_own_project_create_v1(uuid)'
  ] LOOP
    ASSERT (SELECT proconfig @> ARRAY['search_path=""'] FROM pg_proc WHERE oid=f::regprocedure),'fixed search path';
    ASSERT NOT has_function_privilege('anon',f,'EXECUTE') AND NOT has_function_privilege('service_role',f,'EXECUTE'),'non-member execute denied';
    ASSERT has_function_privilege('authenticated',f,'EXECUTE'),'authenticated execute granted';
  END LOOP;
  ASSERT (SELECT prosecdef FROM pg_proc WHERE oid='idealab_private.get_own_project_create_intent_v1()'::regprocedure),'private getter definer';
  ASSERT (SELECT prosecdef FROM pg_proc WHERE oid='idealab_private.ack_own_project_create_v1(uuid)'::regprocedure),'private ack definer';
  ASSERT NOT (SELECT prosecdef FROM pg_proc WHERE oid='public.get_own_project_create_intent_v1()'::regprocedure),'public getter invoker';
  ASSERT NOT (SELECT prosecdef FROM pg_proc WHERE oid='public.ack_own_project_create_v1(uuid)'::regprocedure),'public ack invoker';
  ASSERT (SELECT prosecdef FROM pg_proc WHERE oid='idealab_private.mutate_project_guard_v1(jsonb,uuid,bigint)'::regprocedure),'generation gate definer';
  ASSERT NOT (SELECT prosecdef FROM pg_proc WHERE oid='public.mutate_project_v1(jsonb,uuid)'::regprocedure),'legacy mutator wrapper invoker';
  ASSERT NOT (SELECT prosecdef FROM pg_proc WHERE oid='public.mutate_project_v1(jsonb,uuid,bigint)'::regprocedure),'generation mutator wrapper invoker';
  ASSERT NOT (SELECT prosecdef FROM pg_proc WHERE oid='public.mutate_project_for_account_v1(jsonb,uuid,bigint,uuid)'::regprocedure),'expected-account mutator wrapper invoker';
  ASSERT NOT has_function_privilege('authenticated','idealab_private.mutate_project_v1(jsonb,uuid)','EXECUTE'),'private core mutation cannot bypass the generation gate';
  FOREACH f IN ARRAY ARRAY['idealab_private.guard_project_create_command_v1()',
    'idealab_private.stamp_project_create_generation_v1()','idealab_private.advance_project_create_generation_v1()'] LOOP
    ASSERT (SELECT prosecdef AND proconfig @> ARRAY['search_path=""'] FROM pg_proc WHERE oid=f::regprocedure),'private trigger helper is fixed-path definer';
    ASSERT NOT has_function_privilege('anon',f,'EXECUTE') AND NOT has_function_privilege('authenticated',f,'EXECUTE')
      AND NOT has_function_privilege('service_role',f,'EXECUTE'),'trigger helpers are not directly executable by API roles';
  END LOOP;
END; $acl$;

-- Validate the installed legacy-slot backfill before switching to the API role,
-- which must not have raw SELECT on the private intent table.
DO $migration_backfill$
DECLARE actor uuid:=current_setting('idealab_test.actor')::uuid; state jsonb; stored_generation bigint;
BEGIN
  PERFORM set_config('request.jwt.claim.sub',actor::text,true);
  state:=public.get_own_project_create_intent_v1();
  IF state->>'status'='unresolved' THEN
    SELECT i.create_generation INTO STRICT stored_generation FROM idealab_private.project_create_intents_v1 i
      WHERE i.user_id=actor AND i.command_id=(state->>'command_id')::uuid;
    ASSERT stored_generation=(state->>'generation')::bigint,'migrated unresolved slot matches the account generation';
  END IF;
END; $migration_backfill$;

SET LOCAL ROLE authenticated;
DO $cases$
DECLARE actor uuid:=current_setting('idealab_test.actor')::uuid;
  other uuid:=current_setting('idealab_test.other')::uuid;
  first_command uuid:=gen_random_uuid(); second_command uuid:=gen_random_uuid();
  first_payload jsonb; second_payload jsonb; first_result jsonb; second_result jsonb;
  recovered jsonb; ack jsonb; blocked jsonb; visible jsonb; title_suffix text:=gen_random_uuid()::text;
  create_generation bigint; acknowledged_generation bigint; next_command uuid:=gen_random_uuid();
BEGIN
  PERFORM set_config('request.jwt.claim.sub',actor::text,true);
  -- The candidate migration may have conservatively backfilled a previous
  -- validation receipt. Resolve it only inside this transaction; final ROLLBACK
  -- restores the original isolated state.
  recovered:=public.get_own_project_create_intent_v1();
  IF recovered->>'status'='unresolved' THEN
    ack:=public.ack_own_project_create_v1((recovered->>'command_id')::uuid);
    ASSERT ack->>'status'='acknowledged','existing isolated intent can be recovered by its owner';
    EXECUTE 'SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 IMMEDIATE';
    EXECUTE 'SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 DEFERRED';
  ELSE
    ASSERT recovered->>'status'='clear','known initial intent state';
  END IF;
  recovered:=public.get_own_project_create_intent_v1();
  ASSERT recovered->>'status'='clear','prior intent resolved inside fixture';
  create_generation:=(recovered->>'generation')::bigint;
  first_payload:=jsonb_build_object('kind','create','title','ROLLBACK intent first '||title_suffix,
    'description','Exact payload for server recovery.','visibility','private');
  second_payload:=jsonb_build_object('kind','create','title','ROLLBACK intent second '||title_suffix,
    'description','A different create is held until acknowledgement.','visibility','public');

  blocked:=public.mutate_project_for_account_v1(first_payload,first_command,create_generation,other);
  ASSERT blocked='{"status":"denied"}'::jsonb,'expected-account mismatch is rejected before mutation';
  ASSERT public.get_own_project_create_intent_v1()->>'status'='clear','mismatched expected-account create leaves no slot';
  first_result:=public.mutate_project_for_account_v1(first_payload,first_command,create_generation,actor);
  ASSERT first_result->>'status'='saved','first create saved';
  ASSERT public.mutate_project_v1(first_payload,first_command,create_generation)=first_result,'same command and exact payload replay saved result';
  ASSERT public.mutate_project_v1(first_payload,first_command)=first_result,'legacy exact receipt replay remains available without opening a new create';
  ASSERT public.mutate_project_v1(first_payload||'{"title":"changed"}'::jsonb,first_command,create_generation)='{"status":"conflict"}'::jsonb,'same command with changed payload conflicts';

  recovered:=public.get_own_project_create_intent_v1();
  ASSERT recovered->>'status'='unresolved','server reports active create';
  ASSERT recovered->>'command_id'=first_command::text,'exact active command';
  ASSERT recovered->'payload'=first_payload,'exact create payload recovered';
  ASSERT recovered->>'project_id'=first_result->>'project_id','owner-verified saved project recovered';
  ASSERT recovered->>'generation'=create_generation::text,'active slot retains its create generation';

  blocked:=public.mutate_project_v1(second_payload,second_command,create_generation);
  ASSERT blocked='{"status":"unresolved_create"}'::jsonb,'different command blocked by server barrier';
  visible:=public.get_projects_v1('mine','ROLLBACK intent second '||title_suffix,NULL,NULL);
  ASSERT jsonb_array_length(visible->'items')=0,'blocked command created no project';
  ASSERT public.ack_own_project_create_v1(gen_random_uuid())='{"status":"conflict"}'::jsonb,'mismatched ack cannot clear slot';
  ASSERT public.get_own_project_create_intent_v1()->>'command_id'=first_command::text,'mismatched ack leaves slot intact';

  -- A separate account cannot read the payload or acknowledge another owner's command.
  PERFORM set_config('request.jwt.claim.sub',other::text,true);
  recovered:=public.get_own_project_create_intent_v1();
  ASSERT recovered->>'status' IN ('clear','unavailable')
    AND NOT (recovered ? 'payload') AND NOT (recovered ? 'command_id'),'other account receives no owner data';
  ASSERT public.ack_own_project_create_v1(first_command)='{"status":"conflict"}'::jsonb,'other account cannot acknowledge';

  PERFORM set_config('request.jwt.claim.sub',actor::text,true);
  ack:=public.ack_own_project_create_v1(first_command);
  ASSERT ack=jsonb_build_object('status','acknowledged','project_id',(first_result->>'project_id')::uuid),'owner acknowledges exact saved create';
  EXECUTE 'SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 IMMEDIATE';
  EXECUTE 'SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 DEFERRED';
  recovered:=public.get_own_project_create_intent_v1();
  ASSERT recovered->>'status'='clear','acknowledged intent cleared';
  acknowledged_generation:=(recovered->>'generation')::bigint;
  ASSERT acknowledged_generation=create_generation+1,'acknowledgement advances the server generation once';
  ASSERT public.ack_own_project_create_v1(first_command)=ack,'same-ID acknowledgement is idempotent';
  ASSERT (public.get_own_project_create_intent_v1()->>'generation')::bigint=acknowledged_generation,'idempotent acknowledgement does not advance generation again';

  ASSERT public.mutate_project_v1(second_payload,second_command,create_generation)='{"status":"stale_create"}'::jsonb,'pre-ack request delivered after acknowledgement stays blocked';
  ASSERT public.mutate_project_v1(second_payload,second_command)='{"status":"stale_create"}'::jsonb,'legacy create caller without a generation fails closed';
  visible:=public.get_projects_v1('mine','ROLLBACK intent second '||title_suffix,NULL,NULL);
  ASSERT jsonb_array_length(visible->'items')=0,'stale and legacy commands created no project';
  second_result:=public.mutate_project_v1(second_payload,next_command,acknowledged_generation);
  ASSERT second_result->>'status'='saved','a fresh submission with the acknowledged generation may proceed';
  ASSERT public.get_own_project_create_intent_v1()->>'command_id'=next_command::text,'new slot belongs to fresh command';
  ASSERT public.mutate_project_v1(first_payload,first_command,create_generation)=first_result,'old command replay returns the original entity';
  ASSERT public.ack_own_project_create_v1(first_command)='{"status":"conflict"}'::jsonb,'old acknowledgement cannot clear newer intent';
  ASSERT public.get_own_project_create_intent_v1()->>'command_id'=next_command::text,'newer slot survives old replay and ack';
  ASSERT public.ack_own_project_create_v1(next_command)->>'status'='acknowledged','second create acknowledged';
  EXECUTE 'SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 IMMEDIATE';
  EXECUTE 'SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 DEFERRED';
  ASSERT public.get_own_project_create_intent_v1()->>'status'='clear','all recovered intents cleared';
END; $cases$;
RESET ROLE;
DO $higher_epoch_backfill$
DECLARE actor uuid:=current_setting('idealab_test.actor')::uuid; v_command_id uuid:=gen_random_uuid();
  v_generation bigint; v_saved_generation bigint; payload jsonb; result jsonb; ack jsonb;
BEGIN
  PERFORM set_config('request.jwt.claim.sub',actor::text,true);
  ASSERT public.get_own_project_create_intent_v1()->>'status'='clear','higher-epoch backfill fixture starts clear';
  v_generation:=(public.get_own_project_create_intent_v1()->>'generation')::bigint;
  ASSERT v_generation>1,'higher-epoch backfill fixture exercises an already advanced account';
  payload:=jsonb_build_object('kind','create','title','ROLLBACK existing higher epoch',
    'description','An active receipt keeps the generation present before the write-gate migration.','visibility','private');
  result:=public.mutate_project_v1(payload,v_command_id,v_generation);
  ASSERT result->>'status'='saved','higher-epoch backfill create';
  UPDATE idealab_private.project_create_intents_v1 i SET create_generation=1
    WHERE i.user_id=actor AND i.command_id=v_command_id;
  UPDATE idealab_private.project_create_intents_v1 i SET create_generation=g.generation
    FROM idealab_private.project_create_generations_v1 g WHERE i.user_id=actor AND i.command_id=v_command_id AND g.user_id=i.user_id;
  SELECT i.create_generation INTO STRICT v_saved_generation FROM idealab_private.project_create_intents_v1 i
    WHERE i.user_id=actor AND i.command_id=v_command_id;
  ASSERT v_saved_generation=v_generation,'migration backfill preserves an existing higher account epoch';
  ack:=public.ack_own_project_create_v1(v_command_id);
  ASSERT ack->>'status'='acknowledged','higher-epoch backfill fixture ack';
  EXECUTE 'SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 IMMEDIATE';
  EXECUTE 'SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 DEFERRED';
  ASSERT (public.get_own_project_create_intent_v1()->>'generation')::bigint=v_generation+1,'higher-epoch ack advances once';
END; $higher_epoch_backfill$;
DO $write_gate$
DECLARE actor uuid:=current_setting('idealab_test.actor')::uuid; v_command_id uuid:=gen_random_uuid();
  payload jsonb; v_generation bigint; before_projects bigint; after_projects bigint;
  before_members bigint; after_members bigint; before_controls bigint; after_controls bigint;
  result jsonb; rejected boolean:=false; stale_rejected boolean:=false; deleted integer;
BEGIN
  PERFORM set_config('request.jwt.claim.sub',actor::text,true);
  ASSERT public.get_own_project_create_intent_v1()->>'status'='clear','write-gate fixture starts with no active slot';
  v_generation:=(public.get_own_project_create_intent_v1()->>'generation')::bigint;
  payload:=jsonb_build_object('kind','create','title','ROLLBACK legacy core gate',
    'description','A pre-guard mutation body must fail at the receipt boundary.','visibility','private');
  SELECT count(*) INTO before_projects FROM public.projects;
  SELECT count(*) INTO before_members FROM public.project_members;
  SELECT count(*) INTO before_controls FROM idealab_private.project_controls_v1;
  PERFORM set_config('idealab.project_create_generation','',true);
  PERFORM set_config('idealab.project_create_command','',true);
  BEGIN
    PERFORM idealab_private.mutate_project_v1(payload,v_command_id);
  EXCEPTION WHEN check_violation THEN rejected:=true;
  END;
  ASSERT rejected,'legacy core create is rejected by the receipt trigger';
  SELECT count(*) INTO after_projects FROM public.projects;
  ASSERT after_projects=before_projects,'rejected legacy core create rolls back its project row';
  SELECT count(*) INTO after_members FROM public.project_members;
  SELECT count(*) INTO after_controls FROM idealab_private.project_controls_v1;
  ASSERT after_members=before_members,'rejected legacy core create rolls back its lead membership';
  ASSERT after_controls=before_controls,'rejected legacy core create rolls back its private control row';
  ASSERT NOT EXISTS(SELECT 1 FROM idealab_private.project_commands_v1 c WHERE c.user_id=actor AND c.command_id=v_command_id),
    'rejected legacy core create records no receipt';

  result:=public.mutate_project_v1(payload,v_command_id,v_generation);
  ASSERT result->>'status'='saved','current guarded create passes the receipt trigger';
  ASSERT (SELECT i.create_generation FROM idealab_private.project_create_intents_v1 i
    WHERE i.user_id=actor AND i.command_id=v_command_id)=v_generation,'new intent stores the guarded generation';
  UPDATE idealab_private.project_create_generations_v1 AS g SET generation=g.generation+2
    WHERE g.user_id=actor AND g.generation=v_generation;
  BEGIN
    DELETE FROM idealab_private.project_create_intents_v1 i WHERE i.user_id=actor AND i.command_id=v_command_id;
    EXECUTE 'SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 IMMEDIATE';
  EXCEPTION WHEN check_violation THEN stale_rejected:=true;
  END;
  EXECUTE 'SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 DEFERRED';
  ASSERT stale_rejected,'deferred reconciler rejects an unexpected generation jump';
  ASSERT EXISTS (SELECT 1 FROM idealab_private.project_create_intents_v1 i WHERE i.user_id=actor AND i.command_id=v_command_id),
    'stale generation rejection preserves the unresolved intent';
  UPDATE idealab_private.project_create_generations_v1 AS g SET generation=v_generation
    WHERE g.user_id=actor AND g.generation=v_generation+2;
  DELETE FROM idealab_private.project_create_intents_v1 i WHERE i.user_id=actor AND i.command_id=v_command_id;
  GET DIAGNOSTICS deleted=ROW_COUNT;
  ASSERT deleted=1,'simulate an older acknowledgement deleting its exact slot';
  PERFORM set_config('idealab_test.write_gate_generation',(v_generation+1)::text,true);
  ASSERT public.get_own_project_create_intent_v1()->>'status'='clear','delete trigger leaves the slot clear';
END; $write_gate$;
SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 IMMEDIATE;
DO $write_gate_verify$
BEGIN
  ASSERT (public.get_own_project_create_intent_v1()->>'generation')::bigint=current_setting('idealab_test.write_gate_generation')::bigint,
    'deferred delete trigger advances a legacy ack exactly once';
END; $write_gate_verify$;
SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 DEFERRED;
DO $generation_aware_ack_setup$
DECLARE actor uuid:=current_setting('idealab_test.actor')::uuid; v_command_id uuid:=gen_random_uuid();
  v_generation bigint; payload jsonb; result jsonb; updated integer;
BEGIN
  PERFORM set_config('request.jwt.claim.sub',actor::text,true);
  SELECT g.generation INTO STRICT v_generation FROM idealab_private.project_create_generations_v1 g WHERE g.user_id=actor;
  payload:=jsonb_build_object('kind','create','title','ROLLBACK generation-aware old ack',
    'description','The deferred trigger must accept the old ack update.','visibility','private');
  result:=public.mutate_project_v1(payload,v_command_id,v_generation);
  ASSERT result->>'status'='saved','generation-aware old-ack fixture create';
  DELETE FROM idealab_private.project_create_intents_v1 i WHERE i.user_id=actor AND i.command_id=v_command_id;
  UPDATE idealab_private.project_create_generations_v1 AS g SET generation=g.generation+1
    WHERE g.user_id=actor AND g.generation=v_generation;
  GET DIAGNOSTICS updated=ROW_COUNT;
  ASSERT updated=1,'simulate the old ack body increment before its deferred trigger';
  PERFORM set_config('idealab_test.generation_aware_expected',(v_generation+1)::text,true);
END; $generation_aware_ack_setup$;
SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 IMMEDIATE;
DO $generation_aware_ack_verify$
BEGIN
  ASSERT (public.get_own_project_create_intent_v1()->>'generation')::bigint=current_setting('idealab_test.generation_aware_expected')::bigint,
    'deferred trigger accepts the generation-aware old ack without a second increment';
END; $generation_aware_ack_verify$;
SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 DEFERRED;
DO $pre_generation_ack_setup$
DECLARE actor uuid:=current_setting('idealab_test.actor')::uuid; v_command_id uuid:=gen_random_uuid();
  v_generation bigint; payload jsonb; result jsonb;
BEGIN
  PERFORM set_config('request.jwt.claim.sub',actor::text,true);
  SELECT g.generation INTO STRICT v_generation FROM idealab_private.project_create_generations_v1 g WHERE g.user_id=actor;
  payload:=jsonb_build_object('kind','create','title','ROLLBACK pre-generation old ack',
    'description','The deferred trigger supplies a missing generation increment.','visibility','private');
  result:=public.mutate_project_v1(payload,v_command_id,v_generation);
  ASSERT result->>'status'='saved','pre-generation old-ack fixture create';
  DELETE FROM idealab_private.project_create_intents_v1 i WHERE i.user_id=actor AND i.command_id=v_command_id;
  PERFORM set_config('idealab_test.pre_generation_expected',(v_generation+1)::text,true);
END; $pre_generation_ack_setup$;
SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 IMMEDIATE;
DO $pre_generation_ack_verify$
BEGIN
  ASSERT (public.get_own_project_create_intent_v1()->>'generation')::bigint=current_setting('idealab_test.pre_generation_expected')::bigint,
    'deferred trigger supplies the pre-generation ack increment';
END; $pre_generation_ack_verify$;
SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 DEFERRED;
DO $historical_missing_generation_setup$
DECLARE actor uuid:=current_setting('idealab_test.actor')::uuid; v_command_id uuid:=gen_random_uuid();
  payload jsonb; project_id uuid:=gen_random_uuid();
BEGIN
  PERFORM set_config('request.jwt.claim.sub',actor::text,true);
  DELETE FROM idealab_private.project_create_generations_v1 g WHERE g.user_id=actor;
  INSERT INTO idealab_private.project_create_generations_v1(user_id,generation) VALUES(actor,1);
  PERFORM set_config('idealab.project_create_generation','1',true);
  PERFORM set_config('idealab.project_create_command',v_command_id::text,true);
  payload:=jsonb_build_object('kind','create','title','ROLLBACK historical epoch one',
    'description','A migrated intent may not have a generation row yet.','visibility','private');
  INSERT INTO idealab_private.project_commands_v1(user_id,command_id,request,result)
    VALUES(actor,v_command_id,payload,jsonb_build_object('status','saved','project_id',project_id));
  INSERT INTO idealab_private.project_create_intents_v1(user_id,command_id) VALUES(actor,v_command_id);
  DELETE FROM idealab_private.project_create_generations_v1 g WHERE g.user_id=actor;
  DELETE FROM idealab_private.project_create_intents_v1 i WHERE i.user_id=actor AND i.command_id=v_command_id;
  PERFORM set_config('idealab_test.historical_generation_expected','2',true);
END; $historical_missing_generation_setup$;
SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 IMMEDIATE;
DO $historical_missing_generation_verify$
BEGIN
  ASSERT (public.get_own_project_create_intent_v1()->>'generation')::bigint=current_setting('idealab_test.historical_generation_expected')::bigint,
    'historical epoch-one acknowledgement recreates missing generation as epoch two';
END; $historical_missing_generation_verify$;
SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 DEFERRED;
DO $orphan_setup$
DECLARE actor uuid:=current_setting('idealab_test.actor')::uuid; command_id uuid:=gen_random_uuid();
  project_id uuid:=gen_random_uuid(); payload jsonb; generation bigint;
BEGIN
  PERFORM set_config('request.jwt.claim.sub',actor::text,true);
  SELECT g.generation INTO generation FROM idealab_private.project_create_generations_v1 g WHERE g.user_id=actor;
  IF NOT FOUND THEN generation:=1; END IF;
  PERFORM set_config('idealab.project_create_generation',generation::text,true);
  PERFORM set_config('idealab.project_create_command',command_id::text,true);
  payload:=jsonb_build_object('kind','create','title','ROLLBACK orphan receipt',
    'description','The original request stays reviewable if its project row disappeared.','visibility','private');
  INSERT INTO idealab_private.project_commands_v1(user_id,command_id,request,result)
    VALUES(actor,command_id,payload,jsonb_build_object('status','saved','project_id',project_id));
  INSERT INTO idealab_private.project_create_intents_v1(user_id,command_id) VALUES(actor,command_id);
  PERFORM set_config('idealab_test.orphan_command',command_id::text,true);
  PERFORM set_config('idealab_test.orphan_payload',payload::text,true);
  PERFORM set_config('request.jwt.claim.sub',actor::text,true);
END; $orphan_setup$;
SET LOCAL ROLE authenticated;
DO $orphan$
DECLARE state jsonb; ack jsonb; command_id uuid:=current_setting('idealab_test.orphan_command')::uuid;
BEGIN
  state:=public.get_own_project_create_intent_v1();
  ASSERT state->>'status'='unresolved' AND state->>'command_id'=command_id::text,'orphan receipt remains recoverable';
  ASSERT state->'payload'=current_setting('idealab_test.orphan_payload')::jsonb AND state->'project_id'='null'::jsonb,
    'original payload can be reviewed even when its project row is unavailable';
  ack:=public.ack_own_project_create_v1(command_id);
  ASSERT ack=jsonb_build_object('status','acknowledged','project_id',NULL::uuid),'owner can acknowledge reviewed orphan receipt';
  EXECUTE 'SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 IMMEDIATE';
  EXECUTE 'SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 DEFERRED';
  ASSERT public.get_own_project_create_intent_v1()->>'status'='clear','orphan acknowledgement clears only its own slot';
END; $orphan$;
RESET ROLE;
DO $corrupt_setup$
DECLARE actor uuid:=current_setting('idealab_test.actor')::uuid; command_id uuid:=gen_random_uuid(); generation bigint;
BEGIN
  PERFORM set_config('request.jwt.claim.sub',actor::text,true);
  SELECT g.generation INTO generation FROM idealab_private.project_create_generations_v1 g WHERE g.user_id=actor;
  IF NOT FOUND THEN generation:=1; END IF;
  PERFORM set_config('idealab.project_create_generation',generation::text,true);
  PERFORM set_config('idealab.project_create_command',command_id::text,true);
  INSERT INTO idealab_private.project_commands_v1(user_id,command_id,request,result)
    VALUES(actor,command_id,'{"kind":"create"}'::jsonb,'{"status":"saved","project_id":"malformed"}'::jsonb);
  INSERT INTO idealab_private.project_create_intents_v1(user_id,command_id) VALUES(actor,command_id);
  PERFORM set_config('idealab_test.corrupt_command',command_id::text,true);
  PERFORM set_config('request.jwt.claim.sub',actor::text,true);
END; $corrupt_setup$;
SET LOCAL ROLE authenticated;
DO $corrupt$
DECLARE state jsonb; ack jsonb;
BEGIN
  state:=public.get_own_project_create_intent_v1();
  ASSERT state->>'status'='unresolved','corrupt active slot remains unresolved';
  ASSERT state->>'command_id'=current_setting('idealab_test.corrupt_command'),'corrupt slot identity retained';
  ASSERT state->'payload'='null'::jsonb AND state->'project_id'='null'::jsonb,'corrupt details are not presented as recovered';
  ack:=public.ack_own_project_create_v1(current_setting('idealab_test.corrupt_command')::uuid);
  ASSERT ack='{"status":"conflict"}'::jsonb,'corrupt record cannot be self-acknowledged';
  ASSERT public.get_own_project_create_intent_v1()->>'status'='unresolved','corrupt slot remains protected for operator review';
END; $corrupt$;
RESET ROLE;
SET CONSTRAINTS idealab_private.project_create_intent_generation_v1 IMMEDIATE;
ROLLBACK;
SELECT 'project create intent barrier assertions passed (SQL-role rollback fixture)' AS result;

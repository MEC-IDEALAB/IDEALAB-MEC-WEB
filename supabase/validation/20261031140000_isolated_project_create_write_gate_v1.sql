-- Validation-only follow-up for idealab-mec-validation (ref gvvqlfachzbufstzoiwi).
-- Protects command/intent writes even when a pre-migration PL/pgSQL body is already queued.
-- Apply through the tracked transactional migration runner; do not paste into SQL editor.
DO $preflight$
BEGIN
  IF to_regclass('idealab_private.project_create_intents_v1') IS NULL
    OR to_regclass('idealab_private.project_commands_v1') IS NULL
    OR to_regclass('idealab_private.project_create_generations_v1') IS NULL
    OR to_regclass('public.users') IS NULL
    OR to_regprocedure('idealab_private.mutate_project_guard_v1(jsonb,uuid,bigint)') IS NULL
    OR to_regprocedure('idealab_private.guard_project_create_command_v1()') IS NOT NULL
    OR to_regprocedure('idealab_private.stamp_project_create_generation_v1()') IS NOT NULL
    OR to_regprocedure('idealab_private.advance_project_create_generation_v1()') IS NOT NULL
    OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='idealab_private'
      AND table_name='project_create_intents_v1' AND column_name='create_generation')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgname IN
      ('project_commands_create_generation_v1','project_create_intent_stamp_generation_v1','project_create_intent_generation_v1') AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'unexpected project-create write-gate baseline';
  END IF;
END;
$preflight$;

-- Stop new account-row mutations while the write invariants are installed.
LOCK TABLE public.users IN EXCLUSIVE MODE;

-- Historical unresolved receipts predate generation tokens and belong to epoch 1.
ALTER TABLE idealab_private.project_create_intents_v1
  ADD COLUMN create_generation bigint NOT NULL DEFAULT 1 CHECK(create_generation>0);
-- An intent may have been created after an earlier acknowledgement already
-- advanced its account generation. Preserve that current epoch during rollout.
UPDATE idealab_private.project_create_intents_v1 i
  SET create_generation=g.generation
  FROM idealab_private.project_create_generations_v1 g
  WHERE g.user_id=i.user_id;
DO $intent_epoch_check$
BEGIN
  IF EXISTS (
    SELECT 1 FROM idealab_private.project_create_intents_v1 i
    LEFT JOIN idealab_private.project_create_generations_v1 g ON g.user_id=i.user_id
    WHERE i.create_generation IS DISTINCT FROM coalesce(g.generation,1)
  ) THEN RAISE EXCEPTION 'existing project create intent epoch did not reconcile'; END IF;
END;
$intent_epoch_check$;

CREATE FUNCTION idealab_private.guard_project_create_command_v1() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=''
AS $command_gate$
DECLARE v_token text:=pg_catalog.current_setting('idealab.project_create_generation',true);
  v_command text:=pg_catalog.current_setting('idealab.project_create_command',true);
  v_requested_generation bigint; v_current_generation bigint;
BEGIN
  IF NEW.request->>'kind' IS DISTINCT FROM 'create' THEN RETURN NEW; END IF;
  IF auth.uid() IS NULL OR NEW.user_id IS DISTINCT FROM auth.uid()
    OR v_command IS DISTINCT FROM NEW.command_id::text
    OR v_token IS NULL OR v_token !~ '^[1-9][0-9]{0,18}$'
    OR (length(v_token)=19 AND v_token COLLATE "C">'9223372036854775807' COLLATE "C") THEN
    RAISE EXCEPTION 'project create requires the current guarded command generation'
      USING ERRCODE='23514';
  END IF;
  v_requested_generation:=v_token::bigint;
  SELECT g.generation INTO v_current_generation FROM idealab_private.project_create_generations_v1 g
    WHERE g.user_id=NEW.user_id FOR UPDATE;
  IF NOT FOUND OR v_current_generation<>v_requested_generation THEN
    RAISE EXCEPTION 'project create generation is stale'
      USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$command_gate$;

CREATE FUNCTION idealab_private.advance_project_create_generation_v1() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=''
AS $intent_gate$
DECLARE v_current_generation bigint; v_next_generation bigint; v_advanced integer;
BEGIN
  -- Account deletion cascades intent rows too; let the generation FK cascade.
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id=OLD.user_id) THEN RETURN OLD; END IF;
  IF OLD.create_generation=9223372036854775807 THEN
    RAISE EXCEPTION 'project create generation exhausted' USING ERRCODE='23514';
  END IF;
  v_next_generation:=OLD.create_generation+1;
  -- A pre-generation account may not have a row yet. Missing rows are valid only
  -- for historical epoch-1 receipts; a later epoch must never be reconstructed.
  IF OLD.create_generation<>1 THEN
    PERFORM 1 FROM idealab_private.project_create_generations_v1 g WHERE g.user_id=OLD.user_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'project create generation is missing' USING ERRCODE='23514'; END IF;
  END IF;
  INSERT INTO idealab_private.project_create_generations_v1(user_id,generation)
    VALUES(OLD.user_id,2) ON CONFLICT(user_id) DO NOTHING;
  SELECT g.generation INTO STRICT v_current_generation FROM idealab_private.project_create_generations_v1 g
    WHERE g.user_id=OLD.user_id FOR UPDATE;
  -- The current ack body lets this deferred trigger advance. An older generation-
  -- aware body may already have done the same update before the trigger fires.
  IF v_current_generation=OLD.create_generation THEN
    UPDATE idealab_private.project_create_generations_v1 SET generation=v_next_generation
      WHERE user_id=OLD.user_id AND generation=OLD.create_generation;
    GET DIAGNOSTICS v_advanced=ROW_COUNT;
    IF v_advanced<>1 THEN RAISE EXCEPTION 'project create generation update lost its account lock'; END IF;
  ELSIF v_current_generation<>v_next_generation THEN
    RAISE EXCEPTION 'project create generation changed unexpectedly' USING ERRCODE='23514';
  END IF;
  RETURN OLD;
END;
$intent_gate$;

CREATE FUNCTION idealab_private.stamp_project_create_generation_v1() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=''
AS $intent_stamp$
DECLARE v_actor uuid:=auth.uid(); v_command text:=pg_catalog.current_setting('idealab.project_create_command',true);
  v_token text:=pg_catalog.current_setting('idealab.project_create_generation',true);
  v_requested_generation bigint; v_current_generation bigint; v_request jsonb;
BEGIN
  IF v_actor IS NULL OR NEW.user_id IS DISTINCT FROM v_actor OR v_command IS DISTINCT FROM NEW.command_id::text
    OR v_token IS NULL OR v_token !~ '^[1-9][0-9]{0,18}$'
    OR (length(v_token)=19 AND v_token COLLATE "C">'9223372036854775807' COLLATE "C") THEN
    RAISE EXCEPTION 'project create intent requires the current guarded command generation' USING ERRCODE='23514';
  END IF;
  v_requested_generation:=v_token::bigint;
  SELECT g.generation INTO v_current_generation FROM idealab_private.project_create_generations_v1 g
    WHERE g.user_id=NEW.user_id FOR UPDATE;
  IF NOT FOUND OR v_current_generation<>v_requested_generation THEN
    RAISE EXCEPTION 'project create intent generation is stale' USING ERRCODE='23514';
  END IF;
  SELECT c.request INTO v_request FROM idealab_private.project_commands_v1 c
    WHERE c.user_id=NEW.user_id AND c.command_id=NEW.command_id;
  IF NOT FOUND OR v_request->>'kind' IS DISTINCT FROM 'create' THEN
    RAISE EXCEPTION 'project create intent has no matching create receipt' USING ERRCODE='23514';
  END IF;
  NEW.create_generation:=v_requested_generation;
  RETURN NEW;
END;
$intent_stamp$;

CREATE TRIGGER project_create_intent_stamp_generation_v1
  BEFORE INSERT ON idealab_private.project_create_intents_v1
  FOR EACH ROW EXECUTE FUNCTION idealab_private.stamp_project_create_generation_v1();
CREATE CONSTRAINT TRIGGER project_create_intent_generation_v1
  AFTER DELETE ON idealab_private.project_create_intents_v1
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION idealab_private.advance_project_create_generation_v1();

CREATE TRIGGER project_commands_create_generation_v1
  BEFORE INSERT ON idealab_private.project_commands_v1
  FOR EACH ROW EXECUTE FUNCTION idealab_private.guard_project_create_command_v1();

CREATE OR REPLACE FUNCTION idealab_private.mutate_project_guard_v1(p_command jsonb,p_command_id uuid,p_create_generation bigint) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=''
AS $generation$
DECLARE v_actor uuid:=auth.uid(); v_current_generation bigint;
BEGIN
  PERFORM pg_catalog.set_config('idealab.project_create_generation','',true);
  PERFORM pg_catalog.set_config('idealab.project_create_command','',true);
  IF p_command->>'kind' IS DISTINCT FROM 'create' THEN
    RETURN idealab_private.mutate_project_v1(p_command,p_command_id);
  END IF;
  IF v_actor IS NULL OR p_command_id IS NULL THEN RETURN jsonb_build_object('status','denied'); END IF;
  PERFORM 1 FROM public.users WHERE id=v_actor FOR UPDATE;
  IF NOT FOUND OR NOT idealab_private.lab_opening_member_ready_v1() THEN
    RETURN jsonb_build_object('status','denied');
  END IF;
  PERFORM 1 FROM idealab_private.project_commands_v1 c
    WHERE c.user_id=v_actor AND c.command_id=p_command_id;
  IF FOUND THEN RETURN idealab_private.mutate_project_v1(p_command,p_command_id); END IF;
  IF p_create_generation IS NULL OR p_create_generation<1 THEN
    RETURN jsonb_build_object('status','stale_create');
  END IF;
  INSERT INTO idealab_private.project_create_generations_v1(user_id,generation)
    VALUES(v_actor,1) ON CONFLICT(user_id) DO NOTHING;
  SELECT g.generation INTO STRICT v_current_generation FROM idealab_private.project_create_generations_v1 g
    WHERE g.user_id=v_actor FOR UPDATE;
  IF v_current_generation<>p_create_generation THEN RETURN jsonb_build_object('status','stale_create'); END IF;
  PERFORM pg_catalog.set_config('idealab.project_create_generation',p_create_generation::text,true);
  PERFORM pg_catalog.set_config('idealab.project_create_command',p_command_id::text,true);
  RETURN idealab_private.mutate_project_v1(p_command,p_command_id);
END;
$generation$;

CREATE OR REPLACE FUNCTION idealab_private.ack_own_project_create_v1(p_command_id uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=''
AS $ack$
DECLARE v_actor uuid:=auth.uid(); v_current uuid; v_project_ref uuid; v_project uuid; v_owner uuid;
  v_request jsonb; v_deleted integer; v_request_fields integer; v_generation bigint; v_advanced integer;
BEGIN
  IF v_actor IS NULL OR p_command_id IS NULL OR NOT idealab_private.lab_opening_member_ready_v1() THEN
    RETURN jsonb_build_object('status','conflict');
  END IF;
  PERFORM 1 FROM public.users WHERE id=v_actor FOR UPDATE;
  IF NOT idealab_private.lab_opening_member_ready_v1() THEN RETURN jsonb_build_object('status','conflict'); END IF;
  SELECT command_id INTO v_current FROM idealab_private.project_create_intents_v1 WHERE user_id=v_actor;
  IF FOUND AND v_current<>p_command_id THEN RETURN jsonb_build_object('status','conflict'); END IF;

  SELECT c.request,(c.result->>'project_id')::uuid INTO v_request,v_project_ref
    FROM idealab_private.project_commands_v1 c
    WHERE c.user_id=v_actor AND c.command_id=p_command_id
      AND c.request->>'kind'='create' AND c.result->>'status'='saved'
      AND c.result->>'project_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  IF NOT FOUND THEN RETURN jsonb_build_object('status','conflict'); END IF;
  SELECT p.id,p.created_by INTO v_project,v_owner FROM public.projects p WHERE p.id=v_project_ref;
  IF FOUND AND v_owner IS DISTINCT FROM v_actor THEN RETURN jsonb_build_object('status','conflict'); END IF;
  IF v_project IS NULL THEN
    IF jsonb_typeof(v_request) IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('status','conflict'); END IF;
    SELECT count(*) INTO v_request_fields FROM jsonb_object_keys(v_request);
    IF v_request_fields<>4 OR jsonb_typeof(v_request->'kind') IS DISTINCT FROM 'string'
      OR v_request->>'kind' IS DISTINCT FROM 'create' OR jsonb_typeof(v_request->'title') IS DISTINCT FROM 'string'
      OR jsonb_typeof(v_request->'description') IS DISTINCT FROM 'string'
      OR jsonb_typeof(v_request->'visibility') IS DISTINCT FROM 'string'
      OR length(v_request->>'title') NOT BETWEEN 1 AND 160 OR (v_request->>'title') ~ '^[[:space:]]*$'
      OR (v_request->>'title') ~ '[[:cntrl:]]' OR length(v_request->>'description') NOT BETWEEN 1 AND 4000
      OR (v_request->>'description') ~ '^[[:space:]]*$'
      OR regexp_replace(v_request->>'description',E'[\t\n\r]','','g') ~ '[[:cntrl:]]'
      OR (v_request->>'visibility') NOT IN ('private','public') THEN
      RETURN jsonb_build_object('status','conflict');
    END IF;
  END IF;

  IF v_current=p_command_id THEN
    INSERT INTO idealab_private.project_create_generations_v1(user_id,generation)
      VALUES(v_actor,1) ON CONFLICT(user_id) DO NOTHING;
    SELECT generation INTO STRICT v_generation FROM idealab_private.project_create_generations_v1
      WHERE user_id=v_actor FOR UPDATE;
    IF v_generation=9223372036854775807 THEN RETURN jsonb_build_object('status','conflict'); END IF;
    DELETE FROM idealab_private.project_create_intents_v1
      WHERE user_id=v_actor AND command_id=p_command_id;
    GET DIAGNOSTICS v_deleted=ROW_COUNT;
    IF v_deleted<>1 THEN RETURN jsonb_build_object('status','conflict'); END IF;
    UPDATE idealab_private.project_create_generations_v1 SET generation=v_generation+1
      WHERE user_id=v_actor AND generation=v_generation;
    GET DIAGNOSTICS v_advanced=ROW_COUNT;
    IF v_advanced<>1 THEN RAISE EXCEPTION 'project create generation update lost its account lock'; END IF;
    -- The deferred delete trigger verifies this increment, or supplies it for older ack bodies.
  END IF;
  RETURN jsonb_build_object('status','acknowledged','project_id',v_project);
END;
$ack$;

REVOKE ALL ON FUNCTION idealab_private.guard_project_create_command_v1(),
  idealab_private.stamp_project_create_generation_v1(),
  idealab_private.advance_project_create_generation_v1()
  FROM PUBLIC,anon,authenticated,service_role;

-- Isolated validation patch only. Before applying, verify project ref
-- gvvqlfachzbufstzoiwi is named idealab-mec-validation; never use Grow here.
-- Apply as one tracked Supabase migration (not statement by statement). The
-- EXCLUSIVE lock on public.users serializes legacy account-row-locked creates
-- through the backfill and replacement mutation function.
DO $preflight$ BEGIN
  IF current_user <> 'postgres' OR current_database() <> 'postgres'
    OR to_regclass('idealab_private.project_commands_v1') IS NULL
    OR to_regclass('idealab_private.project_create_intents_v1') IS NOT NULL
    OR to_regclass('public.projects') IS NULL OR to_regclass('public.users') IS NULL
    OR to_regprocedure('idealab_private.lab_opening_member_ready_v1()') IS NULL
    OR to_regprocedure('idealab_private.mutate_project_v1(jsonb,uuid)') IS NULL
    OR to_regprocedure('public.mutate_project_v1(jsonb,uuid)') IS NULL
    OR to_regprocedure('idealab_private.get_own_project_create_intent_v1()') IS NOT NULL
    OR to_regprocedure('public.get_own_project_create_intent_v1()') IS NOT NULL
    OR to_regprocedure('idealab_private.ack_own_project_create_v1(uuid)') IS NOT NULL
    OR to_regprocedure('public.ack_own_project_create_v1(uuid)') IS NOT NULL
    OR NOT (SELECT relrowsecurity AND relforcerowsecurity
      FROM pg_catalog.pg_class WHERE oid='idealab_private.project_commands_v1'::regclass)
    OR has_table_privilege('authenticated','idealab_private.project_commands_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_table_privilege('anon','idealab_private.project_commands_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_table_privilege('service_role','idealab_private.project_commands_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR EXISTS (
      SELECT 1 FROM idealab_private.project_commands_v1 c
      WHERE c.request->>'kind'='create' AND c.result->>'status'='saved'
        AND NOT EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id=CASE
            WHEN c.result->>'project_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN (c.result->>'project_id')::uuid ELSE NULL END
            AND p.created_by=c.user_id
        )
    )
  THEN RAISE EXCEPTION 'unexpected isolated project intent baseline'; END IF;
END; $preflight$;

LOCK TABLE public.users IN EXCLUSIVE MODE;

CREATE TABLE idealab_private.project_create_intents_v1 (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(user_id,command_id) REFERENCES idealab_private.project_commands_v1(user_id,command_id)
);
ALTER TABLE idealab_private.project_create_intents_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE idealab_private.project_create_intents_v1 FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE idealab_private.project_create_intents_v1 FROM PUBLIC,anon,authenticated,service_role;

-- Existing successful creates have no acknowledgement signal. Keep the latest valid
-- create receipt per account unresolved so a possible lost response cannot be hidden.
WITH valid_creates AS (
  SELECT c.user_id,c.command_id,c.recorded_at,
    row_number() OVER (PARTITION BY c.user_id ORDER BY c.recorded_at DESC,c.command_id DESC) AS rank
  FROM idealab_private.project_commands_v1 c
  JOIN public.projects p ON p.id=CASE
    WHEN c.result->>'project_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (c.result->>'project_id')::uuid ELSE NULL END
    AND p.created_by=c.user_id
  WHERE c.request->>'kind'='create' AND c.result->>'status'='saved'
)
INSERT INTO idealab_private.project_create_intents_v1(user_id,command_id,recorded_at)
SELECT user_id,command_id,recorded_at FROM valid_creates WHERE rank=1;
CREATE OR REPLACE FUNCTION idealab_private.mutate_project_v1(p_command jsonb,p_command_id uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=''
AS $mutation$
DECLARE v_actor uuid:=auth.uid(); v_kind text; v_keys text[]; v_expected_keys text[]; v_key text;
  v_project_id uuid; v_request_id uuid; v_applicant uuid; v_owner uuid; v_result jsonb; v_receipt record;
  v_project public.projects%ROWTYPE; v_control idealab_private.project_controls_v1%ROWTYPE;
  v_request idealab_private.project_join_requests_v1%ROWTYPE; v_attempt idealab_private.project_join_attempts_v1%ROWTYPE;
  v_time timestamptz; v_status text; v_changed boolean:=false; v_request_revision bigint;
BEGIN
  IF NOT idealab_private.lab_opening_member_ready_v1() THEN RETURN jsonb_build_object('status','denied'); END IF;
  IF p_command_id IS NULL OR jsonb_typeof(p_command) IS DISTINCT FROM 'object' OR pg_column_size(p_command)>25000 THEN RETURN jsonb_build_object('status','invalid'); END IF;
  v_kind:=p_command->>'kind';
  v_expected_keys:=CASE v_kind
    WHEN 'create' THEN ARRAY['kind','title','description','visibility']
    WHEN 'update' THEN ARRAY['kind','project_id','expected_revision','title','description','visibility','stage']
    WHEN 'rotate_code' THEN ARRAY['kind','project_id','expected_revision']
    WHEN 'join' THEN ARRAY['kind','code']
    WHEN 'decide' THEN ARRAY['kind','request_id','expected_revision','decision']
    WHEN 'cancel' THEN ARRAY['kind','request_id','expected_revision']
    WHEN 'leave' THEN ARRAY['kind','project_id'] ELSE NULL END;
  SELECT array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(p_command) k;
  IF v_expected_keys IS NULL OR cardinality(v_keys)<>cardinality(v_expected_keys) OR NOT v_keys @> v_expected_keys THEN RETURN jsonb_build_object('status','invalid'); END IF;
  FOREACH v_key IN ARRAY v_expected_keys LOOP
    IF jsonb_typeof(p_command->v_key) IS DISTINCT FROM 'string' THEN RETURN jsonb_build_object('status','invalid'); END IF;
  END LOOP;
  IF v_kind IN ('create','update') AND (
    length(p_command->>'title') NOT BETWEEN 1 AND 160 OR (p_command->>'title') ~ '^[[:space:]]*$' OR (p_command->>'title') ~ '[[:cntrl:]]'
    OR length(p_command->>'description') NOT BETWEEN 1 AND 4000 OR (p_command->>'description') ~ '^[[:space:]]*$'
    OR regexp_replace(p_command->>'description',E'[\t\n\r]','','g') ~ '[[:cntrl:]]'
    OR (p_command->>'visibility') NOT IN ('public','private')) THEN RETURN jsonb_build_object('status','invalid'); END IF;
  IF v_kind='update' AND (p_command->>'stage') NOT IN ('ideation','in_progress','completed','showcase') THEN RETURN jsonb_build_object('status','invalid'); END IF;
  IF v_kind='decide' AND (p_command->>'decision') NOT IN ('approve','decline') THEN RETURN jsonb_build_object('status','invalid'); END IF;
  IF p_command ? 'expected_revision' AND ((p_command->>'expected_revision') !~ '^[1-9][0-9]{0,18}$'
    OR (length(p_command->>'expected_revision')=19 AND (p_command->>'expected_revision') COLLATE "C">'9223372036854775807' COLLATE "C")) THEN RETURN jsonb_build_object('status','invalid'); END IF;
  IF p_command ? 'project_id' THEN
    IF (p_command->>'project_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RETURN jsonb_build_object('status','invalid'); END IF;
    v_project_id:=(p_command->>'project_id')::uuid;
  END IF;
  IF p_command ? 'request_id' THEN
    IF (p_command->>'request_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RETURN jsonb_build_object('status','invalid'); END IF;
    v_request_id:=(p_command->>'request_id')::uuid;
    SELECT r.project_id,r.user_id,p.created_by INTO v_project_id,v_applicant,v_owner
      FROM idealab_private.project_join_requests_v1 r JOIN public.projects p ON p.id=r.project_id WHERE r.id=v_request_id;
    IF NOT FOUND OR (v_kind='decide' AND v_owner IS DISTINCT FROM v_actor) OR (v_kind='cancel' AND v_applicant IS DISTINCT FROM v_actor) THEN RETURN jsonb_build_object('status','denied'); END IF;
  END IF;
  -- Deterministic profile order before project/request locks, including applicants.
  PERFORM 1 FROM public.users WHERE id=v_actor OR (v_kind='decide' AND id=v_applicant) ORDER BY id FOR UPDATE;
  IF NOT idealab_private.lab_opening_member_ready_v1() THEN RETURN jsonb_build_object('status','denied'); END IF;
  SELECT request,result INTO v_receipt FROM idealab_private.project_commands_v1 WHERE user_id=v_actor AND command_id=p_command_id;
  IF FOUND THEN
    IF v_receipt.request IS DISTINCT FROM p_command THEN RETURN jsonb_build_object('status','conflict'); END IF;
    RETURN v_receipt.result;
  END IF;
  IF v_kind='create' AND EXISTS(SELECT 1 FROM idealab_private.project_create_intents_v1 WHERE user_id=v_actor) THEN
    RETURN jsonb_build_object('status','unresolved_create');
  END IF;
  v_time:=clock_timestamp();
  IF v_kind='create' THEN
    INSERT INTO public.projects(title,description,visibility,status,created_by,created_at,updated_at)
      VALUES(p_command->>'title',p_command->>'description',p_command->>'visibility','ideation',v_actor,v_time,v_time) RETURNING id INTO v_project_id;
    INSERT INTO idealab_private.project_controls_v1(project_id) VALUES(v_project_id);
    INSERT INTO public.project_members(project_id,user_id,role,joined_at) VALUES(v_project_id,v_actor,'lead',v_time);
    v_result:=jsonb_build_object('status','saved','project_id',v_project_id,'revision','1');
    v_changed:=true;
  ELSE
    IF v_kind='join' THEN
      SELECT * INTO v_attempt FROM idealab_private.project_join_attempts_v1 WHERE user_id=v_actor;
      IF NOT FOUND OR v_time>=v_attempt.window_started+interval '15 minutes' THEN
        INSERT INTO idealab_private.project_join_attempts_v1(user_id,window_started,attempts) VALUES(v_actor,v_time,1)
          ON CONFLICT(user_id) DO UPDATE SET window_started=excluded.window_started,attempts=1;
      ELSIF v_attempt.attempts>=10 THEN RETURN jsonb_build_object('status','try_later');
      ELSE UPDATE idealab_private.project_join_attempts_v1 SET attempts=attempts+1 WHERE user_id=v_actor; END IF;
      IF (p_command->>'code') !~ '^[A-F0-9]{32}$' THEN RETURN jsonb_build_object('status','request_unavailable'); END IF;
      SELECT project_id INTO v_project_id FROM idealab_private.project_controls_v1 WHERE join_code=p_command->>'code';
      IF NOT FOUND THEN RETURN jsonb_build_object('status','request_unavailable'); END IF;
    END IF;
    SELECT * INTO v_project FROM public.projects WHERE id=v_project_id FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('status',CASE WHEN v_kind='join' THEN 'request_unavailable' ELSE 'denied' END); END IF;
    SELECT * INTO STRICT v_control FROM idealab_private.project_controls_v1 WHERE project_id=v_project_id;
    IF v_kind='join' THEN
      IF v_control.join_code IS DISTINCT FROM p_command->>'code' THEN RETURN jsonb_build_object('status','request_unavailable'); END IF;
      IF v_project.created_by=v_actor OR EXISTS(SELECT 1 FROM public.project_members WHERE project_id=v_project_id AND user_id=v_actor) THEN
        v_result:=jsonb_build_object('status','already_member','project_id',v_project_id);
      ELSE
        SELECT * INTO v_request FROM idealab_private.project_join_requests_v1 WHERE project_id=v_project_id AND user_id=v_actor FOR UPDATE;
        IF FOUND AND v_request.status='pending' THEN
          v_request_id:=v_request.id;
        ELSIF FOUND THEN
          IF v_request.revision=9223372036854775807 THEN RETURN jsonb_build_object('status','unavailable'); END IF;
          UPDATE idealab_private.project_join_requests_v1 SET status='pending',revision=revision+1,created_at=v_time,updated_at=v_time WHERE id=v_request.id RETURNING id,revision INTO v_request_id,v_request_revision;
          v_changed:=true;
        ELSE
          INSERT INTO idealab_private.project_join_requests_v1(project_id,user_id,created_at,updated_at) VALUES(v_project_id,v_actor,v_time,v_time) RETURNING id,revision INTO v_request_id,v_request_revision;
          v_changed:=true;
        END IF;
        v_result:=jsonb_build_object('status','requested','request_id',v_request_id);
      END IF;
    ELSIF v_kind IN ('update','rotate_code') THEN
      IF v_project.created_by IS DISTINCT FROM v_actor THEN RETURN jsonb_build_object('status','denied'); END IF;
      IF v_control.revision::text IS DISTINCT FROM p_command->>'expected_revision' THEN RETURN jsonb_build_object('status','conflict'); END IF;
      IF v_control.revision=9223372036854775807 THEN RETURN jsonb_build_object('status','unavailable'); END IF;
      IF v_kind='update' THEN
        UPDATE public.projects SET title=p_command->>'title',description=p_command->>'description',visibility=p_command->>'visibility',status=p_command->>'stage',updated_at=v_time WHERE id=v_project_id;
        UPDATE idealab_private.project_controls_v1 SET revision=revision+1 WHERE project_id=v_project_id;
      ELSE
        UPDATE idealab_private.project_controls_v1 SET join_code=upper(replace(gen_random_uuid()::text,'-','')),revision=revision+1 WHERE project_id=v_project_id;
        UPDATE public.projects SET updated_at=v_time WHERE id=v_project_id;
      END IF;
      v_result:=jsonb_build_object('status','saved','project_id',v_project_id,'revision',(v_control.revision+1)::text); v_changed:=true;
    ELSIF v_kind='leave' THEN
      IF v_project.created_by=v_actor THEN RETURN jsonb_build_object('status','creator_must_remain'); END IF;
      IF NOT EXISTS(SELECT 1 FROM public.project_members WHERE project_id=v_project_id AND user_id=v_actor) THEN RETURN jsonb_build_object('status','denied'); END IF;
      DELETE FROM public.project_members WHERE project_id=v_project_id AND user_id=v_actor;
      v_changed:=FOUND; v_result:=jsonb_build_object('status','left');
    ELSE
      SELECT * INTO STRICT v_request FROM idealab_private.project_join_requests_v1 WHERE id=v_request_id FOR UPDATE;
      IF v_request.status<>'pending' OR v_request.revision::text IS DISTINCT FROM p_command->>'expected_revision' THEN RETURN jsonb_build_object('status','conflict'); END IF;
      IF v_request.revision=9223372036854775807 THEN RETURN jsonb_build_object('status','unavailable'); END IF;
      IF v_kind='decide' THEN
        IF v_project.created_by IS DISTINCT FROM v_actor THEN RETURN jsonb_build_object('status','denied'); END IF;
        IF p_command->>'decision'='approve' THEN
          IF NOT idealab_private.project_applicant_ready_v1(v_applicant) THEN RETURN jsonb_build_object('status','applicant_unavailable'); END IF;
          INSERT INTO public.project_members(project_id,user_id,role,joined_at) VALUES(v_project_id,v_applicant,'member',v_time)
            ON CONFLICT(project_id,user_id) DO NOTHING;
          v_status:='approved';
        ELSE v_status:='declined'; END IF;
      ELSE v_status:='cancelled'; END IF;
      UPDATE idealab_private.project_join_requests_v1 SET status=v_status,revision=revision+1,updated_at=v_time WHERE id=v_request_id;
      v_request_revision:=v_request.revision+1;
      v_result:=jsonb_build_object('status','saved','project_id',CASE WHEN v_kind='decide' THEN v_project_id ELSE NULL END); v_changed:=true;
    END IF;
  END IF;
  INSERT INTO idealab_private.project_commands_v1(user_id,command_id,request,result) VALUES(v_actor,p_command_id,p_command,v_result);
  IF v_kind='create' THEN
    INSERT INTO idealab_private.project_create_intents_v1(user_id,command_id,recorded_at)
      VALUES(v_actor,p_command_id,v_time);
  END IF;
  IF v_changed THEN INSERT INTO idealab_private.project_events_v1(project_id,actor_id,command_id,action,outcome,request_id,request_revision,recorded_at)
    VALUES(v_project_id,v_actor,p_command_id,v_kind,coalesce(v_status,CASE v_kind WHEN 'join' THEN 'pending' ELSE v_kind END),v_request_id,v_request_revision,v_time); END IF;
  RETURN v_result;
END;
$mutation$;

CREATE FUNCTION idealab_private.get_own_project_create_intent_v1() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=''
AS $intent$
DECLARE v_command uuid; v_payload jsonb; v_project uuid; v_payload_fields integer;
BEGIN
  IF auth.uid() IS NULL OR NOT idealab_private.lab_opening_member_ready_v1() THEN
    RETURN jsonb_build_object('status','unavailable');
  END IF;
  SELECT i.command_id INTO v_command
    FROM idealab_private.project_create_intents_v1 i WHERE i.user_id=auth.uid();
  IF NOT FOUND THEN RETURN jsonb_build_object('status','clear'); END IF;

  -- A present but corrupt/incomplete slot is never reported as clear.
  SELECT c.request,p.id INTO v_payload,v_project
    FROM idealab_private.project_commands_v1 c
    LEFT JOIN public.projects p ON p.id=CASE
      WHEN c.result->>'project_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN (c.result->>'project_id')::uuid ELSE NULL END
      AND p.created_by=auth.uid()
    WHERE c.user_id=auth.uid() AND c.command_id=v_command
      AND c.request->>'kind'='create' AND c.result->>'status'='saved'
      AND c.result->>'project_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  IF NOT FOUND OR jsonb_typeof(v_payload) IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('status','unresolved','command_id',v_command,'payload',NULL,'project_id',v_project);
  END IF;
  SELECT count(*) INTO v_payload_fields FROM jsonb_object_keys(v_payload);
  IF v_payload_fields<>4
    OR jsonb_typeof(v_payload->'kind') IS DISTINCT FROM 'string' OR v_payload->>'kind' IS DISTINCT FROM 'create'
    OR jsonb_typeof(v_payload->'title') IS DISTINCT FROM 'string'
    OR jsonb_typeof(v_payload->'description') IS DISTINCT FROM 'string'
    OR jsonb_typeof(v_payload->'visibility') IS DISTINCT FROM 'string'
    OR length(v_payload->>'title') NOT BETWEEN 1 AND 160
    OR (v_payload->>'title') ~ '^[[:space:]]*$' OR (v_payload->>'title') ~ '[[:cntrl:]]'
    OR length(v_payload->>'description') NOT BETWEEN 1 AND 4000
    OR (v_payload->>'description') ~ '^[[:space:]]*$'
    OR regexp_replace(v_payload->>'description',E'[\t\n\r]','','g') ~ '[[:cntrl:]]'
    OR (v_payload->>'visibility') NOT IN ('public','private') THEN
    RETURN jsonb_build_object('status','unresolved','command_id',v_command,'payload',NULL,'project_id',v_project);
  END IF;
  RETURN jsonb_build_object('status','unresolved','command_id',v_command,'payload',v_payload,'project_id',v_project);
END;
$intent$;

CREATE FUNCTION idealab_private.ack_own_project_create_v1(p_command_id uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=''
AS $ack$
DECLARE v_actor uuid:=auth.uid(); v_current uuid; v_project_ref uuid; v_project uuid; v_owner uuid;
  v_request jsonb; v_deleted integer; v_request_fields integer;
BEGIN
  IF v_actor IS NULL OR p_command_id IS NULL OR NOT idealab_private.lab_opening_member_ready_v1() THEN
    RETURN jsonb_build_object('status','conflict');
  END IF;
  -- Use the same account lock/order as mutate_project_v1 to serialize ack vs create.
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
    -- If the saved project no longer exists, permit acknowledgment only when the
    -- exact original create payload is still complete enough to review.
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
    DELETE FROM idealab_private.project_create_intents_v1
      WHERE user_id=v_actor AND command_id=p_command_id;
    GET DIAGNOSTICS v_deleted=ROW_COUNT;
    IF v_deleted<>1 THEN RETURN jsonb_build_object('status','conflict'); END IF;
  END IF;
  -- If there is no slot, this is an idempotent retry of an already acknowledged
  -- valid receipt. A different current slot was rejected above and is untouched.
  RETURN jsonb_build_object('status','acknowledged','project_id',v_project);
END;
$ack$;

CREATE FUNCTION public.get_own_project_create_intent_v1() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $wrapper$
  SELECT idealab_private.get_own_project_create_intent_v1()
$wrapper$;
CREATE FUNCTION public.ack_own_project_create_v1(p_command_id uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path='' AS $wrapper$
  SELECT idealab_private.ack_own_project_create_v1(p_command_id)
$wrapper$;

REVOKE ALL ON FUNCTION idealab_private.get_own_project_create_intent_v1(),
  idealab_private.ack_own_project_create_v1(uuid),
  public.get_own_project_create_intent_v1(),public.ack_own_project_create_v1(uuid)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION idealab_private.get_own_project_create_intent_v1(),
  idealab_private.ack_own_project_create_v1(uuid),
  public.get_own_project_create_intent_v1(),public.ack_own_project_create_v1(uuid)
  TO authenticated;

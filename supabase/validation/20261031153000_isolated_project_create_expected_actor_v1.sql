-- Isolated validation only. Bind a client create to the account shown in the UI.
DO $preflight$
BEGIN
  IF current_user<>'postgres' OR current_database()<>'postgres'
    OR to_regclass('public.projects') IS NULL
    OR to_regclass('public.project_members') IS NULL
    OR to_regclass('public.users') IS NULL
    OR to_regclass('idealab_private.project_create_intents_v1') IS NULL
    OR to_regclass('idealab_private.project_create_generations_v1') IS NULL
    OR to_regprocedure('public.mutate_project_v1(jsonb,uuid,bigint)') IS NULL
    OR to_regprocedure('idealab_private.mutate_project_guard_v1(jsonb,uuid,bigint)') IS NULL
    OR to_regprocedure('public.mutate_project_for_account_v1(jsonb,uuid,bigint,uuid)') IS NOT NULL THEN
    RAISE EXCEPTION 'unexpected isolated project create generation contract';
  END IF;
END;
$preflight$;

CREATE FUNCTION public.mutate_project_for_account_v1(
  p_command jsonb,
  p_command_id uuid,
  p_create_generation bigint,
  p_expected_user_id uuid
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=''
AS $bound$
BEGIN
  IF p_expected_user_id IS NULL OR auth.uid() IS DISTINCT FROM p_expected_user_id THEN
    RETURN jsonb_build_object('status','denied');
  END IF;
  IF p_command->>'kind' IS DISTINCT FROM 'create' THEN
    RETURN jsonb_build_object('status','invalid');
  END IF;
  RETURN public.mutate_project_v1(p_command,p_command_id,p_create_generation);
END;
$bound$;

REVOKE ALL ON FUNCTION public.mutate_project_for_account_v1(jsonb,uuid,bigint,uuid)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.mutate_project_for_account_v1(jsonb,uuid,bigint,uuid)
  TO authenticated;

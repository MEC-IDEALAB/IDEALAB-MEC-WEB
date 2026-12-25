-- Isolated validation only. Every project and command write rolls back.
BEGIN;
SET LOCAL plpgsql.check_asserts=on;

DO $setup$
DECLARE actor uuid; other uuid:='00000000-0000-4000-8000-000000000005'; test_project uuid;
BEGIN
  SELECT user_id INTO STRICT actor
  FROM idealab_private.lab_opening_permissions_v1 WHERE is_active;
  ASSERT actor<>other,'distinct identities';

  INSERT INTO public.projects(title,description,visibility,status,created_by)
    VALUES('ROLLBACK account-bound leave fixture','Transactional fixture only.','private','ideation',other)
    RETURNING id INTO test_project;
  INSERT INTO idealab_private.project_controls_v1(project_id) VALUES(test_project);
  INSERT INTO public.project_members(project_id,user_id,role) VALUES(test_project,actor,'member');

  PERFORM set_config('idealab_test.actor',actor::text,true);
  PERFORM set_config('idealab_test.other',other::text,true);
  PERFORM set_config('idealab_test.project_id',test_project::text,true);
END;
$setup$;

SET LOCAL ROLE authenticated;
DO $cases$
DECLARE
  actor uuid:=current_setting('idealab_test.actor')::uuid;
  other uuid:=current_setting('idealab_test.other')::uuid;
  test_project uuid:=current_setting('idealab_test.project_id')::uuid;
  command_id uuid:=gen_random_uuid();
  command jsonb:=jsonb_build_object('kind','leave','project_id',current_setting('idealab_test.project_id'));
  result jsonb;
BEGIN
  PERFORM set_config('request.jwt.claim.sub',actor::text,true);
  result:=public.mutate_project_for_account_v1(command,command_id,NULL,other);
  ASSERT result='{"status":"denied"}'::jsonb,'mismatched expected account is rejected';
  ASSERT EXISTS(SELECT 1 FROM jsonb_array_elements(public.get_project_v1(test_project)->'members') AS m(member)
    WHERE member->>'is_self'='true'),
    'mismatched account leaves membership unchanged';

  result:=public.mutate_project_for_account_v1(command,command_id,NULL,actor);
  ASSERT result=jsonb_build_object('status','left'),'matching account can leave';
  ASSERT NOT EXISTS(SELECT 1 FROM jsonb_array_elements(public.get_project_v1(test_project)->'members') AS m(member)
    WHERE member->>'is_self'='true'),
    'matching account membership is removed';

  ASSERT public.mutate_project_for_account_v1(command,command_id,NULL,actor)=result,
    'uncertain reply retry returns the exact stored result';
END;
$cases$;
RESET ROLE;
ROLLBACK;

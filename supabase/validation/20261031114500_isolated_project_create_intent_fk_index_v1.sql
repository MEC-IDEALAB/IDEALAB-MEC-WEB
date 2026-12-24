-- Validation-only follow-up for idealab-mec-validation (ref gvvqlfachzbufstzoiwi).
-- Apply through the tracked transactional migration runner; do not paste into the SQL editor.
-- Covers the composite command-receipt FK without changing member-visible behavior.
DO $migration$
DECLARE
  v_table oid := to_regclass('idealab_private.project_create_intents_v1');
  v_index oid := to_regclass('idealab_private.project_create_intents_v1_command_v1');
  v_matches boolean;
BEGIN
  IF v_table IS NULL THEN
    RAISE EXCEPTION 'project-create intent table is missing; apply its tracked migration first';
  END IF;
  IF v_index IS NULL THEN
    CREATE INDEX project_create_intents_v1_command_v1
      ON idealab_private.project_create_intents_v1 USING btree(user_id,command_id);
  ELSE
    SELECT i.indrelid=v_table
      AND i.indisvalid
      AND i.indisready
      AND i.indpred IS NULL
      AND i.indexprs IS NULL
      AND i.indnkeyatts=2
      AND i.indnatts=2
      AND pg_get_indexdef(i.indexrelid,1,true)='user_id'
      AND pg_get_indexdef(i.indexrelid,2,true)='command_id'
      AND am.amname='btree'
      INTO v_matches
    FROM pg_index i
    JOIN pg_class idx ON idx.oid=i.indexrelid
    JOIN pg_am am ON am.oid=idx.relam
    WHERE i.indexrelid=v_index;
    IF NOT coalesce(v_matches,false) THEN
      RAISE EXCEPTION 'project-create intent FK index name is occupied by an unexpected definition';
    END IF;
  END IF;
END;
$migration$;

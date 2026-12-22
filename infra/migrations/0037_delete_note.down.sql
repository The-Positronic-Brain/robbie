-- What was erased stays erased. The files of deleted notes are removed by a job that needs
-- app_object_in_use, so this does not go down while one is waiting.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM outbox_jobs
              WHERE job_type = 'object.remove' AND status <> 'succeeded') THEN
    RAISE EXCEPTION '0037: files of deleted notes are still waiting to be removed. Run brain-worker until they are gone; nothing was changed.';
  END IF;
END;
$$;
DROP FUNCTION app_object_in_use(text);
DROP FUNCTION app_erase_note(uuid);
DROP FUNCTION app_lock_note(uuid);
DROP FUNCTION app_can_delete_note(uuid);
DROP FUNCTION app_note_claims(uuid);
DROP FUNCTION app_support_notes();
DROP FUNCTION app_without_words(jsonb, text);

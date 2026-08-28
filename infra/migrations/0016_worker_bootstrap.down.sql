DROP FUNCTION IF EXISTS finish_ai_job(uuid, boolean, boolean, text, text, text, text, integer, jsonb);
DROP FUNCTION IF EXISTS resolve_leased_job(uuid, uuid, boolean);
DROP FUNCTION IF EXISTS lease_ai_jobs(uuid, uuid, text[], integer, integer);
DROP FUNCTION IF EXISTS worker_heartbeat(uuid, uuid);
DROP FUNCTION IF EXISTS register_compute_worker(uuid, text, jsonb, text, text);
DROP FUNCTION IF EXISTS resolve_service_principal(text);

DROP FUNCTION IF EXISTS touch_device_token(uuid);
DROP FUNCTION IF EXISTS resolve_device_session(uuid);
DROP FUNCTION IF EXISTS redeem_device_challenge(uuid, text);
DROP FUNCTION IF EXISTS issue_device_challenge(uuid, text, integer);
DROP FUNCTION IF EXISTS enroll_device(text, text, text, text, text);

DROP TABLE IF EXISTS device_challenges;
DROP TABLE IF EXISTS device_enrollments;

ALTER TABLE devices
  DROP COLUMN IF EXISTS last_token_at,
  DROP COLUMN IF EXISTS enrolled_at,
  DROP COLUMN IF EXISTS key_algorithm;

-- 0020 — device credentials (spec §7.5).
--
-- §7.5 is explicit: "Service principals: client credentials o claves de dispositivo, nunca
-- sesiones humanas reutilizadas". Until now the phone and the desktop held a bearer token
-- minted for a *person* and pasted in by hand — which is exactly the reused human session the
-- spec forbids, with no expiry short enough to matter and no way to revoke one device without
-- revoking the person.
--
-- What replaces it: the device generates a key pair in whatever hardware keystore it has, the
-- private half never leaves that keystore, and the server stores only the public half. A
-- device proves itself by signing a server-issued nonce, and receives a short-lived access
-- token in exchange. Revoking a device is one UPDATE and takes effect within the token's
-- lifetime, without touching the person's own sessions.
--
-- Three things are deliberately NOT here:
--   * The private key. There is no column for it and no route that would accept one.
--   * The enrollment code. Only its SHA-256 is stored, so a database read cannot enroll a
--     device — the same reasoning that applies to a password.
--   * Any way to list devices from the unauthenticated path. Every function below is
--     constrained to one exact id or one exact hash, so none of them enumerates.

-- `public_key` already exists (migration 0002) and was never populated. These say how to read
-- it, when the key was established, and when it was last exchanged for a token.
ALTER TABLE devices
  ADD COLUMN key_algorithm  text
    CHECK (key_algorithm IS NULL OR key_algorithm IN ('ecdsa-p256')),
  ADD COLUMN enrolled_at    timestamptz,
  ADD COLUMN last_token_at  timestamptz;

-- P-256 rather than Ed25519 because that is what the Android Keystore will hold in hardware
-- on the phones this has to run on; Ed25519 support there begins at API 33 and is not
-- universal even then. The column exists so a second algorithm is an added value rather than
-- a migration of every stored key.
COMMENT ON COLUMN devices.key_algorithm IS
  'How to read public_key. ecdsa-p256 = SPKI DER, base64, verified with SHA256withECDSA.';

-- A pairing code, created by a signed-in person, redeemable exactly once, by one device.
--
-- Bounded by BOTH a short expiry and single use. Either alone is insufficient: an unexpiring
-- single-use code left in a chat log is a standing invitation, and a reusable short-lived one
-- enrolls every device that sees it.
CREATE TABLE device_enrollments (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- SHA-256 of the code. The code itself is shown once, at creation, and never stored.
  code_hash        text NOT NULL UNIQUE,
  label            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  consumed_at      timestamptz,
  device_id        uuid REFERENCES devices(id) ON DELETE SET NULL
);

CREATE INDEX device_enrollments_by_user ON device_enrollments (user_id, created_at DESC);

-- One nonce, one signature, one token.
--
-- A challenge-response rather than a self-signed assertion carrying a timestamp. A timestamp
-- needs a tolerance window, and every second of that window is a second in which a captured
-- assertion can be replayed by anyone who saw it. A nonce the server chose and can only
-- redeem once has no such window.
CREATE TABLE device_challenges (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  device_id    uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  nonce_hash   text NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  consumed_at  timestamptz
);

CREATE INDEX device_challenges_expiry ON device_challenges (expires_at);

ALTER TABLE device_enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_enrollments FORCE  ROW LEVEL SECURITY;
ALTER TABLE device_challenges  ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_challenges  FORCE  ROW LEVEL SECURITY;

-- A person sees the codes they created, and nobody else's.
CREATE POLICY device_enrollments_own ON device_enrollments FOR ALL
  USING (user_id = app_current_user_id() AND organization_id = app_current_organization_id())
  WITH CHECK (user_id = app_current_user_id() AND organization_id = app_current_organization_id());

-- device_challenges gets no policy at all, on purpose. RLS denies by default once forced, so
-- the only access is through the SECURITY DEFINER functions below — nothing can read a
-- pending nonce through an ordinary query, including a route that meant to.

-- Redeem a pairing code and register the device's key, atomically.
--
-- One statement does the check and the consumption, so two devices racing on the same code
-- cannot both win: the UPDATE ... WHERE consumed_at IS NULL is the lock.
CREATE OR REPLACE FUNCTION enroll_device(
  p_code_hash      text,
  p_name           text,
  p_platform       text,
  p_public_key     text,
  p_key_algorithm  text
) RETURNS TABLE (device_id uuid, user_id uuid, organization_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_enrollment device_enrollments%ROWTYPE;
  v_device_id  uuid;
BEGIN
  UPDATE device_enrollments e
     SET consumed_at = now()
   WHERE e.code_hash = p_code_hash
     AND e.consumed_at IS NULL
     AND e.expires_at > now()
  RETURNING e.* INTO v_enrollment;

  IF v_enrollment.id IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO devices (user_id, name, platform, public_key, key_algorithm, enrolled_at,
                       last_seen_at)
  VALUES (v_enrollment.user_id, p_name, p_platform, p_public_key, p_key_algorithm, now(), now())
  RETURNING id INTO v_device_id;

  UPDATE device_enrollments SET device_id = v_device_id WHERE id = v_enrollment.id;

  RETURN QUERY SELECT v_device_id, v_enrollment.user_id, v_enrollment.organization_id;
END;
$$;

-- Record a challenge for a device that could actually answer it.
--
-- Returns false for an unknown id, a revoked device and one with no key alike: telling those
-- apart would let an unauthenticated caller probe which device ids exist.
CREATE OR REPLACE FUNCTION issue_device_challenge(
  p_device_id   uuid,
  p_nonce_hash  text,
  p_ttl_seconds integer
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_ok boolean;
BEGIN
  SELECT true INTO v_ok
  FROM devices d
  WHERE d.id = p_device_id AND d.revoked_at IS NULL AND d.public_key IS NOT NULL;

  IF v_ok IS NOT TRUE THEN
    RETURN false;
  END IF;

  -- Housekeeping on the way past: this table is write-heavy and read-once, and a periodic job
  -- to clear it would be a moving part whose only purpose is deleting rows nobody can read.
  DELETE FROM device_challenges WHERE expires_at < now() - interval '1 hour';

  INSERT INTO device_challenges (device_id, nonce_hash, expires_at)
  VALUES (p_device_id, p_nonce_hash, now() + make_interval(secs => p_ttl_seconds));

  RETURN true;
END;
$$;

-- Burn a nonce and hand back the key to check the signature with.
--
-- Consumed before the signature is verified, deliberately. A nonce that survives a failed
-- verification is a nonce an attacker can keep guessing against; one attempt per challenge is
-- the property worth having, and the cost of a wrong guess is one extra round trip.
CREATE OR REPLACE FUNCTION redeem_device_challenge(
  p_device_id   uuid,
  p_nonce_hash  text
) RETURNS TABLE (user_id uuid, public_key text, key_algorithm text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_challenge_id uuid;
BEGIN
  UPDATE device_challenges c
     SET consumed_at = now()
   WHERE c.device_id = p_device_id
     AND c.nonce_hash = p_nonce_hash
     AND c.consumed_at IS NULL
     AND c.expires_at > now()
  RETURNING c.id INTO v_challenge_id;

  IF v_challenge_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
    SELECT d.user_id, d.public_key, d.key_algorithm
    FROM devices d
    WHERE d.id = p_device_id AND d.revoked_at IS NULL AND d.public_key IS NOT NULL;
END;
$$;

-- The identity a device session speaks as.
--
-- A device token names a device, not an OIDC subject, but everything downstream — /v1/me,
-- the journal, the audit trail — is written in terms of the person. This returns the local
-- user's own issuer/subject so a device session resolves to exactly the same principal a
-- browser session would, with the device id attached.
-- `organization_id` comes from the enrollment that created the device, not from a "current"
-- organization: there is no such thing server-side (§7.1, and the auth hook's comment on why
-- organization selection is explicit). It is returned so a device re-establishing a session
-- has something to put in X-Robbie-Organization without a second round trip; a client that
-- already knows which organization it wants ignores it.
CREATE OR REPLACE FUNCTION resolve_device_session(p_device_id uuid)
RETURNS TABLE (user_id uuid, issuer text, subject text, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT u.id, ai.issuer, ai.subject,
         (SELECT e.organization_id FROM device_enrollments e
           WHERE e.device_id = d.id ORDER BY e.created_at DESC LIMIT 1)
  FROM devices d
  JOIN users u ON u.id = d.user_id AND u.deleted_at IS NULL
  JOIN auth_identities ai ON ai.user_id = u.id
  WHERE d.id = p_device_id
    AND d.revoked_at IS NULL
  ORDER BY ai.created_at
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION touch_device_token(p_device_id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  UPDATE devices SET last_token_at = now(), last_seen_at = now() WHERE id = p_device_id;
$$;

REVOKE EXECUTE ON FUNCTION enroll_device(text, text, text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION issue_device_challenge(uuid, text, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION redeem_device_challenge(uuid, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION resolve_device_session(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION touch_device_token(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION enroll_device(text, text, text, text, text) TO robbie_app;
GRANT EXECUTE ON FUNCTION issue_device_challenge(uuid, text, integer) TO robbie_app;
GRANT EXECUTE ON FUNCTION redeem_device_challenge(uuid, text) TO robbie_app;
GRANT EXECUTE ON FUNCTION resolve_device_session(uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION touch_device_token(uuid) TO robbie_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON device_enrollments TO robbie_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON device_challenges TO robbie_app;

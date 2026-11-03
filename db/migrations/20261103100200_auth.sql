-- migrate:up
-- Tokens, WebAuthn credentials and the CLI login handshake (PLAN.md §5, §5.1).
--
-- Authentication happens before any workspace context exists, so every
-- pre-auth read or write goes through a narrow SECURITY DEFINER function.
-- tandem_app gets no direct access to these tables. Secrets (tokens, invite
-- codes, CLI codes) are stored only as SHA-256 hashes of 256-bit random values.

CREATE TABLE api_token (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  principal_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('pat', 'cli_session', 'web_session', 'agent', 'service')),
  hash bytea NOT NULL UNIQUE CHECK (length(hash) = 32),
  scopes text[] NOT NULL,
  created_by uuid REFERENCES principal(id) ON DELETE SET NULL,
  issued_via_credential uuid,              -- FK added below, once webauthn_credential exists
  device_label text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  idle_expires_after interval,
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX api_token_principal ON api_token (principal_id) WHERE revoked_at IS NULL;

CREATE TABLE webauthn_credential (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  credential_id bytea NOT NULL UNIQUE,     -- raw ID; base64url only at the API edge
  public_key bytea NOT NULL,               -- COSE_Key
  sign_count bigint NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
  transports text[] NOT NULL DEFAULT '{}',
  aaguid uuid,
  backup_eligible boolean NOT NULL,
  backup_state boolean NOT NULL,
  nickname text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE INDEX webauthn_credential_principal ON webauthn_credential (principal_id);

-- Deleting the passkey that issued a CLI session revokes it (PLAN.md §5.1).
ALTER TABLE api_token ADD CONSTRAINT api_token_issued_via_credential_fkey
  FOREIGN KEY (issued_via_credential) REFERENCES webauthn_credential(id) ON DELETE CASCADE;

CREATE TABLE webauthn_challenge (
  challenge bytea PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('register', 'login')),
  principal_id uuid REFERENCES principal(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

CREATE TABLE principal_invite (
  code_hash bytea PRIMARY KEY CHECK (length(code_hash) = 32),
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  role ws_role NOT NULL,
  created_by uuid REFERENCES principal(id) ON DELETE SET NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  consumed_by uuid REFERENCES principal(id) ON DELETE SET NULL
);

CREATE TABLE cli_auth_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash bytea NOT NULL UNIQUE CHECK (length(code_hash) = 32),
  code_challenge text NOT NULL CHECK (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),  -- S256, base64url
  principal_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  credential_id uuid NOT NULL REFERENCES webauthn_credential(id) ON DELETE CASCADE,
  scopes text[] NOT NULL,
  device_label text,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);

ALTER TABLE api_token          ENABLE ROW LEVEL SECURITY;
ALTER TABLE webauthn_credential ENABLE ROW LEVEL SECURITY;
ALTER TABLE webauthn_challenge ENABLE ROW LEVEL SECURITY;
ALTER TABLE principal_invite   ENABLE ROW LEVEL SECURITY;
ALTER TABLE cli_auth_request   ENABLE ROW LEVEL SECURITY;

-- Listing your own tokens and passkeys (settings pages). Writes go through functions.
CREATE POLICY api_token_own ON api_token FOR SELECT TO tandem_app
  USING (workspace_id = tandem_current_workspace() AND principal_id = tandem_current_principal());
CREATE POLICY webauthn_credential_own ON webauthn_credential FOR SELECT TO tandem_app
  USING (principal_id = tandem_current_principal());
GRANT SELECT (id, workspace_id, principal_id, kind, scopes, created_by, issued_via_credential,
              device_label, created_at, expires_at, last_used_at, revoked_at) ON api_token TO tandem_app;
GRANT SELECT (id, principal_id, transports, aaguid, backup_eligible, backup_state, nickname,
              created_at, last_used_at) ON webauthn_credential TO tandem_app;

-- Effective scopes: requested ∩ what the role allows.
CREATE FUNCTION tandem_cap_scopes(p_role ws_role, p_scopes text[]) RETURNS text[]
  LANGUAGE sql STABLE
  AS $$
  SELECT coalesce(array_agg(s ORDER BY s), '{}')
  FROM (SELECT DISTINCT unnest(p_scopes) AS s) req
  WHERE EXISTS (SELECT 1 FROM role_scope rs WHERE rs.role = p_role AND rs.scope = req.s)
$$;

-- ── Tokens ─────────────────────────────────────────────────────────────
CREATE FUNCTION tandem_authenticate(p_hash bytea)
  RETURNS TABLE (token_id uuid, principal_id uuid, workspace_id uuid, kind text, role ws_role, scopes text[])
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
#variable_conflict use_column
DECLARE t api_token; r ws_role;
BEGIN
  SELECT * INTO t FROM api_token
  WHERE hash = p_hash
    AND revoked_at IS NULL
    AND (expires_at IS NULL OR expires_at > now())
    AND (idle_expires_after IS NULL OR coalesce(last_used_at, created_at) + idle_expires_after > now());
  IF NOT FOUND THEN RETURN; END IF;

  -- Role is read live, so a downgrade applies on the very next request.
  SELECT m.role INTO r FROM membership m
  WHERE m.workspace_id = t.workspace_id AND m.principal_id = t.principal_id;
  IF NOT FOUND THEN RETURN; END IF;

  IF t.last_used_at IS NULL OR t.last_used_at < now() - interval '1 minute' THEN
    UPDATE api_token SET last_used_at = now() WHERE id = t.id;
  END IF;

  RETURN QUERY SELECT t.id, t.principal_id, t.workspace_id, t.kind, r, tandem_cap_scopes(r, t.scopes);
END $$;

-- p_issuer is who is minting: the principal itself for its own sessions, or
-- a human delegating to an agent. Scopes are capped by the holder's role AND,
-- for delegation, by the issuer's role.
CREATE FUNCTION tandem_issue_token(
  p_workspace uuid, p_principal uuid, p_kind text, p_hash bytea, p_scopes text[],
  p_issuer uuid, p_ttl interval DEFAULT NULL, p_idle interval DEFAULT NULL,
  p_credential uuid DEFAULT NULL, p_device_label text DEFAULT NULL)
  RETURNS TABLE (token_id uuid, scopes text[], expires_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
#variable_conflict use_column
DECLARE holder_role ws_role; issuer_role ws_role; capped text[]; tid uuid; exp timestamptz;
BEGIN
  SELECT role INTO holder_role FROM membership WHERE workspace_id = p_workspace AND principal_id = p_principal;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'principal is not a member of the workspace' USING ERRCODE = '42501';
  END IF;
  capped := tandem_cap_scopes(holder_role, p_scopes);

  IF p_issuer IS DISTINCT FROM p_principal THEN
    SELECT role INTO issuer_role FROM membership WHERE workspace_id = p_workspace AND principal_id = p_issuer;
    IF NOT FOUND OR NOT ('tokens:delegate' = ANY (tandem_cap_scopes(issuer_role, ARRAY['tokens:delegate']))) THEN
      RAISE EXCEPTION 'issuer may not delegate tokens in this workspace' USING ERRCODE = '42501';
    END IF;
    capped := tandem_cap_scopes(issuer_role, capped);
  END IF;

  exp := CASE WHEN p_ttl IS NULL THEN NULL ELSE now() + p_ttl END;
  INSERT INTO api_token (workspace_id, principal_id, kind, hash, scopes, created_by,
                         issued_via_credential, device_label, expires_at, idle_expires_after)
  VALUES (p_workspace, p_principal, p_kind, p_hash, capped, p_issuer,
          p_credential, p_device_label, exp, p_idle)
  RETURNING id INTO tid;

  PERFORM tandem_append_event_as(p_workspace, 'principal:' || p_principal, NULL, 'auth.token_issued',
    p_issuer, jsonb_build_object('token_id', tid, 'kind', p_kind, 'scopes', to_jsonb(capped),
                                 'device_label', p_device_label, 'expires_at', exp));
  RETURN QUERY SELECT tid, capped, exp;
END $$;

CREATE FUNCTION tandem_revoke_token(p_token uuid) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE t api_token;
BEGIN
  UPDATE api_token SET revoked_at = now()
  WHERE id = p_token AND revoked_at IS NULL
    AND (principal_id = tandem_current_principal() OR created_by = tandem_current_principal())
  RETURNING * INTO t;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM tandem_append_event_as(t.workspace_id, 'principal:' || t.principal_id, NULL, 'auth.token_revoked',
    tandem_current_principal(), jsonb_build_object('token_id', t.id));
  RETURN true;
END $$;

-- ── WebAuthn ───────────────────────────────────────────────────────────
CREATE FUNCTION tandem_challenge_create(p_challenge bytea, p_purpose text, p_principal uuid, p_ttl interval DEFAULT interval '5 minutes')
  RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
  DELETE FROM webauthn_challenge WHERE expires_at < now();
  INSERT INTO webauthn_challenge (challenge, purpose, principal_id, expires_at)
  VALUES (p_challenge, p_purpose, p_principal, now() + p_ttl);
$$;

-- Single use: the row is deleted whether or not verification then succeeds.
CREATE FUNCTION tandem_challenge_consume(p_challenge bytea, p_purpose text)
  RETURNS TABLE (found boolean, principal_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
#variable_conflict use_column
DECLARE c webauthn_challenge;
BEGIN
  DELETE FROM webauthn_challenge
  WHERE challenge = p_challenge AND purpose = p_purpose AND expires_at > now()
  RETURNING * INTO c;
  RETURN QUERY SELECT FOUND, c.principal_id;
END $$;

CREATE FUNCTION tandem_webauthn_get(p_credential_id bytea)
  RETURNS TABLE (id uuid, principal_id uuid, public_key bytea, sign_count bigint, transports text[])
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
  SELECT c.id, c.principal_id, c.public_key, c.sign_count, c.transports
  FROM webauthn_credential c JOIN principal p ON p.id = c.principal_id
  WHERE c.credential_id = p_credential_id AND p.kind = 'human'
$$;

CREATE FUNCTION tandem_webauthn_list(p_principal uuid)
  RETURNS TABLE (credential_id bytea, transports text[])
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT credential_id, transports FROM webauthn_credential WHERE principal_id = p_principal $$;

CREATE FUNCTION tandem_webauthn_add(
  p_principal uuid, p_credential_id bytea, p_public_key bytea, p_sign_count bigint,
  p_transports text[], p_aaguid uuid, p_backup_eligible boolean, p_backup_state boolean,
  p_nickname text DEFAULT NULL)
  RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE cid uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM principal WHERE id = p_principal AND kind = 'human') THEN
    RAISE EXCEPTION 'passkeys belong to human principals only' USING ERRCODE = '42501';
  END IF;
  INSERT INTO webauthn_credential (principal_id, credential_id, public_key, sign_count, transports,
                                   aaguid, backup_eligible, backup_state, nickname)
  VALUES (p_principal, p_credential_id, p_public_key, p_sign_count, p_transports,
          p_aaguid, p_backup_eligible, p_backup_state, p_nickname)
  RETURNING id INTO cid;
  RETURN cid;
END $$;

-- Counter rule: synced passkeys always report 0, so 0 -> 0 is fine. Any
-- other non-increase suggests a cloned authenticator (SQLSTATE TD002).
CREATE FUNCTION tandem_webauthn_record_use(p_id uuid, p_new_count bigint, p_backup_state boolean)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE old bigint;
BEGIN
  SELECT sign_count INTO old FROM webauthn_credential WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown credential' USING ERRCODE = 'TD003';
  END IF;
  IF NOT (p_new_count > old OR (p_new_count = 0 AND old = 0)) THEN
    RAISE EXCEPTION 'signature counter regressed (% -> %)', old, p_new_count USING ERRCODE = 'TD002';
  END IF;
  UPDATE webauthn_credential
  SET sign_count = p_new_count, backup_state = p_backup_state, last_used_at = now()
  WHERE id = p_id;
END $$;

-- Memberships for a freshly authenticated principal (workspace picker, defaults).
CREATE FUNCTION tandem_principal_workspaces(p_principal uuid)
  RETURNS TABLE (workspace_id uuid, slug text, role ws_role)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
  SELECT w.id, w.slug::text, m.role FROM membership m JOIN workspace w ON w.id = m.workspace_id
  WHERE m.principal_id = p_principal ORDER BY m.created_at
$$;

-- ── Invites (first passkey registration) ───────────────────────────────
-- Operator-only: run as the migration owner to seed the first owner.
--   SELECT * FROM tandem_bootstrap_workspace('tandem', 'Tandem');
CREATE FUNCTION tandem_bootstrap_workspace(p_slug text, p_name text, p_ttl interval DEFAULT interval '1 day')
  RETURNS TABLE (workspace_id uuid, invite_code text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
#variable_conflict use_column
DECLARE ws uuid; code text;
BEGIN
  INSERT INTO workspace (slug, name) VALUES (p_slug, p_name) RETURNING id INTO ws;
  code := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  INSERT INTO principal_invite (code_hash, workspace_id, role, expires_at)
  VALUES (sha256(convert_to(code, 'UTF8')), ws, 'owner', now() + p_ttl);
  RETURN QUERY SELECT ws, code;
END $$;

-- Redeems an invite by creating a new human principal and its membership.
CREATE FUNCTION tandem_invite_redeem(p_code_hash bytea, p_display_name text)
  RETURNS TABLE (principal_id uuid, workspace_id uuid, role ws_role)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
#variable_conflict use_column
DECLARE inv principal_invite; pid uuid;
BEGIN
  SELECT * INTO inv FROM principal_invite
  WHERE code_hash = p_code_hash AND consumed_at IS NULL AND expires_at > now()
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invite is invalid, expired or already used' USING ERRCODE = 'TD004';
  END IF;
  INSERT INTO principal (kind, display_name) VALUES ('human', p_display_name) RETURNING id INTO pid;
  INSERT INTO membership (workspace_id, principal_id, role) VALUES (inv.workspace_id, pid, inv.role);
  UPDATE principal_invite SET consumed_at = now(), consumed_by = pid WHERE code_hash = p_code_hash;
  PERFORM tandem_append_event_as(inv.workspace_id, 'principal:' || pid, NULL, 'auth.principal_joined',
    pid, jsonb_build_object('role', inv.role, 'via', 'invite'));
  RETURN QUERY SELECT pid, inv.workspace_id, inv.role;
END $$;

-- ── CLI login: one-time code + PKCE (RFC 8252) ─────────────────────────
CREATE FUNCTION tandem_cli_code_issue(
  p_code_hash bytea, p_code_challenge text, p_principal uuid, p_workspace uuid,
  p_credential uuid, p_scopes text[], p_device_label text)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM membership WHERE workspace_id = p_workspace AND principal_id = p_principal) THEN
    RAISE EXCEPTION 'principal is not a member of the workspace' USING ERRCODE = '42501';
  END IF;
  DELETE FROM cli_auth_request WHERE expires_at < now() - interval '1 hour';
  INSERT INTO cli_auth_request (code_hash, code_challenge, principal_id, workspace_id,
                                credential_id, scopes, device_label, expires_at)
  VALUES (p_code_hash, p_code_challenge, p_principal, p_workspace,
          p_credential, p_scopes, p_device_label, now() + interval '60 seconds');
END $$;

-- Consumes the code unconditionally (a wrong verifier burns it, per RFC 7636
-- guidance), then reports whether the PKCE challenge matched.
CREATE FUNCTION tandem_cli_code_redeem(p_code_hash bytea, p_presented_challenge text)
  RETURNS TABLE (challenge_ok boolean, principal_id uuid, workspace_id uuid, credential_id uuid,
                 scopes text[], device_label text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
#variable_conflict use_column
DECLARE r cli_auth_request;
BEGIN
  UPDATE cli_auth_request SET consumed_at = now()
  WHERE code_hash = p_code_hash AND consumed_at IS NULL AND expires_at > now()
  RETURNING * INTO r;
  IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY SELECT r.code_challenge = p_presented_challenge, r.principal_id, r.workspace_id,
                      r.credential_id, r.scopes, r.device_label;
END $$;

-- ── Grants ─────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION
  tandem_authenticate(bytea),
  tandem_issue_token(uuid, uuid, text, bytea, text[], uuid, interval, interval, uuid, text),
  tandem_revoke_token(uuid),
  tandem_challenge_create(bytea, text, uuid, interval),
  tandem_challenge_consume(bytea, text),
  tandem_webauthn_get(bytea),
  tandem_webauthn_list(uuid),
  tandem_webauthn_add(uuid, bytea, bytea, bigint, text[], uuid, boolean, boolean, text),
  tandem_webauthn_record_use(uuid, bigint, boolean),
  tandem_principal_workspaces(uuid),
  tandem_bootstrap_workspace(text, text, interval),
  tandem_invite_redeem(bytea, text),
  tandem_cli_code_issue(bytea, text, uuid, uuid, uuid, text[], text),
  tandem_cli_code_redeem(bytea, text)
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  tandem_authenticate(bytea),
  tandem_issue_token(uuid, uuid, text, bytea, text[], uuid, interval, interval, uuid, text),
  tandem_revoke_token(uuid),
  tandem_challenge_create(bytea, text, uuid, interval),
  tandem_challenge_consume(bytea, text),
  tandem_webauthn_get(bytea),
  tandem_webauthn_list(uuid),
  tandem_webauthn_add(uuid, bytea, bytea, bigint, text[], uuid, boolean, boolean, text),
  tandem_webauthn_record_use(uuid, bigint, boolean),
  tandem_principal_workspaces(uuid),
  tandem_invite_redeem(bytea, text),
  tandem_cli_code_issue(bytea, text, uuid, uuid, uuid, text[], text),
  tandem_cli_code_redeem(bytea, text)
TO tandem_app;

-- migrate:down
DROP FUNCTION tandem_cli_code_redeem(bytea, text);
DROP FUNCTION tandem_cli_code_issue(bytea, text, uuid, uuid, uuid, text[], text);
DROP FUNCTION tandem_invite_redeem(bytea, text);
DROP FUNCTION tandem_bootstrap_workspace(text, text, interval);
DROP FUNCTION tandem_principal_workspaces(uuid);
DROP FUNCTION tandem_webauthn_record_use(uuid, bigint, boolean);
DROP FUNCTION tandem_webauthn_add(uuid, bytea, bytea, bigint, text[], uuid, boolean, boolean, text);
DROP FUNCTION tandem_webauthn_list(uuid);
DROP FUNCTION tandem_webauthn_get(bytea);
DROP FUNCTION tandem_challenge_consume(bytea, text);
DROP FUNCTION tandem_challenge_create(bytea, text, uuid, interval);
DROP FUNCTION tandem_revoke_token(uuid);
DROP FUNCTION tandem_issue_token(uuid, uuid, text, bytea, text[], uuid, interval, interval, uuid, text);
DROP FUNCTION tandem_authenticate(bytea);
DROP FUNCTION tandem_cap_scopes(ws_role, text[]);
DROP TABLE cli_auth_request, principal_invite, webauthn_challenge, api_token, webauthn_credential;

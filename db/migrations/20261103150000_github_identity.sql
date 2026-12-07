-- migrate:up
-- "Continue with GitHub" accounts. A GitHub user maps to exactly one human
-- principal. First sign-in creates the principal and a personal workspace,
-- unless an invite is presented, in which case the person joins that
-- workspace instead. Passkeys remain an optional second way in.
--
-- The GitHub access token is used once, server-side, to read the profile and
-- is never stored.

CREATE TABLE github_identity (
  github_id bigint PRIMARY KEY,
  principal_id uuid NOT NULL UNIQUE REFERENCES principal(id) ON DELETE CASCADE,
  login text NOT NULL,
  avatar_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz NOT NULL DEFAULT now()
);

-- One in-flight OAuth round trip. The browser holds only `state` (in an
-- HttpOnly cookie, compared on return); what the request is for, and which
-- signed-in principal started a link, live here, where the browser can't edit
-- them.
CREATE TABLE oauth_request (
  state_hash bytea PRIMARY KEY CHECK (length(state_hash) = 32),
  code_verifier text NOT NULL,
  intent jsonb NOT NULL,
  link_principal uuid REFERENCES principal(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

ALTER TABLE github_identity ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_request   ENABLE ROW LEVEL SECURITY;

-- CLI codes minted after a GitHub sign-in have no passkey behind them.
ALTER TABLE cli_auth_request ALTER COLUMN credential_id DROP NOT NULL;

CREATE FUNCTION tandem_oauth_request_create(p_state_hash bytea, p_verifier text, p_intent jsonb, p_link uuid)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  DELETE FROM oauth_request WHERE expires_at < now();
  INSERT INTO oauth_request (state_hash, code_verifier, intent, link_principal, expires_at)
  VALUES (p_state_hash, p_verifier, p_intent, p_link, now() + interval '10 minutes');
END $$;

-- Single use: the row is deleted whether or not the rest of sign-in succeeds.
CREATE FUNCTION tandem_oauth_request_consume(p_state_hash bytea)
  RETURNS TABLE (code_verifier text, intent jsonb, link_principal uuid)
  LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
  DELETE FROM oauth_request WHERE state_hash = p_state_hash AND expires_at > now()
  RETURNING code_verifier, intent, link_principal
$$;

-- A free workspace slug derived from a GitHub login: `octo-cat`, then `octo-cat-2`, ...
CREATE FUNCTION tandem_free_slug(p_base text) RETURNS text
  LANGUAGE plpgsql SET search_path = public, pg_temp
  AS $$
DECLARE base text; candidate text; n int := 1;
BEGIN
  base := left(trim(both '-' from regexp_replace(lower(p_base), '[^a-z0-9-]+', '-', 'g')), 56);
  IF base = '' THEN base := 'user'; END IF;
  candidate := base;
  WHILE EXISTS (SELECT 1 FROM workspace WHERE slug = candidate) LOOP
    n := n + 1;
    candidate := base || '-' || n;
  END LOOP;
  RETURN candidate;
END $$;

-- Resolves (or creates) the principal for a GitHub user.
--   known GitHub user           -> their principal; an invite adds a membership
--   p_link set (signed in)      -> attach this GitHub user to that principal
--   new user with an invite     -> tandem_invite_redeem (also claims seeded identities)
--   new user, no invite         -> new principal + personal workspace (owner)
-- Raises TD004 for a bad invite and TD006 if the GitHub user is already
-- linked to a different principal.
CREATE FUNCTION tandem_github_signin(
  p_github_id bigint, p_login text, p_name text, p_avatar text,
  p_invite_hash bytea DEFAULT NULL, p_link uuid DEFAULT NULL)
  RETURNS TABLE (principal_id uuid, created boolean, workspace_slug text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
#variable_conflict use_column
DECLARE pid uuid; is_new boolean := false; slug text; ws uuid; inv principal_invite; display text;
BEGIN
  display := coalesce(nullif(trim(p_name), ''), p_login);
  SELECT gi.principal_id INTO pid FROM github_identity gi WHERE gi.github_id = p_github_id;

  IF FOUND THEN
    IF p_link IS NOT NULL AND p_link IS DISTINCT FROM pid THEN
      RAISE EXCEPTION 'this GitHub account is linked to another Tandem account' USING ERRCODE = 'TD006';
    END IF;
    UPDATE github_identity SET login = p_login, avatar_url = p_avatar, last_login_at = now()
    WHERE github_id = p_github_id;
  ELSIF p_link IS NOT NULL THEN
    pid := p_link;
    INSERT INTO github_identity (github_id, principal_id, login, avatar_url) VALUES (p_github_id, pid, p_login, p_avatar);
    UPDATE principal SET external_ref = coalesce(external_ref, 'github:' || p_login) WHERE id = pid;
  ELSIF p_invite_hash IS NOT NULL THEN
    SELECT r.principal_id, w.slug INTO pid, slug
    FROM tandem_invite_redeem(p_invite_hash, display) r JOIN workspace w ON w.id = r.workspace_id;
    INSERT INTO github_identity (github_id, principal_id, login, avatar_url) VALUES (p_github_id, pid, p_login, p_avatar);
    UPDATE principal SET external_ref = 'github:' || p_login WHERE id = pid AND external_ref IS NULL;
    is_new := true;
    p_invite_hash := NULL; -- consumed
  ELSE
    INSERT INTO principal (kind, display_name, external_ref) VALUES ('human', display, 'github:' || p_login)
    RETURNING id INTO pid;
    INSERT INTO github_identity (github_id, principal_id, login, avatar_url) VALUES (p_github_id, pid, p_login, p_avatar);
    slug := tandem_free_slug(p_login);
    INSERT INTO workspace (slug, name) VALUES (slug, display) RETURNING id INTO ws;
    INSERT INTO membership (workspace_id, principal_id, role) VALUES (ws, pid, 'owner');
    PERFORM tandem_append_event_as(ws, 'workspace:' || ws, 0, 'workspace.created', pid,
      jsonb_build_object('workspace', jsonb_build_object('id', ws, 'slug', slug), 'via', 'github'));
    PERFORM tandem_append_event_as(ws, 'principal:' || pid, NULL, 'auth.principal_joined', pid,
      jsonb_build_object('role', 'owner', 'via', 'github'));
    is_new := true;
  END IF;

  -- An invite presented by someone who already has an account: join that workspace.
  IF p_invite_hash IS NOT NULL THEN
    SELECT * INTO inv FROM principal_invite
    WHERE code_hash = p_invite_hash AND consumed_at IS NULL AND expires_at > now()
    FOR UPDATE;
    IF NOT FOUND OR (inv.principal_id IS NOT NULL AND inv.principal_id <> pid) THEN
      RAISE EXCEPTION 'invite is invalid, expired or already used' USING ERRCODE = 'TD004';
    END IF;
    INSERT INTO membership (workspace_id, principal_id, role) VALUES (inv.workspace_id, pid, inv.role)
    ON CONFLICT DO NOTHING;
    UPDATE principal_invite SET consumed_at = now(), consumed_by = pid WHERE code_hash = p_invite_hash;
    PERFORM tandem_append_event_as(inv.workspace_id, 'principal:' || pid, NULL, 'auth.principal_joined', pid,
      jsonb_build_object('role', inv.role, 'via', 'invite'));
    slug := (SELECT w.slug FROM workspace w WHERE w.id = inv.workspace_id);
  END IF;

  RETURN QUERY SELECT pid, is_new, slug;
END $$;

REVOKE ALL ON FUNCTION
  tandem_oauth_request_create(bytea, text, jsonb, uuid),
  tandem_oauth_request_consume(bytea),
  tandem_free_slug(text),
  tandem_github_signin(bigint, text, text, text, bytea, uuid)
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  tandem_oauth_request_create(bytea, text, jsonb, uuid),
  tandem_oauth_request_consume(bytea),
  tandem_github_signin(bigint, text, text, text, bytea, uuid)
TO tandem_app;

-- migrate:down
DROP FUNCTION tandem_github_signin(bigint, text, text, text, bytea, uuid);
DROP FUNCTION tandem_free_slug(text);
DROP FUNCTION tandem_oauth_request_consume(bytea);
DROP FUNCTION tandem_oauth_request_create(bytea, text, jsonb, uuid);
DELETE FROM cli_auth_request WHERE credential_id IS NULL;
ALTER TABLE cli_auth_request ALTER COLUMN credential_id SET NOT NULL;
DROP TABLE oauth_request, github_identity;

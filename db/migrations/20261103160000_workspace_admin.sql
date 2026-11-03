-- migrate:up
-- Self-serve workspace management for the web app: repositories, members and
-- roles, invite links, agents and their tokens, personal access tokens,
-- passkey removal, workspace rename, and onboarding progress.
--
-- RLS scopes rows to the current workspace but not to the caller's role, so
-- every change here goes through a SECURITY DEFINER function that checks the
-- caller's live role first. Reads that RLS already allows (repos, merge
-- requests, events, your own tokens) stay plain queries in the app.

-- ── Roles ──────────────────────────────────────────────────────────────
CREATE FUNCTION tandem_role_rank(p_role ws_role) RETURNS int
  LANGUAGE sql IMMUTABLE
  AS $$ SELECT CASE p_role WHEN 'owner' THEN 5 WHEN 'admin' THEN 4 WHEN 'maintainer' THEN 3
                           WHEN 'agent' THEN 2 ELSE 1 END $$;

-- The caller's live role in the current workspace; raises 42501 below p_min.
CREATE FUNCTION tandem_require_role(p_min ws_role) RETURNS ws_role
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE r ws_role;
BEGIN
  SELECT role INTO r FROM membership
  WHERE workspace_id = tandem_current_workspace() AND principal_id = tandem_current_principal();
  IF r IS NULL OR tandem_role_rank(r) < tandem_role_rank(p_min) THEN
    RAISE EXCEPTION 'this needs the % role or higher', p_min USING ERRCODE = '42501';
  END IF;
  RETURN r;
END $$;

-- ── Repositories ───────────────────────────────────────────────────────
-- git-http creates the bare repo on disk the first time it is used.
CREATE FUNCTION tandem_repo_create(p_name text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE rid uuid; ws uuid := tandem_current_workspace();
BEGIN
  PERFORM tandem_require_role('maintainer');
  IF p_name !~ '^[a-z0-9][a-z0-9-]{0,62}$' THEN
    RAISE EXCEPTION 'repository names are lowercase letters, digits and dashes (1-63)' USING ERRCODE = '22023';
  END IF;
  INSERT INTO repo (workspace_id, name) VALUES (ws, p_name) RETURNING id INTO rid;
  PERFORM tandem_append_event_as(ws, 'repo:' || rid, NULL, 'repo.created', tandem_current_principal(),
    jsonb_build_object('repo_id', rid, 'name', p_name));
  RETURN rid;
END $$;

-- ── Members ────────────────────────────────────────────────────────────
CREATE FUNCTION tandem_members()
  RETURNS TABLE (principal_id uuid, display_name text, kind principal_kind, role ws_role,
                 github_login text, avatar_url text, joined_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
  SELECT p.id, p.display_name, p.kind, m.role, g.login, g.avatar_url, m.created_at
  FROM membership m
  JOIN principal p ON p.id = m.principal_id
  LEFT JOIN github_identity g ON g.principal_id = p.id
  WHERE m.workspace_id = tandem_current_workspace()
    AND EXISTS (SELECT 1 FROM membership me WHERE me.workspace_id = m.workspace_id
                AND me.principal_id = tandem_current_principal())
  ORDER BY tandem_role_rank(m.role) DESC, m.created_at
$$;

-- Owners manage anyone; admins manage maintainers and viewers. Nobody can
-- grant a role above their own, humans never become `agent`, and a workspace
-- always keeps at least one owner.
CREATE FUNCTION tandem_member_set_role(p_principal uuid, p_role ws_role) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE me ws_role; cur ws_role; k principal_kind; ws uuid := tandem_current_workspace();
BEGIN
  me := tandem_require_role('admin');
  SELECT m.role, p.kind INTO cur, k FROM membership m JOIN principal p ON p.id = m.principal_id
  WHERE m.workspace_id = ws AND m.principal_id = p_principal;
  IF NOT FOUND THEN RAISE EXCEPTION 'not a member of this workspace' USING ERRCODE = 'P0002'; END IF;
  IF k <> 'human' OR p_role = 'agent' THEN
    RAISE EXCEPTION 'agents keep the agent role' USING ERRCODE = '22023';
  END IF;
  IF me <> 'owner' AND (tandem_role_rank(cur) >= tandem_role_rank(me) OR tandem_role_rank(p_role) >= tandem_role_rank(me)) THEN
    RAISE EXCEPTION 'only an owner can change that role' USING ERRCODE = '42501';
  END IF;
  IF cur = 'owner' AND p_role <> 'owner'
     AND (SELECT count(*) FROM membership WHERE workspace_id = ws AND role = 'owner') = 1 THEN
    RAISE EXCEPTION 'a workspace needs at least one owner' USING ERRCODE = 'TD008';
  END IF;
  UPDATE membership SET role = p_role WHERE workspace_id = ws AND principal_id = p_principal;
  PERFORM tandem_append_event_as(ws, 'principal:' || p_principal, NULL, 'member.role_changed',
    tandem_current_principal(), jsonb_build_object('from', cur, 'to', p_role));
END $$;

-- Removing a member (or leaving yourself) also revokes their tokens here.
CREATE FUNCTION tandem_member_remove(p_principal uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE me ws_role; cur ws_role; ws uuid := tandem_current_workspace();
BEGIN
  SELECT role INTO cur FROM membership WHERE workspace_id = ws AND principal_id = p_principal;
  IF NOT FOUND THEN RAISE EXCEPTION 'not a member of this workspace' USING ERRCODE = 'P0002'; END IF;
  IF p_principal IS DISTINCT FROM tandem_current_principal() THEN
    me := tandem_require_role(CASE WHEN cur = 'agent' THEN 'maintainer'::ws_role ELSE 'admin'::ws_role END);
    IF me <> 'owner' AND cur <> 'agent' AND tandem_role_rank(cur) >= tandem_role_rank(me) THEN
      RAISE EXCEPTION 'only an owner can remove that member' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF cur = 'owner' AND (SELECT count(*) FROM membership WHERE workspace_id = ws AND role = 'owner') = 1 THEN
    RAISE EXCEPTION 'a workspace needs at least one owner' USING ERRCODE = 'TD008';
  END IF;
  UPDATE api_token SET revoked_at = now()
  WHERE workspace_id = ws AND principal_id = p_principal AND revoked_at IS NULL;
  DELETE FROM membership WHERE workspace_id = ws AND principal_id = p_principal;
  PERFORM tandem_append_event_as(ws, 'principal:' || p_principal, NULL, 'member.removed',
    tandem_current_principal(), jsonb_build_object('role', cur));
END $$;

-- ── Invites ────────────────────────────────────────────────────────────
ALTER TABLE principal_invite
  ADD COLUMN id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();

CREATE FUNCTION tandem_invite_create(p_code_hash bytea, p_role ws_role, p_ttl interval) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE me ws_role; iid uuid; ws uuid := tandem_current_workspace();
BEGIN
  me := tandem_require_role('admin');
  IF p_role = 'agent' THEN RAISE EXCEPTION 'agents are created, not invited' USING ERRCODE = '22023'; END IF;
  IF p_role = 'owner' AND me <> 'owner' THEN
    RAISE EXCEPTION 'only an owner can invite an owner' USING ERRCODE = '42501';
  END IF;
  IF p_ttl < interval '1 hour' OR p_ttl > interval '30 days' THEN
    RAISE EXCEPTION 'invites last between 1 hour and 30 days' USING ERRCODE = '22023';
  END IF;
  INSERT INTO principal_invite (code_hash, workspace_id, role, created_by, expires_at)
  VALUES (p_code_hash, ws, p_role, tandem_current_principal(), now() + p_ttl)
  RETURNING id INTO iid;
  PERFORM tandem_append_event_as(ws, 'workspace:' || ws, NULL, 'invite.created', tandem_current_principal(),
    jsonb_build_object('invite_id', iid, 'role', p_role, 'expires_at', now() + p_ttl));
  RETURN iid;
END $$;

CREATE FUNCTION tandem_invites()
  RETURNS TABLE (id uuid, role ws_role, created_by_name text, created_at timestamptz, expires_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM tandem_require_role('admin');
  RETURN QUERY
  SELECT i.id, i.role, p.display_name, i.created_at, i.expires_at
  FROM principal_invite i LEFT JOIN principal p ON p.id = i.created_by
  WHERE i.workspace_id = tandem_current_workspace() AND i.consumed_at IS NULL AND i.expires_at > now()
    AND i.principal_id IS NULL
  ORDER BY i.created_at DESC;
END $$;

-- Revoking = expiring now, which every redeem path already refuses.
CREATE FUNCTION tandem_invite_revoke(p_id uuid) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM tandem_require_role('admin');
  UPDATE principal_invite SET expires_at = now()
  WHERE id = p_id AND workspace_id = tandem_current_workspace() AND consumed_at IS NULL AND expires_at > now();
  RETURN FOUND;
END $$;

-- ── Agents ─────────────────────────────────────────────────────────────
-- Tokens for an agent come from tandem_issue_token with the caller as
-- issuer, which caps them by the caller's own tokens:delegate rights.
CREATE FUNCTION tandem_agent_create(p_name text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE aid uuid; ws uuid := tandem_current_workspace(); name text := trim(p_name);
BEGIN
  PERFORM tandem_require_role('maintainer');
  IF name !~ '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$' THEN
    RAISE EXCEPTION 'agent names are 1-40 letters, digits, spaces, dots, dashes or underscores' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM membership m JOIN principal p ON p.id = m.principal_id
             WHERE m.workspace_id = ws AND p.kind = 'agent' AND lower(p.display_name) = lower(name)) THEN
    RAISE EXCEPTION 'an agent with that name already exists' USING ERRCODE = '23505';
  END IF;
  INSERT INTO principal (kind, display_name, external_ref) VALUES ('agent', name, 'agent:' || ws)
  RETURNING id INTO aid;
  INSERT INTO membership (workspace_id, principal_id, role) VALUES (ws, aid, 'agent');
  PERFORM tandem_append_event_as(ws, 'principal:' || aid, NULL, 'auth.principal_joined', tandem_current_principal(),
    jsonb_build_object('role', 'agent', 'via', 'created', 'name', name));
  RETURN aid;
END $$;

CREATE FUNCTION tandem_agents()
  RETURNS TABLE (principal_id uuid, display_name text, joined_at timestamptz, active_tokens int, last_used_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM tandem_require_role('viewer');
  RETURN QUERY
  SELECT p.id, p.display_name, m.created_at,
         (SELECT count(*)::int FROM api_token t WHERE t.principal_id = p.id AND t.workspace_id = m.workspace_id
            AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > now())),
         (SELECT max(t.last_used_at) FROM api_token t WHERE t.principal_id = p.id AND t.workspace_id = m.workspace_id)
  FROM membership m JOIN principal p ON p.id = m.principal_id
  WHERE m.workspace_id = tandem_current_workspace() AND p.kind = 'agent'
  ORDER BY m.created_at;
END $$;

CREATE FUNCTION tandem_agent_tokens(p_agent uuid)
  RETURNS TABLE (id uuid, device_label text, scopes text[], created_at timestamptz, last_used_at timestamptz,
                 expires_at timestamptz, created_by_name text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM tandem_require_role('maintainer');
  RETURN QUERY
  SELECT t.id, t.device_label, t.scopes, t.created_at, t.last_used_at, t.expires_at, p.display_name
  FROM api_token t LEFT JOIN principal p ON p.id = t.created_by
  WHERE t.workspace_id = tandem_current_workspace() AND t.principal_id = p_agent AND t.kind = 'agent'
    AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > now())
  ORDER BY t.created_at DESC;
END $$;

CREATE FUNCTION tandem_agent_token_revoke(p_token uuid) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE t api_token;
BEGIN
  PERFORM tandem_require_role('maintainer');
  UPDATE api_token SET revoked_at = now()
  WHERE id = p_token AND workspace_id = tandem_current_workspace() AND kind = 'agent' AND revoked_at IS NULL
  RETURNING * INTO t;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM tandem_append_event_as(t.workspace_id, 'principal:' || t.principal_id, NULL, 'auth.token_revoked',
    tandem_current_principal(), jsonb_build_object('token_id', t.id));
  RETURN true;
END $$;

-- ── Your account ───────────────────────────────────────────────────────
CREATE FUNCTION tandem_my_account()
  RETURNS TABLE (principal_id uuid, display_name text, github_login text, avatar_url text, passkeys int)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
  SELECT p.id, p.display_name, g.login, g.avatar_url,
         (SELECT count(*)::int FROM webauthn_credential c WHERE c.principal_id = p.id)
  FROM principal p LEFT JOIN github_identity g ON g.principal_id = p.id
  WHERE p.id = tandem_current_principal()
$$;

-- Never removes your last way in: another passkey or a linked GitHub account must remain.
CREATE FUNCTION tandem_webauthn_remove(p_id uuid) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE me uuid := tandem_current_principal();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM webauthn_credential WHERE id = p_id AND principal_id = me) THEN RETURN false; END IF;
  IF NOT EXISTS (SELECT 1 FROM github_identity WHERE principal_id = me)
     AND (SELECT count(*) FROM webauthn_credential WHERE principal_id = me) = 1 THEN
    RAISE EXCEPTION 'this is your only way to sign in; link GitHub or add another passkey first' USING ERRCODE = 'TD007';
  END IF;
  DELETE FROM webauthn_credential WHERE id = p_id AND principal_id = me;
  RETURN true;
END $$;

CREATE FUNCTION tandem_workspace_rename(p_name text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM tandem_require_role('admin');
  IF length(trim(p_name)) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'workspace names are 1-80 characters' USING ERRCODE = '22023';
  END IF;
  UPDATE workspace SET name = trim(p_name) WHERE id = tandem_current_workspace();
END $$;

-- ── Onboarding ─────────────────────────────────────────────────────────
-- Progress is derived from what exists, so it can't drift; only "I'm done
-- with the tour" is stored.
CREATE TABLE onboarding_state (
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  principal_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  dismissed_at timestamptz,
  PRIMARY KEY (workspace_id, principal_id)
);
ALTER TABLE onboarding_state ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION tandem_onboarding()
  RETURNS TABLE (has_repo boolean, has_cli boolean, has_push boolean, has_agent boolean,
                 has_team boolean, dismissed boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
  WITH ctx AS (SELECT tandem_current_workspace() AS ws, tandem_current_principal() AS me)
  SELECT
    EXISTS (SELECT 1 FROM repo r, ctx WHERE r.workspace_id = ctx.ws),
    EXISTS (SELECT 1 FROM api_token t, ctx WHERE t.principal_id = ctx.me AND t.kind IN ('cli_session', 'pat')),
    EXISTS (SELECT 1 FROM event e, ctx WHERE e.workspace_id = ctx.ws AND e.type = 'git.ref.updated'),
    EXISTS (SELECT 1 FROM membership m JOIN principal p ON p.id = m.principal_id, ctx
            WHERE m.workspace_id = ctx.ws AND p.kind = 'agent'),
    EXISTS (SELECT 1 FROM membership m JOIN principal p ON p.id = m.principal_id, ctx
            WHERE m.workspace_id = ctx.ws AND p.kind = 'human' AND p.id <> ctx.me)
      OR EXISTS (SELECT 1 FROM principal_invite i, ctx WHERE i.workspace_id = ctx.ws AND i.created_by = ctx.me),
    EXISTS (SELECT 1 FROM onboarding_state o, ctx WHERE o.workspace_id = ctx.ws AND o.principal_id = ctx.me
            AND o.dismissed_at IS NOT NULL)
  FROM ctx
  WHERE EXISTS (SELECT 1 FROM membership m, ctx WHERE m.workspace_id = ctx.ws AND m.principal_id = ctx.me)
$$;

CREATE FUNCTION tandem_onboarding_dismiss(p_dismissed boolean DEFAULT true) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM tandem_require_role('viewer');
  INSERT INTO onboarding_state (workspace_id, principal_id, dismissed_at)
  VALUES (tandem_current_workspace(), tandem_current_principal(), CASE WHEN p_dismissed THEN now() END)
  ON CONFLICT (workspace_id, principal_id) DO UPDATE SET dismissed_at = EXCLUDED.dismissed_at;
END $$;

-- ── Grants ─────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION
  tandem_require_role(ws_role), tandem_repo_create(text), tandem_members(),
  tandem_member_set_role(uuid, ws_role), tandem_member_remove(uuid),
  tandem_invite_create(bytea, ws_role, interval), tandem_invites(), tandem_invite_revoke(uuid),
  tandem_agent_create(text), tandem_agents(), tandem_agent_tokens(uuid), tandem_agent_token_revoke(uuid),
  tandem_my_account(), tandem_webauthn_remove(uuid), tandem_workspace_rename(text),
  tandem_onboarding(), tandem_onboarding_dismiss(boolean)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  tandem_repo_create(text), tandem_members(),
  tandem_member_set_role(uuid, ws_role), tandem_member_remove(uuid),
  tandem_invite_create(bytea, ws_role, interval), tandem_invites(), tandem_invite_revoke(uuid),
  tandem_agent_create(text), tandem_agents(), tandem_agent_tokens(uuid), tandem_agent_token_revoke(uuid),
  tandem_my_account(), tandem_webauthn_remove(uuid), tandem_workspace_rename(text),
  tandem_onboarding(), tandem_onboarding_dismiss(boolean)
TO tandem_app;

-- migrate:down
DROP FUNCTION tandem_onboarding_dismiss(boolean);
DROP FUNCTION tandem_onboarding();
DROP TABLE onboarding_state;
DROP FUNCTION tandem_workspace_rename(text);
DROP FUNCTION tandem_webauthn_remove(uuid);
DROP FUNCTION tandem_my_account();
DROP FUNCTION tandem_agent_token_revoke(uuid);
DROP FUNCTION tandem_agent_tokens(uuid);
DROP FUNCTION tandem_agents();
DROP FUNCTION tandem_agent_create(text);
DROP FUNCTION tandem_invite_revoke(uuid);
DROP FUNCTION tandem_invites();
DROP FUNCTION tandem_invite_create(bytea, ws_role, interval);
ALTER TABLE principal_invite DROP COLUMN created_at, DROP COLUMN id;
DROP FUNCTION tandem_member_remove(uuid);
DROP FUNCTION tandem_member_set_role(uuid, ws_role);
DROP FUNCTION tandem_members();
DROP FUNCTION tandem_repo_create(text);
DROP FUNCTION tandem_require_role(ws_role);
DROP FUNCTION tandem_role_rank(ws_role);

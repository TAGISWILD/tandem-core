-- migrate:up
-- Self-tracking genesis (PLAN.md §7): the internal `tandem` workspace that
-- develops Tandem on Tandem.
--
-- Invites can now be bound to a pre-seeded principal. Genesis creates the
-- human owner up front (so `system.genesis` can name them), and the owner
-- claims that identity by registering a passkey with the bound invite.

ALTER TABLE principal_invite
  ADD COLUMN principal_id uuid REFERENCES principal(id) ON DELETE CASCADE;

CREATE OR REPLACE FUNCTION tandem_invite_redeem(p_code_hash bytea, p_display_name text)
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

  IF inv.principal_id IS NOT NULL THEN
    -- Claim a pre-seeded identity; its membership already exists.
    pid := inv.principal_id;
    INSERT INTO membership (workspace_id, principal_id, role) VALUES (inv.workspace_id, pid, inv.role)
    ON CONFLICT DO NOTHING;
  ELSE
    INSERT INTO principal (kind, display_name) VALUES ('human', p_display_name) RETURNING id INTO pid;
    INSERT INTO membership (workspace_id, principal_id, role) VALUES (inv.workspace_id, pid, inv.role);
  END IF;

  UPDATE principal_invite SET consumed_at = now(), consumed_by = pid WHERE code_hash = p_code_hash;
  PERFORM tandem_append_event_as(inv.workspace_id, 'principal:' || pid, NULL, 'auth.principal_joined',
    pid, jsonb_build_object('role', inv.role, 'via', CASE WHEN inv.principal_id IS NULL THEN 'invite' ELSE 'claim' END));
  RETURN QUERY SELECT pid, inv.workspace_id, inv.role;
END $$;

-- Operator-only. Run once, as the migration owner, through
-- `orchestrator genesis` (scripts/bootstrap.sh). It raises TD005 if the
-- workspace already exists.
CREATE FUNCTION tandem_genesis(p_owner_name text, p_invite_ttl interval DEFAULT interval '1 day')
  RETURNS TABLE (workspace_id uuid, owner_id uuid, claude_id uuid, antigravity_id uuid, repo_id uuid,
                 owner_invite text, genesis_seq bigint, genesis_hash bytea)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  ws uuid; owner uuid; claude uuid; antigravity uuid; rid uuid; code text; ev record;
BEGIN
  IF EXISTS (SELECT 1 FROM workspace WHERE slug = 'tandem') THEN
    RAISE EXCEPTION 'tandem workspace already exists' USING ERRCODE = 'TD005';
  END IF;

  INSERT INTO workspace (slug, name) VALUES ('tandem', 'Tandem') RETURNING id INTO ws;
  INSERT INTO principal (kind, display_name, external_ref) VALUES ('human', p_owner_name, 'genesis:owner') RETURNING id INTO owner;
  INSERT INTO principal (kind, display_name, external_ref) VALUES ('agent', 'claude', 'anthropic:claude') RETURNING id INTO claude;
  INSERT INTO principal (kind, display_name, external_ref) VALUES ('agent', 'antigravity', 'google:antigravity') RETURNING id INTO antigravity;
  INSERT INTO membership (workspace_id, principal_id, role)
  VALUES (ws, owner, 'owner'), (ws, claude, 'agent'), (ws, antigravity, 'agent');
  INSERT INTO repo (workspace_id, name) VALUES (ws, 'tandem-core') RETURNING id INTO rid;

  code := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  INSERT INTO principal_invite (code_hash, workspace_id, role, principal_id, expires_at)
  VALUES (sha256(convert_to(code, 'UTF8')), ws, 'owner', owner, now() + p_invite_ttl);

  -- Version 1 of the workspace stream: prev_hash is NULL, so this event's
  -- hash is the root of the chain.
  SELECT * INTO ev FROM tandem_append_event_as(ws, 'workspace:' || ws, 0, 'system.genesis', owner,
    jsonb_build_object(
      'workspace', jsonb_build_object('id', ws, 'slug', 'tandem'),
      'principals', jsonb_build_array(
        jsonb_build_object('id', owner, 'kind', 'human', 'name', p_owner_name, 'role', 'owner'),
        jsonb_build_object('id', claude, 'kind', 'agent', 'name', 'claude', 'role', 'agent'),
        jsonb_build_object('id', antigravity, 'kind', 'agent', 'name', 'antigravity', 'role', 'agent')),
      'repo', jsonb_build_object('id', rid, 'name', 'tandem-core', 'merge_driver', 'tandem-merge'),
      'plan', 'docs/PLAN.md rev. 3'));

  RETURN QUERY SELECT ws, owner, claude, antigravity, rid, code, ev.seq, ev.hash;
END $$;
REVOKE ALL ON FUNCTION tandem_genesis(text, interval) FROM PUBLIC;

-- migrate:down
DROP FUNCTION tandem_genesis(text, interval);
CREATE OR REPLACE FUNCTION tandem_invite_redeem(p_code_hash bytea, p_display_name text)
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
ALTER TABLE principal_invite DROP COLUMN principal_id;

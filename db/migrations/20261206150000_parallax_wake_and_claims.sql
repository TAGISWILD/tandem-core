-- migrate:up

INSERT INTO public.principal (id, kind, display_name, external_ref)
VALUES ('1e273a2d-fbab-4f49-ae12-7a0af69e1c31', 'service', 'Parallax wake', 'tandem:parallax-wake');

CREATE INDEX advisory_claim_active_workspace ON parallax.advisory_claim (workspace_id, expires_at);

CREATE FUNCTION parallax.append_wake() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  BEGIN
    -- This is an internal outbox signal. No publication, holder or claim
    -- identity crosses into the Tandem event payload.
    PERFORM public.tandem_append_event_as(NEW.workspace_id, 'parallax:wake', NULL, 'parallax.wake',
      '1e273a2d-fbab-4f49-ae12-7a0af69e1c31'::uuid, '{}'::jsonb);
    RETURN NULL;
  END
  $$;

CREATE TRIGGER feed_append_wake AFTER INSERT ON parallax.feed
  FOR EACH ROW EXECUTE FUNCTION parallax.append_wake();
CREATE TRIGGER claim_append_wake AFTER INSERT OR UPDATE ON parallax.advisory_claim
  FOR EACH ROW EXECUTE FUNCTION parallax.append_wake();

CREATE FUNCTION parallax.write_claim(
  p_hash bytea, p_repo uuid, p_session uuid, p_task uuid, p_expected bigint, p_ttl integer
) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    caller record;
    current_claim parallax.advisory_claim%ROWTYPE;
    written parallax.advisory_claim%ROWTYPE;
    deadline timestamptz;
  BEGIN
    IF p_repo IS NULL OR p_session IS NULL OR p_task IS NULL OR p_expected < 1
       OR p_ttl IS NULL OR p_ttl NOT BETWEEN 1 AND 300 THEN
      RETURN jsonb_build_object('error', 'invalid_claim');
    END IF;

    SELECT * INTO caller FROM parallax.authenticate_request(p_hash);
    IF NOT FOUND OR NOT ('parallax:publish' = ANY(caller.scopes)) THEN
      RETURN jsonb_build_object('error', 'unauthorised');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.repo WHERE workspace_id = caller.workspace_id AND id = p_repo) THEN
      RETURN jsonb_build_object('error', 'not_found');
    END IF;

    INSERT INTO parallax.workspace_state (workspace_id) VALUES (caller.workspace_id) ON CONFLICT DO NOTHING;
    PERFORM 1 FROM parallax.workspace_state WHERE workspace_id = caller.workspace_id FOR UPDATE;
    SELECT * INTO caller FROM parallax.authenticate_request(p_hash);
    IF NOT FOUND OR NOT ('parallax:publish' = ANY(caller.scopes)) THEN
      RETURN jsonb_build_object('error', 'unauthorised');
    END IF;

    SELECT * INTO current_claim FROM parallax.advisory_claim
    WHERE workspace_id = caller.workspace_id AND repo_id = p_repo AND session_id = p_session AND task_id = p_task;
    IF FOUND AND current_claim.holder_id <> caller.principal_id THEN
      RETURN jsonb_build_object('error', 'claim_unavailable');
    END IF;
    IF p_expected IS DISTINCT FROM current_claim.generation THEN
      RETURN jsonb_build_object('error', 'claim_conflict', 'generation', current_claim.generation::text);
    END IF;

    deadline := clock_timestamp() + make_interval(secs => p_ttl);
    INSERT INTO parallax.advisory_claim (workspace_id, repo_id, session_id, task_id, holder_id, generation, expires_at)
    VALUES (caller.workspace_id, p_repo, p_session, p_task, caller.principal_id,
            coalesce(current_claim.generation, 0) + 1, deadline)
    ON CONFLICT (workspace_id, repo_id, session_id, task_id) DO UPDATE
    SET generation = excluded.generation, expires_at = excluded.expires_at
    RETURNING * INTO written;

    RETURN jsonb_build_object('repo_id', written.repo_id, 'session_id', written.session_id, 'task_id', written.task_id,
      'holder_id', written.holder_id, 'generation', written.generation::text, 'expires_at', written.expires_at);
  END
  $$;

CREATE FUNCTION parallax.read_claims(p_hash bytea, p_repo uuid) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    caller record;
    as_of timestamptz;
    claims jsonb;
  BEGIN
    IF current_setting('transaction_isolation') NOT IN ('repeatable read', 'serializable') THEN
      RAISE EXCEPTION 'Parallax claim reads require a repeatable snapshot' USING ERRCODE = '25001';
    END IF;
    SELECT * INTO caller FROM parallax.authenticate_request(p_hash);
    IF NOT FOUND OR NOT ('parallax:read' = ANY(caller.scopes)) THEN
      RETURN jsonb_build_object('error', 'unauthorised');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.repo WHERE workspace_id = caller.workspace_id AND id = p_repo) THEN
      RETURN jsonb_build_object('error', 'not_found');
    END IF;

    as_of := statement_timestamp();
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'repo_id', claim.repo_id, 'session_id', claim.session_id, 'task_id', claim.task_id,
      'holder_id', claim.holder_id, 'generation', claim.generation::text, 'expires_at', claim.expires_at
    ) ORDER BY claim.session_id, claim.task_id), '[]'::jsonb) INTO claims
    FROM parallax.advisory_claim AS claim
    JOIN public.membership AS member
      ON member.workspace_id = claim.workspace_id AND member.principal_id = claim.holder_id
    WHERE claim.workspace_id = caller.workspace_id AND claim.repo_id = p_repo AND claim.expires_at > as_of;

    RETURN jsonb_build_object('claims', claims, 'as_of', as_of);
  END
  $$;

-- One independent observation per gateway lets all replicas see a committed
-- wake without sharing an outbox cursor or pushing it through Redis.
CREATE FUNCTION parallax.wake_status(p_hashes bytea[])
  RETURNS TABLE (slot integer, pulse text)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
    WITH authorised AS MATERIALIZED (
      SELECT token.ordinality::integer AS slot, viewer.workspace_id
      FROM unnest(p_hashes) WITH ORDINALITY AS token(hash, ordinality)
      CROSS JOIN LATERAL parallax.authenticate_request(token.hash) AS viewer
      WHERE cardinality(p_hashes) <= 128 AND 'parallax:read' = ANY(viewer.scopes)
    ), workspaces AS (
      SELECT DISTINCT workspace_id FROM authorised
    ), status AS (
      SELECT workspaces.workspace_id, concat_ws(':', coalesce(state.recovery_epoch, workspaces.workspace_id),
        coalesce(state.access_generation, 0), coalesce(stream.version, 0), active.presence) AS pulse
      FROM workspaces
      LEFT JOIN parallax.workspace_state AS state ON state.workspace_id = workspaces.workspace_id
      LEFT JOIN public.event_stream AS stream ON stream.workspace_id = workspaces.workspace_id AND stream.stream = 'parallax:wake'
      CROSS JOIN LATERAL (
        SELECT count(*) AS presence FROM parallax.advisory_claim AS claim
        JOIN public.membership AS member
          ON member.workspace_id = claim.workspace_id AND member.principal_id = claim.holder_id
        WHERE claim.workspace_id = workspaces.workspace_id AND claim.expires_at > statement_timestamp()
      ) AS active
    )
    SELECT authorised.slot, status.pulse FROM authorised JOIN status USING (workspace_id)
  $$;

REVOKE ALL ON FUNCTION parallax.append_wake() FROM PUBLIC;
REVOKE ALL ON FUNCTION parallax.write_claim(bytea, uuid, uuid, uuid, bigint, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION parallax.read_claims(bytea, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION parallax.wake_status(bytea[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION parallax.write_claim(bytea, uuid, uuid, uuid, bigint, integer),
  parallax.read_claims(bytea, uuid) TO parallax_request;
GRANT USAGE ON SCHEMA parallax TO tandem_relay;
GRANT EXECUTE ON FUNCTION parallax.wake_status(bytea[]) TO tandem_relay;

-- migrate:down
REVOKE USAGE ON SCHEMA parallax FROM tandem_relay;
DROP FUNCTION parallax.wake_status(bytea[]);
DROP FUNCTION parallax.read_claims(bytea, uuid);
DROP FUNCTION parallax.write_claim(bytea, uuid, uuid, uuid, bigint, integer);
DROP TRIGGER claim_append_wake ON parallax.advisory_claim;
DROP TRIGGER feed_append_wake ON parallax.feed;
DROP FUNCTION parallax.append_wake();
DROP INDEX parallax.advisory_claim_active_workspace;
DELETE FROM public.principal WHERE id = '1e273a2d-fbab-4f49-ae12-7a0af69e1c31';

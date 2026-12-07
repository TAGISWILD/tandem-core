-- migrate:up

-- Unlike object rows, these fences also survive when the restored backup
-- predates creation of the retired ID. The actor UUID is historical metadata.
CREATE TABLE parallax.retired_identity (
  workspace_id uuid NOT NULL REFERENCES parallax.workspace_state(workspace_id),
  kind text NOT NULL CHECK (kind IN ('source', 'publication', 'revision')),
  object_id uuid NOT NULL,
  revision_id uuid,
  generation bigint NOT NULL CHECK (generation > 0),
  actor_id uuid NOT NULL,
  retired_at timestamptz NOT NULL,
  CHECK ((kind = 'revision') = (revision_id IS NOT NULL)),
  UNIQUE NULLS NOT DISTINCT (workspace_id, kind, object_id, revision_id)
);
ALTER TABLE parallax.retired_identity ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION parallax.record_retirement() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  BEGIN
    INSERT INTO parallax.retired_identity (workspace_id, kind, object_id, revision_id, generation, actor_id, retired_at)
    VALUES (NEW.workspace_id,
            CASE WHEN NEW.source_id IS NOT NULL THEN 'source' WHEN NEW.revision_id IS NULL THEN 'publication' ELSE 'revision' END,
            coalesce(NEW.source_id, NEW.publication_id), NEW.revision_id, NEW.generation, NEW.actor_id, NEW.recorded_at)
    ON CONFLICT (workspace_id, kind, object_id, revision_id) DO NOTHING;
    RETURN NULL;
  END
  $$;

INSERT INTO parallax.retired_identity (workspace_id, kind, object_id, revision_id, generation, actor_id, retired_at)
SELECT workspace_id, CASE WHEN source_id IS NOT NULL THEN 'source' WHEN revision_id IS NULL THEN 'publication' ELSE 'revision' END,
       coalesce(source_id, publication_id), revision_id, generation, actor_id, recorded_at
FROM parallax.deletion_generation
ORDER BY generation DESC
ON CONFLICT (workspace_id, kind, object_id, revision_id) DO NOTHING;

CREATE TRIGGER record_retirement AFTER INSERT ON parallax.deletion_generation
  FOR EACH ROW EXECUTE FUNCTION parallax.record_retirement();

CREATE FUNCTION parallax.reject_retired_identity() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    candidate jsonb := to_jsonb(NEW);
  BEGIN
    IF EXISTS (
      SELECT 1 FROM parallax.retired_identity AS fence
      WHERE fence.workspace_id = NEW.workspace_id AND fence.kind = TG_ARGV[0]
        AND fence.object_id = coalesce(candidate->>'publication_id', candidate->>'source_id')::uuid
        AND fence.revision_id IS NOT DISTINCT FROM (candidate->>'revision_id')::uuid
    ) THEN
      RAISE EXCEPTION 'retired Parallax identity' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END
  $$;
CREATE TRIGGER source_id_fence BEFORE INSERT ON parallax.source_lineage
  FOR EACH ROW EXECUTE FUNCTION parallax.reject_retired_identity('source');
CREATE TRIGGER publication_id_fence BEFORE INSERT ON parallax.publication
  FOR EACH ROW EXECUTE FUNCTION parallax.reject_retired_identity('publication');
CREATE TRIGGER revision_id_fence BEFORE INSERT ON parallax.publication_revision
  FOR EACH ROW EXECUTE FUNCTION parallax.reject_retired_identity('revision');

CREATE TABLE parallax.revocation_marker (
  marker_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES parallax.workspace_state(workspace_id),
  kind text NOT NULL,
  subject_id uuid NOT NULL,
  revision_id uuid,
  field_digest bytea,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE parallax.revocation_marker ENABLE ROW LEVEL SECURITY;
CREATE INDEX parallax_revocation_window ON parallax.revocation_marker (workspace_id, recorded_at);

CREATE FUNCTION parallax.record_revocation() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    before_row jsonb := to_jsonb(OLD);
    after_row jsonb := to_jsonb(NEW);
    subject jsonb := coalesce(before_row, after_row);
  BEGIN
    IF TG_TABLE_NAME = 'moderation' AND after_row->>'decision' = 'approve' THEN RETURN NULL; END IF;
    IF TG_OP = 'UPDATE' AND (
      (TG_TABLE_NAME = 'membership' AND before_row->>'role' = after_row->>'role')
      OR (TG_TABLE_NAME = 'audience_grant' AND
          (before_row->>'revoked_at' IS NOT NULL OR after_row->>'revoked_at' IS NULL))
      OR (TG_TABLE_NAME = 'api_token' AND
          (before_row->>'revoked_at' IS NOT NULL OR
           (after_row->>'revoked_at' IS NULL AND (after_row->'scopes') @> (before_row->'scopes'))))
    ) THEN RETURN NULL; END IF;
    INSERT INTO parallax.revocation_marker (workspace_id, kind, subject_id, revision_id, field_digest)
    SELECT workspace_id, TG_TABLE_NAME,
           coalesce(subject->>'publication_id', subject->>'id', subject->>'principal_id')::uuid,
           (subject->>'revision_id')::uuid, sha256(convert_to(subject->>'field_name', 'UTF8'))
    FROM parallax.workspace_state WHERE workspace_id = (subject->>'workspace_id')::uuid;
    RETURN NULL;
  END
  $$;
CREATE TRIGGER parallax_membership_revocation AFTER UPDATE OF role OR DELETE ON public.membership
  FOR EACH ROW EXECUTE FUNCTION parallax.record_revocation();
CREATE TRIGGER parallax_token_revocation AFTER UPDATE OF revoked_at, scopes OR DELETE ON public.api_token
  FOR EACH ROW EXECUTE FUNCTION parallax.record_revocation();
CREATE TRIGGER parallax_grant_revocation AFTER UPDATE OF revoked_at OR DELETE ON parallax.audience_grant
  FOR EACH ROW EXECUTE FUNCTION parallax.record_revocation();
CREATE TRIGGER parallax_moderation_revocation AFTER INSERT ON parallax.moderation
  FOR EACH ROW EXECUTE FUNCTION parallax.record_revocation();

ALTER FUNCTION parallax.apply_operation(bytea, jsonb) RENAME TO apply_publication_operation;
REVOKE EXECUTE ON FUNCTION parallax.apply_publication_operation(bytea, jsonb) FROM parallax_request;

CREATE FUNCTION parallax.apply_operation(p_hash bytea, p_request jsonb) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    actor record;
    state parallax.workspace_state%ROWTYPE;
    lineage parallax.source_lineage%ROWTYPE;
    ticket parallax.operation_ticket%ROWTYPE;
    receipt parallax.operation_receipt%ROWTYPE;
    op_id uuid;
    repo uuid;
    src uuid;
    expected bigint;
    dependencies uuid[];
    digest bytea;
    decided_at timestamptz;
    seq_no bigint;
    outcome text;
  BEGIN
    IF p_request->>'action' IS DISTINCT FROM 'delete_source' THEN
      RETURN parallax.apply_publication_operation(p_hash, p_request);
    END IF;

    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Parallax writes require read committed isolation' USING ERRCODE = '25001';
    END IF;
    IF jsonb_typeof(p_request->'protocol_version') = 'number' AND p_request->'protocol_version' <> '1'::jsonb THEN
      RETURN jsonb_build_object('error', 'unsupported_protocol', 'supported_protocol_version', 1, 'export_path', '/api/parallax/v1/export');
    END IF;
    IF jsonb_typeof(p_request) IS DISTINCT FROM 'object'
       OR p_request - ARRAY['operation_id','scope','object_id','object_type','action','expected_version',
                            'protocol_version','depends_on','payload'] <> '{}'::jsonb
       OR p_request->'protocol_version' IS DISTINCT FROM '1'::jsonb
       OR p_request->>'object_type' IS DISTINCT FROM 'source'
       OR p_request->'payload' IS DISTINCT FROM '{}'::jsonb
       OR jsonb_typeof(p_request->'expected_version') IS DISTINCT FROM 'number'
       OR jsonb_typeof(p_request->'depends_on') IS DISTINCT FROM 'array'
       OR jsonb_array_length(p_request->'depends_on') > 64 THEN
      RETURN jsonb_build_object('error', 'invalid_operation');
    END IF;
    op_id := (p_request->>'operation_id')::uuid;
    repo := (p_request->>'scope')::uuid;
    src := (p_request->>'object_id')::uuid;
    expected := (p_request->>'expected_version')::bigint;
    SELECT coalesce(array_agg(DISTINCT dep ORDER BY dep), '{}') INTO dependencies
    FROM (SELECT value::uuid AS dep FROM jsonb_array_elements_text(p_request->'depends_on')) AS normalized;
    IF op_id IS NULL OR repo IS NULL OR src IS NULL OR expected < 0
       OR array_position(dependencies, NULL) IS NOT NULL OR op_id = ANY(dependencies) THEN
      RETURN jsonb_build_object('error', 'invalid_operation');
    END IF;

    SELECT * INTO actor FROM parallax.authenticate_request(p_hash);
    IF NOT FOUND OR NOT ('parallax:publish' = ANY (actor.scopes)) THEN RETURN jsonb_build_object('error', 'unauthorised'); END IF;
    SELECT * INTO state FROM parallax.workspace_state WHERE workspace_id = actor.workspace_id FOR UPDATE;
    SELECT * INTO actor FROM parallax.authenticate_request(p_hash);
    IF NOT FOUND OR NOT ('parallax:publish' = ANY (actor.scopes)) THEN RETURN jsonb_build_object('error', 'unauthorised'); END IF;

    SELECT * INTO lineage FROM parallax.source_lineage WHERE workspace_id = actor.workspace_id AND source_id = src AND repo_id = repo FOR UPDATE;
    IF NOT FOUND OR lineage.owner_id <> actor.principal_id THEN RETURN jsonb_build_object('error', 'source_unavailable'); END IF;
    decided_at := clock_timestamp();
    SELECT * INTO ticket FROM parallax.operation_ticket WHERE workspace_id = actor.workspace_id AND operation_id = op_id;
    IF NOT FOUND OR ticket.recovery_epoch <> state.recovery_epoch OR ticket.expires_at <= decided_at THEN
      RETURN jsonb_build_object('error', 'operation_expired', 'reconcile', true);
    END IF;
    IF ticket.actor_id <> actor.principal_id THEN RETURN jsonb_build_object('error', 'unauthorised'); END IF;
    digest := sha256(convert_to(parallax.canonical_operation_json(jsonb_build_object(
      'actor', actor.principal_id, 'scope', repo, 'object_id', src, 'object_type', 'source', 'action', 'delete_source',
      'expected_version', expected, 'protocol_version', 1, 'depends_on', dependencies, 'payload', '{}'::jsonb
    ))::text, 'UTF8'));
    IF ticket.repo_id <> repo OR (ticket.request_digest IS NOT NULL AND ticket.request_digest <> digest) THEN
      RETURN jsonb_build_object('error', 'operation_reused');
    END IF;
    SELECT * INTO receipt FROM parallax.operation_receipt WHERE workspace_id = actor.workspace_id AND operation_id = op_id;
    IF FOUND THEN
      RETURN jsonb_build_object('operation_id', op_id, 'request_digest', encode(digest, 'hex'),
                                'result', receipt.result, 'object_version', receipt.object_version);
    END IF;
    UPDATE parallax.operation_ticket SET request_digest = digest WHERE workspace_id = actor.workspace_id AND operation_id = op_id;
    IF EXISTS (
      SELECT 1 FROM unnest(dependencies) AS dependency(id)
      WHERE NOT EXISTS (
        SELECT 1 FROM parallax.operation_receipt AS parent
        JOIN parallax.operation_ticket AS parent_ticket USING (workspace_id, operation_id)
        WHERE parent_ticket.recovery_epoch = state.recovery_epoch AND parent.workspace_id = actor.workspace_id
          AND parent.repo_id = repo AND parent.actor_id = actor.principal_id AND parent.operation_id = dependency.id
          AND parent.result = 'applied' AND parent.expires_at > decided_at
      )
    ) THEN RETURN jsonb_build_object('error', 'dependency_pending'); END IF;

    IF lineage.deleted_at IS NOT NULL THEN RETURN jsonb_build_object('error', 'source_unavailable'); END IF;
    outcome := 'conflict';
    IF expected = lineage.generation THEN
      UPDATE parallax.source_lineage SET generation = generation + 1, deleted_at = decided_at
      WHERE workspace_id = actor.workspace_id AND source_id = src RETURNING * INTO lineage;
      INSERT INTO parallax.deletion_generation (workspace_id, source_id, generation, actor_id)
      VALUES (actor.workspace_id, src, lineage.generation, actor.principal_id);
      outcome := 'applied';
    END IF;

    INSERT INTO parallax.operation_receipt (workspace_id, operation_id, actor_id, repo_id, action,
      request_digest, protocol_version, result, object_version, recorded_at, expires_at)
    VALUES (actor.workspace_id, op_id, actor.principal_id, repo, 'delete_source', digest, 1,
      outcome, lineage.generation, decided_at, ticket.expires_at);
    IF outcome = 'applied' THEN
      UPDATE parallax.workspace_state SET feed_head = feed_head + 1 WHERE workspace_id = actor.workspace_id
      RETURNING feed_head INTO seq_no;
      INSERT INTO parallax.feed (workspace_id, seq, kind, operation_id)
      VALUES (actor.workspace_id, seq_no, 'access_changed', op_id);
    END IF;
    RETURN jsonb_build_object('operation_id', op_id, 'request_digest', encode(digest, 'hex'),
                              'result', outcome, 'object_version', lineage.generation);
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_parameter_value THEN
    RETURN jsonb_build_object('error', 'invalid_operation');
  END
  $$;

-- Called with the workspace lock held. The recursive set propagates erasure
-- through exact referenced fields, without erasing unrelated projection values.
CREATE FUNCTION parallax.purge_workspace(p_workspace uuid) RETURNS integer
  LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp
  AS $$
    WITH RECURSIVE roots AS MATERIALIZED (
      SELECT revision.publication_id, revision.revision_id
      FROM parallax.publication_revision AS revision
      JOIN parallax.publication AS publication USING (workspace_id, publication_id)
      JOIN parallax.source_lineage AS lineage USING (workspace_id, source_id)
      WHERE revision.workspace_id = p_workspace
        AND (revision.withdrawn_at IS NOT NULL OR publication.deleted_at IS NOT NULL OR lineage.deleted_at IS NOT NULL)
    ), tainted (publication_id, revision_id, field_name) AS (
      SELECT link.publication_id, link.revision_id, link.field_name
      FROM parallax.projection_dependency AS link
      JOIN roots ON (roots.publication_id, roots.revision_id) = (link.target_publication_id, link.target_revision_id)
      WHERE link.workspace_id = p_workspace
      UNION
      SELECT link.publication_id, link.revision_id, link.field_name
      FROM parallax.projection_dependency AS link JOIN tainted
        ON (tainted.publication_id, tainted.revision_id, tainted.field_name) =
           (link.target_publication_id, link.target_revision_id, link.target_field_name)
      WHERE link.workspace_id = p_workspace
    ), masks AS (
      SELECT publication_id, revision_id, array_agg(field_name) AS fields
      FROM tainted GROUP BY publication_id, revision_id
    ), affected AS (
      SELECT publication_id, revision_id, masks.fields, roots.publication_id IS NOT NULL AS removed
      FROM roots FULL JOIN masks USING (publication_id, revision_id)
    ), payloads AS (
      UPDATE parallax.publication_revision AS revision
      SET projection = CASE WHEN affected.removed THEN NULL ELSE revision.projection - affected.fields END
      FROM affected
      WHERE revision.workspace_id = p_workspace AND revision.projection IS NOT NULL
        AND (revision.publication_id, revision.revision_id) = (affected.publication_id, affected.revision_id)
      RETURNING 1
    ), links AS (
      DELETE FROM parallax.projection_dependency AS link
      WHERE link.workspace_id = p_workspace AND (
        EXISTS (SELECT 1 FROM roots WHERE (roots.publication_id, roots.revision_id) IN
          ((link.publication_id, link.revision_id), (link.target_publication_id, link.target_revision_id)))
        OR EXISTS (SELECT 1 FROM tainted WHERE (tainted.publication_id, tainted.revision_id, tainted.field_name) =
          (link.publication_id, link.revision_id, link.field_name))
      ) RETURNING 1
    ), grants AS (
      DELETE FROM parallax.audience_grant AS grant_row
      WHERE grant_row.workspace_id = p_workspace AND EXISTS (
        SELECT 1 FROM affected WHERE (affected.publication_id, affected.revision_id) =
                                     (grant_row.publication_id, grant_row.revision_id)
          AND (affected.removed OR grant_row.field_name = ANY(affected.fields))
      ) RETURNING 1
    ), conflicts AS (
      DELETE FROM parallax.operation_conflict AS conflict
      WHERE conflict.workspace_id = p_workspace AND (
        EXISTS (SELECT 1 FROM parallax.source_lineage WHERE workspace_id = p_workspace
                AND source_id = conflict.source_id AND deleted_at IS NOT NULL)
        OR EXISTS (SELECT 1 FROM parallax.publication WHERE workspace_id = p_workspace
                   AND publication_id = conflict.publication_id AND deleted_at IS NOT NULL)
        OR EXISTS (SELECT 1 FROM roots WHERE roots.publication_id = conflict.publication_id
                   AND roots.revision_id::text = conflict.proposal->>'revision_id')
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(coalesce(conflict.proposal->'dependencies', '[]'::jsonb)) AS target
          JOIN affected ON (affected.publication_id::text, affected.revision_id::text) =
                           (target->>'publication_id', target->>'revision_id')
            AND (affected.removed OR target->>'target_field' = ANY(affected.fields))
        )
      ) RETURNING 1
    )
    SELECT (SELECT count(*) FROM payloads)::integer + (SELECT count(*) FROM links)::integer
      + (SELECT count(*) FROM grants)::integer + (SELECT count(*) FROM conflicts)::integer
  $$;

CREATE FUNCTION parallax.maintenance_workspaces() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ SELECT workspace_id FROM parallax.workspace_state WHERE NOT serving_suspended ORDER BY workspace_id $$;

CREATE FUNCTION parallax.maintain_workspace(p_workspace uuid) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    head bigint;
    oldest_fresh bigint;
    purged integer;
  BEGIN
    SELECT feed_head INTO head FROM parallax.workspace_state
    WHERE workspace_id = p_workspace AND NOT serving_suspended FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN RETURN 0; END IF;

    purged := parallax.purge_workspace(p_workspace);
    DELETE FROM parallax.operation_receipt WHERE workspace_id = p_workspace AND expires_at <= clock_timestamp();
    DELETE FROM parallax.operation_ticket WHERE workspace_id = p_workspace AND expires_at <= clock_timestamp();
    SELECT min(seq) INTO oldest_fresh FROM parallax.feed
    WHERE workspace_id = p_workspace AND recorded_at > statement_timestamp() - interval '30 days';
    DELETE FROM parallax.feed WHERE workspace_id = p_workspace AND seq <= coalesce(oldest_fresh - 1, head);
    DELETE FROM parallax.deletion_generation WHERE workspace_id = p_workspace AND recorded_at <= statement_timestamp() - interval '90 days';
    DELETE FROM parallax.revocation_marker WHERE workspace_id = p_workspace AND recorded_at <= statement_timestamp() - interval '90 days';
    RETURN purged;
  END
  $$;

REVOKE ALL ON FUNCTION parallax.record_retirement(), parallax.reject_retired_identity(), parallax.record_revocation(),
  parallax.apply_operation(bytea, jsonb), parallax.purge_workspace(uuid), parallax.maintenance_workspaces(),
  parallax.maintain_workspace(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION parallax.apply_operation(bytea, jsonb) TO parallax_request;
GRANT EXECUTE ON FUNCTION parallax.maintenance_workspaces(), parallax.maintain_workspace(uuid) TO parallax_worker;

-- migrate:down
DROP FUNCTION parallax.maintain_workspace(uuid), parallax.maintenance_workspaces(), parallax.purge_workspace(uuid);
DROP FUNCTION parallax.apply_operation(bytea, jsonb);
ALTER FUNCTION parallax.apply_publication_operation(bytea, jsonb) RENAME TO apply_operation;
GRANT EXECUTE ON FUNCTION parallax.apply_operation(bytea, jsonb) TO parallax_request;
DROP TRIGGER parallax_moderation_revocation ON parallax.moderation;
DROP TRIGGER parallax_grant_revocation ON parallax.audience_grant;
DROP TRIGGER parallax_token_revocation ON public.api_token;
DROP TRIGGER parallax_membership_revocation ON public.membership;
DROP FUNCTION parallax.record_revocation();
DROP TABLE parallax.revocation_marker;
DROP TRIGGER revision_id_fence ON parallax.publication_revision;
DROP TRIGGER publication_id_fence ON parallax.publication;
DROP TRIGGER source_id_fence ON parallax.source_lineage;
DROP FUNCTION parallax.reject_retired_identity();
DROP TRIGGER record_retirement ON parallax.deletion_generation;
DROP FUNCTION parallax.record_retirement();
DROP TABLE parallax.retired_identity;

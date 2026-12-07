-- migrate:up

CREATE TABLE parallax.operation_ticket (
  workspace_id uuid NOT NULL REFERENCES parallax.workspace_state(workspace_id),
  operation_id uuid NOT NULL DEFAULT gen_random_uuid(),
  repo_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES public.principal(id),
  recovery_epoch uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  request_digest bytea CHECK (octet_length(request_digest) = 32),
  PRIMARY KEY (workspace_id, operation_id),
  FOREIGN KEY (workspace_id, repo_id) REFERENCES public.repo (workspace_id, id)
);
CREATE INDEX operation_ticket_expiry ON parallax.operation_ticket (workspace_id, expires_at);
CREATE INDEX operation_receipt_expiry ON parallax.operation_receipt (workspace_id, expires_at);

-- Proposals have their own retention and lineage. Receipts only carry result metadata.
CREATE TABLE parallax.operation_conflict (
  workspace_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  repo_id uuid NOT NULL,
  source_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES public.principal(id),
  publication_id uuid NOT NULL,
  action text NOT NULL,
  expected_version bigint,
  actual_version bigint,
  proposal jsonb NOT NULL CHECK (jsonb_typeof(proposal) = 'object'),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, operation_id),
  FOREIGN KEY (workspace_id, repo_id, source_id)
    REFERENCES parallax.source_lineage (workspace_id, repo_id, source_id)
);

ALTER TABLE parallax.operation_ticket ENABLE ROW LEVEL SECURITY;
ALTER TABLE parallax.operation_conflict ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON parallax.operation_ticket, parallax.operation_conflict FROM PUBLIC;

CREATE FUNCTION parallax.canonical_operation_json(p_value jsonb) RETURNS jsonb
  LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT CASE jsonb_typeof(p_value)
      WHEN 'object' THEN (SELECT coalesce(jsonb_object_agg(key, parallax.canonical_operation_json(value)), '{}')
                          FROM jsonb_each(p_value))
      WHEN 'array' THEN (SELECT coalesce(jsonb_agg(parallax.canonical_operation_json(value) ORDER BY pos), '[]')
                         FROM jsonb_array_elements(p_value) WITH ORDINALITY AS item(value, pos))
      WHEN 'number' THEN to_jsonb(trim_scale((p_value #>> '{}')::numeric))
      ELSE p_value
    END
  $$;

CREATE FUNCTION parallax.issue_operation(p_hash bytea, p_repo uuid) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    actor record;
    state parallax.workspace_state%ROWTYPE;
    ticket parallax.operation_ticket%ROWTYPE;
  BEGIN
    SELECT * INTO actor FROM parallax.authenticate_request(p_hash);
    IF NOT FOUND OR NOT (actor.scopes && ARRAY['parallax:publish', 'parallax:review']) THEN
      RETURN jsonb_build_object('error', 'unauthorised');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.repo WHERE id = p_repo AND workspace_id = actor.workspace_id) THEN
      RETURN jsonb_build_object('error', 'not_found');
    END IF;

    INSERT INTO parallax.workspace_state (workspace_id) VALUES (actor.workspace_id) ON CONFLICT DO NOTHING;
    SELECT * INTO state FROM parallax.workspace_state WHERE workspace_id = actor.workspace_id FOR UPDATE;
    SELECT * INTO actor FROM parallax.authenticate_request(p_hash);
    IF NOT FOUND OR NOT (actor.scopes && ARRAY['parallax:publish', 'parallax:review']) THEN
      RETURN jsonb_build_object('error', 'unauthorised');
    END IF;

    -- Expired authorizations can never be minted again, even after dedupe records are removed.
    DELETE FROM parallax.operation_receipt WHERE workspace_id = actor.workspace_id AND expires_at <= clock_timestamp();
    DELETE FROM parallax.operation_ticket WHERE workspace_id = actor.workspace_id AND expires_at <= clock_timestamp();
    INSERT INTO parallax.operation_ticket (workspace_id, repo_id, actor_id, recovery_epoch, expires_at)
    VALUES (actor.workspace_id, p_repo, actor.principal_id, state.recovery_epoch, clock_timestamp() + interval '7 days')
    RETURNING * INTO ticket;
    RETURN jsonb_build_object('operation_id', ticket.operation_id, 'expires_at', ticket.expires_at, 'protocol_version', 1);
  END
  $$;

-- A proposal's structured references must resolve either inside the proposal
-- or to an exact field already visible to the submitter.
CREATE FUNCTION parallax.check_submission(
  p_workspace uuid, p_actor uuid, p_can_read boolean, p_publication uuid, p_revision uuid, p_payload jsonb
) RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    fields jsonb := p_payload->'projection';
    links jsonb := p_payload->'dependencies';
  BEGIN
    IF p_payload - ARRAY['source_id', 'source_generation', 'revision_id', 'projection', 'dependencies',
                         'preview_confirmed'] <> '{}'::jsonb
       OR p_payload->'preview_confirmed' IS DISTINCT FROM 'true'::jsonb
       OR jsonb_typeof(fields) IS DISTINCT FROM 'object' OR fields = '{}'::jsonb
       OR jsonb_typeof(links) IS DISTINCT FROM 'array' OR jsonb_array_length(links) > 256
       OR EXISTS (SELECT 1 FROM jsonb_each(fields) AS field
                  WHERE length(field.key) > 200 OR field.key !~ '^[a-z_]+(\.[a-zA-Z0-9_-]+)*$'
                    OR jsonb_typeof(field.value) NOT IN ('string', 'boolean', 'number', 'null'))
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(links) AS link
                  WHERE jsonb_typeof(link) <> 'object'
                     OR link - ARRAY['field_name', 'publication_id', 'revision_id', 'target_field'] <> '{}'::jsonb) THEN
      RETURN false;
    END IF;

    RETURN NOT EXISTS (
      SELECT 1 FROM jsonb_to_recordset(links) AS link(field_name text, publication_id uuid, revision_id uuid, target_field text)
      WHERE NOT coalesce(fields ? link.field_name, false)
         OR link.publication_id IS NULL OR link.revision_id IS NULL OR link.target_field IS NULL
         OR CASE WHEN (link.publication_id, link.revision_id) = (p_publication, p_revision)
                 THEN NOT (fields ? link.target_field)
                 ELSE NOT p_can_read OR NOT EXISTS (
                   SELECT 1 FROM parallax.viewer_fields(p_workspace, p_actor) AS field
                   WHERE (field.publication_id, field.revision_id, field.field_name) =
                         (link.publication_id, link.revision_id, link.target_field)
                 ) END
    ) AND NOT EXISTS (
      SELECT 1 FROM jsonb_object_keys(fields) AS field(name)
      WHERE field.name ~ '^(reference|derived)\.'
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(links) AS link WHERE link->>'field_name' = field.name)
    );
  END
  $$;

CREATE FUNCTION parallax.apply_operation(p_hash bytea, p_request jsonb) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    actor record;
    actor_role public.ws_role;
    state parallax.workspace_state%ROWTYPE;
    ticket parallax.operation_ticket%ROWTYPE;
    receipt parallax.operation_receipt%ROWTYPE;
    publication parallax.publication%ROWTYPE;
    revision parallax.publication_revision%ROWTYPE;
    source parallax.source_lineage%ROWTYPE;
    operation uuid;
    target_repo uuid;
    object_id uuid;
    object_type text;
    action text;
    expected bigint;
    payload jsonb;
    dependencies uuid[];
    requested_revision uuid;
    requested_source uuid;
    requested_generation bigint;
    digest bytea;
    next_version bigint;
    next_sequence bigint;
    result text := 'applied';
    feed_kind text;
    decision_timestamp timestamptz;
  BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Parallax writes require read committed isolation' USING ERRCODE = '25001';
    END IF;
    IF jsonb_typeof(p_request) IS DISTINCT FROM 'object' OR
       p_request - ARRAY['operation_id', 'scope', 'object_id', 'object_type', 'action', 'expected_version',
                         'protocol_version', 'depends_on', 'payload'] <> '{}'::jsonb OR
       jsonb_typeof(p_request->'protocol_version') IS DISTINCT FROM 'number' OR
       NOT p_request ? 'expected_version' OR
       jsonb_typeof(p_request->'depends_on') IS DISTINCT FROM 'array' OR
       jsonb_typeof(p_request->'payload') IS DISTINCT FROM 'object' THEN
      RETURN jsonb_build_object('error', 'invalid_operation');
    END IF;
    IF p_request->'protocol_version' <> '1'::jsonb THEN
      RETURN jsonb_build_object('error', 'unsupported_protocol', 'supported_protocol_version', 1, 'export_path', '/api/parallax/v1/export');
    END IF;

    operation := (p_request->>'operation_id')::uuid;
    target_repo := (p_request->>'scope')::uuid;
    object_id := (p_request->>'object_id')::uuid;
    object_type := p_request->>'object_type';
    action := p_request->>'action';
    expected := (p_request->>'expected_version')::bigint;
    payload := p_request->'payload';

    IF operation IS NULL OR target_repo IS NULL OR object_id IS NULL OR object_type IS NULL OR action IS NULL
       OR expected < 0 OR action NOT IN ('register_source', 'submit', 'approve', 'reject', 'quarantine',
                                        'revoke_grant', 'withdraw', 'delete')
       OR object_type <> (CASE WHEN action = 'register_source' THEN 'source' ELSE 'publication' END)
       OR jsonb_array_length(p_request->'depends_on') > 64 THEN
      RETURN jsonb_build_object('error', 'invalid_operation');
    END IF;
    SELECT coalesce(array_agg(DISTINCT dep ORDER BY dep), '{}') INTO dependencies
    FROM (SELECT value::uuid AS dep FROM jsonb_array_elements_text(p_request->'depends_on')) AS normalized;
    IF array_position(dependencies, NULL) IS NOT NULL OR operation = ANY(dependencies) THEN
      RETURN jsonb_build_object('error', 'invalid_operation');
    END IF;

    SELECT * INTO actor FROM parallax.authenticate_request(p_hash);
    IF NOT FOUND THEN RETURN jsonb_build_object('error', 'unauthorised'); END IF;
    SELECT * INTO state FROM parallax.workspace_state WHERE workspace_id = actor.workspace_id FOR UPDATE;
    SELECT * INTO actor FROM parallax.authenticate_request(p_hash);
    IF NOT FOUND THEN RETURN jsonb_build_object('error', 'unauthorised'); END IF;
    SELECT membership.role INTO actor_role FROM public.membership
    WHERE workspace_id = actor.workspace_id AND principal_id = actor.principal_id;
    IF NOT FOUND THEN RETURN jsonb_build_object('error', 'unauthorised'); END IF;
    actor.scopes := ARRAY(
      SELECT requested.scope FROM unnest(actor.scopes) AS requested(scope)
      WHERE EXISTS (SELECT 1 FROM public.role_scope AS cap
                    WHERE cap.role = actor_role AND cap.scope = requested.scope)
    );

    IF NOT EXISTS (SELECT 1 FROM public.repo WHERE id = target_repo AND workspace_id = actor.workspace_id) THEN
      RETURN jsonb_build_object('error', 'not_found');
    END IF;
    SELECT * INTO publication FROM parallax.publication AS existing
    WHERE existing.workspace_id = actor.workspace_id AND existing.repo_id = target_repo AND existing.publication_id = object_id;
    IF action IN ('submit', 'register_source') THEN
      IF NOT ('parallax:publish' = ANY(actor.scopes)) OR
         (publication.publication_id IS NOT NULL AND publication.publisher_id <> actor.principal_id) THEN
        RETURN jsonb_build_object('error', 'unauthorised');
      END IF;
    ELSIF action IN ('approve', 'reject', 'quarantine', 'revoke_grant') THEN
      IF NOT ('parallax:review' = ANY(actor.scopes)) THEN RETURN jsonb_build_object('error', 'unauthorised'); END IF;
    ELSIF (('parallax:publish' = ANY(actor.scopes) AND publication.publisher_id = actor.principal_id)
               OR ('parallax:review' = ANY(actor.scopes) AND actor_role IN ('owner', 'admin'))) IS NOT TRUE THEN
      RETURN jsonb_build_object('error', 'unauthorised');
    END IF;

    decision_timestamp := clock_timestamp();
    SELECT * INTO ticket FROM parallax.operation_ticket AS issued
    WHERE issued.workspace_id = actor.workspace_id AND issued.operation_id = operation;
    IF NOT FOUND OR ticket.recovery_epoch <> state.recovery_epoch OR ticket.expires_at <= decision_timestamp THEN
      RETURN jsonb_build_object('error', 'operation_expired', 'reconcile', true);
    END IF;
    IF ticket.actor_id <> actor.principal_id THEN RETURN jsonb_build_object('error', 'unauthorised'); END IF;
    IF ticket.repo_id <> target_repo THEN RETURN jsonb_build_object('error', 'operation_reused'); END IF;
    digest := sha256(convert_to(parallax.canonical_operation_json(jsonb_build_object(
      'actor', actor.principal_id, 'scope', target_repo, 'object_id', object_id, 'object_type', object_type,
      'action', action, 'expected_version', expected, 'protocol_version', 1,
      'depends_on', dependencies, 'payload', payload
    ))::text, 'UTF8'));

    IF ticket.request_digest IS NOT NULL AND ticket.request_digest <> digest THEN
      RETURN jsonb_build_object('error', 'operation_reused');
    END IF;
    SELECT * INTO receipt FROM parallax.operation_receipt AS replay
    WHERE replay.workspace_id = actor.workspace_id AND replay.operation_id = operation;
    IF FOUND THEN
      RETURN jsonb_build_object('operation_id', receipt.operation_id, 'request_digest', encode(receipt.request_digest, 'hex'),
                                'result', receipt.result, 'object_version', receipt.object_version);
    END IF;
    UPDATE parallax.operation_ticket AS issued SET request_digest = digest
    WHERE issued.workspace_id = actor.workspace_id AND issued.operation_id = operation;
    IF EXISTS (
      SELECT 1 FROM unnest(dependencies) AS dependency(id)
      WHERE NOT EXISTS (
        SELECT 1 FROM parallax.operation_receipt AS parent
        JOIN parallax.operation_ticket AS parent_ticket USING (workspace_id, operation_id)
        WHERE parent_ticket.recovery_epoch = state.recovery_epoch AND parent.workspace_id = actor.workspace_id AND parent.repo_id = target_repo AND parent.actor_id = actor.principal_id
          AND parent.operation_id = dependency.id AND parent.result = 'applied' AND parent.expires_at > decision_timestamp
      )
    ) THEN
      RETURN jsonb_build_object('error', 'dependency_pending');
    END IF;

    IF action = 'register_source' THEN
      IF expected IS NOT NULL OR payload <> '{}'::jsonb THEN
        RETURN jsonb_build_object('error', 'invalid_operation');
      END IF;
      INSERT INTO parallax.source_lineage (workspace_id, source_id, repo_id, owner_id)
      VALUES (actor.workspace_id, object_id, target_repo, actor.principal_id)
      ON CONFLICT (workspace_id, source_id) DO NOTHING;
      IF NOT FOUND THEN RETURN jsonb_build_object('error', 'source_unavailable'); END IF;
      next_version := 0;
      feed_kind := 'access_changed';
    ELSE
      IF action <> 'submit' AND publication.publication_id IS NULL THEN
        RETURN jsonb_build_object('error', 'not_found');
      END IF;
      IF publication.deleted_at IS NOT NULL THEN RETURN jsonb_build_object('error', 'not_found'); END IF;

      requested_revision := (payload->>'revision_id')::uuid;
      IF action = 'submit' THEN
        requested_source := (payload->>'source_id')::uuid;
        requested_generation := (payload->>'source_generation')::bigint;
      ELSE
        requested_source := publication.source_id;
      END IF;
      SELECT * INTO source FROM parallax.source_lineage AS lineage
      WHERE lineage.workspace_id = actor.workspace_id AND lineage.repo_id = target_repo AND lineage.source_id = requested_source;
      IF NOT FOUND OR source.deleted_at IS NOT NULL THEN RETURN jsonb_build_object('error', 'source_unavailable'); END IF;

      IF action = 'submit' THEN
        IF source.owner_id <> actor.principal_id OR requested_generation IS DISTINCT FROM source.generation
           OR (publication.source_id IS NOT NULL AND publication.source_id <> source.source_id) THEN
          RETURN jsonb_build_object('error', 'source_unavailable');
        END IF;
        IF requested_revision IS NULL OR NOT parallax.check_submission(
             actor.workspace_id, actor.principal_id, 'parallax:read' = ANY(actor.scopes), object_id, requested_revision, payload) THEN
          RETURN jsonb_build_object('error', 'invalid_proposal');
        END IF;
      ELSIF action <> 'delete' THEN
        SELECT * INTO revision FROM parallax.publication_revision AS candidate
        WHERE candidate.workspace_id = actor.workspace_id AND candidate.publication_id = object_id
          AND candidate.revision_id = requested_revision AND candidate.withdrawn_at IS NULL;
        IF NOT FOUND THEN RETURN jsonb_build_object('error', 'not_found'); END IF;
        IF action IN ('approve', 'reject', 'quarantine') AND revision.submitted_by = actor.principal_id THEN
          RETURN jsonb_build_object('error', 'unauthorised');
        END IF;
        IF action = 'approve' THEN
          IF payload - ARRAY['revision_id', 'grants'] <> '{}'::jsonb
             OR jsonb_typeof(payload->'grants') IS DISTINCT FROM 'array'
             OR jsonb_array_length(payload->'grants') NOT BETWEEN 1 AND 256
             OR EXISTS (SELECT 1 FROM jsonb_array_elements(payload->'grants') AS grant_row
                        WHERE jsonb_typeof(grant_row) <> 'object'
                           OR grant_row - ARRAY['field_name', 'principal_id'] <> '{}'::jsonb)
             OR EXISTS (
               SELECT 1 FROM jsonb_to_recordset(payload->'grants') AS grant_row(field_name text, principal_id uuid)
               WHERE NOT coalesce(revision.projection ? grant_row.field_name, false)
                  OR (grant_row.principal_id IS NOT NULL AND NOT EXISTS (
                    SELECT 1 FROM public.membership AS member
                    WHERE member.workspace_id = actor.workspace_id AND member.principal_id = grant_row.principal_id))
             ) THEN RETURN jsonb_build_object('error', 'invalid_proposal'); END IF;
        ELSIF action = 'revoke_grant' THEN
          IF payload - ARRAY['revision_id', 'field_name', 'principal_id'] <> '{}'::jsonb
             OR nullif(payload->>'field_name', '') IS NULL THEN
            RETURN jsonb_build_object('error', 'invalid_operation');
          END IF;
        ELSIF payload - 'revision_id' <> '{}'::jsonb THEN
          RETURN jsonb_build_object('error', 'invalid_operation');
        END IF;
      ELSIF payload <> '{}'::jsonb THEN
        RETURN jsonb_build_object('error', 'invalid_operation');
      END IF;

      IF expected IS DISTINCT FROM publication.version THEN
        INSERT INTO parallax.operation_conflict
          (workspace_id, operation_id, repo_id, source_id, actor_id, publication_id, action,
           expected_version, actual_version, proposal)
        VALUES (actor.workspace_id, operation, target_repo, source.source_id, actor.principal_id, object_id, action,
                expected, publication.version, payload);
        result := 'conflict';
        next_version := publication.version;
      ELSE
        next_version := coalesce(publication.version, 0) + 1;
        feed_kind := 'publication';
        IF action = 'submit' THEN
          IF publication.publication_id IS NULL THEN
            INSERT INTO parallax.publication (workspace_id, publication_id, repo_id, source_id, publisher_id)
            VALUES (actor.workspace_id, object_id, target_repo, source.source_id, actor.principal_id);
          END IF;
          INSERT INTO parallax.publication_revision
            (workspace_id, publication_id, revision_id, submitted_by, audience, projection)
          VALUES (actor.workspace_id, object_id, requested_revision, actor.principal_id, 'team', payload->'projection');
          INSERT INTO parallax.projection_dependency
            (workspace_id, publication_id, revision_id, field_name, target_publication_id, target_revision_id, target_field_name)
          SELECT DISTINCT actor.workspace_id, object_id, requested_revision, link.field_name, link.publication_id,
                          link.revision_id, link.target_field
          FROM jsonb_to_recordset(payload->'dependencies') AS link(field_name text, publication_id uuid, revision_id uuid, target_field text);
        ELSIF action IN ('approve', 'reject', 'quarantine') THEN
          INSERT INTO parallax.moderation (workspace_id, publication_id, revision_id, submitted_by, reviewer_id, decision)
          VALUES (actor.workspace_id, object_id, requested_revision, revision.submitted_by, actor.principal_id, action);
          IF action = 'approve' THEN
            UPDATE parallax.audience_grant AS existing SET revoked_at = decision_timestamp
            WHERE existing.workspace_id = actor.workspace_id AND existing.publication_id = object_id
              AND existing.revision_id = requested_revision AND existing.revoked_at IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_to_recordset(payload->'grants') AS grant_row(field_name text, principal_id uuid)
                WHERE existing.field_name = grant_row.field_name AND existing.grantee_id IS NOT DISTINCT FROM grant_row.principal_id
              );
            INSERT INTO parallax.audience_grant (workspace_id, publication_id, revision_id, audience, field_name, grantee_id)
            SELECT DISTINCT actor.workspace_id, object_id, requested_revision, 'team', grant_row.field_name, grant_row.principal_id
            FROM jsonb_to_recordset(payload->'grants') AS grant_row(field_name text, principal_id uuid)
            ON CONFLICT (workspace_id, publication_id, revision_id, field_name, grantee_id)
              DO UPDATE SET revoked_at = NULL WHERE audience_grant.revoked_at IS NOT NULL;
            UPDATE parallax.publication SET current_revision_id = requested_revision
            WHERE workspace_id = actor.workspace_id AND publication_id = object_id;
          END IF;
        ELSIF action = 'revoke_grant' THEN
          UPDATE parallax.audience_grant SET revoked_at = decision_timestamp
          WHERE workspace_id = actor.workspace_id AND publication_id = object_id AND revision_id = requested_revision
            AND field_name = payload->>'field_name' AND revoked_at IS NULL
            AND grantee_id IS NOT DISTINCT FROM (payload->>'principal_id')::uuid;
          IF NOT FOUND THEN RETURN jsonb_build_object('error', 'not_found'); END IF;
        ELSE
          feed_kind := 'tombstone';
          IF action = 'withdraw' THEN
            UPDATE parallax.publication_revision SET withdrawn_at = decision_timestamp
            WHERE workspace_id = actor.workspace_id AND publication_id = object_id AND revision_id = requested_revision;
          ELSE
            UPDATE parallax.publication SET deleted_at = decision_timestamp
            WHERE workspace_id = actor.workspace_id AND publication_id = object_id;
          END IF;
          INSERT INTO parallax.deletion_generation (workspace_id, publication_id, revision_id, generation, actor_id)
          VALUES (actor.workspace_id, object_id, requested_revision, next_version, actor.principal_id);
        END IF;
        UPDATE parallax.publication SET version = next_version
        WHERE workspace_id = actor.workspace_id AND publication_id = object_id;
      END IF;
    END IF;

    INSERT INTO parallax.operation_receipt (workspace_id, operation_id, actor_id, repo_id, action,
                                          request_digest, protocol_version, result, object_version, recorded_at, expires_at)
    VALUES (actor.workspace_id, operation, actor.principal_id, target_repo, action, digest, 1,
            result, next_version, decision_timestamp, ticket.expires_at);
    IF result = 'applied' THEN
      UPDATE parallax.workspace_state SET feed_head = feed_head + 1 WHERE workspace_id = actor.workspace_id
      RETURNING feed_head INTO next_sequence;
      INSERT INTO parallax.feed (workspace_id, seq, kind, operation_id, publication_id, revision_id)
      VALUES (actor.workspace_id, next_sequence, feed_kind, operation,
              CASE WHEN action <> 'register_source' THEN object_id END, requested_revision);
    END IF;
    RETURN jsonb_build_object('operation_id', operation, 'request_digest', encode(digest, 'hex'),
                              'result', result, 'object_version', next_version);
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR unique_violation
                 OR check_violation OR foreign_key_violation OR invalid_parameter_value THEN
    RETURN jsonb_build_object('error', 'invalid_operation');
  END
  $$;

REVOKE ALL ON FUNCTION parallax.canonical_operation_json(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION parallax.check_submission(uuid, uuid, boolean, uuid, uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION parallax.issue_operation(bytea, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION parallax.apply_operation(bytea, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION parallax.issue_operation(bytea, uuid), parallax.apply_operation(bytea, jsonb) TO parallax_request;

-- migrate:down
DROP FUNCTION parallax.apply_operation(bytea, jsonb);
DROP FUNCTION parallax.check_submission(uuid, uuid, boolean, uuid, uuid, jsonb);
DROP FUNCTION parallax.issue_operation(bytea, uuid);
DROP FUNCTION parallax.canonical_operation_json(jsonb);
DROP INDEX parallax.operation_receipt_expiry;
DROP TABLE parallax.operation_conflict, parallax.operation_ticket;

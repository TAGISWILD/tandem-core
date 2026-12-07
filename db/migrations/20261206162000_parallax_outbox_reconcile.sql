-- migrate:up

-- Keep the existing mutation interface and distinguish a denied action from an
-- unavailable session without changing the HTTP status for existing clients.
ALTER FUNCTION parallax.apply_operation(bytea, jsonb) RENAME TO apply_operation_internal;
REVOKE EXECUTE ON FUNCTION parallax.apply_operation_internal(bytea, jsonb) FROM parallax_request;

CREATE FUNCTION parallax.apply_operation(p_hash bytea, p_request jsonb) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    outcome jsonb;
  BEGIN
    outcome := parallax.apply_operation_internal(p_hash, p_request);
    IF outcome->>'error' = 'unauthorised' AND EXISTS (
      SELECT 1 FROM parallax.authenticate_request(p_hash)
    ) THEN
      RETURN outcome || jsonb_build_object('operation_denied', true);
    END IF;
    RETURN outcome;
  END
  $$;

-- Pending submissions are not visible in the team projection. Inspect only
-- metadata for the current publisher's own lineage, including after re-login.
CREATE FUNCTION parallax.reconcile_publication(
  p_hash bytea, p_repo uuid, p_source uuid, p_publication uuid, p_revision uuid, p_operations uuid[]
) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    actor record;
    lineage parallax.source_lineage%ROWTYPE;
    publication parallax.publication%ROWTYPE;
  BEGIN
    SELECT * INTO actor FROM parallax.authenticate_request(p_hash);
    IF NOT FOUND OR NOT ('parallax:publish' = ANY(actor.scopes)) THEN
      RETURN jsonb_build_object('error', 'unauthorised');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.repo WHERE id = p_repo AND workspace_id = actor.workspace_id) THEN
      RETURN jsonb_build_object('error', 'not_found');
    END IF;
    SELECT * INTO lineage FROM parallax.source_lineage
    WHERE workspace_id = actor.workspace_id AND source_id = p_source;
    SELECT * INTO publication FROM parallax.publication
    WHERE workspace_id = actor.workspace_id AND publication_id = p_publication;
    IF (lineage.source_id IS NOT NULL AND (
          lineage.repo_id <> p_repo OR lineage.owner_id <> actor.principal_id OR lineage.deleted_at IS NOT NULL))
       OR (publication.publication_id IS NOT NULL AND (
          publication.repo_id <> p_repo OR publication.publisher_id <> actor.principal_id
          OR publication.source_id <> p_source OR publication.deleted_at IS NOT NULL))
       OR EXISTS (
          SELECT 1 FROM parallax.retired_identity AS retired
          WHERE retired.workspace_id = actor.workspace_id AND (
            (retired.kind = 'source' AND retired.object_id = p_source)
            OR (retired.kind = 'publication' AND retired.object_id = p_publication)
            OR (retired.kind = 'revision' AND retired.object_id = p_publication AND retired.revision_id = p_revision)
          )
       ) THEN
      RETURN jsonb_build_object('error', 'source_unavailable');
    END IF;
    RETURN jsonb_build_object(
      'source_generation', lineage.generation,
      'publication_version', publication.version,
      'submitted', EXISTS (
        SELECT 1 FROM parallax.publication_revision AS revision
        WHERE revision.workspace_id = actor.workspace_id AND revision.publication_id = p_publication
          AND revision.revision_id = p_revision AND revision.submitted_by = actor.principal_id
          AND revision.withdrawn_at IS NULL
      ),
      'owned_operations', ARRAY(
        SELECT ticket.operation_id FROM parallax.operation_ticket AS ticket
        WHERE ticket.workspace_id = actor.workspace_id AND ticket.repo_id = p_repo
          AND ticket.actor_id = actor.principal_id AND ticket.operation_id = ANY(p_operations)
      )
    );
  END
  $$;

REVOKE EXECUTE ON FUNCTION parallax.apply_operation(bytea, jsonb),
  parallax.reconcile_publication(bytea, uuid, uuid, uuid, uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION parallax.apply_operation(bytea, jsonb),
  parallax.reconcile_publication(bytea, uuid, uuid, uuid, uuid, uuid[]) TO parallax_request;

-- migrate:down
DROP FUNCTION parallax.reconcile_publication(bytea, uuid, uuid, uuid, uuid, uuid[]);
DROP FUNCTION parallax.apply_operation(bytea, jsonb);
ALTER FUNCTION parallax.apply_operation_internal(bytea, jsonb) RENAME TO apply_operation;
GRANT EXECUTE ON FUNCTION parallax.apply_operation(bytea, jsonb) TO parallax_request;

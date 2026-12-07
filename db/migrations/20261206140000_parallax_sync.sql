-- migrate:up

CREATE INDEX feed_retention_window ON parallax.feed (workspace_id, recorded_at, seq);

CREATE FUNCTION parallax.sync_read(
  p_hash bytea, p_workspace uuid, p_principal uuid, p_epoch uuid, p_generation text, p_after bigint, p_limit integer
) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    viewer record;
    state parallax.workspace_state%ROWTYPE;
    epoch uuid;
    generation text;
    head bigint;
    scanned bigint;
    page jsonb;
    projected jsonb;
    boundary jsonb;
  BEGIN
    IF current_setting('transaction_isolation') NOT IN ('repeatable read', 'serializable') THEN
      RAISE EXCEPTION 'Parallax sync requires a repeatable snapshot' USING ERRCODE = '25001';
    END IF;
    SELECT * INTO viewer FROM parallax.authenticate_request(p_hash);
    IF NOT FOUND OR NOT ('parallax:read' = ANY (viewer.scopes)) THEN
      RETURN jsonb_build_object('error', 'unauthorised');
    END IF;

    SELECT * INTO state FROM parallax.workspace_state WHERE workspace_id = viewer.workspace_id;
    epoch := coalesce(state.recovery_epoch, viewer.workspace_id);
    head := coalesce(state.feed_head, 0);
    -- Match the current projection API's access-generation encoding.
    generation := encode(sha256(convert_to(
      concat_ws(':', epoch, coalesce(state.access_generation, 0), viewer.principal_id), 'UTF8')), 'hex');
    boundary := jsonb_build_object('workspace', viewer.workspace_id, 'principal', viewer.principal_id,
                                   'epoch', epoch, 'access_generation', generation);

    IF p_after IS NULL THEN
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'publication_id', publication_id, 'revision_id', revision_id, 'fields', fields
      ) ORDER BY publication_id), '[]'::jsonb) INTO projected
      FROM (
        SELECT publication_id, revision_id, jsonb_object_agg(field_name, field_value) AS fields
        FROM parallax.viewer_fields(viewer.workspace_id, viewer.principal_id)
        GROUP BY publication_id, revision_id
      ) AS authorised;
      RETURN boundary || jsonb_build_object('position', head::text, 'projections', projected);
    END IF;

    IF p_workspace IS DISTINCT FROM viewer.workspace_id OR p_principal IS DISTINCT FROM viewer.principal_id
       OR p_epoch IS DISTINCT FROM epoch OR p_after < 0 OR p_after > head THEN
      RETURN jsonb_build_object('error', 'cursor_expired');
    END IF;
    IF p_generation IS DISTINCT FROM generation THEN
      RETURN jsonb_build_object('error', 'access_changed');
    END IF;
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
      RETURN jsonb_build_object('error', 'invalid_limit');
    END IF;
    IF EXISTS (
      SELECT 1 FROM parallax.feed AS feed
      WHERE feed.workspace_id = viewer.workspace_id AND feed.seq > p_after
        AND feed.recorded_at <= statement_timestamp() - interval '30 days'
    ) THEN
      RETURN jsonb_build_object('error', 'cursor_expired');
    END IF;

    SELECT scanned_through, entries INTO scanned, page
    FROM parallax.feed_window(viewer.workspace_id, p_after, p_limit);
    scanned := coalesce(scanned, p_after);
    page := coalesce(page, '[]'::jsonb);
    -- Pruning must not cause the reader to advance over a missing position.
    IF scanned - p_after <> jsonb_array_length(page) OR (scanned < head AND scanned = p_after) THEN
      RETURN jsonb_build_object('error', 'cursor_expired');
    END IF;

    WITH targets AS (
      SELECT (item.value->>'publication_id')::uuid AS publication_id, min(item.ordinality) AS first_seen
      FROM jsonb_array_elements(page) WITH ORDINALITY AS item
      WHERE item.value->>'publication_id' IS NOT NULL
      GROUP BY 1
    ), authorised AS (
      SELECT field.publication_id, field.revision_id, target.first_seen,
             jsonb_object_agg(field.field_name, field.field_value) AS fields
      FROM parallax.viewer_fields(viewer.workspace_id, viewer.principal_id) AS field
      JOIN targets AS target USING (publication_id)
      GROUP BY field.publication_id, field.revision_id, target.first_seen
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'kind', 'projection', 'publication_id', publication_id, 'revision_id', revision_id, 'fields', fields
    ) ORDER BY first_seen), '[]'::jsonb) INTO projected
    FROM authorised;

    -- Raw deletion markers and hidden IDs stay internal. Access changes make
    -- stale cursors rebuild, so omission never leaves a revoked projection live.
    RETURN boundary || jsonb_build_object('position', scanned::text, 'entries', projected, 'has_more', scanned < head);
  END
  $$;

REVOKE ALL ON FUNCTION parallax.sync_read(bytea, uuid, uuid, uuid, text, bigint, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION parallax.sync_read(bytea, uuid, uuid, uuid, text, bigint, integer) TO parallax_request;

-- migrate:down
DROP FUNCTION parallax.sync_read(bytea, uuid, uuid, uuid, text, bigint, integer);
DROP INDEX parallax.feed_retention_window;

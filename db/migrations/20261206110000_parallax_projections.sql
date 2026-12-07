-- migrate:up

ALTER TABLE parallax.publication ADD COLUMN current_revision_id uuid;
ALTER TABLE parallax.publication ADD CONSTRAINT publication_current_revision_fk
  FOREIGN KEY (workspace_id, publication_id, current_revision_id)
  REFERENCES parallax.publication_revision (workspace_id, publication_id, revision_id);

ALTER TABLE parallax.moderation ADD COLUMN decision_order bigint GENERATED ALWAYS AS IDENTITY;
ALTER TABLE parallax.moderation ADD COLUMN approved_digest bytea;
CREATE INDEX moderation_latest ON parallax.moderation
  (workspace_id, publication_id, revision_id, decision_order DESC);

-- Projection values are atomic scalars. References and derived fields declare
-- the exact revision fields they depend on before a revision can be approved.
CREATE TABLE parallax.projection_dependency (
  workspace_id uuid NOT NULL,
  publication_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  field_name text NOT NULL CHECK (btrim(field_name) <> ''),
  target_publication_id uuid NOT NULL,
  target_revision_id uuid NOT NULL,
  target_field_name text NOT NULL CHECK (btrim(target_field_name) <> ''),
  PRIMARY KEY (workspace_id, publication_id, revision_id, field_name,
               target_publication_id, target_revision_id, target_field_name),
  FOREIGN KEY (workspace_id, publication_id, revision_id)
    REFERENCES parallax.publication_revision (workspace_id, publication_id, revision_id),
  FOREIGN KEY (workspace_id, target_publication_id, target_revision_id)
    REFERENCES parallax.publication_revision (workspace_id, publication_id, revision_id)
);
CREATE INDEX projection_dependency_target ON parallax.projection_dependency
  (workspace_id, target_publication_id, target_revision_id, target_field_name);
ALTER TABLE parallax.projection_dependency ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON parallax.projection_dependency FROM PUBLIC;

-- Capture the exact approved field values and dependency declarations. Grants
-- can change independently without changing what the reviewer approved.
CREATE FUNCTION parallax.projection_review_digest(p_workspace uuid, p_publication uuid, p_revision uuid)
  RETURNS bytea LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT sha256(convert_to(jsonb_build_array(revision.projection, coalesce((
      SELECT jsonb_agg(jsonb_build_array(field_name, target_publication_id, target_revision_id, target_field_name)
                       ORDER BY field_name COLLATE "C", target_publication_id, target_revision_id,
                                target_field_name COLLATE "C")
      FROM parallax.projection_dependency AS dependency
      WHERE (dependency.workspace_id, dependency.publication_id, dependency.revision_id) =
            (revision.workspace_id, revision.publication_id, revision.revision_id)
    ), '[]'::jsonb))::text, 'UTF8'))
    FROM parallax.publication_revision AS revision
    WHERE (revision.workspace_id, revision.publication_id, revision.revision_id) =
          (p_workspace, p_publication, p_revision)
  $$;
REVOKE ALL ON FUNCTION parallax.projection_review_digest(uuid, uuid, uuid) FROM PUBLIC;

CREATE FUNCTION parallax.record_projection_approval() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  BEGIN
    NEW.approved_digest := CASE WHEN NEW.decision = 'approve'
      THEN parallax.projection_review_digest(NEW.workspace_id, NEW.publication_id, NEW.revision_id)
      END;
    RETURN NEW;
  END
  $$;
REVOKE ALL ON FUNCTION parallax.record_projection_approval() FROM PUBLIC;
CREATE TRIGGER moderation_record_projection_approval
  BEFORE INSERT ON parallax.moderation FOR EACH ROW
  EXECUTE FUNCTION parallax.record_projection_approval();

CREATE FUNCTION parallax.advance_projection_access() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  BEGIN
    IF TG_OP = 'UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN
      RETURN NULL;
    END IF;

    UPDATE parallax.workspace_state AS state
    SET access_generation = state.access_generation + 1
    WHERE (TG_OP <> 'INSERT' AND state.workspace_id = OLD.workspace_id)
       OR (TG_OP <> 'DELETE' AND state.workspace_id = NEW.workspace_id);
    RETURN NULL;
  END
  $$;
REVOKE ALL ON FUNCTION parallax.advance_projection_access() FROM PUBLIC;

CREATE TRIGGER source_lineage_projection_access
  AFTER INSERT OR UPDATE OR DELETE ON parallax.source_lineage
  FOR EACH ROW EXECUTE FUNCTION parallax.advance_projection_access();
CREATE TRIGGER publication_projection_access
  AFTER INSERT OR UPDATE OR DELETE ON parallax.publication
  FOR EACH ROW EXECUTE FUNCTION parallax.advance_projection_access();
CREATE TRIGGER publication_revision_projection_access
  AFTER INSERT OR UPDATE OR DELETE ON parallax.publication_revision
  FOR EACH ROW EXECUTE FUNCTION parallax.advance_projection_access();
CREATE TRIGGER moderation_projection_access
  AFTER INSERT OR UPDATE OR DELETE ON parallax.moderation
  FOR EACH ROW EXECUTE FUNCTION parallax.advance_projection_access();
CREATE TRIGGER audience_grant_projection_access
  AFTER INSERT OR UPDATE OR DELETE ON parallax.audience_grant
  FOR EACH ROW EXECUTE FUNCTION parallax.advance_projection_access();
CREATE TRIGGER projection_dependency_projection_access
  AFTER INSERT OR UPDATE OR DELETE ON parallax.projection_dependency
  FOR EACH ROW EXECUTE FUNCTION parallax.advance_projection_access();

-- Private helper. Only the definer of read_projections can supply a viewer.
CREATE FUNCTION parallax.viewer_fields(p_workspace uuid, p_principal uuid)
  RETURNS TABLE (publication_id uuid, revision_id uuid, field_name text, field_value jsonb)
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
  AS $$
    WITH RECURSIVE candidates AS MATERIALIZED (
      SELECT publication.publication_id, revision.revision_id, field.key, field.value
      FROM parallax.publication AS publication
      JOIN parallax.source_lineage AS source
        ON source.workspace_id = publication.workspace_id AND source.source_id = publication.source_id
      JOIN parallax.publication_revision AS revision
        ON revision.workspace_id = publication.workspace_id
        AND revision.publication_id = publication.publication_id
        AND revision.revision_id = publication.current_revision_id
      JOIN LATERAL (
        SELECT moderation.decision, moderation.approved_digest
        FROM parallax.moderation AS moderation
        WHERE moderation.workspace_id = revision.workspace_id
          AND moderation.publication_id = revision.publication_id
          AND moderation.revision_id = revision.revision_id
        ORDER BY moderation.decision_order DESC
        LIMIT 1
      ) AS review ON review.decision = 'approve'
        AND review.approved_digest = parallax.projection_review_digest(
          revision.workspace_id, revision.publication_id, revision.revision_id)
      CROSS JOIN LATERAL jsonb_each(revision.projection) AS field
      WHERE publication.workspace_id = p_workspace
        AND publication.deleted_at IS NULL AND source.deleted_at IS NULL
        AND revision.withdrawn_at IS NULL AND revision.audience = 'team'
        AND jsonb_typeof(field.value) IN ('string', 'number', 'boolean', 'null')
        AND (field.key !~ '^(reference|derived)\.' OR EXISTS (
          SELECT 1 FROM parallax.projection_dependency AS dependency
          WHERE (dependency.workspace_id, dependency.publication_id, dependency.revision_id, dependency.field_name) =
                (revision.workspace_id, revision.publication_id, revision.revision_id, field.key)
        ))
        AND EXISTS (
          SELECT 1 FROM parallax.audience_grant AS grant_row
          WHERE grant_row.workspace_id = revision.workspace_id
            AND grant_row.publication_id = revision.publication_id
            AND grant_row.revision_id = revision.revision_id AND grant_row.audience = revision.audience
            AND grant_row.field_name = field.key AND grant_row.revoked_at IS NULL
            AND (grant_row.grantee_id IS NULL OR grant_row.grantee_id = p_principal)
        )
    ), hidden (publication_id, revision_id, field_name) AS (
      SELECT candidate.publication_id, candidate.revision_id, candidate.key
      FROM candidates AS candidate
      JOIN parallax.projection_dependency AS dependency
        ON dependency.workspace_id = p_workspace
        AND (dependency.publication_id, dependency.revision_id, dependency.field_name) =
            (candidate.publication_id, candidate.revision_id, candidate.key)
      WHERE NOT EXISTS (
        SELECT 1 FROM candidates AS target
        WHERE (target.publication_id, target.revision_id, target.key) =
              (dependency.target_publication_id, dependency.target_revision_id, dependency.target_field_name)
      )
      UNION
      SELECT candidate.publication_id, candidate.revision_id, candidate.key
      FROM hidden AS target
      JOIN parallax.projection_dependency AS dependency
        ON dependency.workspace_id = p_workspace
        AND (dependency.target_publication_id, dependency.target_revision_id, dependency.target_field_name) =
            (target.publication_id, target.revision_id, target.field_name)
      JOIN candidates AS candidate
        ON (candidate.publication_id, candidate.revision_id, candidate.key) =
           (dependency.publication_id, dependency.revision_id, dependency.field_name)
    )
    SELECT candidate.publication_id, candidate.revision_id, candidate.key, candidate.value
    FROM candidates AS candidate
    WHERE NOT EXISTS (
      SELECT 1 FROM hidden
      WHERE (hidden.publication_id, hidden.revision_id, hidden.field_name) =
            (candidate.publication_id, candidate.revision_id, candidate.key)
    )
  $$;
REVOKE ALL ON FUNCTION parallax.viewer_fields(uuid, uuid) FROM PUBLIC;

-- A retained publication ID is safe to resolve through this same entry point
-- for delayed delivery. All projected fields and derived results come from one
-- transaction snapshot, including the token authorization and access generation.
CREATE FUNCTION parallax.read_projections(
  p_token_hash bytea,
  p_publication uuid DEFAULT NULL,
  p_query text DEFAULT NULL,
  p_title_only boolean DEFAULT false,
  p_limit integer DEFAULT 50,
  p_offset integer DEFAULT 0
) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    viewer record;
    result jsonb;
  BEGIN
    IF current_setting('transaction_isolation') NOT IN ('repeatable read', 'serializable') THEN
      RAISE EXCEPTION 'Parallax reads require a repeatable snapshot' USING ERRCODE = '25001';
    END IF;
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_offset IS NULL OR p_offset < 0
       OR p_title_only IS NULL OR (p_query IS NOT NULL AND char_length(btrim(p_query)) NOT BETWEEN 1 AND 200) THEN
      RAISE EXCEPTION 'invalid Parallax read arguments' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO viewer FROM parallax.authenticate_request(p_token_hash);
    IF NOT FOUND OR NOT ('parallax:read' = ANY (viewer.scopes)) THEN
      RETURN NULL;
    END IF;

    WITH visible AS MATERIALIZED (
      SELECT fields.*, fields.field_value #>> '{}' AS field_text
      FROM parallax.viewer_fields(viewer.workspace_id, viewer.principal_id) AS fields
      WHERE p_publication IS NULL OR fields.publication_id = p_publication
    ), projections AS (
      SELECT publication_id, revision_id, jsonb_object_agg(field_name, field_value) AS fields
      FROM visible
      GROUP BY publication_id, revision_id
    ), matches AS (
      SELECT visible.publication_id, visible.revision_id, visible.field_name, visible.field_text,
             strpos(lower(visible.field_text), lower(btrim(p_query))) AS position
      FROM visible
      WHERE p_query IS NOT NULL AND jsonb_typeof(visible.field_value) = 'string'
        AND (NOT p_title_only OR visible.field_name IN ('title', 'question'))
    ), ranked AS (
      SELECT publication_id, revision_id, count(*) AS score,
             (array_agg(substr(field_text, greatest(position - 32, 1), 264)
                        ORDER BY field_name COLLATE "C"))[1] AS snippet
      FROM matches
      WHERE position > 0
      GROUP BY publication_id, revision_id
    ), eligible AS MATERIALIZED (
      SELECT projections.*, ranked.score, ranked.snippet
      FROM projections
      LEFT JOIN ranked USING (publication_id, revision_id)
      WHERE p_query IS NULL OR ranked.score IS NOT NULL
    ), page AS (
      SELECT * FROM eligible ORDER BY score DESC NULLS LAST, publication_id
      LIMIT p_limit OFFSET p_offset
    )
    SELECT jsonb_build_object(
      'access_generation', encode(sha256(convert_to(
        concat_ws(':', coalesce(state.recovery_epoch, viewer.workspace_id),
                  coalesce(state.access_generation, 0), viewer.principal_id), 'UTF8')), 'hex'),
      'total', (SELECT count(*) FROM eligible),
      'projections', coalesce((
        SELECT jsonb_agg(
          jsonb_build_object('publication_id', page.publication_id, 'revision_id', page.revision_id, 'fields', page.fields)
            || CASE WHEN page.snippet IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('snippet', page.snippet) END
          ORDER BY page.score DESC NULLS LAST, page.publication_id)
        FROM page
      ), '[]'::jsonb)
    ) INTO result
    FROM (SELECT viewer.workspace_id AS id) AS workspace
    LEFT JOIN parallax.workspace_state AS state ON state.workspace_id = workspace.id;
    RETURN result;
  END
  $$;
REVOKE ALL ON FUNCTION parallax.read_projections(bytea, uuid, text, boolean, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION parallax.read_projections(bytea, uuid, text, boolean, integer, integer) TO parallax_request;

-- migrate:down
DROP FUNCTION parallax.read_projections(bytea, uuid, text, boolean, integer, integer);
DROP FUNCTION parallax.viewer_fields(uuid, uuid);
DROP TRIGGER projection_dependency_projection_access ON parallax.projection_dependency;
DROP TRIGGER audience_grant_projection_access ON parallax.audience_grant;
DROP TRIGGER moderation_projection_access ON parallax.moderation;
DROP TRIGGER publication_revision_projection_access ON parallax.publication_revision;
DROP TRIGGER publication_projection_access ON parallax.publication;
DROP TRIGGER source_lineage_projection_access ON parallax.source_lineage;
DROP FUNCTION parallax.advance_projection_access();
DROP TRIGGER moderation_record_projection_approval ON parallax.moderation;
DROP FUNCTION parallax.record_projection_approval();
DROP FUNCTION parallax.projection_review_digest(uuid, uuid, uuid);
DROP TABLE parallax.projection_dependency;
DROP INDEX parallax.moderation_latest;
ALTER TABLE parallax.moderation DROP COLUMN decision_order, DROP COLUMN approved_digest;
ALTER TABLE parallax.publication DROP COLUMN current_revision_id;

-- migrate:up

CREATE TABLE parallax.recovery_audit (
  workspace_id uuid NOT NULL REFERENCES parallax.workspace_state(workspace_id),
  recovery_epoch uuid NOT NULL,
  operator_login name NOT NULL,
  backup_at timestamptz NOT NULL,
  authority_at timestamptz NOT NULL,
  manifest_digest bytea NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, recovery_epoch)
);
ALTER TABLE parallax.recovery_audit ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION parallax.recovery_role_digest() RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(role, scope)
      ORDER BY role, scope COLLATE "C"), '[]'::jsonb)::text, 'UTF8')), 'hex')
    FROM public.role_scope WHERE scope LIKE 'parallax:%'
  $$;

CREATE FUNCTION parallax.prepare_recovery(p_workspace uuid) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE challenge uuid;
  BEGIN
    INSERT INTO parallax.workspace_state (workspace_id) VALUES (p_workspace) ON CONFLICT DO NOTHING;
    PERFORM parallax.suspend_workspace(p_workspace, 'restore');
    SELECT recovery_epoch INTO challenge FROM parallax.workspace_state WHERE workspace_id = p_workspace;
    RETURN challenge;
  END
  $$;

-- Export from an intact, write-fenced authority. The manifest contains IDs,
-- restrictions and fingerprints, without bearer secrets or projected fields.
CREATE FUNCTION parallax.capture_recovery(p_workspace uuid, p_target_epoch uuid) RETURNS jsonb
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE evidence jsonb;
  BEGIN
    IF current_setting('transaction_isolation') NOT IN ('repeatable read', 'serializable') THEN
      RAISE EXCEPTION 'recovery capture requires a repeatable snapshot' USING ERRCODE = '25001';
    END IF;
    IF p_target_epoch IS NULL OR NOT EXISTS (
      SELECT 1 FROM parallax.workspace_state WHERE workspace_id = p_workspace
        AND serving_suspended AND recovery_epoch <> p_target_epoch
    ) THEN RAISE EXCEPTION 'intact authority must be held separately from the target' USING ERRCODE = '22023'; END IF;

    WITH approved AS MATERIALIZED (
      SELECT publication.publication_id, publication.version, revision.revision_id, encode(review.approved_digest, 'hex') AS digest
      FROM parallax.publication AS publication
      JOIN parallax.source_lineage AS lineage USING (workspace_id, source_id)
      JOIN parallax.publication_revision AS revision
        ON revision.workspace_id = publication.workspace_id AND revision.publication_id = publication.publication_id
        AND revision.revision_id = publication.current_revision_id
      JOIN LATERAL (
        SELECT decision, approved_digest FROM parallax.moderation AS decision_row
        WHERE decision_row.workspace_id = revision.workspace_id AND decision_row.publication_id = revision.publication_id
          AND decision_row.revision_id = revision.revision_id ORDER BY decision_order DESC LIMIT 1
      ) AS review ON review.decision = 'approve' AND review.approved_digest =
        parallax.projection_review_digest(revision.workspace_id, revision.publication_id, revision.revision_id)
      WHERE publication.workspace_id = p_workspace AND publication.deleted_at IS NULL AND lineage.deleted_at IS NULL
        AND revision.withdrawn_at IS NULL AND revision.projection IS NOT NULL
    ), live_members AS MATERIALIZED (
      SELECT principal_id, role FROM public.membership WHERE workspace_id = p_workspace
    )
    SELECT jsonb_build_object(
      'version', 1, 'workspace', p_workspace, 'target_epoch', p_target_epoch,
      'authority_at', statement_timestamp(), 'role_digest', parallax.recovery_role_digest(),
      'retired', coalesce((SELECT jsonb_agg(to_jsonb(fence) - 'workspace_id')
        FROM parallax.retired_identity AS fence WHERE workspace_id = p_workspace), '[]'::jsonb),
      'revocations', coalesce((SELECT jsonb_agg(to_jsonb(marker) - 'workspace_id')
        FROM parallax.revocation_marker AS marker WHERE workspace_id = p_workspace), '[]'::jsonb),
      'members', coalesce((SELECT jsonb_agg(to_jsonb(member)) FROM live_members AS member), '[]'::jsonb),
      'credentials', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', credential.id, 'principal_id', credential.principal_id, 'sign_count', credential.sign_count,
        'fingerprint', encode(sha256(credential.credential_id || credential.public_key), 'hex')
      )) FROM public.webauthn_credential AS credential JOIN live_members USING (principal_id)), '[]'::jsonb),
      'approved', coalesce((SELECT jsonb_agg(to_jsonb(approved)) FROM approved), '[]'::jsonb),
      'grants', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'publication_id', grant_row.publication_id, 'revision_id', grant_row.revision_id, 'field_name', grant_row.field_name,
        'grantee_id', grant_row.grantee_id
      )) FROM parallax.audience_grant AS grant_row JOIN approved USING (publication_id, revision_id)
      WHERE grant_row.workspace_id = p_workspace AND grant_row.revoked_at IS NULL), '[]'::jsonb)
    ) INTO evidence;
    RETURN evidence;
  END
  $$;

-- The named recovery operator obtains evidence directly from the fenced
-- authority. Restore is deliberately an intersection with the backup:
-- missing positive grants and missing content are never synthesized.
CREATE FUNCTION parallax.finish_recovery(p_workspace uuid, p_backup_at timestamptz, p_manifest jsonb) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    challenge uuid;
    authority_at timestamptz;
    sealed_at timestamptz;
    purged integer;
  BEGIN
    SELECT recovery_epoch INTO challenge FROM parallax.workspace_state
    WHERE workspace_id = p_workspace AND serving_suspended FOR UPDATE;
    IF NOT FOUND OR p_manifest->'version' IS DISTINCT FROM '1'::jsonb
       OR (p_manifest->>'workspace')::uuid IS DISTINCT FROM p_workspace
       OR (p_manifest->>'target_epoch')::uuid IS DISTINCT FROM challenge
       OR p_manifest->>'role_digest' IS DISTINCT FROM parallax.recovery_role_digest()
       OR EXISTS (SELECT 1 FROM unnest(ARRAY['retired','revocations','members','credentials','approved','grants']) AS field(name)
                  WHERE jsonb_typeof(p_manifest->field.name) IS DISTINCT FROM 'array') THEN
      RAISE EXCEPTION 'recovery evidence does not match the held target' USING ERRCODE = '22023';
    END IF;
    authority_at := (p_manifest->>'authority_at')::timestamptz;
    sealed_at := clock_timestamp();
    IF p_backup_at IS NULL OR authority_at IS NULL OR authority_at < p_backup_at
       OR authority_at - p_backup_at > interval '15 minutes'
       OR authority_at > sealed_at OR sealed_at - authority_at > interval '2 hours' THEN
      RAISE EXCEPTION 'recovery evidence is outside the permitted recovery window' USING ERRCODE = '22023';
    END IF;

    INSERT INTO parallax.retired_identity (workspace_id, kind, object_id, revision_id, generation, actor_id, retired_at)
    SELECT p_workspace, kind, object_id, revision_id, generation, actor_id, retired_at
    FROM jsonb_to_recordset(p_manifest->'retired') AS copy(kind text, object_id uuid, revision_id uuid,
      generation bigint, actor_id uuid, retired_at timestamptz)
    ON CONFLICT (workspace_id, kind, object_id, revision_id) DO NOTHING;
    INSERT INTO parallax.revocation_marker (marker_id, workspace_id, kind, subject_id, revision_id, field_digest, recorded_at)
    SELECT marker_id, p_workspace, kind, subject_id, revision_id, field_digest, recorded_at
    FROM jsonb_to_recordset(p_manifest->'revocations') AS copy(marker_id uuid, kind text, subject_id uuid,
      revision_id uuid, field_digest bytea, recorded_at timestamptz)
    ON CONFLICT (marker_id) DO NOTHING;

    UPDATE parallax.source_lineage AS lineage SET deleted_at = coalesce(lineage.deleted_at, fence.retired_at),
      generation = greatest(lineage.generation, fence.generation)
    FROM parallax.retired_identity AS fence WHERE fence.workspace_id = p_workspace AND fence.kind = 'source'
      AND lineage.workspace_id = p_workspace AND lineage.source_id = fence.object_id;
    UPDATE parallax.publication AS publication SET deleted_at = coalesce(publication.deleted_at, fence.retired_at),
      version = greatest(publication.version, fence.generation), current_revision_id = NULL
    FROM parallax.retired_identity AS fence WHERE fence.workspace_id = p_workspace AND fence.kind = 'publication'
      AND publication.workspace_id = p_workspace AND publication.publication_id = fence.object_id;
    UPDATE parallax.publication_revision AS revision SET withdrawn_at = coalesce(revision.withdrawn_at, fence.retired_at)
    FROM parallax.retired_identity AS fence WHERE fence.workspace_id = p_workspace AND fence.kind = 'revision'
      AND revision.workspace_id = p_workspace AND revision.publication_id = fence.object_id AND revision.revision_id = fence.revision_id;

    -- Downgrades, removals, and role changes do not retain the backup role.
    DELETE FROM public.membership AS member WHERE member.workspace_id = p_workspace AND NOT EXISTS (
      SELECT 1 FROM jsonb_to_recordset(p_manifest->'members') AS live(principal_id uuid, role public.ws_role)
      WHERE (live.principal_id, live.role) = (member.principal_id, member.role)
    );
    UPDATE public.api_token SET revoked_at = sealed_at WHERE workspace_id = p_workspace AND revoked_at IS NULL;
    DELETE FROM public.cli_auth_request WHERE workspace_id = p_workspace;
    DELETE FROM public.principal_invite WHERE workspace_id = p_workspace;
    DELETE FROM public.webauthn_challenge AS challenge_row WHERE challenge_row.principal_id IS NULL OR EXISTS (
      SELECT 1 FROM public.membership AS member WHERE member.workspace_id = p_workspace AND member.principal_id = challenge_row.principal_id
    );
    DELETE FROM public.webauthn_credential AS credential
    WHERE EXISTS (SELECT 1 FROM public.membership AS member
                  WHERE member.workspace_id = p_workspace AND member.principal_id = credential.principal_id)
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_to_recordset(p_manifest->'credentials') AS live(id uuid, principal_id uuid, fingerprint text)
        WHERE (live.id, live.principal_id, live.fingerprint) = (credential.id, credential.principal_id,
          encode(sha256(credential.credential_id || credential.public_key), 'hex'))
      );
    UPDATE public.webauthn_credential AS credential SET sign_count = greatest(credential.sign_count, live.sign_count)
    FROM jsonb_to_recordset(p_manifest->'credentials') AS live(id uuid, principal_id uuid, sign_count bigint, fingerprint text)
    WHERE (live.id, live.principal_id, live.fingerprint) = (credential.id, credential.principal_id,
      encode(sha256(credential.credential_id || credential.public_key), 'hex'));

    UPDATE parallax.publication AS publication SET current_revision_id = NULL
    WHERE publication.workspace_id = p_workspace AND publication.current_revision_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_to_recordset(p_manifest->'approved') AS live(publication_id uuid, revision_id uuid, digest text)
        WHERE (live.publication_id, live.revision_id, live.digest) =
              (publication.publication_id, publication.current_revision_id,
               encode(parallax.projection_review_digest(p_workspace, publication.publication_id, publication.current_revision_id), 'hex'))
      );
    UPDATE parallax.publication AS publication SET version = greatest(publication.version, live.version)
    FROM jsonb_to_recordset(p_manifest->'approved') AS live(publication_id uuid, version bigint)
    WHERE publication.workspace_id = p_workspace AND publication.publication_id = live.publication_id;
    UPDATE parallax.audience_grant AS grant_row SET revoked_at = sealed_at
    WHERE grant_row.workspace_id = p_workspace AND grant_row.revoked_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM jsonb_to_recordset(p_manifest->'grants') AS live(publication_id uuid, revision_id uuid, field_name text, grantee_id uuid)
      WHERE (live.publication_id, live.revision_id, live.field_name) =
            (grant_row.publication_id, grant_row.revision_id, grant_row.field_name)
        AND live.grantee_id IS NOT DISTINCT FROM grant_row.grantee_id
    );

    purged := parallax.purge_workspace(p_workspace);
    INSERT INTO parallax.recovery_audit (workspace_id, recovery_epoch, operator_login, backup_at, authority_at, manifest_digest)
    VALUES (p_workspace, challenge, session_user, p_backup_at, authority_at, sha256(convert_to(p_manifest::text, 'UTF8')));
    UPDATE parallax.workspace_state
    SET serving_suspended = false, access_generation = access_generation + 1, recovery_epoch = gen_random_uuid()
    WHERE workspace_id = p_workspace;
    RETURN purged;
  END
  $$;

REVOKE ALL ON FUNCTION parallax.recovery_role_digest(), parallax.prepare_recovery(uuid),
  parallax.capture_recovery(uuid, uuid), parallax.finish_recovery(uuid, timestamptz, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION parallax.prepare_recovery(uuid), parallax.capture_recovery(uuid, uuid),
  parallax.finish_recovery(uuid, timestamptz, jsonb) TO parallax_maintenance;

-- migrate:down
DROP FUNCTION parallax.finish_recovery(uuid, timestamptz, jsonb), parallax.capture_recovery(uuid, uuid),
  parallax.prepare_recovery(uuid), parallax.recovery_role_digest();
DROP TABLE parallax.recovery_audit;

-- Synthetic fixtures for the SQL and HTTP/MCP projection tests.
INSERT INTO workspace (id, slug, name) VALUES
  ('02000000-0000-4000-8000-000000000001', 'parallax-projection-a', 'Projection A'),
  ('02000000-0000-4000-8000-000000000002', 'parallax-projection-b', 'Projection B');

INSERT INTO principal (id, kind, display_name) VALUES
  ('02000000-0000-4000-8000-000000000011', 'human', 'Projection Author'),
  ('02000000-0000-4000-8000-000000000012', 'human', 'Projection Alice'),
  ('02000000-0000-4000-8000-000000000013', 'human', 'Projection Bob'),
  ('02000000-0000-4000-8000-000000000014', 'human', 'Projection Other');

INSERT INTO membership (workspace_id, principal_id, role) VALUES
  ('02000000-0000-4000-8000-000000000001', '02000000-0000-4000-8000-000000000011', 'maintainer'),
  ('02000000-0000-4000-8000-000000000001', '02000000-0000-4000-8000-000000000012', 'viewer'),
  ('02000000-0000-4000-8000-000000000001', '02000000-0000-4000-8000-000000000013', 'admin'),
  ('02000000-0000-4000-8000-000000000002', '02000000-0000-4000-8000-000000000014', 'owner');

INSERT INTO api_token (workspace_id, principal_id, kind, hash, scopes, last_used_at) VALUES
  ('02000000-0000-4000-8000-000000000001', '02000000-0000-4000-8000-000000000012',
   'cli_session', sha256('s02-projection-alice'), '{parallax:read}', now()),
  ('02000000-0000-4000-8000-000000000001', '02000000-0000-4000-8000-000000000013',
   'cli_session', sha256('s02-projection-bob'), '{parallax:read}', now()),
  ('02000000-0000-4000-8000-000000000002', '02000000-0000-4000-8000-000000000014',
   'cli_session', sha256('s02-projection-other'), '{parallax:read}', now()),
  ('02000000-0000-4000-8000-000000000001', '02000000-0000-4000-8000-000000000011',
   'cli_session', sha256('s02-projection-publisher-only'), '{parallax:publish}', now());

INSERT INTO parallax.workspace_state (workspace_id)
SELECT id FROM workspace WHERE slug IN ('parallax-projection-a', 'parallax-projection-b');
INSERT INTO repo (id, workspace_id, name) VALUES
  ('02000000-0000-4000-8000-000000000021', '02000000-0000-4000-8000-000000000001', 'projections');

INSERT INTO parallax.source_lineage (workspace_id, source_id, repo_id, owner_id) VALUES
  ('02000000-0000-4000-8000-000000000001', '02000000-0000-4000-8000-000000000031',
   '02000000-0000-4000-8000-000000000021', '02000000-0000-4000-8000-000000000011');

INSERT INTO parallax.publication (workspace_id, publication_id, repo_id, source_id, publisher_id)
SELECT source.workspace_id, ids.publication_id, source.repo_id, source.source_id, source.owner_id
FROM parallax.source_lineage AS source
CROSS JOIN (VALUES ('02000000-0000-4000-8000-000000000041'::uuid),
                   ('02000000-0000-4000-8000-000000000042'::uuid),
                   ('02000000-0000-4000-8000-000000000043'::uuid)) AS ids(publication_id)
WHERE source.source_id = '02000000-0000-4000-8000-000000000031';

INSERT INTO parallax.publication_revision (workspace_id, publication_id, revision_id, submitted_by, audience, projection)
SELECT publication.workspace_id, publication.publication_id, fixture.revision_id, publication.publisher_id,
       'team', fixture.projection::jsonb
FROM parallax.publication AS publication
JOIN (VALUES
  ('02000000-0000-4000-8000-000000000041'::uuid, '02000000-0000-4000-8000-000000000051'::uuid,
   '{"title":"Orchid Launch Title","conclusion":"Pilot improved throughput.","evidence.public":"Published benchmark",
     "evidence.private":"Internal Nimbus notebook","reference.private":"Nimbus evidence link",
     "reference.public":"Published benchmark link","derived.private":"Nimbus aggregate",
     "derived.undeclared":"Undeclared content","derived.title":"Orchid title summary","reference.related_title":"Sealed review card","unstructured":{"raw":"Nested private text"},
     "derived.public":"Pilot published benchmark"}'),
  ('02000000-0000-4000-8000-000000000042'::uuid, '02000000-0000-4000-8000-000000000052'::uuid,
   '{"title":"Sealed review card"}'),
  ('02000000-0000-4000-8000-000000000043'::uuid, '02000000-0000-4000-8000-000000000053'::uuid,
   '{"title":"Pilot checklist"}'),
  ('02000000-0000-4000-8000-000000000041'::uuid, '02000000-0000-4000-8000-000000000054'::uuid,
   '{"title":"Unapproved successor","conclusion":"Draft content"}')
) AS fixture(publication_id, revision_id, projection) USING (publication_id);

INSERT INTO parallax.audience_grant (workspace_id, publication_id, revision_id, audience, field_name, grantee_id)
SELECT revision.workspace_id, revision.publication_id, revision.revision_id, revision.audience, field.key,
       CASE WHEN field.key = 'evidence.private' OR revision.revision_id = '02000000-0000-4000-8000-000000000052'
            THEN '02000000-0000-4000-8000-000000000013'::uuid END
FROM parallax.publication_revision AS revision
CROSS JOIN LATERAL jsonb_object_keys(revision.projection) AS field(key)
WHERE revision.workspace_id = '02000000-0000-4000-8000-000000000001'
  AND NOT (revision.revision_id = '02000000-0000-4000-8000-000000000051' AND field.key = 'title');

INSERT INTO parallax.audience_grant (workspace_id, publication_id, revision_id, audience, field_name, grantee_id)
VALUES ('02000000-0000-4000-8000-000000000001', '02000000-0000-4000-8000-000000000041',
        '02000000-0000-4000-8000-000000000051', 'team', 'title', '02000000-0000-4000-8000-000000000012'),
       ('02000000-0000-4000-8000-000000000001', '02000000-0000-4000-8000-000000000041',
        '02000000-0000-4000-8000-000000000051', 'team', 'title', '02000000-0000-4000-8000-000000000013');

INSERT INTO parallax.projection_dependency
  (workspace_id, publication_id, revision_id, field_name, target_publication_id, target_revision_id, target_field_name)
SELECT '02000000-0000-4000-8000-000000000001', '02000000-0000-4000-8000-000000000041',
       '02000000-0000-4000-8000-000000000051', deps.field_name, deps.target_publication_id,
       deps.target_revision_id, deps.target_field_name
FROM (VALUES
  ('reference.private','02000000-0000-4000-8000-000000000041'::uuid,'02000000-0000-4000-8000-000000000051'::uuid,'evidence.private'),
  ('derived.private','02000000-0000-4000-8000-000000000041','02000000-0000-4000-8000-000000000051','reference.private'),
  ('reference.public','02000000-0000-4000-8000-000000000041','02000000-0000-4000-8000-000000000051','evidence.public'),
  ('derived.public','02000000-0000-4000-8000-000000000041','02000000-0000-4000-8000-000000000051','reference.public'),
  ('derived.title','02000000-0000-4000-8000-000000000041','02000000-0000-4000-8000-000000000051','title'),
  ('reference.related_title','02000000-0000-4000-8000-000000000042','02000000-0000-4000-8000-000000000052','title')
) AS deps(field_name, target_publication_id, target_revision_id, target_field_name);

INSERT INTO parallax.moderation (workspace_id, publication_id, revision_id, submitted_by, reviewer_id, decision)
SELECT workspace_id, publication_id, revision_id, submitted_by, '02000000-0000-4000-8000-000000000013', 'approve'
FROM parallax.publication_revision
WHERE workspace_id = '02000000-0000-4000-8000-000000000001'
  AND revision_id <> '02000000-0000-4000-8000-000000000054';

UPDATE parallax.publication AS publication
SET current_revision_id = review.revision_id
FROM parallax.moderation AS review
WHERE review.workspace_id = '02000000-0000-4000-8000-000000000001'
  AND (review.workspace_id, review.publication_id) = (publication.workspace_id, publication.publication_id);

UPDATE parallax.workspace_state SET feed_head = 1
WHERE workspace_id = '02000000-0000-4000-8000-000000000001';

INSERT INTO parallax.feed (workspace_id, seq, kind, publication_id, revision_id)
VALUES ('02000000-0000-4000-8000-000000000001', 1, 'publication', '02000000-0000-4000-8000-000000000041',
        '02000000-0000-4000-8000-000000000051');

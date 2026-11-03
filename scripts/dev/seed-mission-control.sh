#!/usr/bin/env bash
# DEV FIXTURE: appends a sample task DAG and CNP auction events to the local
# `tandem` workspace so Mission Control has something to draw before a real
# arbiter host publishes them. Never run against staging or production.
set -euo pipefail
cd "$(dirname "$0")/../.."
set -a && . ./.env && . ./.env.genesis && set +a
docker compose exec -T postgres psql -U tandem -d tandem -qtAX -v ON_ERROR_STOP=1 \
  -v ws="$TANDEM_GENESIS_WORKSPACE_ID" -v owner="$TANDEM_OWNER_ID" -v repo="$TANDEM_GENESIS_REPO_ID" >/dev/null <<'SQL'
CREATE FUNCTION pg_temp.ev(ws uuid, actor uuid, task text, type text, payload jsonb) RETURNS void LANGUAGE sql AS
  $$ SELECT tandem_append_event_as(ws, 'task:' || task, NULL, type, actor, payload || jsonb_build_object('task_id', task)) $$;
SELECT pg_temp.ev(:'ws', :'owner', t.id, 'task.created',
  jsonb_build_object('title', t.title, 'repo_id', :'repo', 'description', '', 'base_commit', '', 'target_ref', 'refs/heads/main',
                     'depends_on', to_jsonb(t.deps)))
FROM (VALUES ('schema', 'Lease schema migration', ARRAY[]::text[]),
             ('mcp-tools', 'MCP lease tools', ARRAY['schema']),
             ('cli-login', 'CLI PKCE login', ARRAY[]::text[]),
             ('dashboard', 'Mission Control UI', ARRAY['mcp-tools', 'cli-login']),
             ('upstream', 'Upstream sync', ARRAY['schema']),
             ('release', 'Milestone v0.8', ARRAY['dashboard', 'upstream'])) AS t(id, title, deps);
SELECT pg_temp.ev(:'ws', :'owner', x.task, x.type, x.payload::jsonb) FROM (VALUES
  ('schema', 'cnp.cfp_broadcast', '{"cfp_id":"c1"}'), ('schema', 'cnp.proposal_submitted', '{"node_id":"mbp-atharva"}'),
  ('schema', 'cnp.proposal_submitted', '{"node_id":"win-studio"}'), ('schema', 'cnp.contract_awarded', '{"node_id":"mbp-atharva"}'),
  ('schema', 'task.completed', '{}'),
  ('mcp-tools', 'cnp.cfp_broadcast', '{"cfp_id":"c2"}'), ('mcp-tools', 'cnp.proposal_submitted', '{"node_id":"win-studio"}'),
  ('mcp-tools', 'cnp.contract_awarded', '{"node_id":"win-studio"}'), ('mcp-tools', 'task.claimed', '{"node_id":"win-studio"}'),
  ('cli-login', 'cnp.cfp_broadcast', '{"cfp_id":"c3"}'), ('cli-login', 'cnp.proposal_submitted', '{"node_id":"mbp-atharva"}'),
  ('cli-login', 'cnp.proposal_submitted', '{"node_id":"win-studio"}'),
  ('upstream', 'cnp.cfp_broadcast', '{"cfp_id":"c4"}')) AS x(task, type, payload);
SQL
echo "seeded 6 tasks and 13 auction events into workspace tandem"

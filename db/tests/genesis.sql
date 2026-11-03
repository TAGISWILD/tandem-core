-- Genesis assertions (PLAN.md §7). Runs after phase2.sql in a disposable DB.
\set ON_ERROR_STOP 1
\set QUIET 1
SET client_min_messages = notice;
\o /dev/null

SELECT workspace_id AS ws, owner_id AS owner, claude_id AS claude, antigravity_id AS ag,
       repo_id AS repo, owner_invite AS inv, genesis_seq AS gseq, genesis_hash AS ghash
FROM tandem_genesis('Genesis Owner') \gset

SELECT pg_temp.ok((SELECT array_agg(p.display_name || ':' || p.kind || ':' || m.role ORDER BY p.display_name)
                   FROM membership m JOIN principal p ON p.id = m.principal_id WHERE m.workspace_id = :'ws')
  = '{Genesis Owner:human:owner,antigravity:agent:agent,claude:agent:agent}', 'genesis seeds owner + two agents');
SELECT pg_temp.ok((SELECT name FROM repo WHERE id = :'repo') = 'tandem-core', 'genesis registers tandem-core');

SELECT pg_temp.ok((SELECT stream_version = 1 AND prev_hash IS NULL AND type = 'system.genesis'
                   FROM event WHERE seq = :gseq), 'system.genesis is version 1 with no prev_hash (chain root)');

-- Recompute the root from the stored fields with the append function's formula.
SELECT pg_temp.ok((
  SELECT sha256('\x'::bytea || convert_to(concat_ws(E'\x1f', workspace_id, stream, stream_version, type,
           actor_id, payload::text, causation_id, correlation_id,
           (extract(epoch FROM occurred_at) * 1000000)::bigint), 'UTF8')) = hash
  FROM event WHERE seq = :gseq), 'genesis hash is reproducible from the event (tamper-evident)');

SELECT pg_temp.expect_error($$SELECT tandem_genesis('Again')$$, 'TD005');
SELECT pg_temp.ok(true, 'genesis refuses to run twice');

SELECT principal_id AS claimed FROM tandem_invite_redeem(sha256(convert_to(:'inv', 'UTF8')), 'ignored') \gset
SELECT pg_temp.ok(:'claimed' = :'owner', 'bound invite claims the pre-seeded owner');
SELECT pg_temp.ok((SELECT count(*) FROM principal WHERE display_name = 'ignored') = 0, 'claim creates no new principal');

SET ROLE app_user;
SELECT set_config('tandem.workspace_id', :'ws', false), set_config('tandem.principal_id', :'claude', false) \gset
SELECT pg_temp.ok((SELECT granted FROM tandem_claim_entity(:'repo', '{ts:src/a.ts#function:f}', 'exclusive', 60,
  '0123456789abcdef0123456789abcdef01234567')), 'claude can lease in tandem-core');
RESET ROLE;
\o
\echo 'genesis.sql: all assertions passed'

#!/bin/sh
# Local stack only: runs once, when the Postgres volume is first created. It
# creates the group roles early so login users can join them before
# migrations run. The migrations create the same roles IF NOT EXISTS. On Neon,
# create the login users by hand (see db/README.md).
set -eu

psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -v web_pw="$TANDEM_WEB_DB_PASSWORD" -v relay_pw="$TANDEM_RELAY_DB_PASSWORD" \
  -v git_pw="$TANDEM_GIT_DB_PASSWORD" -v mcp_pw="$TANDEM_MCP_DB_PASSWORD" \
  -v orch_pw="$TANDEM_ORCH_DB_PASSWORD" <<'SQL'
CREATE ROLE tandem_app NOLOGIN;
CREATE ROLE tandem_relay NOLOGIN;
CREATE ROLE tandem_worker NOLOGIN;
CREATE ROLE tandem_web LOGIN PASSWORD :'web_pw' IN ROLE tandem_app;
CREATE ROLE tandem_events LOGIN PASSWORD :'relay_pw' IN ROLE tandem_relay;
-- One login per service so connections are attributable in pg_stat_activity.
CREATE ROLE tandem_git LOGIN PASSWORD :'git_pw' IN ROLE tandem_app;
CREATE ROLE tandem_mcp LOGIN PASSWORD :'mcp_pw' IN ROLE tandem_app;
CREATE ROLE tandem_orch LOGIN PASSWORD :'orch_pw' IN ROLE tandem_worker;
SQL

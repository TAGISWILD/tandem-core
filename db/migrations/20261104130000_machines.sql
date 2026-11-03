-- migrate:up
-- Mission Control's Fleet: developer machines report in while `tandem run`
-- or `tandem watch` is running (the daemon's live telemetry still works too).

CREATE TABLE machine_presence (
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  machine_id text NOT NULL CHECK (machine_id ~ '^[A-Za-z0-9_-]{4,64}$'),
  principal_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  host text NOT NULL CHECK (length(host) <= 80),
  os text NOT NULL CHECK (length(os) <= 20),
  arch text NOT NULL CHECK (length(arch) <= 20),
  cpu real NOT NULL DEFAULT 0,
  memory real NOT NULL DEFAULT 0,
  agents text[] NOT NULL DEFAULT '{}',
  mode text NOT NULL CHECK (mode IN ('run', 'watch')),
  repo text,
  busy text CHECK (length(busy) <= 200),
  last_seen timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, machine_id)
);
ALTER TABLE machine_presence ENABLE ROW LEVEL SECURITY;
CREATE POLICY machine_presence_read ON machine_presence FOR SELECT TO tandem_app USING (workspace_id = tandem_current_workspace());
GRANT SELECT ON machine_presence TO tandem_app;

CREATE FUNCTION tandem_machine_heartbeat(p_machine text, p_host text, p_os text, p_arch text, p_cpu real, p_memory real,
                                         p_agents text[], p_mode text, p_repo text, p_busy text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM tandem_require_role('viewer');
  INSERT INTO machine_presence (workspace_id, machine_id, principal_id, host, os, arch, cpu, memory, agents, mode, repo, busy, last_seen)
  VALUES (tandem_current_workspace(), p_machine, tandem_current_principal(), left(p_host, 80), left(p_os, 20), left(p_arch, 20),
          greatest(0, least(100, p_cpu)), greatest(0, least(100, p_memory)), p_agents[1:10], p_mode, left(p_repo, 63), left(p_busy, 200), now())
  ON CONFLICT (workspace_id, machine_id) DO UPDATE SET
    principal_id = EXCLUDED.principal_id, host = EXCLUDED.host, os = EXCLUDED.os, arch = EXCLUDED.arch, cpu = EXCLUDED.cpu,
    memory = EXCLUDED.memory, agents = EXCLUDED.agents, mode = EXCLUDED.mode, repo = EXCLUDED.repo, busy = EXCLUDED.busy, last_seen = now();
END $$;
REVOKE ALL ON FUNCTION tandem_machine_heartbeat(text, text, text, text, real, real, text[], text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tandem_machine_heartbeat(text, text, text, text, real, real, text[], text, text, text) TO tandem_app;

-- migrate:down
DROP FUNCTION tandem_machine_heartbeat(text, text, text, text, real, real, text[], text, text, text);
DROP TABLE machine_presence;

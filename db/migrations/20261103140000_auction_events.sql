-- migrate:up
-- Allow tandem_relay (events-gw) to append auction and task coordination events
-- directly to the append-only event store so Mission Control (/control) reloads
-- task auction history from database snapshots (PLAN.md §4, §9).
GRANT EXECUTE ON FUNCTION tandem_append_event_as(uuid, text, int, text, uuid, jsonb, uuid, uuid) TO tandem_relay;
GRANT EXECUTE ON FUNCTION tandem_service_principal(text) TO tandem_relay;

-- migrate:down
REVOKE EXECUTE ON FUNCTION tandem_service_principal(text) FROM tandem_relay;
REVOKE EXECUTE ON FUNCTION tandem_append_event_as(uuid, text, int, text, uuid, jsonb, uuid, uuid) FROM tandem_relay;

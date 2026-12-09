-- migrate:up

-- Return metadata for a publisher's own ticket without accepting the request
-- again. Missing receipts may still be in flight or removed by retention.
CREATE FUNCTION parallax.submission_receipt(p_hash bytea, p_repo uuid, p_operation uuid)
RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    actor record;
  BEGIN
    SELECT * INTO actor FROM parallax.authenticate_request(p_hash);
    IF NOT FOUND OR NOT ('parallax:publish' = ANY(actor.scopes)) THEN
      RETURN jsonb_build_object('error', 'unauthorised');
    END IF;

    RETURN jsonb_build_object(
      'operation_id', p_operation,
      'receipt', (
        SELECT jsonb_build_object('result', receipt.result, 'object_version', receipt.object_version)
        FROM parallax.operation_receipt AS receipt
        WHERE receipt.workspace_id = actor.workspace_id AND receipt.actor_id = actor.principal_id
          AND receipt.repo_id = p_repo AND receipt.operation_id = p_operation
          AND receipt.action = 'submit'
      )
    );
  END
  $$;

REVOKE EXECUTE ON FUNCTION parallax.submission_receipt(bytea, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION parallax.submission_receipt(bytea, uuid, uuid) TO parallax_request;

-- migrate:down
DROP FUNCTION parallax.submission_receipt(bytea, uuid, uuid);

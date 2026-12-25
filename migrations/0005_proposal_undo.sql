ALTER TABLE proposals ADD COLUMN undo_until timestamptz;
ALTER TABLE proposals ADD COLUMN undone_at timestamptz;
ALTER TABLE proposals ADD COLUMN undone_op_id uuid;
ALTER TABLE proposals ADD COLUMN undo_result jsonb;

ALTER TABLE proposals ADD CONSTRAINT proposals_undo_window_check
  CHECK (undo_until IS NULL OR (approved_at IS NOT NULL AND undo_until > approved_at));
ALTER TABLE proposals ADD CONSTRAINT proposals_undone_metadata_check
  CHECK (
    (status = 'undone' AND undone_at IS NOT NULL AND undo_result IS NOT NULL AND jsonb_typeof(undo_result) = 'object')
    OR (status <> 'undone' AND undone_at IS NULL AND undone_op_id IS NULL AND undo_result IS NULL)
  );

CREATE UNIQUE INDEX proposals_banker_undone_op
  ON proposals(banker_id, undone_op_id) WHERE undone_op_id IS NOT NULL;

CREATE TABLE proposal_undo_records (
  proposal_id uuid PRIMARY KEY,
  banker_id uuid NOT NULL REFERENCES bankers(id),
  expires_at timestamptz NOT NULL,
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (proposal_id, banker_id),
  FOREIGN KEY (proposal_id, banker_id) REFERENCES proposals(id, banker_id)
);

CREATE INDEX proposal_undo_records_banker_expires
  ON proposal_undo_records(banker_id, expires_at);

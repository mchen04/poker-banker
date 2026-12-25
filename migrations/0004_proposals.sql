CREATE TABLE proposals (
  id uuid PRIMARY KEY,
  banker_id uuid NOT NULL REFERENCES bankers(id),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  answer text CHECK (answer IS NULL OR length(answer) BETWEEN 1 AND 8000),
  status text NOT NULL DEFAULT 'waiting'
    CHECK (status IN ('waiting', 'approved', 'cancelled', 'replaced', 'undone')),
  proposal_now timestamptz NOT NULL,
  steps jsonb NOT NULL CHECK (jsonb_typeof(steps) = 'array' AND jsonb_array_length(steps) BETWEEN 1 AND 100),
  preview jsonb NOT NULL CHECK (jsonb_typeof(preview) = 'object'),
  warnings jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(warnings) = 'array'),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  created_by_source text NOT NULL DEFAULT 'http' CHECK (created_by_source IN ('http', 'cli', 'assistant')),
  replaced_by_id uuid,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  approved_op_id uuid,
  approval_result jsonb,
  cancelled_at timestamptz,
  UNIQUE (id, banker_id),
  FOREIGN KEY (replaced_by_id, banker_id) REFERENCES proposals(id, banker_id),
  CHECK (replaced_by_id IS NULL OR replaced_by_id <> id),
  CHECK (expires_at > proposal_now),
  CHECK (
    (status IN ('approved', 'undone') AND approved_at IS NOT NULL AND approved_op_id IS NOT NULL AND approval_result IS NOT NULL)
    OR (status NOT IN ('approved', 'undone') AND approved_at IS NULL AND approved_op_id IS NULL AND approval_result IS NULL)
  ),
  CHECK (
    (status = 'cancelled' AND cancelled_at IS NOT NULL)
    OR (status <> 'cancelled' AND cancelled_at IS NULL)
  )
);

CREATE UNIQUE INDEX proposals_one_waiting_per_banker
  ON proposals(banker_id) WHERE status = 'waiting';
CREATE INDEX proposals_banker_created
  ON proposals(banker_id, created_at DESC, id DESC);
CREATE UNIQUE INDEX proposals_banker_approved_op
  ON proposals(banker_id, approved_op_id) WHERE approved_op_id IS NOT NULL;

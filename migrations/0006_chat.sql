CREATE TABLE chat_turns (
  banker_id uuid NOT NULL REFERENCES bankers(id),
  id uuid NOT NULL,
  request_hash bytea NOT NULL,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'error', 'stopped')),
  stop_key text CHECK (stop_key IS NULL OR stop_key = 'chat-stop:' || id::text),
  stop_requested_at timestamptz,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (banker_id, id),
  CHECK ((status = 'running' AND finished_at IS NULL AND response IS NULL)
    OR (status <> 'running' AND finished_at IS NOT NULL AND response IS NOT NULL)),
  CHECK ((stop_key IS NULL AND stop_requested_at IS NULL) OR (stop_key IS NOT NULL AND stop_requested_at IS NOT NULL))
);
CREATE UNIQUE INDEX chat_turns_one_running_per_banker ON chat_turns(banker_id) WHERE status = 'running';
CREATE UNIQUE INDEX chat_turns_banker_stop_key ON chat_turns(banker_id, stop_key) WHERE stop_key IS NOT NULL;
CREATE INDEX chat_turns_banker_created ON chat_turns(banker_id, created_at DESC, id DESC);

CREATE TABLE chat_messages (
  id uuid PRIMARY KEY,
  banker_id uuid NOT NULL REFERENCES bankers(id),
  turn_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL CHECK (length(content) <= 32000),
  meta jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(meta) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, banker_id),
  FOREIGN KEY (banker_id, turn_id) REFERENCES chat_turns(banker_id, id)
);
CREATE INDEX chat_messages_banker_created ON chat_messages(banker_id, created_at DESC, id DESC);
CREATE INDEX chat_messages_banker_turn ON chat_messages(banker_id, turn_id, created_at ASC, id ASC);

CREATE TABLE chat_daily_usage (
  banker_id uuid NOT NULL REFERENCES bankers(id),
  usage_date date NOT NULL,
  turn_count integer NOT NULL DEFAULT 0 CHECK (turn_count >= 0),
  input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cached_tokens bigint NOT NULL DEFAULT 0 CHECK (cached_tokens >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (banker_id, usage_date)
);

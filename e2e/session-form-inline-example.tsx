import { useCallback, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { SessionState } from '../src/domain/session';
import { bankerClient, type Banker } from '../src/client/data';
import { ClientContext } from '../src/client/views/common';
import { SessionFormBody, type SessionFormStatus } from '../src/client/views/SessionForm';

declare global {
  interface Window {
    __PB_INLINE_BANKER__: Banker;
  }
}

function InlineHarness() {
  const banker = window.__PB_INLINE_BANKER__;
  const client = useMemo(() => bankerClient(banker.id), [banker.id]);
  const formRef = useRef<HTMLFormElement>(null);
  const [formBusy, setFormBusy] = useState(false);
  const [status, setStatus] = useState<SessionFormStatus>({ phase: 'restoring', ready: false, busy: false, canSubmit: false });
  const [createdSession, setCreatedSession] = useState<SessionState | null>(null);
  const noop = useCallback(() => {}, []);
  const mutate = useCallback((path: string, body: Record<string, unknown>, method = 'POST') => client.api<SessionState>(path, method, body), [client]);
  const provider = useMemo(() => ({
    banker,
    client,
    state: createdSession,
    online: true,
    pending: [],
    open: noop,
    openSessions: noop,
    update: setCreatedSession,
    notify: noop,
    formBusy,
    setFormBusy,
    isCurrent: () => client.isCurrent(),
    mutate,
    offerUndo: noop,
    choose: noop,
  }), [banker, client, createdSession, formBusy, mutate, noop]);

  return <ClientContext.Provider value={provider}>
    <div className="app-shell banker-shell">
      <main className="workspace">
        <h1>Start a game</h1>
        {createdSession
          ? <p role="status" data-testid="inline-created">{createdSession.session.name} · {createdSession.players.length} seated · {createdSession.entries.length} entries</p>
          : <SessionFormBody
              creating
              layout="inline"
              formRef={formRef}
              showSubmit={false}
              rosterHint="You can seat players now or when they arrive."
              onStatusChange={setStatus}
              created={setCreatedSession}
            />}
      </main>
      {!createdSession && <div className="bottom-navigation">
        <div className="transaction-slot" data-testid="external-bar">
          <button
            type="button"
            className="primary"
            disabled={!status.canSubmit}
            data-phase={status.phase}
            onClick={() => formRef.current?.requestSubmit()}
          >Create session</button>
        </div>
      </div>}
    </div>
  </ClientContext.Provider>;
}

createRoot(document.getElementById('root')!).render(<InlineHarness />);

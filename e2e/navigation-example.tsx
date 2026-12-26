import { useState, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { TableNavigation } from '../src/client/views/Navigation';

type Props = ComponentProps<typeof TableNavigation>;
const labels = ['New session', 'Add player', 'Buy-in', 'Create session'] as const;
const destinations: Record<Props['current'], string> = {
  workspace: 'Table destination',
  sessions: 'Sessions destination',
  ask: 'Ask local inert test destination',
  players: 'Players destination',
};

// Local inert navigation harness only: no production dummy route or assistant activation.
function Example() {
  const [current, select] = useState<Props['current']>('workspace');
  const [sessions, setSessions] = useState(false);
  const [ask, setAsk] = useState(false);
  const [step, advance] = useState(0);
  const label = labels[step];
  return <div className="app-shell banker-shell"><div className="app-background">
    <header className="app-bar">
      <span className="wordmark">Poker banker</span>
      <TableNavigation current={current} workspace={() => select('workspace')} players={() => select('players')}
        sessions={sessions ? () => select('sessions') : undefined} ask={ask ? () => select('ask') : undefined}
        action={label ? { label, run: () => advance(step + 1) } : null} />
    </header>
    <main className="workspace">
      <h1 data-testid="nav-destination">{destinations[current]}</h1>
      <label><input type="checkbox" checked={sessions} onChange={event => setSessions(event.target.checked)} />Register Sessions</label>
      <label><input type="checkbox" checked={ask} onChange={event => setAsk(event.target.checked)} />Register Ask</label>
      <button type="button" onClick={() => { select('workspace'); advance(0); }}>Restart</button>
    </main>
  </div></div>;
}

createRoot(document.getElementById('root')!).render(<Example />);

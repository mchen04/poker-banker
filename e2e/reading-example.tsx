import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MAX_MINOR } from '../src/domain/money';
import { money, resultMoney } from '../src/client/views/common';
import {
  Amount, EmptyState, FieldGroup, FlatList, FlatRow, PBChip, ReadingField,
  ReadingSection, ReadingSurface, StatusText,
} from '../src/client/views/ui';

function ReadingExample() {
  const [selected, setSelected] = useState('');
  const [search, setSearch] = useState('');
  return <ReadingSurface inset>
    <ReadingSection level="h1" heading={<><PBChip />Friday night</>}>
      <FlatList>
        <FlatRow label="To collect" value={<Amount text={money('10000', 'USD')} tone="collect" balance />} />
        <FlatRow label="To pay" value={<Amount text={money('0', 'USD')} tone="muted" balance />} />
      </FlatList>
    </ReadingSection>
    <ReadingSection heading="Players" actions={<StatusText>2 seated</StatusText>}>
      <FlatList>
        <FlatRow label="Maya" detail="Playing · Paid up" value={<Amount text="In $100.00" tone="muted" />}
          onOpen={() => setSelected('Player details · Maya')}
          actions={<>
            <button type="button" aria-label="Cash out Maya" onClick={() => setSelected('Cash out · Maya')}>Cash out</button>
            <button type="button" aria-label="Rebuy Maya" onClick={() => setSelected('Rebuy · Maya')}>Rebuy</button>
          </>} />
        <FlatRow label="Leo" detail={<>Playing <StatusText tone="collect">Owes bank $100.00</StatusText></>}
          value={<Amount text="In $100.00" tone="muted" />} />
      </FlatList>
      {selected && <StatusText role="status">{selected}</StatusText>}
    </ReadingSection>
    <ReadingSection heading="Buy-in">
      <FieldGroup>
        <ReadingField label="Player name"><input type="search" value={search} onChange={event => setSearch(event.target.value)} /></ReadingField>
        <ReadingField label="Amount · USD" amount><input inputMode="decimal" placeholder="0.00" /></ReadingField>
      </FieldGroup>
    </ReadingSection>
    {search && <EmptyState title="No matches">Try a different name.</EmptyState>}
    <ReadingSection heading="Finalized results">
      <FlatList>
        <FlatRow label="Alexandria Montgomery-Vanderbilt the Third" detail={<StatusText tone="pay">Bank owes $25.00</StatusText>}
          value={<Amount text={resultMoney(MAX_MINOR.toString(), 'USD')} />} />
        <FlatRow label="Alexandria Montgomery-Whitfield" value={<Amount text={resultMoney((-MAX_MINOR).toString(), 'USD')} />} />
      </FlatList>
    </ReadingSection>
  </ReadingSurface>;
}

createRoot(document.getElementById('root')!).render(<ReadingExample />);

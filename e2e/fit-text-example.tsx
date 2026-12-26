import { Activity, memo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { MAX_MINOR } from '../src/domain/money';
import { money, resultMoney } from '../src/client/views/common';
import { Amount, FitText } from '../src/client/views/ui';

type Mode = 'fast' | 'bounds' | 'dynamic' | 'zoom-reset';

function FastScene() {
  const entryAmounts = ['$50.00', '+$50.00', '$100.00', '+$100.00'];
  const metricValues = ['−$10.00', '−$1.26', '−$5.00', '7 h 56 min', '4 of 6 (66.67%)', '$12.00', '−$22.00', '+7.81 BB/hour', '$4.15', '21.08 BB/hour'];
  return <main className="workspace" data-testid="fit-fast-scene">
    <section className="players with-actions">
      {Array.from({ length: 10 }, (_, index) => (
        <div className="player-card" key={index}>
          <div className="player-row">
            <span className="player-name"><strong>Player {index + 1}</strong><span className="player-state"><span className="player-status">Playing</span><span className="player-paid">Paid up</span></span></span>
            <span className="player-detail"><span className="player-position-wrap bought"><span className="position-label">In </span><FitText className="money-value player-position" text="$450.00" /></span></span>
          </div>
        </div>
      ))}
    </section>
    <section className="activity">
      <ul className="entry-list">
        {Array.from({ length: 60 }, (_, index) => (
          <li key={index}><div className="entry-row"><span className="entry-main"><span className="entry-title"><strong>Player {(index % 10) + 1}</strong> · Buy-in</span><small>8:00 PM</small></span><span className="entry-side"><FitText as="strong" className="money-value entry-amount" text={entryAmounts[index % entryAmounts.length]!} /></span></div></li>
        ))}
      </ul>
    </section>
    {Array.from({ length: 12 }, (_, bucket) => (
      <section className="report-bucket" key={bucket}>
        <h3>Month {bucket + 1} · USD</h3>
        <dl className="metric-list">
          {metricValues.map((value, idx) => (
            <div key={idx}><dt>Metric {idx + 1}</dt><dd><FitText className="money-value" text={value} /></dd></div>
          ))}
        </dl>
      </section>
    ))}
  </main>;
}

function BoundsScene() {
  const maxSigned = resultMoney(MAX_MINOR.toString(), 'USD');
  return <main className="workspace" data-testid="fit-bounds-scene">
    <section className="totals">
      <div className="totals-hero">
        <div><span className="totals-label">Total bought in</span><FitText as="b" className="money-value totals-hero-amount" text={money('10000000', 'USD')} testId="hero-100k" /></div>
        <div><span className="totals-label">Total cashed out</span><FitText as="b" className="money-value totals-hero-amount" text={money('1125000', 'USD')} testId="hero-11k" /></div>
      </div>
      <div className="totals-strip">
        <div><span className="totals-label">To collect</span><FitText as="strong" className="money-value totals-amount collect" text={money('100000', 'USD')} testId="strip-1k" /></div>
        <div><span className="totals-label">To pay</span><FitText as="strong" className="money-value totals-amount pay" text={money('0', 'USD')} testId="strip-0" /></div>
        <div><span className="totals-label">Chips in play</span><FitText as="strong" className="money-value totals-chips-value" text={money('1125000', 'USD')} testId="strip-11k" /></div>
      </div>
    </section>

    <section className="report-summary">
      <div className="summary-card">
        <span className="summary-label">Finalized net</span>
        <FitText as="strong" className="summary-value money-value tone-up" text="+$12,500.00" testId="report-net" />
      </div>
      <div className="summary-card summary-outstanding">
        <span className="summary-label">Outstanding</span>
        <p className="outstanding-balances"><FitText as="strong" className="debt money-value" text="Owes bank $123,456,789.99" testId="report-debt" /></p>
      </div>
    </section>

    <div className="sheet" style={{ position: 'static', maxHeight: 'none' }}>
      <div className="player-sheet">
        <div className="player-hero">
          <p className="player-hero-label">Owes the bank</p>
          <FitText as="strong" className="money-value player-hero-amount owe" text={money('12345678999', 'USD')} testId="player-hero" />
        </div>
        <dl className="player-summary">
          <div><dt>Bought in</dt><dd><FitText className="money-value" text={money('100000', 'USD')} testId="summary-in" /></dd></div>
          <div><dt>Cashed out</dt><dd><FitText className="money-value" text={money('110000', 'USD')} testId="summary-out" /></dd></div>
          <div><dt>Net</dt><dd><FitText className="money-value tone-up" text={resultMoney('10000', 'USD')} testId="summary-net" /></dd></div>
        </dl>
      </div>
    </div>

    <section className="players with-actions">
      <div className="player-card actions-below">
        <div className="player-row">
          <span className="player-name"><strong>Sam</strong><span className="player-state"><span className="player-status">Cashed out</span><FitText className="player-balance owe" text="Owes bank $123,456,789.99" testId="card-balance" /></span></span>
          <span className="player-detail"><span className="player-position-wrap"><span className="position-label">Result </span><FitText className="money-value player-position tone-up" text="+$1,000.00" testId="card-pos" /></span></span>
        </div>
        <div className="player-actions"><button type="button">Settle</button></div>
      </div>
    </section>

    <section className="activity">
      <ul className="entry-list">
        <li><div className="entry-row"><span className="entry-main"><span className="entry-title"><strong>Alex</strong> · Buy-in</span></span><span className="entry-side"><FitText as="strong" className="money-value entry-amount" text="$123,456,789.99" testId="entry-big" /></span></div></li>
        <li><div className="entry-row"><span className="entry-main"><span className="entry-title"><strong>Alex</strong> · Buy-in</span></span><span className="entry-side"><FitText as="strong" className="money-value entry-amount" text="₹50,000.00" testId="entry-inr" /></span></div></li>
      </ul>
    </section>

    <ul className="roster-list">
      <li><div className="roster-row"><span className="roster-name"><strong>Alex</strong></span><span className="roster-results"><FitText className="money-value tone-down" text="−$123,456,789.99" testId="roster-big" /></span></div></li>
    </ul>

    <section className="report-bucket">
      <h3>Extreme month · USD</h3>
      <dl className="metric-list">
        <div><dt>Profit/loss</dt><dd><FitText className="money-value" text={maxSigned} testId="metric-max" /></dd></div>
      </dl>
    </section>

    <Amount text={maxSigned} />

    <div style={{ width: '56px' }}>
      <FitText className="money-value" text="$50.00" testId="custom-narrow" />
    </div>
  </main>;
}

function DynamicScene() {
  const [text, setText] = useState('$50.00');
  const maxSigned = resultMoney(MAX_MINOR.toString(), 'USD');
  return <main className="workspace" data-testid="fit-dynamic-scene">
    <button type="button" onClick={() => setText(maxSigned)}>Make huge</button>
    <button type="button" onClick={() => setText('$50.00')}>Make short</button>
    <section className="activity">
      <ul className="entry-list">
        <li><div className="entry-row"><span className="entry-main"><span className="entry-title"><strong>Sam</strong> · Buy-in</span></span><span className="entry-side"><FitText as="strong" className="money-value entry-amount" text={text} testId="dyn-entry" /></span></div></li>
        <li><div className="entry-row"><span className="entry-main"><span className="entry-title"><strong>Sam</strong> · Payment</span></span><span className="entry-side"><FitText as="strong" className="money-value entry-amount" text="+$100.00" testId="dyn-zoom" /></span></div></li>
      </ul>
    </section>
  </main>;
}

const UntouchedFastSibling = memo(function UntouchedFastSibling() {
  return <section className="activity">
    <ul className="entry-list">
      <li><div className="entry-row"><span className="entry-main"><span className="entry-title"><strong>Alex</strong> · Payment</span></span><span className="entry-side"><FitText as="strong" className="money-value entry-amount" text="+$100.00" testId="sync-sibling" /></span></div></li>
    </ul>
  </section>;
});

function ZoomResetScene() {
  const [refit, setRefit] = useState(0);
  const [tabVisible, setTabVisible] = useState(true);
  const [wrapText, setWrapText] = useState('$123,456,789.99');
  const [syncCount, setSyncCount] = useState(0);
  return <main className="workspace" data-testid="fit-zoom-reset-scene">
    <button type="button" onClick={() => setRefit(count => count + 1)}>Toggle refit</button>
    <button type="button" onClick={() => setTabVisible(visible => !visible)}>{tabVisible ? 'Hide tab' : 'Show tab'}</button>
    <button type="button" onClick={() => setWrapText(current => current === '$123,456,789.99' ? '$50.00' : '$123,456,789.99')}>Toggle wrap text</button>
    <button type="button" onClick={() => flushSync(() => setSyncCount(count => count + 1))}>Sync render</button>
    <UntouchedFastSibling />
    <section className="activity">
      <ul className="entry-list">
        <li><div className="entry-row"><span className="entry-main"><span className="entry-title"><strong>Sync</strong> · Buy-in</span></span><span className="entry-side"><FitText as="strong" className="money-value entry-amount" text={syncCount % 2 === 0 ? '$50.00' : '$60.00'} testId="sync-fast" /></span></div></li>
      </ul>
    </section>
    <Activity mode={tabVisible ? 'visible' : 'hidden'}>
      <div data-testid="activity-panel">
        <section className="players with-actions">
          <div className="player-card amount-below actions-below">
            <div className="player-row">
              <span className="player-name">
                <strong>Mobile Alexandra Montgomery-Vanderbilt the Third</strong>
                <span className="player-state">
                  <span className="player-status">Playing</span>
                  <FitText className="player-balance owed" text="Bank owes $123,456,789.99" refit={String(refit)} testId="zoom-big-balance" />
                </span>
              </span>
              <span className="player-detail">
                <span className="player-position-wrap bought">
                  <span className="position-label">In </span>
                  <FitText className="money-value player-position" text="$123,456,789.99" refit={String(refit)} testId="zoom-big-position" />
                </span>
              </span>
            </div>
            <div className="player-actions"><button type="button">Cash out</button></div>
          </div>
          <div className="player-card actions-below">
            <div className="player-row">
              <span className="player-name">
                <strong>Mobile Priya</strong>
                <span className="player-state">
                  <span className="player-status">Cashed out</span>
                  <FitText className="player-balance owed" text="Bank owes $350.00" refit={String(refit)} testId="zoom-priya-balance" />
                </span>
              </span>
              <span className="player-detail">
                <span className="player-position-wrap">
                  <span className="position-label">Net </span>
                  <FitText className="money-value player-position" text="+$250.00" refit={String(refit)} testId="zoom-net-position" />
                </span>
              </span>
            </div>
            <div className="player-actions"><button type="button">Settle</button></div>
          </div>
        </section>
        <section className="activity">
          <ul className="entry-list">
            <li><div className="entry-row"><span className="entry-main"><span className="entry-title"><strong>Hidden tab</strong> · Payment</span></span><span className="entry-side"><FitText as="strong" className="money-value entry-amount" text="+$100.00" testId="zoom-tab-fast" /></span></div></li>
          </ul>
        </section>
        <div style={{ width: '96px' }}>
          <FitText className="money-value" text={wrapText} refit={String(refit)} testId="zoom-wrap" />
        </div>
      </div>
    </Activity>
  </main>;
}

const root = document.getElementById('root')!;
const mode = (root.dataset.mode ?? 'fast') as Mode;
createRoot(root).render(
  mode === 'bounds' ? <BoundsScene /> : mode === 'dynamic' ? <DynamicScene /> : mode === 'zoom-reset' ? <ZoomResetScene /> : <FastScene />,
);

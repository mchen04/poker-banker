import { memo, useRef, useState, type RefObject } from 'react';
import type { Metric, ReportFilters, ReportGrouping, SquareRoot, playerReport } from '../../domain/report';
import type { Rational } from '../../domain/rational';
import { formatRational, formatSquareRoot as formatSquareRootForReport } from '../../domain/rational';
import type { PlayerState, SessionSettings } from '../../domain/session';
import { currencyDecimal, duration, ErrorText, money, resultCurrencyDecimal, resultMoney, resultNumber, sessionLabel, useRevealError } from './common';
import { Amount, ChevronLeftIcon, ChevronRightIcon, EmptyState, FieldGroup, FitText, FlatList, FlatRow, PlayerAvatar, ReadingField, ReadingSection, ReadingSurface, RowsSkeleton, StatusText, TrashIcon } from './ui';

export type CurrencyResult = { currency: string; result_minor: string };
export type Outstanding = { currency: string; owed_to_banker_minor: string; owed_by_banker_minor: string };
export type PlayerHistory = {
  player: { id: string; display_name: string };
  cumulative: CurrencyResult[];
  outstanding: Outstanding[];
  sessions: { session: SessionSettings; player: PlayerState; has_entries: boolean }[];
};
export type ComputedReport = ReturnType<typeof playerReport>;

const GROUPINGS: readonly ReportGrouping[] = ['overall', 'location', 'game', 'weekday', 'month'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;
const monthTitleFormat = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' });

export function groupTitle(group: ReportGrouping, key: string | null) {
  if (key === null) return 'Not recorded';
  if (group === 'overall') return 'Overall';
  if (group === 'weekday') return WEEKDAYS[Number(key) - 1] ?? key;
  if (group === 'month') return monthTitleFormat.format(new Date(`${key}-01T12:00:00`));
  return key;
}

function activeFilterLabel(key: string, value: string) {
  if (key === 'location') return `Location ${value}`;
  if (key === 'game') return `Game ${value}`;
  if (key === 'weekday') return `Weekday ${groupTitle('weekday', value)}`;
  if (key === 'month') return `Month ${groupTitle('month', value)}`;
  if (key === 'from') return `From ${value}`;
  if (key === 'to') return `To ${value}`;
  return `${key} ${value}`;
}

function sessionDetail(item: PlayerHistory['sessions'][number]) {
  const { session, player } = item;
  if (session.status === 'closed') {
    const outcome = player.state === 'cashed_out'
      ? resultMoney(player.result_minor, session.currency)
      : player.state === 'playing' ? 'Playing' : 'Not bought in';
    return `Closed · ${outcome}`;
  }
  const outcome = player.state === 'cashed_out'
    ? `so far ${resultMoney(player.result_minor, session.currency)}`
    : player.state === 'playing' ? 'Playing' : 'Not bought in';
  return `Open · ${outcome}`;
}

const ReportTotals = memo(function ReportTotals({ cumulative, owing }: { cumulative: CurrencyResult[]; owing: Outstanding[] }) {
  const multiCumulative = cumulative.length > 1;
  const multiOwing = owing.length > 1;
  return <section className="report-summary" aria-label="Player totals">
    {cumulative.length > 0 && <div className="report-total-row">
      <span className="report-total-label">Finalized net</span>
      <div className="report-total-values">
        {cumulative.map(value => {
          const text = multiCumulative ? `${resultMoney(value.result_minor, value.currency)} ${value.currency}` : resultMoney(value.result_minor, value.currency);
          return <Amount key={value.currency} text={text} balance tone={BigInt(value.result_minor) === 0n ? 'muted' : 'result'} />;
        })}
      </div>
    </div>}
    {owing.length > 0 && <div className="report-total-row">
      <span className="report-total-label">Outstanding</span>
      <div className="report-total-values">
        {owing.map(value => {
          const suffix = multiOwing ? ` ${value.currency}` : '';
          const owes = BigInt(value.owed_to_banker_minor) > 0n;
          const owed = BigInt(value.owed_by_banker_minor) > 0n;
          return <div className="report-debt-group" key={value.currency}>
            {owes && <Amount text={`Owes bank ${money(value.owed_to_banker_minor, value.currency)}${suffix}`} tone="collect" />}
            {owed && <Amount text={`Bank owes ${money(value.owed_by_banker_minor, value.currency)}${suffix}`} tone="pay" />}
          </div>;
        })}
      </div>
    </div>}
  </section>;
});

type MetricKey = keyof ComputedReport['groups'][number]['metrics'];
type MetricFieldType = 'money' | 'duration' | 'count' | 'blinds' | 'sqrtMoney' | 'sqrtBlinds';
const METRIC_FIELDS: readonly { key: MetricKey; title: string; type: MetricFieldType }[] = [
  { key: 'profit_loss_minor', title: 'Profit/loss', type: 'money' },
  { key: 'per_hour_minor', title: 'Money per hour', type: 'money' },
  { key: 'per_session_minor', title: 'Money per session', type: 'money' },
  { key: 'duration_ms', title: 'Playing duration', type: 'duration' },
  { key: 'winning_sessions', title: 'Winning sessions', type: 'count' },
  { key: 'expenses_minor', title: 'Tips and meals', type: 'money' },
  { key: 'net_after_expenses_minor', title: 'Net after tips and meals', type: 'money' },
  { key: 'big_blinds_per_hour', title: 'Big blinds per hour', type: 'blinds' },
  { key: 'variation_per_hour_minor', title: 'Variation across session rates · money/hour', type: 'sqrtMoney' },
  { key: 'variation_big_blinds_per_hour', title: 'Variation across session rates · big blinds/hour', type: 'sqrtBlinds' },
];

function displayMetric(
  metrics: ComputedReport['groups'][number]['metrics'],
  metric: Metric<Rational | SquareRoot>,
  type: MetricFieldType,
  key: MetricKey,
  currency: string,
) {
  if (metric.value === null) {
    return metric.unavailable === 'insufficient_sessions'
      ? 'Unavailable · needs two sessions'
      : type === 'blinds' || type === 'sqrtBlinds'
        ? 'Unavailable · needs time and big blind'
        : 'No time recorded';
  }
  if ('sqrt_of' in metric.value) return type === 'sqrtMoney' ? currencyDecimal(metric.value.sqrt_of, currency, true) : `${formatSquareRootForReport(metric.value.sqrt_of)} BB/hour`;
  if (type === 'money') return key === 'expenses_minor' ? currencyDecimal(metric.value, currency) : resultCurrencyDecimal(metric.value, currency);
  if (type === 'duration') return duration(String(BigInt(metric.value.numerator) / BigInt(metric.value.denominator)));
  if (type === 'blinds') {
    const value = resultNumber(metric.value);
    return value === 'Even' ? value : `${value} BB/hour`;
  }
  if (key === 'winning_sessions' && metrics.winning_percentage.value) {
    return `${formatRational(metric.value, 0)} of ${metric.sessions_used} (${formatRational(metrics.winning_percentage.value).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')}%)`;
  }
  return formatRational(metric.value, 0);
}

const MetricList = memo(function MetricList({ metrics, currency }: { metrics: ComputedReport['groups'][number]['metrics']; currency: string }) {
  const total = metrics.duration_ms.value;
  const underMinute = !!total && 'numerator' in total && BigInt(total.numerator) > 0n && BigInt(total.numerator) < 60000n * BigInt(total.denominator);
  return <dl className="metric-list">{METRIC_FIELDS.map(field => {
    const metric = metrics[field.key];
    const shortDuration = field.type === 'duration' && underMinute;
    const tooShort = underMinute && (field.key === 'per_hour_minor' || field.key === 'big_blinds_per_hour') && metric.value !== null;
    return <div key={field.key} data-testid={`report-${field.key}`}>
      <dt>
        {field.title}
        <small>{metric.sessions_used} session{metric.sessions_used === 1 ? '' : 's'} used</small>
        {shortDuration && <small>Under one minute; hourly rates need at least 1 min played.</small>}
        {tooShort && <small>Under 1 min played</small>}
      </dt>
      <dd className={metric.value === null || tooShort ? 'unavailable' : undefined}>
        {tooShort
          ? 'Not enough time'
          : shortDuration
            ? <span className="money-value">&lt; 1 min</span>
            : metric.value === null
              ? displayMetric(metrics, metric, field.type, field.key, currency)
              : <FitText className="money-value metric-value" text={displayMetric(metrics, metric, field.type, field.key, currency)} />}
      </dd>
    </div>;
  })}</dl>;
});

const ReportBucket = memo(function ReportBucket({
  group,
  bucket,
}: {
  group: ReportGrouping;
  bucket: ComputedReport['groups'][number];
}) {
  return <section className="report-bucket">
    <h3>{groupTitle(group, bucket.key)} · {bucket.currency}</h3>
    <p className="report-bucket-count">{bucket.sessions_count} finalized session{bucket.sessions_count === 1 ? '' : 's'}</p>
    <MetricList metrics={bucket.metrics} currency={bucket.currency} />
  </section>;
});

const ReportSessionsList = memo(function ReportSessionsList({
  sessions,
  filtered,
  onChooseSession,
}: {
  sessions: PlayerHistory['sessions'];
  filtered: boolean;
  onChooseSession: (id: string) => void;
}) {
  if (!sessions.length) return null;
  return <ReadingSection
    heading="Sessions"
    actions={filtered ? <StatusText>All sessions</StatusText> : undefined}
  >
    <FlatList>
      {sessions.map(item => <FlatRow
        key={item.session.id}
        label={sessionLabel(item.session)}
        detail={sessionDetail(item)}
        value={<ChevronRightIcon />}
        onOpen={() => onChooseSession(item.session.id)}
      />)}
    </FlatList>
  </ReadingSection>;
});

export function PlayerReport({
  selectedName,
  history,
  report,
  group,
  filters,
  error,
  online = true,
  renameButtonRef,
  onBack,
  onRename,
  onDelete,
  onGroupChange,
  onOpenFilter,
  onClearFilters,
  onChooseSession,
  onRetry,
}: {
  selectedName: string;
  history: PlayerHistory | null;
  report: ComputedReport | null;
  group: ReportGrouping;
  filters: ReportFilters;
  error: string;
  online?: boolean;
  renameButtonRef?: RefObject<HTMLButtonElement | null>;
  onBack: () => void;
  onRename: () => void;
  onDelete: () => void;
  onGroupChange: (group: ReportGrouping) => void;
  onOpenFilter: () => void;
  onClearFilters: () => void;
  onChooseSession: (id: string) => void;
  onRetry: () => void;
}) {
  const shownName = history?.player.display_name ?? selectedName;
  const finalized = (history?.cumulative.length ?? 0) > 0;
  const owing = history?.outstanding.filter(value => value.owed_to_banker_minor !== '0' || value.owed_by_banker_minor !== '0') ?? [];
  const activeFilters = Object.entries(filters).filter((entry): entry is [string, string] => Boolean(entry[1]));
  const hasOpenSession = history?.sessions.some(item => item.session.status === 'open') ?? false;

  return <div className="player-report">
    <ReadingSurface>
      <header className="report-heading" data-testid="player-report" aria-busy={online && !history && !error}>
        <button type="button" className="icon-button" aria-label="Back to players" title="Back to players" onClick={onBack}><ChevronLeftIcon /></button>
        <div className="report-title">
          <PlayerAvatar name={shownName} />
          <h1 title={shownName}>{shownName}</h1>
        </div>
        <div className="report-actions">
          <button ref={renameButtonRef} type="button" className="text-button report-action" aria-label="Rename player" disabled={!history} onClick={onRename}>Rename</button>
          <button type="button" className="icon-button report-action danger" aria-label="Delete player" title="Delete player" disabled={!history} onClick={onDelete}><TrashIcon /></button>
        </div>
      </header>
      {!online && history && <StatusText tone="warning" role="status">Offline · saved report on this device</StatusText>}
      {error && <div className="report-error">
        <ErrorText text={error} />
        {!history && <button type="button" className="text-button" onClick={onRetry}>Retry</button>}
      </div>}
      {!history && !error && (online
        ? <RowsSkeleton rows={3} />
        : <EmptyState title="No saved copy on this device">Reconnect to load this player’s report.</EmptyState>)}
      {history && <>
        {(finalized || owing.length > 0) && <ReportTotals cumulative={history.cumulative} owing={owing} />}
        <ReadingSection
          heading="Cash game report"
          actions={<button type="button" className={`text-button report-filter-button${activeFilters.length ? ' is-active' : ''}`} onClick={onOpenFilter}>
            {activeFilters.length ? `Filter · ${activeFilters.length}` : 'Filter · Off'}
          </button>}
        >
          {finalized && <div className="report-groups" role="group" aria-label="Report grouping">
            {GROUPINGS.map(value => <button key={value} type="button" aria-pressed={group === value} onClick={() => onGroupChange(value)}>
              {value.charAt(0).toUpperCase() + value.slice(1)}
            </button>)}
          </div>}
          {activeFilters.length > 0 && <div className="report-active-filters" data-testid="active-report-filters">
            <span className="report-active-filters-text">{activeFilters.map(([key, value]) => activeFilterLabel(key, value)).join(' · ')}</span>
            <button type="button" className="text-button" onClick={onClearFilters}>Clear</button>
          </div>}
          {finalized ? <>
            <p className="report-note">Rates use results before tips and meals. Variation describes session rates, not a forecast.</p>
            {report?.groups.map(bucket => <ReportBucket key={`${bucket.key}/${bucket.currency}`} group={group} bucket={bucket} />)}
            {report && !report.groups.length && <div className="report-empty-state" role="status">
              <h3>No finalized sessions match these filters.</h3>
              <p className="report-note">Clear filters to see all finalized results. All sessions remain listed below.</p>
            </div>}
          </> : <div className="report-empty-state">
            <h3>{history.sessions.length > 0 ? 'No finalized results yet' : 'No results yet'}</h3>
            <p className="report-note">
              {hasOpenSession
                ? 'Open sessions show the result so far. Close a session to include it in this report.'
                : history.sessions.length > 0
                  ? 'Sessions without entries are excluded from finalized results. Past sessions appear below.'
                  : `Add ${shownName} to a session on Table and close it to build their report.`}
            </p>
          </div>}
        </ReadingSection>
        <ReportSessionsList sessions={history.sessions} filtered={activeFilters.length > 0} onChooseSession={onChooseSession} />
      </>}
    </ReadingSurface>
  </div>;
}

export function ReportFilterForm({ value, apply }: { value: ReportFilters; apply: (value: ReportFilters) => void }) {
  const [filters, setFilters] = useState(value);
  const [error, setError] = useState('');
  const endInput = useRef<HTMLInputElement>(null);
  useRevealError('filter-date-error', error);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (filters.from && filters.to && filters.from > filters.to) {
      setError('To date must be on or after From date.');
      endInput.current?.focus();
      return;
    }
    apply(Object.fromEntries(Object.entries(filters).filter(([, entry]) => entry)));
  }

  return <form className="sheet-form" onSubmit={submit}>
    <div className="form-body">
      <FieldGroup>
        <div className="filter-pair">
          <ReadingField label="Location">
            <input aria-label="Filter location" placeholder="Any" value={filters.location ?? ''} onChange={event => setFilters({ ...filters, location: event.target.value })} />
          </ReadingField>
          <ReadingField label="Game">
            <input aria-label="Filter game" placeholder="Any" value={filters.game ?? ''} onChange={event => setFilters({ ...filters, game: event.target.value })} />
          </ReadingField>
        </div>
        <ReadingField label="Weekday">
          <select aria-label="Filter weekday" value={filters.weekday ?? ''} onChange={event => setFilters({ ...filters, weekday: event.target.value })}>
            <option value="">Any weekday</option>
            {WEEKDAYS.map((day, index) => <option key={day} value={String(index + 1)}>{day}</option>)}
          </select>
        </ReadingField>
        <ReadingField label="Month">
          <input aria-label="Filter month" type="month" value={filters.month ?? ''} onChange={event => setFilters({ ...filters, month: event.target.value })} />
        </ReadingField>
        <div className="filter-pair">
          <ReadingField label="From date">
            <input type="date" value={filters.from ?? ''} onChange={event => { setError(''); setFilters({ ...filters, from: event.target.value }); }} />
          </ReadingField>
          <ReadingField label="To date">
            <input ref={endInput} aria-invalid={!!error} aria-describedby={error ? 'filter-date-error' : undefined} type="date" value={filters.to ?? ''} onChange={event => { setError(''); setFilters({ ...filters, to: event.target.value }); }} />
          </ReadingField>
        </div>
        <ErrorText id="filter-date-error" text={error} />
        <button type="button" className="text-button filter-clear" onClick={() => apply({})}>Clear filters</button>
      </FieldGroup>
    </div>
    <footer className="form-actions">
      <button type="submit" className="primary wide">Apply filters</button>
    </footer>
  </form>;
}

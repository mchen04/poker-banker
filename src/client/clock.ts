type EntryTimer = { started_at: string | null; ended_at?: string | null; server_now: string };
export function createEntryClock(toleranceMs = 120000) {
  let anchor: { server: number; monotonic: number } | undefined;
  return {
    reset() { anchor = undefined; },
    now(monotonic = performance.now()) {
      return anchor && monotonic >= anchor.monotonic ? anchor.server + monotonic - anchor.monotonic : NaN;
    },
    observe(serverNow: string, monotonic = performance.now()) {
      const server = Date.parse(serverNow);
      if (Number.isFinite(server) && Number.isFinite(monotonic)) anchor = { server, monotonic };
    },
    stamp(wall = Date.now(), monotonic = performance.now(), timer?: EntryTimer): string | null {
      if (!anchor || monotonic < anchor.monotonic) return null;
      const expected = anchor.server + monotonic - anchor.monotonic;
      const started = timer?.started_at ? Date.parse(timer.started_at) : NaN;
      if (timer && timer.ended_at == null && started <= Date.parse(timer.server_now) && expected < started) return null;
      return Number.isFinite(wall) && Math.abs(wall - expected) <= toleranceMs ? new Date(expected).toISOString() : null;
    },
  };
}
const clock = createEntryClock();
export const observeServerTime = (serverNow: string) => clock.observe(serverNow);
export const resetEntryClock = () => clock.reset();
export const submittedAt = (timer?: EntryTimer) => clock.stamp(undefined, undefined, timer);
export function localInputTime(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
}
type EntryWindow = { started_at: string | null; ended_at?: string | null; server_now: string; chip: boolean };
const latestEntryTime = (serverNow: string) => {
  const anchored = clock.now();
  return Math.max(...[Date.parse(serverNow), Number.isFinite(anchored) ? anchored : Date.now()].filter(Number.isFinite)) + 120000;
};
const earliestInputTime = (startedAt: string) => Math.ceil(Date.parse(startedAt) / 1000) * 1000;
export function defaultEntryInput(timer?: EntryTimer): string {
  const stamp = submittedAt(timer);
  if (!stamp) return '';
  const earliest = timer?.started_at ? earliestInputTime(timer.started_at) : -Infinity;
  return localInputTime(new Date(Math.max(Date.parse(stamp), earliest)).toISOString());
}
export function validateEntryTime(localValue: string, { started_at, ended_at, server_now, chip }: EntryWindow): string {
  if (!localValue) return '';
  const at = new Date(localValue).getTime();
  if (Number.isNaN(at)) return 'Enter a valid entry time';
  if (at > latestEntryTime(server_now)) return 'Entry time cannot be in the future';
  if (chip && started_at && at < Date.parse(started_at)) return 'Entry time must be after the session started';
  if (chip && ended_at && at > Date.parse(ended_at)) return 'Entry time must be before the session ended';
  return '';
}
export function entryTimeBounds({ started_at, ended_at, server_now, chip }: EntryWindow): { min?: string; max: string } {
  const latest = Math.min(latestEntryTime(server_now), chip && ended_at ? Date.parse(ended_at) : Infinity);
  return { ...(chip && started_at ? { min: localInputTime(new Date(earliestInputTime(started_at)).toISOString()) } : {}), max: localInputTime(new Date(latest).toISOString()) };
}

import { useLayoutEffect, type RefObject } from 'react';

const destinations = {
  workspace: { label: 'Table', path: 'M4 4h16v16H4zM4 10h16M10 10v10' },
  sessions: { label: 'Sessions', path: 'M4 6h16v15H4zM8 3v5M16 3v5M4 11h16M8 15h2m4 0h2' },
  ask: { label: 'Ask', path: 'M20 14a4 4 0 0 1-4 4H9l-5 3v-5a5 5 0 0 1-1-3V8a4 4 0 0 1 4-4h9a4 4 0 0 1 4 4zM8 9h8m-8 4h5' },
  players: { label: 'Players', path: 'M16 21v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2m18 0v-2a4 4 0 0 0-3-3.87M13 3.13a4 4 0 0 1 0 7.75M5.5 7a4 4 0 1 0 8 0a4 4 0 1 0-8 0' },
};

type Destination = keyof typeof destinations;
type Open = () => void;
type NavigationProps = {
  current: Destination;
  workspace: Open;
  players: Open;
  sessions?: Open;
  ask?: Open;
  action: { label: 'New session' | 'Create session' | 'Add player' | 'Buy-in'; run: Open; disabled?: boolean } | null;
};

export function TableNavigation({ current, action, ...open }: NavigationProps) {
  function destination(id: Destination) {
    if (!open[id]) return null;
    const { label, path } = destinations[id];
    return <button type="button" className={`go-${id}`} aria-pressed={id === current} onClick={open[id]}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d={path} /></svg><span>{label}</span>
    </button>;
  }
  return <div className="bottom-navigation" data-expanded={!!(open.sessions || open.ask)}>
    <nav aria-label="Table navigation">
      {destination('workspace')}
      {destination('sessions')}
      {destination('ask')}
      {destination('players')}
    </nav>
    <div className="transaction-slot" data-testid="session-bottom-bar">
      {action && <button type="button" className="primary" disabled={action.disabled} onClick={action.run}>{action.label}</button>}
    </div>
  </div>;
}

// Only the shell owns document padding. A sheet fits its own viewport and locks the page beneath it.
export function useShellClearance(background: RefObject<HTMLElement | null>, active: boolean, notice: boolean, editing: boolean, location: string, status = '') {
  // Reset only when leaving the shell. Dropping padding even for one layout when a sheet opens
  // clamps a scrolled page before the sheet can capture its return position.
  useLayoutEffect(() => {
    if (!active) return;
    return () => {
      const root = document.documentElement;
      for (const name of ['--bar-height', '--notice-height', '--status-height', '--keyboard-height']) root.style.removeProperty(name);
    };
  }, [active]);
  // At the very end of a long page, removing Undo can shorten the document past the
  // current viewport. Keep only that occupied position, releasing it as the reader scrolls up.
  useLayoutEffect(() => {
    const shell = background.current;
    if (!active || !shell || notice || editing) return;
    const oldHeight = parseFloat(document.documentElement.style.getPropertyValue('--notice-height'));
    if (!oldHeight || !scrollY) return;
    const { top, bottom } = shell.getBoundingClientRect();
    if (bottom - oldHeight >= innerHeight) return;
    const style = shell.style;
    const start = scrollY;
    const natural = bottom - top - oldHeight;
    function release() {
      style.minHeight = '';
      window.removeEventListener('scroll', follow);
      window.removeEventListener('resize', release);
    }
    function follow() {
      const occupied = innerHeight - top - (start - scrollY);
      if (occupied <= natural || scrollY > start) release();
      else style.minHeight = `${occupied}px`;
    }
    follow();
    window.addEventListener('scroll', follow);
    window.addEventListener('resize', release);
    return release;
  }, [background, active, notice, editing, location]);
  useLayoutEffect(() => {
    const shell = background.current;
    if (!active || !shell) return;
    const root = document.documentElement;
    const viewport = window.visualViewport;
    const bar = shell.querySelector('.bottom-navigation');
    const strip = shell.querySelector('.notice');
    const statusElement = shell.querySelector('.shell-status');
    function setRootVar(name: string, value: string) {
      if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value);
    }
    function measure() {
      const keyboard = !editing && viewport && viewport.scale === 1
        ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
      const heights = [bar, strip, statusElement].map(element => element?.getBoundingClientRect().height ?? 0);
      setRootVar('--bar-height', `${heights[0]}px`);
      setRootVar('--notice-height', `${heights[1]}px`);
      setRootVar('--status-height', `${heights[2]}px`);
      setRootVar('--keyboard-height', `${keyboard}px`);
    }
    const observer = new ResizeObserver(measure);
    for (const element of [bar, strip, statusElement]) if (element) observer.observe(element, { box: 'border-box' });
    // WebKit can skip ResizeObserver when .shell-status toggles display: none via :empty.
    const mutations = statusElement && typeof MutationObserver !== 'undefined' ? new MutationObserver(measure) : null;
    if (statusElement && mutations) mutations.observe(statusElement, { childList: true, subtree: true, characterData: true });
    measure();
    viewport?.addEventListener('resize', measure);
    viewport?.addEventListener('scroll', measure);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      mutations?.disconnect();
      viewport?.removeEventListener('resize', measure);
      viewport?.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, [background, active, notice, editing, status]);
}

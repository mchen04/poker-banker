import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, deleteDraft, dismissDraftConflict, DraftConflictError, draftKey, flushDraftWrites, readDraft, requestPersistence, writeDraft, type AccountSessions, type Banker, type DraftCursor } from '../data';
import { ErrorText } from './common';
import { FieldGroup, PBChip, ReadingField, StatusText } from './ui';

export type PendingRecoveryCodes = { banker: Banker; codes: string[] };

export function AuthBrand() {
  return <div className="auth-brand"><PBChip /><span>Poker Banker</span></div>;
}

export function Auth({ signedIn, pendingCodes, pendingCursor, codesVisible, busyChanged, initialSession, externalError, status }: { signedIn: (banker: Banker, bootstrap?: Partial<AccountSessions>) => void; pendingCodes?: PendingRecoveryCodes; pendingCursor?: DraftCursor; codesVisible?: (visible: boolean) => void; busyChanged?: (busy: boolean) => void; initialSession?: string | null; externalError?: string; status?: ReactNode }) {
  const [mode, setMode] = useState<'login' | 'signup' | 'recover'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [pending, setPending] = useState<PendingRecoveryCodes | null>(pendingCodes ?? null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [backupFailed, setBackupFailed] = useState(false);
  const [backupConflict, setBackupConflict] = useState<DraftConflictError | null>(null);
  const [codesCursor] = useState<DraftCursor>(pendingCursor ? { ...pendingCursor } : { version: null });
  function setWorking(value: boolean) { setBusy(value); busyChanged?.(value); }
  useEffect(() => () => busyChanged?.(false), [busyChanged]);
  useEffect(() => {
    const viewport = globalThis.visualViewport;
    if (!viewport || typeof document === 'undefined') return;
    let frame = 0;
    const keep = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (viewport.scale !== 1) { document.body.style.paddingBottom = ''; return; }
        const bottom = viewport.offsetTop + viewport.height;
        document.body.style.paddingBottom = bottom < window.innerHeight ? `${window.innerHeight - bottom}px` : '';
        const active = document.activeElement;
        if (!(active instanceof HTMLElement) || !active.matches('input:not([type="checkbox"]),select,textarea')) return;
        const safeTop = parseFloat(getComputedStyle(document.body, '::before').height) || 0;
        const statusRect = document.querySelector<HTMLElement>('.auth-status')?.getBoundingClientRect();
        const top = Math.max(viewport.offsetTop + safeTop, statusRect && statusRect.height > 0 ? statusRect.bottom : 0) + 16;
        const box = active.getBoundingClientRect();
        if (box.bottom > bottom - 16) window.scrollBy({ top: Math.min(box.bottom - bottom + 16, box.top - top) });
        else if (box.top < top) window.scrollBy({ top: box.top - top });
      });
    };
    keep();
    viewport.addEventListener('resize', keep);
    document.addEventListener('focusin', keep);
    return () => { cancelAnimationFrame(frame); document.body.style.paddingBottom = ''; viewport.removeEventListener('resize', keep); document.removeEventListener('focusin', keep); };
  }, []);
  useEffect(() => {
    if (pendingCodes) { codesCursor.version = pendingCursor?.version ?? null; setPending(pendingCodes); setSaved(false); void saveCodes(pendingCodes); }
  }, [pendingCodes, pendingCursor]);
  useEffect(() => { codesVisible?.(pending !== null); return () => codesVisible?.(false); }, [pending !== null, codesVisible]);
  useEffect(() => { if (backupConflict) dismissDraftConflict(backupConflict); }, [backupConflict]);
  async function saveCodes(value: PendingRecoveryCodes, retry = false) {
    setWorking(true); setError(''); setNotice('');
    const key = draftKey(value.banker.id, 'account', 'recovery-codes');
    const problems: string[] = [];
    try { localStorage.setItem('pb-pending-codes', key); }
    catch (problem) { problems.push(problem instanceof Error && (/quota/i.test(problem.name) || /quota/i.test(problem.message)) ? 'This device is out of storage space.' : problem instanceof Error ? problem.message : 'Could not save the recovery-code reminder'); }
    try { await writeDraft(key, value, codesCursor); if (retry) await flushDraftWrites(); }
    catch (problem) {
      if (problem instanceof DraftConflictError) {
        setBackupConflict(problem);
        setNotice('Recovery-code backup changed in another tab. Save the displayed codes before continuing.');
      } else problems.push(problem instanceof Error && (/quota/i.test(problem.name) || /quota/i.test(problem.message)) ? 'This device is out of storage space.' : problem instanceof Error ? problem.message : 'Could not save recovery codes on this device');
    }
    setBackupFailed(problems.length > 0);
    if (problems.length) setError(`Not saved on this device. Keep this page open and save your recovery codes. ${[...new Set(problems)].join(' ')}`);
    setWorking(false);
  }
  async function acknowledgeCodes() {
    if (!pending || busy || !saved) return;
    setWorking(true); setError('');
    const key = draftKey(pending.banker.id, 'account', 'recovery-codes');
    try {
      const latest = await readDraft<PendingRecoveryCodes>(key, codesCursor);
      if (latest && JSON.stringify(latest.codes) !== JSON.stringify(pending.codes)) {
        setPending(latest); setSaved(false); setBackupFailed(false);
        setNotice('Recovery-code backup changed in another tab. Save these codes before continuing.');
        return;
      }
      if (latest) await deleteDraft(key, undefined, codesCursor);
      if (localStorage.getItem('pb-pending-codes') === key) localStorage.removeItem('pb-pending-codes');
      signedIn(pending.banker);
    } catch (problem) {
      if (problem instanceof DraftConflictError) {
        setBackupConflict(problem); setBackupFailed(false);
        setNotice('Recovery-code backup changed in another tab. Continue again to review the latest backup.');
      } else setError(problem instanceof Error ? problem.message : 'Could not acknowledge your recovery codes');
    }
    finally { setWorking(false); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    setWorking(true); setError(''); setNotice('');
    try {
      if (mode === 'recover') {
        await api('/api/auth/recover', 'POST', { username, recovery_code: code, new_password: password });
        setMode('login'); setNotice('Password reset. Sign in with your new password.'); setPassword('');
      } else {
        const result = await api<{ banker: Banker; recovery_codes?: string[] } & Partial<AccountSessions>>(`/api/auth/${mode}`, 'POST', mode === 'login' ? { username, password, bootstrap: true, session: initialSession ?? null } : { username, password });
        if (mode === 'signup') {
          const value = { banker: result.banker, codes: result.recovery_codes! };
          codesCursor.version = null;
          setPending(value);
          void requestPersistence();
          await saveCodes(value);
        } else { void requestPersistence(); signedIn(result.banker, result); }
      }
    } catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not sign in'); }
    finally { setWorking(false); }
  }
  if (pending) return <main className="auth auth-recovery">
    <div className="recovery-body">
      <AuthBrand />
      <header className="auth-intro">
        <h1>Save your recovery codes</h1>
        <p className="auth-lede">Each code works once. Without your password or a code, your account cannot be recovered.</p>
      </header>
      <ErrorText text={externalError ?? ''} />
      <ErrorText text={error} />
      {notice && <p className="auth-notice" role="status">{notice}</p>}
      <div className="recovery-codes" data-testid="recovery-codes">{pending.codes.map(value => <code key={value}>{value}</code>)}</div>
    </div>
    <div className="recovery-actions sticky-action">
      {backupFailed && <button type="button" className="wide recovery-retry" disabled={busy} onClick={() => { void saveCodes(pending, true); }}>{busy ? 'Saving draft…' : 'Retry saving draft'}</button>}
      <label className="check"><input type="checkbox" checked={saved} onChange={event => setSaved(event.target.checked)} />I saved these codes</label>
      <button className="primary wide" disabled={!saved || busy} onClick={() => { void acknowledgeCodes(); }}>Continue to table</button>
    </div>
  </main>;
  return <main className="auth">
    {status}
    <AuthBrand />
    <header className="auth-intro">
      <h1>{mode === 'login' ? 'Welcome to the bank' : mode === 'signup' ? 'Make room for game night' : 'Recover your account'}</h1>
      <p className="auth-lede">Track buy-ins, cash-outs, and payouts.</p>
    </header>
    <ErrorText text={externalError ?? ''} />
    <div className="segments" aria-label="Account access"><button type="button" aria-pressed={mode === 'login'} onClick={() => { setMode('login'); setError(''); }}>Sign in</button><button type="button" aria-pressed={mode === 'signup'} onClick={() => { setMode('signup'); setError(''); }}>Sign up</button></div>
    <form className="auth-form" onSubmit={submit}>
      <FieldGroup>
        <ReadingField label="Username"><input name="username" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={username} onChange={event => setUsername(event.target.value)} required minLength={3} maxLength={32} /></ReadingField>
        {mode === 'recover' && <ReadingField label="Recovery code"><input name="recovery-code" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={code} onChange={event => setCode(event.target.value)} required /></ReadingField>}
        <ReadingField label={mode === 'recover' ? 'New password' : 'Password'}><input name={mode === 'login' ? 'password' : 'new-password'} type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} value={password} onChange={event => setPassword(event.target.value)} required minLength={mode === 'login' ? 1 : 10} /></ReadingField>
        {mode !== 'login' && <StatusText>Use at least 10 characters. Avoid a common password.</StatusText>}
        <ErrorText text={error} />
        {notice && <p className="auth-notice" role="status">{notice}</p>}
        <button className="primary wide" disabled={busy}>{busy ? 'Please wait…' : mode === 'login' ? 'Sign in to table' : mode === 'signup' ? 'Create account' : 'Reset password'}</button>
      </FieldGroup>
    </form>
    {mode === 'recover' ? <button className="text-button auth-secondary" type="button" onClick={() => { setMode('login'); setError(''); }}>Back to sign in</button> : <button className="text-button auth-secondary" type="button" onClick={() => { setMode('recover'); setError(''); }}>Recover account</button>}
  </main>;
}

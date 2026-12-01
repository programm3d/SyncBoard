import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { type User, api, refreshSession, setOnSignedOut, signIn, signOut } from './api';
import { Board } from './Board';
import type { Role } from './state';

const param = (k: string) => new URLSearchParams(location.search).get(k);
const go = (q: string) => history.pushState(null, '', q ? `?${q}` : location.pathname);

interface InvitePreview { boardName: string; invitedBy: string; email: string; role: Role }

export function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined); // undefined while restoring the session
  const [boardId, setBoardId] = useState<string | null>(() => param('board'));
  const [invite] = useState(() => param('invite'));
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [inviteError, setInviteError] = useState('');

  useEffect(() => {
    setOnSignedOut(() => setUser(null));
    refreshSession().then(setUser);
  }, []);

  useEffect(() => {
    if (!invite) return;
    fetchPreview(invite).then(setPreview, (e) => setInviteError(e.message));
  }, [invite]);

  const open = useCallback((id: string | null) => {
    go(id ? `board=${id}` : '');
    setBoardId(id);
  }, []);

  // Once signed in, a pending invite link is accepted and its board opened.
  useEffect(() => {
    if (!user || !invite) return;
    api<{ boardId: string }>('POST', `/invitations/${invite}/accept`)
      .then((r) => open(r.boardId), (e) => { setInviteError(e.message); go(''); });
  }, [user, invite, open]);

  useEffect(() => {
    const f = () => setBoardId(param('board'));
    addEventListener('popstate', f);
    return () => removeEventListener('popstate', f);
  }, []);

  if (user === undefined) return <main className="center muted" aria-busy="true">Loading your boards…</main>;
  if (!user) return <Auth onSignedIn={setUser} preview={preview} inviteError={inviteError} />;
  return (
    <div className="app">
      <header className="topbar">
        <button type="button" className="wordmark" onClick={() => open(null)} aria-label="SyncBoard, all boards">SyncBoard</button>
        <span className="muted">{user.name}</span>
        <button type="button" className="quiet" onClick={() => signOut().then(() => setUser(null))}>Log out</button>
      </header>
      {inviteError && <p className="banner error" role="alert">{inviteError}</p>}
      {boardId
        ? <Board key={boardId} user={user} boardId={boardId} onClose={() => open(null)} />
        : <Boards onOpen={open} />}
    </div>
  );
}

async function fetchPreview(token: string) {
  const res = await fetch(`${import.meta.env.VITE_API_URL ?? ''}/api/invitations/${token}`);
  const body = await res.json();
  if (!res.ok) throw new Error(body.message);
  return body as InvitePreview;
}

function Auth({ onSignedIn, preview, inviteError }: { onSignedIn: (u: User) => void; preview: InvitePreview | null; inviteError: string }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (preview) setMode('register'); }, [preview]);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      onSignedIn(await signIn(mode, Object.fromEntries(new FormData(e.currentTarget))));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="auth">
      <section className="auth-copy">
        <p className="wordmark">SyncBoard</p>
        {preview ? (
          <>
            <h1>Join {preview.boardName}</h1>
            <p className="lead">{preview.invitedBy} invited you as {preview.role}. Create an account or log in to open the board.</p>
          </>
        ) : (
          <>
            <h1>Plan the work together, live.</h1>
            <p className="lead">Cards, moves and comments reach your whole team as they happen.</p>
          </>
        )}
        {inviteError && <p className="error" role="alert">{inviteError}</p>}
      </section>
      <form className="auth-form" onSubmit={submit}>
        <h2>{mode === 'login' ? 'Log in' : 'Create your account'}</h2>
        {mode === 'register' && <label>Name<input name="name" required autoComplete="name" /></label>}
        <label>Email<input key={preview?.email} name="email" type="email" required autoComplete="email" defaultValue={preview?.email} /></label>
        <label>
          Password
          <input name="password" type="password" required minLength={mode === 'register' ? 8 : undefined} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} />
          {mode === 'register' && <span className="hint">At least 8 characters</span>}
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <button type="submit" className="primary" disabled={busy}>{mode === 'login' ? 'Log in' : 'Create account'}</button>
        <button type="button" className="link" onClick={() => { setError(''); setMode(mode === 'login' ? 'register' : 'login'); }}>
          {mode === 'login' ? 'New here? Create an account' : 'Already have an account? Log in'}
        </button>
      </form>
    </main>
  );
}

interface BoardSummary { _id: string; name: string; role: Role; updatedAt: string }

function Boards({ onOpen }: { onOpen: (id: string) => void }) {
  const [boards, setBoards] = useState<BoardSummary[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api<BoardSummary[]>('GET', '/boards').then(setBoards, (e) => setError(e.message));
  }, []);
  const create = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    try {
      const b = await api<BoardSummary>('POST', '/boards', { name: new FormData(e.currentTarget).get('name') });
      onOpen(b._id);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <main className="boards">
      <h1>Your boards</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {!boards ? <p className="muted">Loading…</p> : boards.length === 0 ? (
        <p className="empty">No boards yet. Name your first one below and invite your team from inside it.</p>
      ) : (
        <ul className="board-list">
          {boards.map((b) => (
            <li key={b._id}>
              <button type="button" onClick={() => onOpen(b._id)}>
                <span className="board-name">{b.name}</span>
                <span className="muted">You are {b.role}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={create} className="inline">
        <label className="grow">New board<input name="name" placeholder="For example: Spring release" required maxLength={100} /></label>
        <button type="submit" className="primary">Create board</button>
      </form>
    </main>
  );
}

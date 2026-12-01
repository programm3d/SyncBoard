import { type DragEvent, type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { type Socket, io } from 'socket.io-client';
import { SOCKET_URL, type User, api, getToken, refreshSession } from './api';
import {
  type Activity, type Card, type Cards, type Column, type Member, type Role, applyDelete, applyLocal, applyServer,
  columnCards, fromList, newOpId, positionAt, rollback, tempId,
} from './state';

// biome-ignore lint/suspicious/noExplicitAny: ack data shape depends on the event
interface Ack { ok: boolean; data?: any; error?: { code: string; message: string; card?: Card } }
interface Online { userId: string; name: string; sessions: number }
interface Typing { userId: string; name: string; cardId?: string }
export interface Invitation { _id: string; email: string; role: Role; expiresAt: string }
type Mutate = (event: string, payload: Record<string, unknown>, operationId?: string, optimistic?: { next: Card; prev: Card | null }) => Promise<Ack>;

const PRIORITY: Record<Card['priority'], string> = { high: 'High priority', medium: '', low: 'Low priority' };

export function Board({ user, boardId, onClose }: { user: User; boardId: string; onClose: () => void }) {
  const [name, setName] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [columns, setColumns] = useState<Column[]>([]);
  const [cards, setCards] = useState<Cards>(fromList([]));
  const [members, setMembers] = useState<Member[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [online, setOnline] = useState<Online[]>([]);
  const [typing, setTyping] = useState<Record<string, Typing>>({});
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [openCard, setOpenCard] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [priority, setPriority] = useState('');
  const socketRef = useRef<Socket | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const me = user.id;
  const canEdit = role !== 'viewer';

  const notify = useCallback((m: string) => {
    setNotice(m);
    setTimeout(() => setNotice((t) => (t === m ? '' : t)), 5000);
  }, []);

  // Full state from REST; also used after every (re)connect to catch events missed while offline.
  const reload = useCallback(async () => {
    try {
      const [b, a] = await Promise.all([
        api<{ board: { name: string }; role: Role; columns: Column[]; cards: Card[]; members: Member[]; invitations: Invitation[] }>('GET', `/boards/${boardId}`),
        api<Activity[]>('GET', `/boards/${boardId}/activity`),
      ]);
      setName(b.board.name);
      setRole(b.role);
      setColumns(b.columns);
      setCards(fromList(b.cards));
      setMembers(b.members);
      setInvitations(b.invitations);
      setActivity(a);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [boardId]);

  useEffect(() => {
    // auth is a callback so every reconnect presents the current (possibly refreshed) access token
    const s = io(SOCKET_URL || undefined, { auth: (cb) => cb({ token: getToken() }), transports: ['websocket'] });
    socketRef.current = s;
    s.on('connect', async () => {
      setConnected(true);
      const r: Ack = await s.emitWithAck('board:join', { boardId });
      if (!r.ok) setError(r.error?.message ?? 'You can no longer open this board.');
      await reload();
    });
    s.on('disconnect', () => setConnected(false));
    s.on('connect_error', async (e) => {
      if (!/token/i.test(e.message)) return; // network errors retry on their own
      if (await refreshSession()) s.connect();
      else setError('Your session ended. Log in again.');
    });
    s.on('card:changed', (e: { type: string; card?: Card; cardId?: string; operationId?: string }) =>
      setCards((c) => (e.type === 'deleted' ? applyDelete(c, e.cardId as string) : applyServer(c, e.card as Card, e.operationId))));
    s.on('column:changed', (e: { type: string; column?: Column; columnId?: string }) =>
      setColumns((cs) => e.type === 'deleted'
        ? cs.filter((c) => c._id !== e.columnId)
        : [...cs.filter((c) => c._id !== e.column?._id), e.column as Column].sort((a, b) => a.position - b.position)));
    s.on('member:changed', ({ members: ms }: { members: Member[] }) => {
      setMembers(ms);
      const mine = ms.find((m) => m.userId === me);
      if (mine) setRole(mine.role);
    });
    s.on('board:changed', (b: { name: string }) => setName(b.name));
    s.on('board:deleted', () => {
      alert('The owner deleted this board.');
      closeRef.current();
    });
    s.on('board:removed', () => {
      alert('You were removed from this board.');
      closeRef.current();
    });
    s.on('presence:update', (p: { users: Online[] }) => setOnline(p.users));
    s.on('activity:new', (a: Activity) => setActivity((as) => [a, ...as.filter((x) => x._id !== a._id)].slice(0, 50)));
    s.on('typing:update', (t: Typing & { typing: boolean }) => {
      setTyping((m) => {
        const n = { ...m };
        if (t.typing) n[t.userId] = t;
        else delete n[t.userId];
        return n;
      });
      // stop events can be lost (crashed tab), so typing indicators also expire on their own
      if (t.typing) setTimeout(() => setTyping((m) => (m[t.userId] === t ? (({ [t.userId]: _, ...rest }) => rest)(m) : m)), 6000);
    });
    return () => {
      s.close();
    };
  }, [boardId, me, reload]);

  /** Sends a mutation with an operation id; applies `optimistic` first and reconciles or rolls back on the ack. */
  const mutate: Mutate = useCallback(async (event, payload, operationId = newOpId(), optimistic) => {
    const s = socketRef.current;
    if (!s) return { ok: false };
    if (optimistic) setCards((c) => applyLocal(c, optimistic.next));
    const r: Ack = await s.timeout(10000).emitWithAck(event, { ...payload, operationId })
      .catch(() => ({ ok: false, error: { code: 'TIMEOUT', message: 'The server did not confirm that change, so it was undone. Try again.' } }));
    if (r.ok) {
      setCards((c) => (event === 'card:delete' ? applyDelete(c, r.data.cardId) : applyServer(c, r.data, operationId)));
    } else if (r.error?.code === 'CONFLICT' && r.error.card) {
      const latest = r.error.card;
      setCards((c) => applyServer(c, latest));
      notify('Someone changed this card first. You are now seeing their version.');
    } else {
      if (optimistic) setCards((c) => rollback(c, optimistic.prev, optimistic.next._id));
      notify(r.error?.message ?? 'That change failed.');
    }
    return r;
  }, [notify]);

  const move = (card: Card, columnId: string, beforeId?: string): Promise<Ack> => {
    const list = columnCards(cards, columnId).filter((c) => c._id !== card._id);
    const i = beforeId ? list.findIndex((c) => c._id === beforeId) : -1;
    const at = i < 0 ? list.length : i;
    const full = columnCards(cards, columnId);
    const nextNow = full[full.findIndex((c) => c._id === card._id) + 1]?._id;
    if (card.columnId === columnId && nextNow === list[at]?._id) return Promise.resolve({ ok: true, data: card }); // dropped where it already is
    const position = positionAt(list, at); // local guess for the optimistic render; the server picks the real key
    return mutate('card:move', { cardId: card._id, expectedVersion: card.version, columnId, beforeId: list[at]?._id ?? null }, newOpId(),
      { next: { ...card, columnId, position }, prev: card });
  };

  const create = (columnId: string, title: string) => {
    const operationId = newOpId();
    const list = columnCards(cards, columnId);
    const now = new Date().toISOString();
    const temp: Card = {
      _id: tempId(operationId), boardId, columnId, title, description: '', position: positionAt(list, list.length), priority: 'medium',
      assigneeId: null, labels: [], dueDate: null, createdBy: me, createdAt: now, updatedAt: now, version: 0,
    };
    mutate('card:create', { boardId, card: { columnId, title } }, operationId, { next: temp, prev: null });
  };

  const drop = (e: DragEvent, columnId: string, beforeId?: string) => {
    e.preventDefault();
    e.stopPropagation();
    const card = cards.byId[e.dataTransfer.getData('text/plain')];
    if (card && canEdit) move(card, columnId, beforeId);
  };

  const q = query.trim().toLowerCase();
  const visible = (c: Card) =>
    (!priority || c.priority === priority) && (!q || [c.title, c.description, ...c.labels].some((t) => t.toLowerCase().includes(q)));
  const memberName = (id: string | null) => members.find((m) => m.userId === id)?.name;
  const typingOn = (cardId: string) => Object.values(typing).filter((t) => t.cardId === cardId && t.userId !== me);
  const fail = (e: Error) => notify(e.message);

  const renameBoard = () => {
    const n = prompt('Board name', name)?.trim();
    if (n) api('PATCH', `/boards/${boardId}`, { name: n }).catch(fail);
  };
  const deleteBoard = () => {
    if (confirm(`Delete "${name}" with all its cards and comments? This cannot be undone.`))
      api('DELETE', `/boards/${boardId}`).then(onClose, fail);
  };
  const addColumn = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    api('POST', `/boards/${boardId}/columns`, { name: new FormData(form).get('name') }).then(() => form.reset(), fail);
  };
  const renameColumn = (c: Column) => {
    const n = prompt('Column name', c.name)?.trim();
    if (n) api('PATCH', `/columns/${c._id}`, { name: n }).catch(fail);
  };
  const deleteColumn = (c: Column) => {
    if (confirm(`Delete the column "${c.name}"?`)) api('DELETE', `/columns/${c._id}`).catch(fail);
  };

  if (error && !name) {
    return (
      <main className="boards">
        <p className="error" role="alert">{error}</p>
        <button type="button" onClick={onClose}>Back to your boards</button>
      </main>
    );
  }

  return (
    <div className="board">
      <div className="board-bar">
        <div className="board-title">
          <h1>{name}</h1>
          <span className="muted">You are {role}</span>
          <span className={connected ? 'muted' : 'warn-text'} role="status">{connected ? 'Live' : 'Reconnecting…'}</span>
        </div>
        {role === 'owner' && (
          <div className="inline">
            <button type="button" className="quiet" onClick={renameBoard}>Rename</button>
            <button type="button" className="quiet danger" onClick={deleteBoard}>Delete board</button>
          </div>
        )}
        <div className="filters">
          <label className="sr-only" htmlFor="search">Search cards</label>
          <input id="search" type="search" placeholder="Search cards" value={query} onChange={(e) => setQuery(e.target.value)} />
          <label className="sr-only" htmlFor="prio">Filter by priority</label>
          <select id="prio" value={priority} onChange={(e) => setPriority(e.target.value)}>
            <option value="">Any priority</option><option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option>
          </select>
          <ul className="presence" aria-label="Online now">
            {online.map((u) => <li key={u.userId} title={`${u.name}${u.sessions > 1 ? `, ${u.sessions} tabs` : ''}`}>{u.name.slice(0, 1).toUpperCase()}</li>)}
          </ul>
        </div>
      </div>
      {notice && <p className="notice" role="status">{notice}</p>}
      <div className="layout">
        <div className="columns">
          {columns.map((col) => {
            const all = columnCards(cards, col._id);
            const shown = all.filter(visible);
            return (
              <section key={col._id} className="column" onDragOver={(e) => canEdit && e.preventDefault()} onDrop={(e) => drop(e, col._id)} aria-labelledby={`col-${col._id}`}>
                <header>
                  <h2 id={`col-${col._id}`}>{col.name}</h2>
                  <span className="count">{all.length}</span>
                  {canEdit && (
                    <>
                      <button type="button" className="icon" aria-label={`Rename column ${col.name}`} onClick={() => renameColumn(col)}><PencilIcon /></button>
                      <button type="button" className="icon" aria-label={`Delete column ${col.name}`} onClick={() => deleteColumn(col)}><TrashIcon /></button>
                    </>
                  )}
                </header>
                {shown.map((c) => {
                  const pending = c._id.startsWith('tmp-');
                  const typers = typingOn(c._id);
                  return (
                    <button
                      type="button" key={c._id} className={`card${pending ? ' pending' : ''}`} draggable={canEdit && !pending}
                      onDragStart={(e) => e.dataTransfer.setData('text/plain', c._id)} onDragOver={(e) => canEdit && e.preventDefault()}
                      onDrop={(e) => drop(e, col._id, c._id)} onClick={() => !pending && setOpenCard(c._id)}
                    >
                      <span className="card-title">{c.title}</span>
                      {(PRIORITY[c.priority] || c.labels.length > 0 || c.dueDate || c.assigneeId) && (
                        <span className="meta">
                          {PRIORITY[c.priority] && <span className={`prio prio-${c.priority}`}>{PRIORITY[c.priority]}</span>}
                          {c.labels.map((l) => <span key={l} className="tag">{l}</span>)}
                          {c.dueDate && <span>Due {new Date(c.dueDate).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' })}</span>}
                          {c.assigneeId && <span className="assignee">{memberName(c.assigneeId)}</span>}
                        </span>
                      )}
                      {typers.length > 0 && <span className="typing">{typers.map((t) => t.name).join(', ')} editing</span>}
                    </button>
                  );
                })}
                {all.length === 0 && <p className="column-empty">{canEdit ? 'Drop a card here or add one below.' : 'Nothing here yet.'}</p>}
                {all.length > 0 && shown.length === 0 && <p className="column-empty">No cards match your filter.</p>}
                {canEdit && <AddCard column={col.name} onAdd={(t) => create(col._id, t)} />}
              </section>
            );
          })}
          {canEdit && (
            <form className="add-column" onSubmit={addColumn}>
              <label>New column<input name="name" placeholder="For example: Blocked" required maxLength={100} /></label>
              <button type="submit">Add column</button>
            </form>
          )}
        </div>
        <aside className="side">
          <Members user={user} boardId={boardId} role={role} members={members} invitations={invitations} setInvitations={setInvitations} notify={notify} onLeft={onClose} />
          <h2>Recent activity</h2>
          <ol className="activity">
            {activity.map((a) => (
              <li key={a._id}>
                <span><b>{a.actorName}</b> {describe(a)}</span>
                <time className="muted" dateTime={a.createdAt}>{new Date(a.createdAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</time>
              </li>
            ))}
          </ol>
        </aside>
      </div>
      {openCard && cards.byId[openCard] && (
        <CardModal
          key={openCard} card={cards.byId[openCard]} columns={columns} members={members} canEdit={canEdit}
          socket={socketRef.current} typers={typingOn(openCard)} mutate={mutate} move={move} onClose={() => setOpenCard(null)}
        />
      )}
    </div>
  );
}

function describe(a: Activity) {
  const m = a.meta as Record<string, string>;
  switch (a.action) {
    case 'card.created': return `added “${m.title}”`;
    case 'card.updated': return `edited ${(m.fields as unknown as string[])?.map((f) => f.replace('dueDate', 'due date')).join(', ')} on “${m.title}”`;
    case 'card.assigned': return `changed who owns “${m.title}”`;
    case 'card.moved': return `moved “${m.title}” from ${m.from} to ${m.to}`;
    case 'card.deleted': return `deleted “${m.title}”`;
    case 'comment.added': return `commented on “${m.title}”`;
    case 'member.added': return `added ${m.name} as ${m.role}`;
    case 'member.invited': return `sent an invitation as ${m.role}`;
    case 'member.joined': return `joined as ${m.role}`;
    case 'member.removed': return `removed ${m.name}`;
    case 'member.left': return 'left the board';
    case 'member.role_changed': return `made ${m.name} ${m.role}`;
    case 'board.created': return 'created the board';
    case 'board.renamed': return `renamed the board to “${m.name}”`;
    case 'column.created': return `added the column ${m.name}`;
    case 'column.renamed': return `renamed ${m.from} to ${m.name}`;
    case 'column.deleted': return `deleted the column ${m.name}`;
    default: return a.action;
  }
}

function AddCard({ column, onAdd }: { column: string; onAdd: (title: string) => void }) {
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const title = String(new FormData(e.currentTarget).get('title')).trim();
    if (title) onAdd(title);
    e.currentTarget.reset();
  };
  return (
    <form onSubmit={submit} className="add-card">
      <input name="title" placeholder="Add a card" aria-label={`Add a card to ${column}`} maxLength={200} />
    </form>
  );
}

function Members({ user, boardId, role, members, invitations, setInvitations, notify, onLeft }: {
  user: User; boardId: string; role: Role; members: Member[]; invitations: Invitation[];
  setInvitations: (i: Invitation[]) => void; notify: (m: string) => void; onLeft: () => void;
}) {
  const [shareLink, setShareLink] = useState('');
  const fail = (e: Error) => notify(e.message);
  const invite = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    try {
      const r = await api<{ status: 'added' | 'invited'; emailed?: boolean; link?: string; invitations?: Invitation[] }>(
        'POST', `/boards/${boardId}/members`, Object.fromEntries(new FormData(form)));
      form.reset();
      if (r.status === 'invited') {
        setInvitations(r.invitations ?? []);
        setShareLink(r.emailed ? '' : (r.link ?? ''));
        notify(r.emailed ? 'Invitation emailed.' : 'No email server is set up. Copy the link below and send it yourself.');
      }
    } catch (err) {
      fail(err as Error);
    }
  };
  const setRole = (userId: string, r: string) => api('PATCH', `/boards/${boardId}/members/${userId}`, { role: r }).catch(fail);
  const remove = (m: Member) => {
    const self = m.userId === user.id;
    if (!confirm(self ? 'Leave this board? You will need a new invitation to come back.' : `Remove ${m.name} from this board? Their cards become unassigned.`)) return;
    api('DELETE', `/boards/${boardId}/members/${m.userId}`).then(() => self && onLeft(), fail);
  };
  const revoke = (i: Invitation) => api<Invitation[]>('DELETE', `/boards/${boardId}/invitations/${i._id}`).then(setInvitations, fail);

  return (
    <>
      <h2>Members</h2>
      <ul className="members">
        {members.map((m) => (
          <li key={m.userId}>
            <span className="grow">{m.name}{m.userId === user.id && <span className="muted"> (you)</span>}</span>
            {role === 'owner' ? (
              <select aria-label={`Role for ${m.name}`} value={m.role} onChange={(e) => setRole(m.userId, e.target.value)}>
                <option value="owner">Owner</option><option value="editor">Editor</option><option value="viewer">Viewer</option>
              </select>
            ) : <span className="muted">{m.role}</span>}
            {(role === 'owner' || m.userId === user.id) && (
              <button type="button" className="icon" aria-label={m.userId === user.id ? 'Leave board' : `Remove ${m.name}`} onClick={() => remove(m)}><CrossIcon /></button>
            )}
          </li>
        ))}
      </ul>
      {role === 'owner' && (
        <>
          <form className="invite" onSubmit={invite}>
            <label className="grow">Invite by email<input name="email" type="email" required autoComplete="off" placeholder="name@example.com" /></label>
            <label>Role<select name="role" defaultValue="editor"><option value="editor">Editor</option><option value="viewer">Viewer</option></select></label>
            <button type="submit">Invite</button>
          </form>
          {shareLink && (
            <p className="share">
              <input readOnly value={shareLink} aria-label="Invitation link" onFocus={(e) => e.currentTarget.select()} />
              <button type="button" onClick={() => navigator.clipboard.writeText(shareLink).then(() => notify('Link copied.'))}>Copy link</button>
            </p>
          )}
          {invitations.length > 0 && (
            <>
              <h3>Waiting to join</h3>
              <ul className="members">
                {invitations.map((i) => (
                  <li key={i._id}>
                    <span className="grow">{i.email}</span>
                    <span className="muted">{i.role}</span>
                    <button type="button" className="icon" aria-label={`Cancel invitation for ${i.email}`} onClick={() => revoke(i)}><CrossIcon /></button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </>
  );
}

interface Comment { _id: string; cardId: string; authorName: string; content: string; createdAt: string }

function CardModal({ card, columns, members, canEdit, socket, typers, mutate, move, onClose }: {
  card: Card; columns: Column[]; members: Member[]; canEdit: boolean; socket: Socket | null; typers: Typing[];
  mutate: Mutate; move: (card: Card, columnId: string) => Promise<Ack>; onClose: () => void;
}) {
  const [base, setBase] = useState(card); // version the user started editing from
  const [comments, setComments] = useState<Comment[]>([]);
  const [saving, setSaving] = useState(false);
  const typingTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    dialog.current?.showModal();
    api<Comment[]>('GET', `/cards/${card._id}/comments`).then(setComments, () => {});
    const onComment = (c: Comment) => c.cardId === card._id && setComments((cs) => (cs.some((x) => x._id === c._id) ? cs : [...cs, c]));
    socket?.on('comment:new', onComment);
    return () => {
      socket?.off('comment:new', onComment);
      clearTimeout(typingTimer.current);
      socket?.emit('typing:stop', { boardId: card.boardId, cardId: card._id });
    };
  }, [card._id, card.boardId, socket]);

  const typed = () => {
    if (!typingTimer.current) socket?.emit('typing:start', { boardId: card.boardId, cardId: card._id });
    clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => {
      typingTimer.current = undefined;
      socket?.emit('typing:stop', { boardId: card.boardId, cardId: card._id });
    }, 2000);
  };

  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const form = {
      title: String(f.get('title')).trim(),
      description: String(f.get('description')),
      priority: String(f.get('priority')) as Card['priority'],
      assigneeId: String(f.get('assigneeId')) || null,
      labels: String(f.get('labels')).split(',').map((l) => l.trim()).filter(Boolean),
      dueDate: f.get('dueDate') ? new Date(`${f.get('dueDate')}T00:00:00Z`).toISOString() : null,
    };
    const changes = Object.fromEntries(Object.entries(form).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(base[k as keyof Card])));
    const columnId = String(f.get('columnId'));
    setSaving(true);
    let r: Ack = { ok: true, data: card };
    if (Object.keys(changes).length) {
      r = await mutate('card:update', { cardId: card._id, expectedVersion: base.version, changes }, undefined, { next: { ...card, ...changes }, prev: card });
    }
    if (r.ok && columnId !== card.columnId) r = await move(r.data as Card, columnId);
    setSaving(false);
    if (r.ok) onClose();
    else if (r.error?.card) setBase(r.error.card); // reload the form with the latest version
  };

  const remove = async () => {
    if (confirm(`Delete “${card.title}” and its comments?`) && (await mutate('card:delete', { cardId: card._id, expectedVersion: card.version })).ok) onClose();
  };

  const comment = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    api<Comment>('POST', `/cards/${card._id}/comments`, { content: new FormData(form).get('content') })
      .then((c) => { setComments((cs) => (cs.some((x) => x._id === c._id) ? cs : [...cs, c])); form.reset(); }, () => {});
  };

  return (
    <dialog ref={dialog} className="modal" onClose={onClose} aria-labelledby="card-heading">
      <h2 id="card-heading">{canEdit ? 'Edit card' : card.title}</h2>
      <form key={base.version} onSubmit={save} onInput={typed}>
        {card.version !== base.version && <p className="warn" role="alert">Someone else saved this card while you were editing. Close and reopen it to see their changes before saving yours.</p>}
        {typers.length > 0 && <p className="typing">{typers.map((t) => t.name).join(', ')} also editing</p>}
        <fieldset disabled={!canEdit}>
          <label>Title<input name="title" defaultValue={base.title} required maxLength={200} /></label>
          <label>Description<textarea name="description" defaultValue={base.description} rows={4} maxLength={5000} /></label>
          <div className="row">
            <label>Column<select name="columnId" defaultValue={base.columnId}>{columns.map((c) => <option key={c._id} value={c._id}>{c.name}</option>)}</select></label>
            <label>Priority<select name="priority" defaultValue={base.priority}><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
          </div>
          <div className="row">
            <label>Assignee<select name="assigneeId" defaultValue={base.assigneeId ?? ''}><option value="">Nobody</option>{members.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}</select></label>
            <label>Due date<input name="dueDate" type="date" defaultValue={base.dueDate?.slice(0, 10) ?? ''} /></label>
          </div>
          <label>Labels<input name="labels" defaultValue={base.labels.join(', ')} aria-describedby="labels-hint" /><span id="labels-hint" className="hint">Separate labels with commas</span></label>
        </fieldset>
        <div className="actions">
          {canEdit && <button type="button" className="quiet danger" onClick={remove}>Delete card</button>}
          <span className="grow" />
          <button type="button" onClick={onClose}>{canEdit ? 'Cancel' : 'Close'}</button>
          {canEdit && <button type="submit" className="primary" disabled={saving}>Save card</button>}
        </div>
      </form>
      <h3>Comments</h3>
      <ul className="comments">
        {comments.map((c) => (
          <li key={c._id}>
            <span><b>{c.authorName}</b> <time className="muted" dateTime={c.createdAt}>{new Date(c.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time></span>
            <p>{c.content}</p>
          </li>
        ))}
        {comments.length === 0 && <li className="muted">No comments yet.</li>}
      </ul>
      {canEdit && (
        <form className="inline" onSubmit={comment}>
          <label className="sr-only" htmlFor="comment">Write a comment</label>
          <input id="comment" name="content" className="grow" placeholder="Write a comment" required maxLength={2000} />
          <button type="submit">Post comment</button>
        </form>
      )}
    </dialog>
  );
}

const Svg = ({ d }: { d: string }) => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
);
const PencilIcon = () => <Svg d="M10.5 2.5l3 3L6 13H3v-3z" />;
const TrashIcon = () => <Svg d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5" />;
const CrossIcon = () => <Svg d="M4 4l8 8M12 4l-8 8" />;

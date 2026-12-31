// One project: the canvas with its top bar, comments and dialogs.
import { List, MessageCirclePlus, PanelLeftOpen, Unplug } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { AppConfig, PinTarget, Project, Thread, VersionMeta, VersionRef } from '../shared/types.ts';
import { api, pageUrl } from './api.ts';
import { openHome, openProject } from './App.tsx';
import { Canvas, type CanvasHandle, type Mode, type Pin } from './Canvas.tsx';
import { Compare } from './Compare.tsx';
import { ConnectDialog, PublishDialog } from './dialogs.tsx';
import { type Command, commandFor, isTyping } from './keys.ts';
import { Button, formatDay, IconButton, Menu, NewDot, notify, TopBar } from './kit.tsx';
import { copyLink, linkTo } from './links.ts';
import { useLive } from './live.ts';
import { MAIN_BOARD, Pages } from './Pages.tsx';
import type { Place } from './Search.tsx';
import { Sidebar } from './Sidebar.tsx';
import { nameTab } from './tabs.ts';
import { NewThreadCard, ThreadCard, type Unsent } from './Threads.tsx';

/** A pin that was dropped but has no saved comment yet. */
interface Draft {
  key: string;
  version: VersionRef;
  pageId: string;
  x: number;
  y: number;
  target: Promise<PinTarget | null>;
  sending?: boolean;
}

const replace = (threads: Thread[], thread: Thread) =>
  threads.some((t) => t.id === thread.id) ? threads.map((t) => (t.id === thread.id ? thread : t)) : [...threads, thread];

const versionName = (version: VersionMeta) => `v${version.number} · published ${formatDay(version.publishedAt)}`;

/** Comments being written, per project, so switching tabs loses nothing. */
const sessions = new Map<string, { unsent: Unsent; drafts: Draft[] }>();
function sessionOf(projectId: string) {
  const session = sessions.get(projectId) ?? { unsent: new Map(), drafts: [] };
  sessions.set(projectId, session);
  return session;
}

const PANEL = 'octopin.pages-hidden';

interface ReviewProps { config: AppConfig; projectId: string; version: VersionRef; board: string;
  /** Where the person asked to go, from the search or from a comment on another page. */
  goal: Place | null;
  onGo: (place: Place) => void;
  onSearch: () => void;
}

export function Review({ config, projectId, version, board: wantedBoard, goal, onGo, onSearch }: ReviewProps) {
  const project = useLive<Project>(
    `${projectId}/${version}`,
    () => api.project(projectId, version),
    (event) => event.type === 'project' && event.projectId === projectId,
  );
  const threads = useLive<Thread[]>(
    `${projectId}/${version}`,
    () => api.threads(projectId, version),
    (event) => event.type === 'threads' && event.projectId === projectId,
  );
  // While another version loads, the one on screen stays.
  const last = useRef<Project>(undefined);
  if (project.data) last.current = project.data;
  const shown = last.current;
  const list = threads.data ?? [];
  const boards = shown?.boards ?? [];
  const board = boards.includes(wantedBoard) ? wantedBoard : (boards[0] ?? '');
  const boardOf = (pageId: string) => shown?.pages.find((page) => page.id === pageId)?.board ?? '';
  const onBoard = shown?.pages.filter((page) => (page.board ?? '') === board) ?? [];

  const canvas = useRef<CanvasHandle>(null);
  const [session] = useState(() => sessionOf(projectId));
  const { unsent } = session;
  const [mode, setMode] = useState<Mode>('move');
  const [openPin, setOpenPin] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>(() => session.drafts.filter((d) => unsent.has(d.key)).map((d) => ({ ...d, sending: false })));
  session.drafts = drafts;
  const [panel, setPanel] = useState(() => localStorage.getItem(PANEL) === null);
  const [sidebar, setSidebar] = useState(false);
  const [dialog, setDialog] = useState<'publish' | 'connect' | null>(null);
  const [comparing, setComparing] = useState<{ pageId: string; thread?: Thread } | null>(null);

  useEffect(() => { document.title = shown ? `${shown.name} · Octopin` : 'Octopin'; }, [shown?.name]);
  useEffect(() => { if (shown) nameTab(projectId, shown.name); }, [shown?.name]);
  useEffect(() => setOpenPin(null), [version]);
  useEffect(() => { if (goal) openOnly(goal.thread?.id ?? null); }, [goal]);
  const startAt = useMemo(() => goal && { pageId: goal.pageId, pin: goal.thread && { x: goal.thread.x, y: goal.thread.y } }, [goal]);

  const showPanel = (show: boolean) => {
    setPanel(show);
    if (show) localStorage.removeItem(PANEL);
    else localStorage.setItem(PANEL, '1');
  };

  /** Opens another pin or none. New pins that were left without text go away. */
  const openOnly = (key: string | null) => {
    setDrafts((all) => all.filter((draft) => draft.key === key || draft.sending || unsent.has(draft.key)));
    setOpenPin(key);
  };

  const openBoard = (name: string) => {
    openOnly(null);
    openProject(projectId, version, name);
  };

  const changeMode = (next: Mode) => {
    if (mode === 'interact' && next !== 'interact') (document.activeElement as HTMLElement | null)?.blur();
    if (next !== 'comment') openOnly(null);
    setMode(next);
  };

  // ---- Keyboard ----

  const run = (command: Command) => {
    if (command === 'move' || command === 'comment' || command === 'interact') return changeMode(command);
    if (command === 'panel') return showPanel(!panel);
    if (command === 'search') return onSearch();
    if (command !== 'escape') return canvas.current?.command(command);
    if (openPin) {
      unsent.delete(openPin);
      openOnly(null);
    } else {
      changeMode('move');
    }
  };
  const runLatest = useRef(run);
  runLatest.current = run;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.isComposing || document.querySelector('dialog[open]')) return;
      const command = commandFor({ key: event.key, code: event.code, shift: event.shiftKey, meta: event.metaKey || event.ctrlKey });
      if (!command || command === 'search') return; // The search is the same everywhere, see App.
      const zooms = command.startsWith('zoom');
      if (isTyping(event.target) && !zooms && command !== 'escape') return;
      // Otherwise Cmd + would also zoom the interface.
      if (zooms || command === 'panel') event.preventDefault();
      runLatest.current(command);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // ---- Changes: shown at once, undone with a message when the save fails ----

  const failed = (what: string) => () => notify(`${what} Nothing was changed.`);

  const movePage = (pageId: string, to: { x: number; y: number }) => {
    const apply = (data: Project) => ({ ...data, pages: data.pages.map((p) => (p.id === pageId ? { ...p, ...to } : p)) });
    project.live
      .change(apply, () => api.movePage(projectId, pageId, to), apply)
      .catch(failed('The frame could not be moved.'));
  };

  const sendDraft = async (draft: Draft, body: string) => {
    const setSending = (sending: boolean) =>
      setDrafts((all) => all.map((d) => (d.key === draft.key ? { ...d, sending } : d)));
    setSending(true);
    setOpenPin(null);
    const { pageId, x, y } = draft;
    const now = new Date().toISOString();
    const optimistic: Thread = {
      id: draft.key, number: 0, version: draft.version, pageId, x, y, target: null, author: config.me, body,
      status: 'open', resolvedBy: null, createdAt: now, updatedAt: now, replies: [],
    };
    try {
      await threads.live.change(
        (all) => [...all, optimistic],
        async () => api.createThread(projectId, { version: draft.version, pageId, x, y, body, target: await draft.target }),
        replace,
      );
      setDrafts((all) => all.filter((d) => d.key !== draft.key));
    } catch (error) {
      setSending(false);
      throw error;
    }
  };

  const reply = (thread: Thread, body: string) => {
    const createdAt = new Date().toISOString();
    const optimistic = { id: crypto.randomUUID(), author: config.me, body, createdAt };
    return threads.live.change(
      (all) => all.map((t) => (t.id === thread.id ? { ...t, replies: [...t.replies, optimistic] } : t)),
      () => api.reply(projectId, thread.id, body),
      replace,
    );
  };

  const setStatus = (thread: Thread, status: Thread['status']) => {
    if (status === 'resolved') openOnly(null);
    threads.live
      .change(
        (all) => replace(all, { ...thread, status, resolvedBy: status === 'resolved' ? config.me : null }),
        () => api.setStatus(projectId, thread.id, status),
        replace,
      )
      .catch(failed(status === 'resolved' ? 'The comment could not be resolved.' : 'The comment could not be reopened.'));
  };

  /** Without a message when it fails: the mark stays, and goes the next time. */
  const markSeen = (some: Thread[]) => {
    for (const { id } of some) {
      const seen = (all: Thread[]) => all.map((t) => (t.id === id ? { ...t, unread: undefined } : t));
      threads.live.change(seen, () => api.markSeen(projectId, id), replace).catch(() => {});
    }
  };
  const opened = list.find((thread) => thread.id === openPin);
  useEffect(() => { if (opened?.unread) markSeen([opened]); }, [opened?.id, opened?.unread]);

  const remove = (thread: Thread) => {
    const without = (all: Thread[]) => all.filter((t) => t.id !== thread.id);
    unsent.delete(thread.id);
    openOnly(null);
    threads.live
      .change(without, () => api.deleteThread(projectId, thread.id), without)
      .catch(failed('The comment could not be deleted.'));
  };

  const publish = async (label: string, carryOpen: boolean) => {
    const made = await api.publish(projectId, label, carryOpen);
    setDialog(null);
    void project.live.reload();
    void threads.live.reload();
    notify(`v${made.number} is published.`, { label: 'Open it', run: () => openProject(projectId, made.number, board) });
    return made;
  };

  // ---- What is on the canvas ----

  const openDraft = drafts.find((draft) => draft.key === openPin);
  const pins: Pin[] = [
    ...list
      .filter((thread) => thread.status === 'open' || thread.unread || thread.id === openPin)
      .map((t): Pin => ({
        key: t.id, pageId: t.pageId, x: t.x, y: t.y, author: t.author,
        label: `Comment ${t.number || ''} by ${t.author.name}${t.unread ? `, ${t.status === 'resolved' ? 'done' : 'answered'} by Claude` : ''}`,
        mark: t.unread ? (t.status === 'resolved' ? 'done' : 'new') : undefined,
      })),
    ...drafts
      .filter((draft) => draft.version === version && !draft.sending)
      .map((d) => ({ key: d.key, pageId: d.pageId, x: d.x, y: d.y, author: config.me, label: 'Comment not sent yet' })),
  ];
  const card = opened ? (
    <ThreadCard
      thread={opened}
      unsent={unsent}
      onReply={(body) => reply(opened, body)}
      onStatus={(status) => setStatus(opened, status)}
      onDelete={() => remove(opened)}
      onCompare={wasWorkedOn(opened) ? () => setComparing({ pageId: opened.pageId, thread: opened }) : undefined}
      onCopyLink={() => void copyLink(linkTo(config, projectId, opened.version, { comment: String(opened.number) }), `comment #${opened.number}`)}
      onClose={() => openOnly(null)}
    />
  ) : openDraft ? (
    <NewThreadCard id={openDraft.key} unsent={unsent} onSend={(body) => sendDraft(openDraft, body)} onEscape={() => openOnly(null)} />
  ) : null;

  const dropPin = (pageId: string, at: { x: number; y: number }) => {
    const draft: Draft = { key: crypto.randomUUID(), version, pageId, ...at, target: canvas.current!.locate(pageId, at) };
    openOnly(null);
    setDrafts((all) => [...all, draft]);
    setOpenPin(draft.key);
  };

  const unreadCount = list.filter((thread) => thread.unread).length;
  const openCount = list.filter((thread) => thread.status === 'open').length;
  const isDraft = version === 'draft';
  const versions = [...(shown?.versions ?? [])].sort((a, b) => b.number - a.number);
  const current = versions.find((v) => v.number === version);

  return (
    <div className="flex h-full flex-col">
      <TopBar
        left={
          <>
            {!panel && (
              <IconButton label="Show pages (Cmd/Ctrl + \)" onClick={() => showPanel(true)}><PanelLeftOpen size={16} /></IconButton>
            )}
            <h1 dir="auto" className="truncate px-1 font-semibold">{shown?.name}</h1>
            {!panel && boards.length > 1 && (
              <Menu
                label="Page"
                align="left"
                button={board || MAIN_BOARD}
                items={boards.map((name) => ({
                  key: name, label: name || MAIN_BOARD, selected: name === board, onSelect: () => openBoard(name),
                }))}
              />
            )}
          </>
        }
        center={
          shown && (
            <Menu
              label="Version"
              button={current ? versionName(current) : isDraft ? 'Draft' : `v${version}`}
              items={[
                { key: 'draft', label: 'Draft', selected: isDraft, onSelect: () => openProject(projectId, 'draft', board) },
                ...versions.map((v) => ({
                  key: String(v.number),
                  label: versionName(v),
                  detail: v.label,
                  selected: v.number === version,
                  onSelect: () => openProject(projectId, v.number, board),
                })),
              ]}
            />
          )
        }
        right={
          <>
            <Button
              look={mode === 'comment' ? 'primary' : 'outline'}
              aria-pressed={mode === 'comment'}
              title="Add a comment (C)"
              disabled={!shown?.pages.length}
              onClick={() => changeMode(mode === 'comment' ? 'move' : 'comment')}
            >
              <MessageCirclePlus size={16} /> Comment
            </Button>
            <IconButton
              label={`Comments, ${openCount} open${unreadCount ? `, ${unreadCount} new` : ''}`}
              aria-pressed={sidebar}
              className={`h-8 gap-1.5 px-2 ${sidebar ? 'bg-hover' : ''}`}
              onClick={() => setSidebar(!sidebar)}
            >
              <List size={17} />
              {openCount > 0 && <span className="font-medium">{openCount}</span>}
              <NewDot count={unreadCount} />
            </IconButton>
            <Button onClick={() => setDialog('connect')}><Unplug size={15} /> Connect Claude</Button>
            {isDraft && (
              <Button look="primary" disabled={!shown?.pages.length} onClick={() => setDialog('publish')}>Publish</Button>
            )}
          </>
        }
      />
      <div className="relative flex min-h-0 flex-1">
        {panel && shown && (
          <Pages
            boards={boards}
            board={board}
            pages={shown.pages}
            threads={list}
            onBoard={(name) => name !== board && openBoard(name)}
            onFrame={(page) => canvas.current?.showFrame(page.id)}
            onCompare={(page) => setComparing({ pageId: page.id })}
            onCopyLink={(name, page) => void (page
              ? copyLink(linkTo(config, projectId, version, { frame: page.id }), page.name)
              : copyLink(linkTo(config, projectId, version, { board: name }), name || MAIN_BOARD))}
            onClose={() => showPanel(false)}
          />
        )}
        <Canvas
          key={board}
          id={`${projectId}/${board}`}
          ref={canvas}
          pages={onBoard}
          startAt={startAt}
          srcOf={(page) => pageUrl(config, projectId, shown!.version, page)}
          canMove={isDraft}
          mode={mode}
          pins={pins}
          openPin={openPin}
          card={card}
          onMode={changeMode}
          onKey={(press) => {
            const command = commandFor(press);
            if (command) run(command);
          }}
          onOpenPin={openOnly}
          onDropPin={dropPin}
          onMovePage={movePage}
          onCopyLink={(pageId) => {
            const page = onBoard.find((p) => p.id === pageId);
            if (page) void copyLink(linkTo(config, projectId, version, { frame: page.id }), page.name);
          }}
        />
        {mode === 'interact' && (
          <div className="pointer-events-none absolute inset-x-0 bottom-5 z-20 flex justify-center">
            <Button look="outline" className="appear pointer-events-auto border-0 shadow-float" onClick={() => changeMode('move')}>
              Using the frames <span className="font-normal text-muted">Esc to stop</span>
            </Button>
          </div>
        )}
        {mode === 'comment' && !openPin && (
          <div role="status" className="pointer-events-none absolute inset-x-0 bottom-5 z-20 flex justify-center">
            <span className="appear rounded-ui bg-raised px-3 py-[7px] font-medium shadow-float">
              Click where you want the comment <span className="font-normal text-muted">Esc to stop</span>
            </span>
          </div>
        )}
        {!shown && project.error && (
          <Centered>
            <p role="alert">{project.error.message}</p>
            <Button look="outline" onClick={openHome}>All projects</Button>
          </Centered>
        )}
        {shown?.pages.length === 0 && (
          <Centered>
            <p>
              No frames yet. Connect Claude and ask for one, or put an HTML file in{' '}
              <span className="select-text">{config.libraryLabel}/{shown.folder}/pages</span>.
            </p>
            <Button look="outline" onClick={() => setDialog('connect')}>Connect Claude</Button>
          </Centered>
        )}
        {sidebar && shown && (
          <Sidebar
            threads={list}
            pages={shown.pages}
            openPin={openPin}
            onSelect={(thread) => {
              const place = { projectId, version, board: boardOf(thread.pageId), pageId: thread.pageId, thread };
              if (place.board !== board) return onGo(place);
              openOnly(thread.id);
              canvas.current?.showPin(thread);
            }}
            onSeen={markSeen}
            onClose={() => setSidebar(false)}
          />
        )}
      </div>
      {dialog === 'publish' && (
        <PublishDialog next={(versions[0]?.number ?? 0) + 1} openCount={openCount} onPublish={publish} onClose={() => setDialog(null)} />
      )}
      {comparing && <Compare config={config} projectId={projectId} {...comparing} onClose={() => setComparing(null)} />}
      {dialog === 'connect' && <ConnectDialog mcp={config.mcp} onClose={() => setDialog(null)} />}
    </div>
  );
}

/** Claude did something about it, so there may be a change to look at. */
const wasWorkedOn = (thread: Thread) =>
  thread.before !== undefined && (thread.status === 'resolved' || thread.replies.some((r) => r.author.kind === 'ai'));

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-4 p-8 text-center text-muted [&>*]:pointer-events-auto [&>p]:max-w-md">
      {children}
    </div>
  );
}

import { FolderInput, FolderOpen, FolderPlus, Inbox, LayoutGrid, Plus } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { AppConfig, Author, Group, ProjectSummary, SyncStatus } from '../shared/types.ts';
import { api } from './api.ts';
import { openProject } from './App.tsx';
import { Button, Dialog, formatAgo, IconButton, inputClass, NewDot, notify, OctopinLogo, TopBar, useSave } from './kit.tsx';
import { useLive } from './live.ts';

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** What the home page shows: every project, one project folder, or the projects in none. */
type Shown = { kind: 'all' } | { kind: 'none' } | { kind: 'group'; id: string };
const SHOWN_KEY = 'octopin.home.shown';
const DRAG_TYPE = 'application/x-octopin-project';

function savedShown(): Shown {
  try {
    const shown = JSON.parse(localStorage.getItem(SHOWN_KEY) ?? '') as Shown;
    return shown && ['all', 'none', 'group'].includes(shown.kind) ? shown : { kind: 'all' };
  } catch {
    return { kind: 'all' };
  }
}

export function Home({ config, onMe }: { config: AppConfig; onMe: (me: Author) => void }) {
  const { data: projects, error } = useLive('projects', api.projects, () => true);
  const { data: groups } = useLive('groups', api.groups, (event) => event.type === 'projects');
  const [dialog, setDialog] = useState<'project' | 'name' | 'folder' | { move: ProjectSummary } | null>(null);
  const [shownState, setShownState] = useState<Shown>(savedShown);
  useEffect(() => { document.title = 'Octopin'; }, []);

  // A folder that is gone shows everything instead.
  const shown: Shown = shownState.kind === 'group' && groups && !groups.some((g) => g.id === shownState.id) ? { kind: 'all' } : shownState;
  const show = (next: Shown) => {
    setShownState(next);
    localStorage.setItem(SHOWN_KEY, JSON.stringify(next));
  };
  const group = shown.kind === 'group' ? groups?.find((g) => g.id === shown.id) : undefined;
  const inGroup = (id: string) => projects?.filter((p) => p.group === id) ?? [];
  const loose = projects?.filter((p) => !p.group || !groups?.some((g) => g.id === p.group)) ?? [];

  const move = async (projectId: string, to: string) => {
    const project = projects?.find((p) => p.id === projectId);
    if (!project || project.group === to) return;
    try {
      await api.moveProject(projectId, to);
      const target = groups?.find((g) => g.id === to);
      notify(target ? `Moved "${project.name}" to ${target.name}` : `"${project.name}" is in no folder now`);
    } catch (reason) {
      notify((reason as Error).message);
    }
  };

  const card = (project: ProjectSummary) => (
    <ProjectCard key={project.id} project={project} onMove={() => setDialog({ move: project })} />
  );

  return (
    <div className="flex h-full flex-col">
      <TopBar
        left={<h1 className="flex items-center gap-2 truncate px-1 font-semibold"><OctopinLogo />Octopin</h1>}
        right={
          <Button look="primary" onClick={() => setDialog('project')}>
            <Plus size={15} /> New project
          </Button>
        }
      />
      <div className="flex min-h-0 flex-1">
        <nav aria-label="Project folders" className="flex w-60 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-line bg-surface p-2">
          <SideItem
            icon={<LayoutGrid size={16} className="text-muted" />}
            label="All projects"
            count={projects?.length}
            active={shown.kind === 'all'}
            onClick={() => show({ kind: 'all' })}
          />
          <div className="mt-4 mb-1 flex items-center justify-between pr-0.5 pl-2.5">
            <span className="text-[12px] font-medium text-muted">Folders</span>
            <IconButton label="New folder" onClick={() => setDialog('folder')}>
              <FolderPlus size={15} />
            </IconButton>
          </div>
          {groups?.map((g) => (
            <SideItem
              key={g.id}
              icon={<GroupLogo group={g} />}
              label={g.name}
              count={inGroup(g.id).length}
              active={shown.kind === 'group' && shown.id === g.id}
              onClick={() => show({ kind: 'group', id: g.id })}
              onDropProject={(id) => void move(id, g.id)}
            />
          ))}
          {groups?.length === 0 && <p className="px-2.5 py-1 text-muted">No folders yet.</p>}
          {loose.length > 0 && (
            <SideItem
              icon={<Inbox size={16} className="text-muted" />}
              label="No folder"
              count={loose.length}
              active={shown.kind === 'none'}
              onClick={() => show({ kind: 'none' })}
              onDropProject={(id) => void move(id, '')}
            />
          )}
          <div className="mt-auto space-y-2 px-2.5 pt-6 pb-1 text-muted">
            <p className="flex min-w-0 items-center gap-1.5" title="The library folder on this computer">
              <FolderOpen size={14} className="shrink-0" />
              <span className="truncate select-text">{config.libraryLabel}</span>
            </p>
            <SyncLine />
            <button type="button" className="block max-w-full truncate rounded hover:text-ink hover:underline" onClick={() => setDialog('name')}>
              Commenting as <span dir="auto" className="font-medium text-ink">{config.me.name}</span>
            </button>
          </div>
        </nav>
        <main className="min-w-0 flex-1 overflow-y-auto bg-canvas">
          <div className="mx-auto max-w-[1040px] p-8">
            {error && !projects && <p role="alert">{error.message}</p>}
            {projects?.length === 0 && (
              <p className="py-24 text-center text-muted">
                No projects yet. Make one here, or put a project folder in the library.
              </p>
            )}
            {projects && projects.length > 0 && shown.kind === 'all' && (
              <>
                {groups?.filter((g) => inGroup(g.id).length).map((g) => (
                  <Section key={g.id} title={g.name} icon={<GroupLogo group={g} />} onOpen={() => show({ kind: 'group', id: g.id })}>
                    {inGroup(g.id).map(card)}
                  </Section>
                ))}
                {loose.length > 0 && (
                  <Section title="No folder" icon={<Inbox size={18} className="text-muted" />} onOpen={() => show({ kind: 'none' })}>
                    {loose.map(card)}
                  </Section>
                )}
              </>
            )}
            {projects && shown.kind === 'none' && (
              <Section title="No folder" icon={<Inbox size={18} className="text-muted" />} big>{loose.map(card)}</Section>
            )}
            {projects && group && (
              <Section title={group.name} icon={<GroupLogo group={group} size="size-8" />} big>
                {inGroup(group.id).map(card)}
                {inGroup(group.id).length === 0 && (
                  <li className="col-span-full py-16 text-center text-muted">
                    This folder is empty. Make a project here, or drag one onto the folder in the sidebar.
                  </li>
                )}
              </Section>
            )}
          </div>
        </main>
      </div>
      {dialog === 'project' && (
        <NameDialog
          title={group ? `New project in ${group.name}` : 'New project'}
          label="Project name"
          action="Create"
          onClose={() => setDialog(null)}
          onSave={async (name) => openProject((await api.createProject(name, group?.id ?? '')).id)}
        />
      )}
      {dialog === 'folder' && (
        <NameDialog
          title="New folder"
          label="Folder name, for example the product"
          action="Create"
          onClose={() => setDialog(null)}
          onSave={async (name) => {
            const made = await api.createGroup(name);
            show({ kind: 'group', id: made.id });
            setDialog(null);
          }}
        />
      )}
      {dialog === 'name' && (
        <NameDialog
          title="Your name"
          label="Shown on your comments"
          action="Save"
          value={config.me.name}
          onClose={() => setDialog(null)}
          onSave={async (name) => {
            onMe(await api.renameMe(name));
            setDialog(null);
          }}
        />
      )}
      {dialog && typeof dialog === 'object' && (
        <Dialog title={`Move "${dialog.move.name}"`} onClose={() => setDialog(null)}>
          <ul className="max-h-[50vh] space-y-0.5 overflow-y-auto">
            {groups?.map((g) => (
              <li key={g.id}>
                <SideItem
                  icon={<GroupLogo group={g} />}
                  label={g.name}
                  active={dialog.move.group === g.id}
                  onClick={() => { void move(dialog.move.id, g.id); setDialog(null); }}
                />
              </li>
            ))}
            <li>
              <SideItem
                icon={<Inbox size={16} className="text-muted" />}
                label="No folder"
                active={!dialog.move.group}
                onClick={() => { void move(dialog.move.id, ''); setDialog(null); }}
              />
            </li>
          </ul>
        </Dialog>
      )}
    </div>
  );
}

/** A folder's logo, or its first letter on a colour of its own when it has none. */
export function GroupLogo({ group, size = 'size-5' }: { group: Group; size?: string }) {
  const [broken, setBroken] = useState(false);
  if (group.logo && !broken) {
    return (
      <img
        src={`/api/groups/${encodeURIComponent(group.id)}/logo?rev=${group.logoRev}`}
        alt=""
        className={`${size} shrink-0 rounded-[5px] object-contain`}
        onError={() => setBroken(true)}
      />
    );
  }
  const hue = [...group.name].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 360;
  return (
    <span
      aria-hidden="true"
      className={`${size} inline-flex shrink-0 items-center justify-center rounded-[5px] text-[11px] font-semibold text-white`}
      style={{ background: `hsl(${hue} 55% 42%)` }}
    >
      {[...group.name][0]?.toUpperCase()}
    </span>
  );
}

function SideItem(props: {
  icon: ReactNode; label: string; count?: number; active: boolean; onClick: () => void; onDropProject?: (projectId: string) => void;
}) {
  const [over, setOver] = useState(false);
  const accepts = (event: React.DragEvent) => props.onDropProject && event.dataTransfer.types.includes(DRAG_TYPE);
  return (
    <button
      type="button"
      onClick={props.onClick}
      aria-current={props.active ? 'page' : undefined}
      onDragOver={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        setOver(false);
        const id = event.dataTransfer.getData(DRAG_TYPE);
        if (id && props.onDropProject) {
          event.preventDefault();
          props.onDropProject(id);
        }
      }}
      className={`flex h-9 w-full items-center gap-2.5 rounded-ui px-2.5 text-left ${
        over ? 'bg-accent/25 ring-1 ring-accent-text' : props.active ? 'bg-press font-medium' : 'hover:bg-hover'
      }`}
    >
      {props.icon}
      <span dir="auto" className="min-w-0 flex-1 truncate">{props.label}</span>
      {props.count !== undefined && <span className="text-muted tabular-nums">{props.count}</span>}
    </button>
  );
}

function Section({ title, icon, big, onOpen, children }: { title: string; icon: ReactNode; big?: boolean; onOpen?: () => void; children: ReactNode }) {
  const heading = (
    <span className="flex items-center gap-2.5">
      {icon}
      <span dir="auto" className={big ? 'text-[20px] font-semibold' : 'text-[15px] font-semibold'}>{title}</span>
    </span>
  );
  return (
    <section className="mb-9">
      <h2 className="mb-3">
        {onOpen ? <button type="button" className="rounded-ui hover:underline" onClick={onOpen}>{heading}</button> : heading}
      </h2>
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-4">{children}</ul>
    </section>
  );
}

function ProjectCard({ project, onMove }: { project: ProjectSummary; onMove: () => void }) {
  return (
    <li className="group relative">
      <button
        type="button"
        draggable
        onDragStart={(event) => {
          event.dataTransfer.setData(DRAG_TYPE, project.id);
          event.dataTransfer.effectAllowed = 'move';
        }}
        onClick={() => openProject(project.id)}
        className="flex h-32 w-full flex-col rounded-ui border border-line bg-raised p-4 text-left hover:border-muted"
      >
        <span dir="auto" className="line-clamp-2 w-full pr-7 text-[15px] leading-5 font-semibold">
          {project.name}
        </span>
        <span className="mt-auto flex w-full items-center justify-between text-muted">
          <span>{count(project.pageCount, 'frame')}</span>
          <span>{formatAgo(project.updatedAt)}</span>
        </span>
        <span className="flex w-full items-center justify-between">
          <span className={project.openThreads ? 'font-medium text-accent-text' : 'text-muted'}>
            {project.openThreads ? count(project.openThreads, 'open comment') : 'No open comments'}
          </span>
          {project.unreadThreads > 0 && (
            <span className="flex items-center gap-1.5 font-medium text-new">{project.unreadThreads} new <NewDot count={project.unreadThreads} /></span>
          )}
        </span>
      </button>
      <IconButton label="Move to folder" className="absolute top-2.5 right-2.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100" onClick={onMove}>
        <FolderInput size={15} />
      </IconButton>
    </li>
  );
}

function NameDialog(props: {
  title: string; label: string; action: string; value?: string; onClose: () => void; onSave: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState(props.value ?? '');
  const { busy, submit, problem } = useSave(() => props.onSave(name.trim()));
  return (
    <Dialog title={props.title} onClose={props.onClose}>
      <form onSubmit={submit}>
        <label className="block">
          <span className="mb-1.5 block text-muted">{props.label}</span>
          <input data-first dir="auto" maxLength={80} className={inputClass} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        {problem}
        <div className="mt-5 flex justify-end gap-2">
          <Button onClick={props.onClose}>Cancel</Button>
          <Button type="submit" look="primary" disabled={!name.trim() || busy}>{props.action}</Button>
        </div>
      </form>
    </Dialog>
  );
}

/** How the copy on the server is doing. Nothing when this Octopin has no server copy. */
function SyncLine() {
  const [sync, setSync] = useState<SyncStatus | null>(null);
  useEffect(() => {
    let live = true;
    const look = () => api.sync().then((s) => live && setSync(s), () => live && setSync(null));
    void look();
    const timer = setInterval(look, 5000);
    return () => { live = false; clearInterval(timer); };
  }, []);
  if (!sync || sync.state === 'off') return null;
  const server = sync.server ?? 'the server';
  const [color, text] = {
    ok: ['bg-emerald-500', `Synced with ${server}`],
    working: ['bg-amber-400', `Syncing with ${server}${sync.pending ? ` · ${sync.pending} left` : ''}`],
    offline: ['bg-zinc-500', `${server} is offline · changes wait here`],
    paused: ['bg-red-500', 'Sync paused'],
    error: ['bg-red-500', 'Sync problem'],
  }[sync.state];
  const when = sync.lastOk ? `Last synced ${new Date(sync.lastOk).toLocaleTimeString()}` : 'Not synced yet';
  return (
    <p className="flex min-w-0 items-center gap-1.5" title={[when, sync.message, sync.conflicts ? `${sync.conflicts} files changed on both sides: this computer's copy was kept` : ''].filter(Boolean).join('\n')}>
      <span className={`ml-[3px] size-2 shrink-0 rounded-full ${color}`} />
      <span className="truncate">{text}</span>
    </p>
  );
}

// Quick search over everything in the library: projects, pages, frames and comments.
import { FileText, Folder, Frame as FrameIcon, MessageCircle, Search as SearchIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Project, Thread, VersionRef } from '../shared/types.ts';
import { api } from './api.ts';
import { Modal } from './kit.tsx';
import { MAIN_BOARD } from './Pages.tsx';
import { type Found, find, type Kind } from './find.ts';

/** Somewhere in the library: a project, a page in it, a frame, or a comment. */
export interface Place { projectId: string; version: VersionRef; board: string; pageId?: string; thread?: Thread }

const ICONS = { project: Folder, page: FileText, frame: FrameIcon, comment: MessageCircle } satisfies Record<Kind, unknown>;

/** Reads every project once; on this computer that takes no noticeable time. */
async function readAll(): Promise<Found<Place>[]> {
  const projects = await api.projects();
  const all = await Promise.all(projects.map(async ({ id }) => {
    try {
      const project = await api.project(id, 'draft');
      const latest = project.versions.at(-1)?.number;
      const published = latest === undefined ? null : await api.project(id, latest);
      const [drafts, rest] = await Promise.all([api.threads(id, 'draft'), published ? api.threads(id, published.version) : []]);
      return [...itemsOf(project), ...commentsOf(project, drafts), ...(published ? commentsOf(published, rest) : [])];
    } catch {
      return []; // One project that cannot be read does not stop the search.
    }
  }));
  return all.flat();
}

function itemsOf(project: Project): Found<Place>[] {
  const at = { projectId: project.id, version: project.version };
  return [
    { kind: 'project', group: project.id, text: project.name, detail: '', place: { ...at, board: project.boards[0] ?? '' } },
    ...(project.boards.length > 1 ? project.boards : []).map((board): Found<Place> => ({
      kind: 'page', group: project.id, text: board || MAIN_BOARD, detail: project.name, place: { ...at, board },
    })),
    ...project.pages.map((page): Found<Place> => ({
      kind: 'frame', group: project.id, text: page.name, detail: [page.board, project.name].filter(Boolean).join(' · '),
      place: { ...at, board: page.board ?? '', pageId: page.id },
    })),
  ];
}

function commentsOf(project: Project, threads: Thread[]): Found<Place>[] {
  return threads.map((thread) => {
    const page = project.pages.find((p) => p.id === thread.pageId);
    const state = [thread.status === 'resolved' && 'resolved', project.version !== 'draft' && `v${project.version}`];
    return {
      kind: 'comment', group: project.id, text: thread.body, more: `#${thread.number} ${thread.replies.map((r) => r.body).join('\n')}`,
      detail: [`#${thread.number}`, ...state, page?.name, project.name].filter(Boolean).join(' · '),
      place: { projectId: project.id, version: project.version, board: page?.board ?? '', pageId: thread.pageId, thread },
    };
  });
}

export function Search({ current, onPick, onClose }: { current: string | undefined; onPick: (place: Place) => void; onClose: () => void }) {
  const [items, setItems] = useState<Found<Place>[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [words, setWords] = useState('');
  const [active, setActive] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => { readAll().then(setItems, () => setFailed(true)); }, []);

  const found = useMemo(() => find(items ?? [], words, current), [items, words, current]);
  useEffect(() => { list.current?.children[active]?.scrollIntoView({ block: 'nearest' }); }, [active]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step && found.length) {
      event.preventDefault();
      setActive((active + step + found.length) % found.length);
    } else if (event.key === 'Enter' && found[active]) {
      event.preventDefault();
      onPick(found[active].place);
    }
  };

  return (
    <Modal label="Search" onClose={onClose} className="mt-[12vh] w-[600px] max-w-[calc(100vw-32px)] overflow-hidden">
      <div className="flex h-12 items-center gap-2.5 border-b border-line px-4">
        <SearchIcon size={16} className="shrink-0 text-muted" />
        <input
          data-first
          dir="auto"
          role="combobox"
          aria-label="Search"
          aria-expanded={found.length > 0}
          aria-controls="found"
          aria-activedescendant={found[active] ? `found-${active}` : undefined}
          placeholder="Project, page, frame or comment"
          value={words}
          onChange={(event) => {
            setWords(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          className="h-full min-w-0 flex-1 text-[15px] outline-none select-text placeholder:text-muted"
        />
      </div>
      <ul ref={list} id="found" role="listbox" aria-label="Results" className="max-h-[min(420px,56vh)] overflow-y-auto p-1.5">
        {found.map((item, index) => {
          const Icon = ICONS[item.kind];
          return (
            <li
              key={index}
              id={`found-${index}`}
              role="option"
              aria-selected={index === active}
              onPointerMove={() => index !== active && setActive(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(item.place)}
              className={`flex h-9 cursor-pointer items-center gap-2.5 rounded-md px-2.5 ${index === active ? 'bg-hover' : ''}`}
            >
              <Icon size={15} aria-label={item.kind} className="shrink-0 text-muted" />
              <bdi className="min-w-0 shrink-[1] truncate">{item.text}</bdi>
              <span className="ml-auto max-w-[55%] shrink-[2] truncate text-muted">{item.detail}</span>
            </li>
          );
        })}
      </ul>
      {found.length === 0 && (
        <p role="status" className="px-4 pt-3 pb-5 text-center text-muted">
          {failed ? 'The library could not be read.' : items ? 'Nothing found.' : 'Reading the library…'}
        </p>
      )}
    </Modal>
  );
}

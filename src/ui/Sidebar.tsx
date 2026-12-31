import { CheckCheck, X } from 'lucide-react';
import { useState } from 'react';
import type { PageMeta, Thread } from '../shared/types.ts';
import { Avatar, formatAgo, IconButton, NewDot, Segmented } from './kit.tsx';

interface SidebarProps {
  threads: Thread[];
  pages: PageMeta[];
  openPin: string | null;
  onSelect: (thread: Thread) => void;
  onSeen: (threads: Thread[]) => void;
  onClose: () => void;
}

/** What was done about a comment, readable without opening it. */
const lastReply = (thread: Thread) => thread.replies.at(-1);

export function Sidebar({ threads, pages, openPin, onSelect, onSeen, onClose }: SidebarProps) {
  const [picked, setPicked] = useState<Thread['status'] | 'new'>(() => (threads.some((thread) => thread.unread) ? 'new' : 'open'));
  const [pageId, setPageId] = useState('');
  const onPage = threads.filter((thread) => !pageId || thread.pageId === pageId);
  const unread = onPage.filter((thread) => thread.unread);
  // The one being read is no longer new, but stays until the next one is opened.
  const isNew = (thread: Thread) => thread.unread || thread.id === openPin;
  const status = picked === 'new' && !onPage.some(isNew) ? 'open' : picked;
  const listed = onPage
    .filter((thread) => (status === 'new' ? isNew(thread) : thread.status === status))
    .sort((a, b) => (status === 'new' ? b.updatedAt.localeCompare(a.updatedAt) : b.number - a.number));
  const pageName = (id: string) => pages.find((page) => page.id === id)?.name ?? id;

  return (
    <aside aria-label="Comments" className="flex w-80 shrink-0 flex-col border-l border-line bg-surface">
      <div className="flex h-11 items-center gap-0.5 pr-2 pl-4">
        <h2 className="font-semibold">Comments</h2>
        {pages.length > 1 && (
          <select
            aria-label="Frame"
            value={pageId}
            onChange={(event) => {
              setPageId(event.target.value);
              event.target.blur();
            }}
            className="mx-1.5 h-7 min-w-0 truncate text-muted rounded-ui px-1 hover:bg-hover"
          >
            <option value="">All frames</option>
            {pages.map((page) => <option key={page.id} value={page.id}>{page.name}</option>)}
          </select>
        )}
        <span className="ml-auto" />
        {unread.length > 0 && (
          <IconButton label="Mark all as seen" onClick={() => onSeen(unread)}><CheckCheck size={17} /></IconButton>
        )}
        <IconButton label="Close comments" onClick={onClose}><X size={17} /></IconButton>
      </div>
      <div className="flex border-b border-line px-4 pb-3">
        <Segmented
          label="Status"
          value={status}
          options={[
            ...(unread.length || status === 'new' ? [{ value: 'new' as const, label: `New ${unread.length}` }] : []),
            { value: 'open', label: `Open ${onPage.filter((thread) => thread.status === 'open').length}` },
            { value: 'resolved', label: `Resolved ${onPage.filter((thread) => thread.status === 'resolved').length}` },
          ]}
          onChange={setPicked}
        />
      </div>
      <ul className="flex-1 overflow-y-auto">
        {listed.map((thread) => (
          <li key={thread.id}>
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelect(thread)}
              className={`flex w-full gap-2.5 px-4 py-3 text-left -outline-offset-2 ${openPin === thread.id ? 'bg-accent/20' : 'hover:bg-raised'}`}
            >
              <Avatar author={thread.author} />
              <span className="min-w-0 flex-1 pt-[3px]">
                <span className="flex gap-2">
                  <span dir="auto" className="truncate font-semibold">{thread.author.name}</span>
                  <span className="ml-auto flex shrink-0 items-center gap-1.5 text-muted">
                    {formatAgo(thread.createdAt)}<NewDot count={thread.unread ? 1 : 0} />
                  </span>
                </span>
                <span dir="auto" className="my-0.5 line-clamp-3 text-start break-words">{thread.body}</span>
                {lastReply(thread) && (
                  <span dir="auto" className="my-0.5 line-clamp-2 border-s-2 border-line ps-2 text-start break-words text-muted">
                    <span className="font-medium text-ink/85">{lastReply(thread)!.author.name}:</span> {lastReply(thread)!.body}
                  </span>
                )}
                <span className="block truncate text-muted">
                  {thread.number > 0 && `#${thread.number} · `}{status === 'new' && thread.status === 'resolved' && 'resolved · '}{pageName(thread.pageId)}
                  {thread.replies.length > 0 && ` · ${thread.replies.length} ${thread.replies.length === 1 ? 'reply' : 'replies'}`}
                </span>
              </span>
            </button>
          </li>
        ))}
        {listed.length === 0 && (
          <li className="px-4 py-10 text-center text-muted">
            {status === 'open' ? 'No open comments. Press Comment, then click a frame.' : 'Nothing resolved yet.'}
          </li>
        )}
      </ul>
    </aside>
  );
}

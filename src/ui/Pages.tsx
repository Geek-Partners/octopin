// The panel on the left: the pages of a project and the frames on the open one.
// In the code and in MCP a page is called a board, and a frame a page.
import { Link2, PanelLeftClose, SquareSplitHorizontal } from 'lucide-react';
import type { PageMeta, Thread } from '../shared/types.ts';
import { FileTag, IconButton, NewDot } from './kit.tsx';

/** What people see for the frames that are on no page of their own. */
export const MAIN_BOARD = 'Main';

interface PagesProps {
  boards: string[];
  board: string;
  /** The frames of the whole project. */
  pages: PageMeta[];
  threads: Thread[];
  onBoard: (name: string) => void;
  onFrame: (page: PageMeta) => void;
  onCompare: (page: PageMeta) => void;
  /** Copies a link to a page (a board) or, with a frame, to that frame. */
  onCopyLink: (board: string, page?: PageMeta) => void;
  onClose: () => void;
}

export function Pages({ boards, board, pages, threads, onBoard, onFrame, onCompare, onCopyLink, onClose }: PagesProps) {
  const marks = (of: (thread: Thread) => boolean) => {
    const mine = threads.filter(of);
    return { comments: mine.filter((thread) => thread.status === 'open').length, unread: mine.filter((thread) => thread.unread).length };
  };
  const boardOf = new Map(pages.map((page) => [page.id, page.board ?? '']));
  const frames = pages.filter((page) => (page.board ?? '') === board).sort((a, b) => a.y - b.y || a.x - b.x);

  return (
    <aside aria-label="Pages and frames" className="flex w-60 shrink-0 flex-col border-r border-line bg-surface">
      <div className="flex h-11 shrink-0 items-center pr-2 pl-4">
        <h2 className="mr-auto font-semibold">Pages</h2>
        <IconButton label="Hide pages (Cmd/Ctrl + \)" onClick={onClose}><PanelLeftClose size={16} /></IconButton>
      </div>
      {/* Both lists get the height they need; when that is too much, both give way. */}
      <ul className="overflow-y-auto px-2 pb-2" style={{ minHeight: Math.min(boards.length * 32 + 8, 96) }}>
        {(boards.length ? boards : ['']).map((name) => (
          <Row
            key={name}
            name={name || MAIN_BOARD}
            selected={name === board}
            {...marks((thread) => boardOf.get(thread.pageId) === name)}
            onClick={() => onBoard(name)}
            onCopyLink={() => onCopyLink(name)}
          />
        ))}
      </ul>
      <h2 className="flex h-10 shrink-0 items-center border-t border-line px-4 font-semibold">Frames</h2>
      <ul className="min-h-24 flex-auto overflow-y-auto px-2 pb-2">
        {frames.map((page) => (
          <Row
            key={page.id}
            name={page.name}
            file={page.file}
            {...marks((thread) => thread.pageId === page.id)}
            onClick={() => onFrame(page)}
            onCompare={() => onCompare(page)}
            onCopyLink={() => onCopyLink(board, page)}
          />
        ))}
        {frames.length === 0 && <li className="px-2 py-1 text-muted">None yet</li>}
      </ul>
    </aside>
  );
}

interface RowProps {
  name: string; file?: string; selected?: boolean; comments: number; unread: number;
  onClick: () => void; onCompare?: () => void; onCopyLink: () => void;
}

/** A right click copies the link too, as the quickest way. */
function Row({ name, file, selected, comments, unread, onClick, onCompare, onCopyLink }: RowProps) {
  return (
    <li
      onContextMenu={(event) => { event.preventDefault(); onCopyLink(); }}
      className={`group flex h-8 items-center rounded-md ${selected ? 'bg-hover font-medium' : 'text-ink/85 hover:bg-raised'}`}
    >
      <button
        type="button"
        aria-current={selected ? 'page' : undefined}
        title={name}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onClick}
        className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left"
      >
        {/* Left to right also in Hebrew, so page numbers stand in one column. */}
        <span className="mr-auto truncate">{name}</span>
        {file && <FileTag file={file} />}
        <NewDot count={unread} />
        {comments > 0 && (
          <span aria-label={`${comments} open ${comments === 1 ? 'comment' : 'comments'}`} className="shrink-0 text-xs font-medium text-accent-text">
            {comments}
          </span>
        )}
      </button>
      <span className="mr-0.5 hidden group-focus-within:flex group-hover:flex">
        <IconButton label={`Copy link to ${name}`} onClick={onCopyLink}><Link2 size={15} /></IconButton>
        {onCompare && <IconButton label={`Before and after: ${name}`} onClick={onCompare}><SquareSplitHorizontal size={15} /></IconButton>}
      </span>
    </li>
  );
}

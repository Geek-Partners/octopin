// The floating card of a pin: the conversation, or the first message of a new one.
import { ArrowUp, CircleCheck, Link2, SquareSplitHorizontal, Trash2, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Author, Thread } from '../shared/types.ts';
import { Avatar, Button, formatAgo, IconButton, notify } from './kit.tsx';

/** Text not sent yet, per pin, so closing a card loses nothing. */
export type Unsent = Map<string, string>;

interface ComposerProps {
  id: string;
  unsent: Unsent;
  placeholder: string;
  /** Rejects when the save failed; the text then comes back. */
  onSend: (body: string) => Promise<unknown>;
  onEscape: () => void;
}

function Composer({ id, unsent, placeholder, onSend, onEscape }: ComposerProps) {
  const [text, setText] = useState(unsent.get(id) ?? '');
  const [failed, setFailed] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const { length } = field.current!.value;
    field.current!.focus({ preventScroll: true });
    field.current!.setSelectionRange(length, length);
    return () => { mounted.current = false; };
  }, []);

  useLayoutEffect(() => {
    field.current!.style.height = '0';
    field.current!.style.height = `${Math.min(field.current!.scrollHeight, 160)}px`;
  }, [text]);

  const update = (value: string) => {
    setText(value);
    if (value) unsent.set(id, value);
    else unsent.delete(id);
  };

  const send = async () => {
    const body = text.trim();
    if (!body) return;
    setFailed(false);
    update('');
    try {
      await onSend(body);
    } catch {
      const since = unsent.get(id);
      update(since ? `${body}\n${since}` : body);
      setFailed(true);
      if (!mounted.current) notify('Your comment was not saved. The text is still in its card.');
    }
  };

  return (
    <div>
      <div className="flex items-end gap-1.5 rounded-ui border border-line p-1 focus-within:border-accent-text">
        <textarea
          ref={field}
          dir="auto"
          rows={1}
          aria-label={placeholder}
          placeholder={placeholder}
          value={text}
          onChange={(event) => update(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void send();
            } else if (event.key === 'Escape') {
              event.stopPropagation();
              unsent.delete(id);
              onEscape();
            }
          }}
          className="min-w-0 flex-1 resize-none px-2 py-[5px] leading-[18px] outline-none select-text placeholder:text-muted"
        />
        <button
          type="button"
          aria-label="Send"
          title="Send (Enter)"
          disabled={!text.trim()}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void send()}
          className="flex size-7 shrink-0 items-center justify-center rounded-md bg-accent text-white hover:bg-accent-dark disabled:bg-hover disabled:text-muted"
        >
          <ArrowUp size={16} />
        </button>
      </div>
      {failed && <p role="alert" className="mt-1.5 px-1 text-danger-text">Not saved. Press Enter to try again.</p>}
    </div>
  );
}

const cardClass = 'appear rounded-xl bg-raised shadow-float';

export function NewThreadCard(props: Omit<ComposerProps, 'placeholder'>) {
  return (
    <div className={`${cardClass} p-2`} role="dialog" aria-label="New comment">
      <Composer {...props} placeholder="Add a comment" />
    </div>
  );
}

function Message({ author, at, body }: { author: Author; at: string; body: string }) {
  return (
    <div className="flex gap-2.5">
      <Avatar author={author} />
      <div className="min-w-0 flex-1 pt-[3px]">
        <div className="flex gap-2">
          <span dir="auto" className="truncate font-semibold">{author.name}</span>
          <time dateTime={at} className="shrink-0 text-muted">{formatAgo(at)}</time>
        </div>
        <p dir="auto" className="mt-0.5 break-words whitespace-pre-wrap select-text">{body}</p>
      </div>
    </div>
  );
}

interface ThreadCardProps {
  thread: Thread;
  unsent: Unsent;
  onReply: (body: string) => Promise<unknown>;
  onStatus: (status: Thread['status']) => void;
  onDelete: () => void;
  /** Missing when there is no earlier state to show. */
  onCompare?: () => void;
  onCopyLink: () => void;
  onClose: () => void;
}

export function ThreadCard({ thread, unsent, onReply, onStatus, onDelete, onCompare, onCopyLink, onClose }: ThreadCardProps) {
  const [deleting, setDeleting] = useState(false);
  const messages = useRef<HTMLDivElement>(null);
  const resolved = thread.status === 'resolved';

  useLayoutEffect(() => {
    messages.current!.scrollTop = messages.current!.scrollHeight;
  }, [thread.replies.length]);

  return (
    <div className={cardClass} role="dialog" aria-label={`Comment ${thread.number}`}>
      <div className="flex h-10 items-center gap-0.5 border-b border-line pr-1.5 pl-3.5">
        {deleting ? (
          <>
            <span className="mr-auto">Delete this comment?</span>
            <Button className="h-7 px-2" onClick={() => setDeleting(false)}>Cancel</Button>
            <Button className="h-7 px-2" look="danger" onClick={onDelete}>Delete</Button>
          </>
        ) : (
          <>
            <span className="mr-auto text-muted">
              #{thread.number}
              {resolved && ` · resolved${thread.resolvedBy ? ` by ${thread.resolvedBy.name}` : ''}`}
            </span>
            <IconButton
              label={resolved ? 'Reopen' : 'Resolve'}
              aria-pressed={resolved}
              className={resolved ? 'text-accent-text!' : ''}
              onClick={() => onStatus(resolved ? 'open' : 'resolved')}
            >
              <CircleCheck size={17} />
            </IconButton>
            <IconButton label="Copy link to this comment" onClick={onCopyLink}><Link2 size={16} /></IconButton>
            <IconButton label="Delete" onClick={() => setDeleting(true)}><Trash2 size={16} /></IconButton>
            <IconButton label="Close" onClick={onClose}><X size={17} /></IconButton>
          </>
        )}
      </div>
      <div ref={messages} className="flex max-h-[min(360px,45vh)] flex-col gap-3.5 overflow-y-auto overscroll-contain px-3.5 py-3">
        <Message author={thread.author} at={thread.createdAt} body={thread.body} />
        {thread.replies.map((reply) => (
          <Message key={reply.id} author={reply.author} at={reply.createdAt} body={reply.body} />
        ))}
      </div>
      {onCompare && (
        <div className="px-3.5 pb-3">
          <Button look="outline" className="w-full" onClick={onCompare}><SquareSplitHorizontal size={15} /> Before and after</Button>
        </div>
      )}
      <div className="p-2 pt-0">
        <Composer id={thread.id} unsent={unsent} placeholder="Reply" onSend={onReply} onEscape={onClose} />
      </div>
    </div>
  );
}

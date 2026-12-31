// The few shared building blocks of the UI.
import { Check, ChevronDown, X } from 'lucide-react';
import {
  type ButtonHTMLAttributes, type ReactNode, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore,
} from 'react';
import type { Author } from '../shared/types.ts';
import logo from './logo.svg';

declare global {
  interface Window {
    /** Set by the desktop app only. */
    octopin?: { platform: string };
  }
}

export const onMac = navigator.platform.startsWith('Mac');
/** The macOS window: our top edge holds the traffic lights and moves the window. */
export const noTitleBar = window.octopin?.platform === 'darwin';

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement>;

/** A mouse click does not take focus, so Space and the canvas keys keep working after it. */
const keepFocus = (event: React.MouseEvent) => event.preventDefault();

const LOOKS = {
  primary: 'bg-accent text-white hover:bg-accent-dark',
  plain: 'hover:bg-hover active:bg-press',
  outline: 'border border-line bg-raised hover:bg-hover active:bg-press',
  danger: 'bg-danger text-white hover:brightness-90',
};

export function Button({ look = 'plain', className = '', ...props }: ButtonProps & { look?: keyof typeof LOOKS }) {
  return (
    <button
      type="button"
      onMouseDown={keepFocus}
      className={`inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-ui px-3 font-medium whitespace-nowrap disabled:opacity-40 ${LOOKS[look]} ${className}`}
      {...props}
    />
  );
}

export function IconButton({ label, className = '', ...props }: ButtonProps & { label: string }) {
  return (
    <button
      type="button"
      onMouseDown={keepFocus}
      aria-label={label}
      title={label}
      className={`inline-flex h-7 min-w-7 shrink-0 items-center justify-center rounded-md px-1.5 text-ink/85 hover:bg-hover active:bg-press ${className}`}
      {...props}
    />
  );
}

export function TopBar({ left, center, right }: { left: ReactNode; center?: ReactNode; right?: ReactNode }) {
  return (
    <header
      className="relative z-10 grid h-12 shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 border-b border-line bg-surface px-3"
    >
      <div className="flex min-w-0 items-center gap-1.5">{left}</div>
      <div>{center}</div>
      <div className="flex items-center justify-end gap-1.5">{right}</div>
    </header>
  );
}

const initials = (name: string) =>
  name.trim().split(/\s+/).slice(0, 2).map((word) => [...word][0] ?? '').join('').toUpperCase() || '?';

const avatarColor = (author: Author) => (author.kind === 'ai' ? 'bg-neutral-600' : 'bg-accent');

export function Avatar({ author }: { author: Author }) {
  return (
    <span
      aria-hidden
      className={`inline-flex size-6 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-white ${avatarColor(author)}`}
    >
      {initials(author.name)}
    </span>
  );
}

/** Round with one pointed corner; the tip, bottom left, is the exact spot of the comment. */
export function PinShape({ author, active, mark }: { author: Author; active: boolean; mark?: Mark }) {
  return (
    <span
      className={`relative flex size-7 items-center justify-center rounded-full rounded-bl-none border-2 border-white text-[10px] font-semibold text-white shadow-[0_1px_4px_rgb(0_0_0/0.3)] ${avatarColor(author)} ${active ? 'ring-2 ring-accent' : ''}`}
    >
      {initials(author.name)}
      {mark && (
        <span className="absolute -top-2 -right-2 flex size-4 items-center justify-center rounded-full border-2 border-white bg-new text-black">
          {mark === 'done' && <Check size={9} strokeWidth={4} />}
        </span>
      )}
    </span>
  );
}

/** On a pin: Claude answered, or Claude closed the comment. */
export type Mark = 'new' | 'done';

/** Says that something here was not looked at yet. */
export function NewDot({ count }: { count: number }) {
  return count > 0 && <span role="img" aria-label={`${count} new`} title={`${count} new from Claude`} className="size-2 shrink-0 rounded-full bg-new" />;
}

/** A few choices beside each other, one of them on. */
export function Segmented<T extends string>(props: {
  label: string; value: T; options: { value: T; label: string }[]; onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={props.label} className="flex shrink-0 rounded-ui bg-canvas p-0.5">
      {props.options.map(({ value, label }) => (
        <button
          key={value}
          type="button"
          aria-pressed={props.value === value}
          onMouseDown={keepFocus}
          onClick={() => props.onChange(value)}
          className={`h-6 rounded-md px-2.5 whitespace-nowrap ${props.value === value ? 'bg-press font-medium' : 'text-muted hover:text-ink'}`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** A window over the app. Esc and a click beside it close it. */
export function Modal({ label, onClose, className, children }: { label: string; onClose: () => void; className: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    // React's autoFocus runs before the dialog is open, so the first field is marked instead.
    dialog.querySelector<HTMLElement>('[data-first]')?.focus();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={label}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => event.target === ref.current && onClose()}
      className={`appear m-auto rounded-xl bg-raised text-ink shadow-float ${className}`}
    >
      {children}
    </dialog>
  );
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <Modal label={title} onClose={onClose} className="w-[420px] max-w-[calc(100vw-32px)]">
      <div className="p-5">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-[15px] font-semibold">{title}</h2>
          <IconButton label="Close" className="-mr-1.5" onClick={onClose}>
            <X size={16} />
          </IconButton>
        </div>
        {children}
      </div>
    </Modal>
  );
}

export const inputClass =
  'h-9 w-full rounded-ui border border-line bg-canvas px-3 outline-none select-text placeholder:text-muted focus:border-accent-text focus:ring-1 focus:ring-accent-text';

/** Runs a save for a form: busy while it runs, says what went wrong if it fails. */
export function useSave(save: () => Promise<unknown>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await save();
    } catch (reason) {
      setError((reason as Error).message);
      setBusy(false);
    }
  };
  return { busy, submit, problem: error && <p role="alert" className="mt-3 text-danger-text">{error}</p> };
}

export interface MenuItem { key: string; label: string; detail?: string; selected: boolean; onSelect: () => void }

export function Menu({ label, button, items, align = 'center' }: { label: string; button: string; items: MenuItem[]; align?: 'center' | 'left' }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>('[aria-checked=true]')?.focus();
    const outside = (event: PointerEvent) => !root.current?.contains(event.target as Node) && setOpen(false);
    window.addEventListener('pointerdown', outside, true);
    return () => window.removeEventListener('pointerdown', outside, true);
  }, [open]);

  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!open) return;
    event.stopPropagation();
    if (event.key === 'Escape') event.preventDefault(); // Closes the menu, not the window it is in.
    if (event.key === 'Escape' || event.key === 'Tab') return close();
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const all = [...root.current!.querySelectorAll<HTMLElement>('[role=menuitemradio]')];
    all[(all.indexOf(document.activeElement as HTMLElement) + step + all.length) % all.length]?.focus();
  };

  return (
    <div ref={root} className="relative" onKeyDown={onKeyDown}>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${label}: ${button}`}
        onMouseDown={keepFocus}
        onClick={() => setOpen(!open)}
        className={`flex h-8 items-center gap-1 rounded-ui pr-2 pl-3 font-medium whitespace-nowrap hover:bg-hover ${open ? 'bg-hover' : ''}`}
      >
        <span dir="auto" className="max-w-52 truncate">{button}</span>
        <ChevronDown size={14} className="shrink-0 text-muted" />
      </button>
      {open && (
        <div
          role="menu"
          aria-label={label}
          className={`appear absolute top-10 max-h-[60vh] w-64 overflow-y-auto rounded-ui bg-raised p-1 shadow-float ${align === 'left' ? 'left-0' : 'left-1/2 -translate-x-1/2'}`}
        >
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitemradio"
              aria-checked={item.selected}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
              className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-hover focus:bg-hover"
            >
              <Check size={14} className={`mt-0.5 shrink-0 ${item.selected ? '' : 'invisible'}`} />
              <span className="min-w-0">
                <span dir="auto" className="block truncate">{item.label}</span>
                {item.detail && <span dir="auto" className="block truncate text-muted">{item.detail}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ---- One short message at the bottom of the window ----

interface Notice { text: string; action?: { label: string; run: () => void } }
let notice: Notice | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
const noticeListeners = new Set<() => void>();

export function notify(text: string, action?: Notice['action']) {
  setNotice({ text, action });
  clearTimeout(timer);
  timer = setTimeout(() => setNotice(null), 6000);
}

function setNotice(next: Notice | null) {
  notice = next;
  for (const listener of noticeListeners) listener();
}

export function Notices({ offline }: { offline: boolean }) {
  const current = useSyncExternalStore(
    (changed) => {
      noticeListeners.add(changed);
      return () => void noticeListeners.delete(changed);
    },
    () => notice,
  );
  const shown = offline ? { text: 'Octopin is not answering. Trying again…' } : current;
  return (
    <div aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-5 z-30 flex justify-center">
      {shown && (
        <div className="appear pointer-events-auto flex min-h-10 items-center gap-3 rounded-ui bg-ink px-4 text-canvas shadow-float">
          {shown.text}
          {'action' in shown && shown.action && (
            <button
              type="button"
              className="-mr-1 rounded px-1 font-semibold outline-offset-2 hover:underline"
              onClick={() => {
                shown.action?.run();
                setNotice(null);
              }}
            >
              {shown.action.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ---- Dates ----

const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
const dayAndYear = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

export function formatDay(iso: string) {
  const date = new Date(iso);
  return (date.getFullYear() === new Date().getFullYear() ? day : dayAndYear).format(date);
}

const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });

/** "14:32" today, else "12 Dec, 14:32". */
export function formatWhen(iso: string) {
  const date = new Date(iso);
  const today = date.toDateString() === new Date().toDateString();
  return today ? time.format(date) : `${formatDay(iso)}, ${time.format(date)}`;
}

export function formatAgo(iso: string) {
  const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
  return formatDay(iso);
}

/** Octopin's octopus, whose head is the comment pin. The same drawing as build/icon.svg. */
export function OctopinLogo({ className = 'size-6' }: { className?: string }) {
  return <img src={logo} alt="" draggable={false} className={className} />;
}

/** Marks a frame that is a picture file, such as PNG or SVG, not HTML. */
export function FileTag({ file }: { file: string }) {
  return (
    <span title={`A ${file.split('.').pop()!.toUpperCase()} file: ${file}`} className="shrink-0 rounded-[3px] bg-press px-1 text-[10px] leading-4 font-semibold text-ink/80">
      {file.split('.').pop()!.toUpperCase()}
    </span>
  );
}

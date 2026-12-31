import { House, Search, X } from 'lucide-react';
import { useEffect } from 'react';
import { openHome } from './App.tsx';
import { api } from './api.ts';
import { NewDot, noTitleBar, onMac } from './kit.tsx';
import { useLive } from './live.ts';
import { closeTab, stepTab, useTabs } from './tabs.ts';

const keepFocus = (event: React.MouseEvent) => event.preventDefault();

/** The top edge of the window: home, and a tab for every open project. */
export function TabBar({ current, onSearch }: { current: string | undefined; onSearch: () => void }) {
  const tabs = useTabs();
  const { data: projects } = useLive('projects', api.projects, (event) => event.type === 'projects');
  const searchLabel = `Search (${onMac ? 'Cmd' : 'Ctrl'}+K)`;

  useEffect(() => {
    // In a browser this key belongs to the browser, and never gets here.
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.key !== 'Tab' || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      stepTab(current, event.shiftKey ? -1 : 1);
    };
    // From the menu of the desktop app. Left alone at home, where it closes the window.
    const onClose = (event: Event) => {
      if (!current) return;
      event.preventDefault();
      closeTab(current, current);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('close-tab', onClose);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('close-tab', onClose);
    };
  }, [current]);

  return (
    <nav
      aria-label="Open projects"
      className={`drag-window flex h-10 shrink-0 items-center gap-1 border-b border-line bg-canvas pr-3 ${noTitleBar ? 'pl-[82px]' : 'pl-2'}`}
    >
      <button
        type="button"
        aria-label="All projects"
        title="All projects"
        aria-current={current === undefined ? 'page' : undefined}
        onMouseDown={keepFocus}
        onClick={openHome}
        className={`flex h-7 w-9 shrink-0 items-center justify-center rounded-md ${current === undefined ? 'bg-hover' : 'text-muted hover:bg-raised hover:text-ink'}`}
      >
        <House size={15} />
      </button>
      {tabs.map((tab) => {
        const active = tab.id === current;
        return (
          <div
            key={tab.id}
            className={`group flex h-7 max-w-56 min-w-16 items-center rounded-md ${active ? 'bg-hover' : 'text-muted hover:bg-raised hover:text-ink'}`}
          >
            <button
              type="button"
              aria-current={active ? 'page' : undefined}
              title={tab.name}
              onMouseDown={keepFocus}
              onClick={() => { location.hash = tab.hash; }}
              onAuxClick={(event) => event.button === 1 && closeTab(tab.id, current)}
              className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md pl-3 text-left"
            >
              <span className="truncate">{tab.name || '…'}</span>
              <NewDot count={projects?.find((project) => project.id === tab.id)?.unreadThreads ?? 0} />
            </button>
            <button
              type="button"
              aria-label={`Close ${tab.name}`}
              onMouseDown={keepFocus}
              onClick={() => closeTab(tab.id, current)}
              className={`mx-1 flex size-5 shrink-0 items-center justify-center rounded hover:bg-press focus-visible:opacity-100 ${active ? '' : 'opacity-0 group-hover:opacity-100'}`}
            >
              <X size={13} />
            </button>
          </div>
        );
      })}
      <button
        type="button"
        aria-label={searchLabel}
        title={searchLabel}
        onMouseDown={keepFocus}
        onClick={onSearch}
        className="ml-auto flex h-7 w-9 shrink-0 items-center justify-center rounded-md text-muted hover:bg-raised hover:text-ink"
      >
        <Search size={15} />
      </button>
    </nav>
  );
}

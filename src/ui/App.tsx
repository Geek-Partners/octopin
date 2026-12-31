import { useEffect, useState, useSyncExternalStore } from 'react';
import type { AppConfig, VersionRef } from '../shared/types.ts';
import { api } from './api.ts';
import { Home } from './Home.tsx';
import { commandFor } from './keys.ts';
import { Notices } from './kit.tsx';
import { connectEvents, useOnline } from './live.ts';
import { Review } from './Review.tsx';
import { type Place, Search } from './Search.tsx';
import { TabBar } from './TabBar.tsx';
import { visitTab } from './tabs.ts';

/**
 * Addresses: #/ is home, #/p/<project> the draft, #/p/<project>/<n> a published version, each with ?board=<name>.
 * A link from Claude can add &frame=<page id> or &comment=<number>: the app finds its board, goes there, and
 * then keeps only the plain address, so a tab or a reload does not jump back to it.
 */
export const openHome = () => { location.hash = '#/'; };
const hashOf = (id: string, version: VersionRef, board: string) =>
  `#/p/${encodeURIComponent(id)}${version === 'draft' ? '' : `/${version}`}${board && `?board=${encodeURIComponent(board)}`}`;
export const openProject = (id: string, version: VersionRef = 'draft', board = '') => { location.hash = hashOf(id, version, board); };

function useRoute() {
  const hash = useSyncExternalStore(
    (changed) => {
      window.addEventListener('hashchange', changed);
      return () => window.removeEventListener('hashchange', changed);
    },
    () => location.hash,
  );
  const match = hash.match(/^#\/p\/([^/?]+)(?:\/(\d+))?(?:\?(.*))?$/);
  if (!match) return null;
  const query = new URLSearchParams(match[3] ?? '');
  const id = decodeURIComponent(match[1]!);
  const version: VersionRef = match[2] ? Number(match[2]) : 'draft';
  const board = query.get('board') ?? '';
  return { raw: hash, hash: hashOf(id, version, board), id, version, board, frame: query.get('frame'), comment: query.get('comment') };
}

/** Where a link to a frame or a comment leads: its board, the frame, and the comment. Null when it is not there. */
async function placeOf(route: NonNullable<ReturnType<typeof useRoute>>): Promise<Place | null> {
  const { id, version } = route;
  if (route.comment) {
    const wanted = route.comment.replace(/^#/, '');
    const thread = (await api.threads(id, version)).find((t) => String(t.number) === wanted || t.id === wanted);
    if (!thread) return null;
    const page = (await api.project(id, version)).pages.find((p) => p.id === thread.pageId);
    return { projectId: id, version, board: page?.board ?? route.board, pageId: thread.pageId, thread };
  }
  const page = (await api.project(id, version)).pages.find((p) => p.id.toLowerCase() === route.frame!.toLowerCase());
  return page ? { projectId: id, version, board: page.board ?? '', pageId: page.id } : null;
}

export function App() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [failed, setFailed] = useState(false);
  const route = useRoute();
  const online = useOnline();
  const [searching, setSearching] = useState(false);
  /** Counts only at its own address, and is over once the person goes elsewhere. */
  const [goal, setGoal] = useState<Place | null>(null);
  const goalHash = goal && hashOf(goal.projectId, goal.version, goal.board);
  const go = (place: Place) => {
    setSearching(false);
    setGoal({ ...place });
    openProject(place.projectId, place.version, place.board);
  };

  useEffect(connectEvents, []);
  useEffect(() => {
    if (route && (route.frame || route.comment)) {
      let stale = false;
      void placeOf(route).catch(() => null).then((place) => {
        if (stale) return;
        const plain = place ? hashOf(place.projectId, place.version, place.board) : route.hash;
        history.replaceState(null, '', plain);
        if (place) setGoal(place);
        else window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      return () => { stale = true; };
    }
    if (route) visitTab(route.id, route.hash);
    if (route?.hash !== goalHash) setGoal(null);
  }, [route?.raw]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey) return;
      if (commandFor({ key: event.key, code: event.code, shift: event.shiftKey, meta: event.metaKey || event.ctrlKey }) !== 'search') return;
      event.preventDefault();
      setSearching((open) => !open && !document.querySelector('dialog[open]'));
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  useEffect(() => {
    if (config) return;
    const load = () => api.config().then(setConfig, () => setFailed(true));
    void load();
    const retry = setInterval(load, 2000);
    return () => clearInterval(retry);
  }, [config]);

  return (
    <div className="flex h-full flex-col">
      <TabBar current={route?.id} onSearch={() => setSearching(true)} />
      <div className="min-h-0 flex-1">
        {config &&
          (route ? (
            <Review
              key={route.id}
              config={config}
              projectId={route.id}
              version={route.version}
              board={route.board}
              goal={goalHash === route.hash ? goal : null}
              onGo={go}
              onSearch={() => setSearching(true)}
            />
          ) : (
            <Home config={config} onMe={(me) => setConfig({ ...config, me })} />
          ))}
      </div>
      {searching && <Search current={route?.id} onPick={go} onClose={() => setSearching(false)} />}
      <Notices offline={!online || (!config && failed)} />
    </div>
  );
}

// The open projects, as tabs. Each remembers its last address, so it opens where it was left.
import { useSyncExternalStore } from 'react';

export interface Tab { id: string; name: string; hash: string }

const KEY = 'octopin.tabs';
const listeners = new Set<() => void>();
let tabs: Tab[] = load();

function load(): Tab[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(saved)
      ? saved.filter((t): t is Tab => [t?.id, t?.name, t?.hash].every((value) => typeof value === 'string'))
      : [];
  } catch {
    return [];
  }
}

function save(next: Tab[]) {
  tabs = next;
  localStorage.setItem(KEY, JSON.stringify(tabs));
  for (const listener of listeners) listener();
}

export const useTabs = () =>
  useSyncExternalStore(
    (changed) => {
      listeners.add(changed);
      return () => void listeners.delete(changed);
    },
    () => tabs,
  );

/** Opens a tab for the project, or moves its tab to this address. */
export function visitTab(id: string, hash: string) {
  const known = tabs.find((tab) => tab.id === id);
  if (known?.hash === hash) return;
  save(known ? tabs.map((tab) => (tab === known ? { ...tab, hash } : tab)) : [...tabs, { id, name: '', hash }]);
}

export function nameTab(id: string, name: string) {
  if (tabs.some((tab) => tab.id === id && tab.name !== name)) save(tabs.map((tab) => (tab.id === id ? { ...tab, name } : tab)));
}

/** Closes a tab. When it is the one on screen, its neighbour takes over, or home when it was the last. */
export function closeTab(id: string, current: string | undefined) {
  const index = tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return;
  save(tabs.filter((tab) => tab.id !== id));
  if (id === current) location.hash = (tabs[index] ?? tabs[index - 1])?.hash ?? '#/';
}

/** One tab on or back, around the ends. From home it starts at the first or the last. */
export function stepTab(current: string | undefined, step: 1 | -1) {
  if (!tabs.length) return;
  const index = tabs.findIndex((tab) => tab.id === current);
  const next = index < 0 ? (step > 0 ? 0 : tabs.length - 1) : (index + step + tabs.length) % tabs.length;
  location.hash = tabs[next]!.hash;
}

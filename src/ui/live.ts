// Server data that stays fresh: optimistic changes on top of the last answer, reloaded on server events.
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { ServerEvent } from '../shared/types.ts';

export interface Snapshot<T> { data?: T; error?: Error }

/**
 * Holds the server's last answer and the changes still on their way to it. What people see is
 * the answer with those changes applied, so a failed change undoes itself.
 */
export class Live<T> {
  private base?: T;
  private error?: Error;
  private pending: Array<(data: T) => T> = [];
  /** Goes up when a change lands; an answer that was asked for before that is out of date. */
  private epoch = 0;
  private loading = false;
  private again = false;
  private listeners = new Set<() => void>();
  private snapshot: Snapshot<T> = {};

  constructor(private load: () => Promise<T>) {}

  get = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  reload = async () => {
    this.again = true;
    if (this.loading) return;
    this.loading = true;
    while (this.again) {
      this.again = false;
      const epoch = this.epoch;
      try {
        const data = await this.load();
        if (epoch === this.epoch) {
          this.base = data;
          this.error = undefined;
        } else {
          this.again = true;
        }
      } catch (error) {
        this.error = error as Error;
      }
      this.publish();
    }
    this.loading = false;
  };

  /** Shows `apply` at once, sends it, then keeps the server's result. Rejects if the save failed. */
  async change<R>(apply: (data: T) => T, send: () => Promise<R>, commit: (data: T, result: R) => T): Promise<R> {
    this.pending.push(apply);
    this.publish();
    try {
      const result = await send();
      if (this.base !== undefined) this.base = commit(this.base, result);
      return result;
    } finally {
      this.pending = this.pending.filter((change) => change !== apply);
      this.epoch++;
      this.publish();
    }
  }

  private publish() {
    const data = this.base === undefined ? undefined : this.pending.reduce<T>((value, apply) => apply(value), this.base);
    this.snapshot = { data, error: this.error };
    for (const listener of this.listeners) listener();
  }
}

/** Loads `load` again whenever `key` changes or a matching server event arrives. */
export function useLive<T>(key: string, load: () => Promise<T>, matches: (event: ServerEvent) => boolean) {
  const live = useMemo(() => new Live(load), [key]);
  const snapshot = useSyncExternalStore(live.subscribe, live.get);
  useEffect(() => {
    void live.reload();
    return onServerEvent((event) => {
      if (event === 'reconnected' || matches(event)) void live.reload();
    });
  }, [live]);
  return { ...snapshot, live };
}

// ---- Server events: one connection for the whole app ----

type Listener = (event: ServerEvent | 'reconnected') => void;
const listeners = new Set<Listener>();
const statusListeners = new Set<() => void>();
let online = true;

export function onServerEvent(listener: Listener) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function useOnline() {
  return useSyncExternalStore(
    (changed) => {
      statusListeners.add(changed);
      return () => void statusListeners.delete(changed);
    },
    () => online,
  );
}

function setOnline(value: boolean) {
  if (online === value) return;
  online = value;
  for (const listener of statusListeners) listener();
}

export function connectEvents() {
  const source = new EventSource('/api/events');
  source.onopen = () => {
    const wasOffline = !online;
    setOnline(true);
    // Events sent while we were away are lost, so read everything again.
    if (wasOffline) for (const listener of listeners) listener('reconnected');
  };
  source.onmessage = (message) => {
    const event = JSON.parse(message.data) as ServerEvent;
    for (const listener of listeners) listener(event);
  };
  source.onerror = () => {
    setOnline(false);
    // The browser retries by itself unless the server answered with an error.
    if (source.readyState === EventSource.CLOSED) setTimeout(connectEvents, 2000);
  };
}

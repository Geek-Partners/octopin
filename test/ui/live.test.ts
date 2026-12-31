import { expect, it } from 'vitest';
import { commandFor } from '../../src/ui/keys.ts';
import { Live } from '../../src/ui/live.ts';

const later = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const tick = () => new Promise((done) => setTimeout(done));

it('shows a change at once and keeps the server result', async () => {
  const live = new Live(async () => [1]);
  await live.reload();
  const save = later<number>();
  const done = live.change((list) => [...list, 0], () => save.promise, (list, saved) => [...list, saved]);
  expect(live.get().data).toEqual([1, 0]);
  save.resolve(2);
  await done;
  expect(live.get().data).toEqual([1, 2]);
});

it('undoes only the change that failed', async () => {
  const live = new Live(async () => ['a']);
  await live.reload();
  const save = later<void>();
  const failed = live.change((list) => [...list, 'lost'], () => save.promise, (list) => list);
  await live.change((list) => [...list, 'kept'], async () => {}, (list) => [...list, 'kept']);
  save.reject(new Error('offline'));
  await expect(failed).rejects.toThrow('offline');
  expect(live.get().data).toEqual(['a', 'kept']);
});

it('ignores an answer that is older than a finished change', async () => {
  let server = 'old';
  const answers = [later<string>()];
  const live = new Live(() => answers.shift()?.promise ?? Promise.resolve(server));
  const first = answers[0]!;
  first.resolve('old');
  await live.reload();

  const slow = later<string>();
  answers.push(slow);
  void live.reload();
  await live.change(() => 'new', async () => { server = 'new'; }, () => 'new');
  slow.resolve('old');
  await tick();
  expect(live.get().data).toBe('new');
});

it('maps keys to commands on English and Hebrew layouts', () => {
  const press = (key: string, more = {}) => commandFor({ key, shift: false, meta: false, ...more });
  expect(press('c')).toBe('comment');
  expect(press('ב', { code: 'KeyC' })).toBe('comment');
  expect(press('ה')).toBe('move');
  expect(press('ן')).toBe('interact');
  expect(press('c', { meta: true })).toBeNull();
  expect(press('!', { shift: true, code: 'Digit1' })).toBe('fit');
  expect(press('=', { meta: true })).toBe('zoom-in');
  expect(press('-', { meta: true })).toBe('zoom-out');
  expect(press('Escape')).toBe('escape');
  expect(press('x')).toBeNull();
});

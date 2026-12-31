import { expect, test } from 'vitest';
import { find, type Found, type Kind } from '../../src/ui/find.ts';

const item = (kind: Kind, text: string, group = 'a', detail = '', more = ''): Found<null> => ({ kind, text, group, detail, more, place: null });
const texts = (items: Found<null>[], query: string, current?: string) => find(items, query, current).map((i) => i.text);

test('the whole name comes first, then the start of one, then the start of a word, then anywhere; the open project wins a tie', () => {
  const items = [item('frame', 'Reorder'), item('frame', 'My order'), item('frame', 'Order', 'b'), item('frame', 'Orders'), item('comment', 'order this')];
  expect(texts(items, 'ORDER', 'a')).toEqual(['Order', 'Orders', 'order this', 'My order', 'Reorder']);
});

test('every word counts, also in the details, the replies and in Hebrew with vowel marks', () => {
  const items = [item('page', '03 דף הבית', 'a', 'Acme'), item('comment', 'הכותרת יפה', 'a', '#12 · Home', '#12 תודה')];
  expect(texts(items, 'acme הבית')).toEqual(['03 דף הבית']);
  expect(texts(items, 'דַּף')).toEqual(['03 דף הבית']);
  expect(texts(items, '#12')).toEqual(['הכותרת יפה']);
  expect(texts(items, 'תודה')).toEqual(['הכותרת יפה']);
  expect(texts(items, 'acme nothing')).toEqual([]);
});

test('with nothing typed: the open project, then every project', () => {
  const items = [item('project', 'B', 'b'), item('frame', 'In B', 'b'), item('project', 'A'), item('frame', 'In A'), item('comment', 'words')];
  expect(texts(items, ' ', 'a')).toEqual(['In A', 'A', 'B']);
  expect(texts(items, '')).toEqual(['B', 'A']);
});

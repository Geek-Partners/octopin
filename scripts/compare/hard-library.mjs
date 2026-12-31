// A small library with everything that could be read in two ways: names in Hebrew, with emoji, quotes and spaces, damaged
// JSON, links, pictures of every kind, and files that people make by hand.
import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

export function png(width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.alloc((width * 3 + 1) * height, 120))), chunk('IEND', Buffer.alloc(0))]);
}

export function makeHardLibrary(library) {
  let clock = 1_750_000_000;
  /** Every file gets a time of its own, with a fraction, so that lists by time have one order. */
  const put = (path, content = '') => {
    const full = join(library, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, typeof content === 'object' && !Buffer.isBuffer(content) ? JSON.stringify(content, null, 2) : content);
    clock += 1000.123;
    utimesSync(full, clock, clock);
  };
  const html = (body, head = '') => `<!doctype html>\n<html><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;
  const person = { id: 'u1', name: 'שי', kind: 'person' };
  const claude = { id: 'claude', name: 'Claude', kind: 'ai' };
  const at = (n) => new Date(1_750_000_000_000 + n * 1000).toISOString();
  const thread = (number, more = {}) => ({
    id: `t${number}`, number, version: 'draft', pageId: 'home', x: 10.5, y: 20, body: `Comment ${number}`, target: { selector: 'h1', tag: 'h1', text: 'Hi' },
    author: person, status: 'open', resolvedBy: null, createdAt: at(number), updatedAt: at(number), replies: [], ...more,
  });

  // One with everything in it.
  put('full/project.json', {
    7: 'a whole number as a key', id: 'pfull', name: '  Full  ', note: { b: 1, 10: 2, a: [1e21, 0.1, -0, 1e-7, 123456789012345680000], 9: null }, boards: ['Second', 'First', 'Gone', 'Second'],
    pages: {
      home: { name: 'Home', x: 0, y: 0, width: 1440 }, 12: { name: 'Number', x: 2000, y: -5.5, width: 390, board: ' First ' }, gone: { name: 'Gone', x: 1, y: 1, width: 500 }, two: { name: 'Two', x: 100, y: 100, width: 768, board: 'Second' },
      'bad id': { name: 'x', x: 1, y: 1, width: 500 }, narrow: { name: 'x', x: 1, y: 1, width: 10 }, words: { name: 'x', x: '1', y: 1, width: 500 }, logo: { name: 'Logo', x: 9, y: 9, width: 300, board: 5, extra: true },
    },
  });
  put('full/pages/home.html', html('<h1>שלום 😀</h1>', '<script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script><link rel="stylesheet" href="../assets/site.css">'));
  put('full/pages/12.html', html('Twelve'));
  put('full/pages/two.html', `\ufeff<!-- a comment --> \n<!DOCTYPE HTML PUBLIC "x">\r\n<p>CRLF\r\n<script defer src='//cdn.jsdelivr.net/npm/@tailwindcss/browser@4.1/dist/index.global.min.js'></script><SCRIPT SRC=http://cdn.jsdelivr.net/npm/@tailwindcss/browser></SCRIPT>`);
  put('full/pages/narrow.html', '<p>No doctype');
  put('full/pages/words.html', Buffer.from([0x3c, 0x70, 0x3e, 0xff, 0xfe, 0xe2, 0x82, 0x41, 0xc3]));
  put('full/pages/empty.html');
  put('full/pages/logo.png', png(300, 100));
  put('full/pages/icon.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="24px" height=\'24\'/>');
  put('full/pages/no-size.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  put('full/pages/flat.gif', Buffer.from('GIF89a\x00\x00\x00\x00\x00\x00', 'latin1'));
  put('full/pages/broken.jpg', 'not a picture');
  put('full/pages/both.html', html('HTML wins'));
  put('full/pages/both.png', png(10, 10));
  put('full/pages/wide.png', png(12_000, 10));
  put('full/pages/notes.txt', 'not a page');
  put('full/pages/folder.html/x.txt', 'a folder with the name of a page');
  put('full/assets/site.css', 'a{height:100vh}b{top:calc(50vh - 1px);left:.5dvh}#x1vh{} c{width:10vw;height:-20.25SVH}');
  put('full/assets/שלום עולם.txt', 'שלום');
  put('full/assets/a b+c&d=e#f?g%20.json', '{}');
  put("full/assets/it's \"quoted\" 😀.js", 'x');
  put('full/assets/e\u0301.txt', 'two characters');
  put('full/assets/no-extension', 'x');
  put('full/assets/UPPER.CSS', 'x{height:1vh}');
  put('full/assets/deep/er/x.woff2', 'x');
  put('full/assets/.hidden', 'x');
  put('full/assets/empty.bin');
  put('full/assets/large.bin', Buffer.alloc(30_000_000, 'octopin'));
  put('secret.txt', 'SECRET');
  symlinkSync('../../secret.txt', join(library, 'full/assets/link.txt'));
  symlinkSync('..', join(library, 'full/assets/up'));
  symlinkSync('nowhere', join(library, 'full/assets/dangling'));
  put('full/.review/threads.json', {
    next: 3, threads: [
      thread(1, { replies: [{ id: 'r1', author: claude, body: 'Which?', createdAt: at(50) }], unread: true, before: `1750000000000-${'a'.repeat(12)}` }), thread(4, { status: 'resolved', resolvedBy: claude, body: 'כתב\nבשורות "x"' }),
      thread(5, { pageId: 'gone' }), thread(6, { version: 1, target: null }), thread(8, { version: 2, extra: { z: 1, a: 2 } }), thread(9, { pageId: 'logo', x: 0, y: 100 }),
    ],
  });
  put(`full/.review/past/home/1750000000000-${'a'.repeat(12)}.html`, html('Older'));
  put(`full/.review/past/home/1740000000000-${'b'.repeat(12)}.html`, html('Oldest'));
  put('full/.review/past/home/notes.html', 'not a copy');
  for (const [n, label] of [[1, 'First'], [2, ''], [10, 'ten']]) {
    put(`full/.review/versions/${n}/version.json`, { number: 99, label, publishedAt: at(n * 100), more: true });
    put(`full/.review/versions/${n}/project.json`, { id: 'pfull', name: 'Then', boards: [], pages: { home: { name: 'Home', x: 0, y: 0, width: 1000 + n }, logo: { name: 'Logo', x: 1, y: 1, width: 300 } } });
    put(`full/.review/versions/${n}/pages/home.html`, html(`Version ${n}`));
    put(`full/.review/versions/${n}/pages/logo.png`, png(300, 100));
    put(`full/.review/versions/${n}/assets/site.css`, 'a{height:100vh}');
  }
  put('full/.review/versions/3/version.json', '{ broken');
  put('full/.review/versions/01/version.json', '{}');
  put('full/.DS_Store', 'x');

  // Made by hand.
  put('by hand/pages/index page.html', html('x'));
  put('by hand/pages/Index-page.html', html('x'));
  put('by hand/pages/דף הבית.html', html('x'));
  put('by hand/pages/UPPER.HTML', html('x'));
  put('by hand/pages/logo.PNG', png(50, 50));
  put('by hand/pages/__--x--.svg', '<svg viewBox="0,0,10.5,20"/>');
  put(`by hand/pages/${'long name '.repeat(12)}.html`, html('x'));
  put('by hand/pages/a.html', html('x'));
  put('by hand/pages/a-b.png', png(20, 20));
  put('by hand/pages/a-b.html', html('x'));
  put('copy of full/project.json', { id: 'pfull', name: 'Full', pages: {} });
  put('copy of full/pages/home.html', html('x'));
  // The last characters there are, which the Rust core uses inside for something else, and very many numbers as keys.
  put('last characters/project.json', { id: 'plast', name: '\u{10F800}\u{10FFFF}', pages: { home: { name: 'x\u{10FFFF}', x: 1, y: 1, width: 500 } }, note: { '\u{10F800}': '\u{10FFFF}', ...Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [3000 - i, i])) } });
  put('last characters/pages/home.html', html('\u{10F800} \u{10FFFF}'));
  put('last characters/assets/\u{10F800}.css', 'a{content:"\u{10FFFF}"}');
  put('no id/project.json', { name: 'שם "מיוחד" 😀', pages: { home: { name: 'x', x: 5, y: 5, width: 500 } }, other: 1 });
  put('no id/pages/home.html', html('x'));
  put('bad id/project.json', { id: '../x', name: 5, boards: [1], pages: [] });
  put('twins a/project.json', { id: 'ptwin1', name: 'Twin' });
  put('twins b/project.json', { id: 'ptwin2', name: 'twin' });

  // Damaged.
  put('broken/project.json', '{"id":"pbroken",');
  put('broken/pages/home.html', html('x'));
  put('a list/project.json', '[]');
  put('nothing/project.json', 'null');
  put('nothing/pages/home.html', html('x'));
  put('byte order mark/project.json', '\ufeff{"id":"pbom","name":"x"}');
  put('bad comments/project.json', { id: 'pbadc', name: 'Bad comments' });
  put('bad comments/pages/home.html', html('x'));
  put('bad comments/.review/threads.json', '{');
  put('odd comments/project.json', { id: 'poddc', name: 'Odd comments' });
  put('odd comments/pages/home.html', html('x'));
  put('odd comments/.review/threads.json', '{"threads":[{"id":"t1","number":1,"version":"draft","pageId":"home","status":"open","body":"half \\ud83d","x":1,"y":2,"target":null,"author":{"name":"x"},"replies":[],"createdAt":"x","number":2}]}');

  // Hard to take a picture of.
  const tailwind = '<script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>';
  put('pictures/project.json', { id: 'ppictures', name: 'Pictures', pages: { phone: { name: 'Phone', x: 0, y: 0, width: 390 } } });
  put('pictures/assets/frame.html', html('<p style="background:gold">Inside'));
  put('pictures/assets/wide.png', png(800, 200));
  put('pictures/pages/tall.html', html('<div style="height:19000px;background:linear-gradient(red,blue)">Tall</div>'));
  put('pictures/pages/phone.html', html('<div class="min-h-screen bg-emerald-500 p-10 text-4xl font-bold" dir="rtl">שלום עולם 😀</div><div class="h-screen bg-sky-300"></div>', tailwind));
  put('pictures/pages/moves.html', html('<style>@keyframes a{to{transform:translateX(300px)}}div{width:99px;height:99px;background:teal;animation:a .5s infinite alternate}p{animation:a 1s forwards;opacity:.5}*{transition:all 2s}</style><div></div><p>Ends</p>'));
  put('pictures/pages/frames.html', html('<iframe src="../assets/frame.html" width="300" height="200"></iframe><iframe srcdoc="<h1>In srcdoc" width="300"></iframe><iframe src="data:text/html,<h1>Data"></iframe>'));
  put('pictures/pages/late.html', html('<div style="height:3000px"></div><img src="../assets/wide.png" loading="lazy"><p id="p">No<script>new IntersectionObserver((e)=>{if(e[0].isIntersecting)p.textContent="Seen"}).observe(p)</script>'));
  put('pictures/pages/asks.html', html('<p id="p">Before<script>alert("x");p.textContent=confirm("y")+" "+prompt("z")+" "+matchMedia("(prefers-reduced-motion: reduce)").matches+" "+matchMedia("(prefers-color-scheme: dark)").matches+" "+innerWidth+"x"+innerHeight+" "+devicePixelRatio+" "+navigator.language+" "+navigator.webdriver+" "+(new Date(0)).getTimezoneOffset()</script>'));
  put('pictures/pages/broken.html', html('<img src="../assets/nope.png" width="50" height="50"><link rel="stylesheet" href="https://nowhere.invalid/x.css"><script>throw 1</script><script>window.open("https://nowhere.invalid")</script>Broken'));
  put('pictures/pages/leaves.html', html('<script>setTimeout(()=>{location.href="https://nowhere.invalid/"},50)</script>Leaves'));
  put('pictures/pages/fixed.html', html('<header style="position:sticky;top:0;background:#ccc">Top</header><div style="height:2500px">Long</div><footer style="position:fixed;bottom:0;background:#999">Bottom</footer><div style="position:absolute;left:1500px;top:0">Out</div>'));
  put('pictures/pages/fonts.html', html('<p style="font:20px Arial">Arial שלום العربية 日本語 ½ ≠<p style="font:20px serif">serif<p style="font:20px monospace">mono<p style="font:20px system-ui">system<input value="field" autofocus><select><option>One</select><button>Press</button><textarea>x</textarea>'));

  // Project folders.
  put('team/folder.json', { name: '  הצוות של "דנה"  ', color: 'red' });
  put('team/logo.png', png(40, 40));
  put('team/one/project.json', { id: 'pone', name: 'One' });
  put('team/one/pages/home.html', html('x'));
  put('team/😀 two/project.json', { id: 'ptwo', name: 'Two' });
  put('team/broken/project.json', '{');
  put('no file/inside/project.json', { id: 'pinside', name: 'Inside' });
  put('no file/logo.webp', 'x');
  put('no file/logo.svg', '<svg/>');
  put('empty folder/folder.json', '{"name":""}');
  put('broken folder/folder.json', '{');
  put('null folder/folder.json', 'null');
  put('neither/readme.txt', 'x');
  put('.hidden/project.json', { id: 'phidden', name: 'x' });
  symlinkSync('full', join(library, 'link to full'));
  mkdirSync(join(library, 'linked pages'));
  put('linked pages/project.json', { id: 'plinked', name: 'Linked pages' });
  symlinkSync('../full/pages', join(library, 'linked pages/pages'));
  put('z folder/pages/home.html', html('x'));
}

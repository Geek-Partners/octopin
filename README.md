<p align="center"><img src="docs/icon.png" alt="The Octopin icon" width="128"></p>

<h1 align="center">Octopin</h1>

**Review web pages with Claude, on one canvas.** Claude writes the pages, you pin comments on them, and Claude reads the comments, fixes the pages and answers.

<p align="center"><img src="docs/octopin.png" alt="Octopin with five pages of a sample bicycle shop side by side, and an open comment that Claude answered" width="840"></p>

- **Real pages, not pictures.** Every frame is plain HTML with Tailwind, in a folder on your computer.
- **Pins.** Click anywhere on a page and write. Claude sees which element you mean.
- **Before and after.** See what Claude changed for each comment, and publish a version when you are happy.
- **Works with Claude Code** over MCP: one command connects it.
- **Light.** The core is a small Rust program. The window can be closed while Claude works.

## Your work stays yours

Everything runs on your own computer: on a Mac inside the app, on Linux in one Docker container. There is no account
and no cloud, nothing is collected, and once it is built it works without the internet. What Claude reads goes to
Claude, as in any Claude session.

## Install

**macOS.** You need Node 24 and [Rust](https://rustup.rs) 1.90 to build it, and Google Chrome for Claude's screenshots.
No Docker.

```sh
git clone https://github.com/Geek-Partners/octopin.git
cd octopin
npm install
npm run dist:mac       # build
npm run install:mac    # put it in Applications and open it; the same two lines update it
```

The core (files, comments, MCP, sync) is a small program inside the app, `octopin-core`, written in Rust. The first time the app opens it writes
`~/Library/LaunchAgents/partners.geek.octopin.plist`, so macOS starts the core at login and again after a crash, with
the window open or closed. The log is `~/Library/Logs/Octopin.log`. The app is not signed by Apple: on another Mac, the
first time, allow it in System Settings > Privacy & Security.

**Back to the older core.** The Node core ships in the app too, reads and writes the same files, and can take over at any
time. This line switches to it, and it stays through updates:

```sh
osascript -e 'quit app "Octopin"'; /usr/libexec/PlistBuddy -c 'Add :EnvironmentVariables:OCTOPIN_NODE_CORE string 1' ~/Library/LaunchAgents/partners.geek.octopin.plist; sleep 2; open -a Octopin
```

The same line with `'Delete :EnvironmentVariables:OCTOPIN_NODE_CORE'` returns to `octopin-core`.

**Linux.** Install Docker Engine, add yourself to the `docker` group, and build the image once (a few minutes, about
1.5 GB) with `npm install && npm run docker:build`. Then `npm run dist:linux` makes an AppImage for x64 and for arm64
in `release/`; the app starts the container by itself.

**Without the app,** in Docker, start it from a terminal and open <http://localhost:4860>. Never beside the Mac app:
both would write to the same library.

```sh
npm run docker:up      # start, or update after a new build
npm run docker:down    # stop
```

`compose.yaml` makes the same container, if you prefer Docker Compose.

Closing the window leaves Octopin running, so Claude can keep working. To stop it until the next login, choose
**Stop Octopin** in the app menu (on Linux, in the File menu).

## Connect Claude

Open a project, click **Connect Claude**, copy the command and run it in a terminal. It looks like this:

```sh
claude mcp add --transport http octopin http://127.0.0.1:4860/mcp --header "Authorization: Bearer <token>"
```

Then ask Claude for a page, or ask it to go through your comments. Only you can publish a version; Claude cannot.

## See what Claude did

| What | How |
|---|---|
| New | An orange dot marks every comment Claude answered or closed since you last opened it: on its pin, in the list, beside its page and frame, and on the project's tab. A closed one keeps its pin until you have seen it. |
| Before and after | In a comment Claude worked on, or beside a frame in the panel on the left. A copy of the HTML is kept at each comment and before each change by Claude, the last 100 per frame. Images are not copied, so an image replaced under the same name shows as it is now. |
| Search | Cmd+K (Ctrl+K on Linux): projects, pages, frames and comments, in the whole library. |

## Bring in a design you already have

| In a design tool | Here |
|---|---|
| Team project | project folder |
| Design file | project, each open one in a tab |
| Page | page, in the panel on the left (`board` in project.json and for Claude) |
| Frame | frame (a file in `pages/`) |

Give Claude the design: exported pictures, an HTML file, or a connection to the tool it was made in. It rebuilds each
frame as HTML and compares it with the original. If you only want to comment on the design as it is, ask for pictures.

Claude can also rename a page (board) or move it in the order with `change_board`, and take a whole page out with
`delete_board` (its frames go to the project's trash).

## Links to a frame

An address can open Octopin right at a frame or a comment: `#/p/<project>?frame=<page id>` or
`#/p/<project>?comment=<number>` (a published version: `#/p/<project>/<n>?…`), and a whole page with `?board=<name>`.
The app finds the frame's page by itself. Claude's tools return such a `link` after each change, so it can put the
link in its answer. It opens this computer's Octopin. With a copy on a server there is also a `serverLink`, which
works on any device in your network. `OCTOPIN_LINK_BASE` sets the address by hand.

A link you copy in the app opens the Octopin you copied it from: this computer's, or the server's when you have that
one open.

To give Claude a reference, copy a link: hover a page or a frame in the panel on the left and
click the link icon (or right-click it), right-click a frame's name on the canvas, or use the link icon on a comment.
Paste it to Claude: its `open_link` tool goes straight to that frame, page or comment, and every tool takes a link as
its project or page.

## Frames that are files

A frame is HTML when it is a screen or a layout. It can also be a picture file in `pages/`: a logo as PNG (see-through
parts on a check pattern) or SVG, an icon as SVG, a photo as JPG or WebP, also GIF. Drop the file in, or Claude writes
it with `write_file_page`. It comes in as wide as the picture (up to 10,000 px), with a small tag such as `PNG` beside
its name; comments, versions and screenshots work as for HTML, and Claude Code takes the file itself from the folder.
If a name is used twice, the HTML one is the frame.

## Project folders

One folder per product, shown in the sidebar of the home page with its logo. A
folder in the library is a project folder when it has `folder.json` (`{"name": "Acme"}`) or projects in it; its
logo is `logo.svg`, `.png`, `.jpg` or `.webp` in it, otherwise its first letter. Drag a project onto a folder in the
sidebar to move it; its comments and versions go with it.

## A copy on a server of your own

A second Octopin can run on a server at home and keep a full copy of the library, so the work can be seen and commented on
from any device on your private network, the phone too. The computer's copy stays the one Claude works in, so nothing
waits on the network, and nothing is lost while the server is down. **There is no sign-in:** put it only on an address
that nobody else can reach, for example on [Tailscale](https://tailscale.com). `scripts/server.sh` sets it up.

- **Sync** (`src/core/sync.ts`): every 4 seconds the computer compares its files, the server's, and both as they were
  after the last sync. A file changed on one side is copied to the other. A JSON file changed on both sides
  (project.json, comments) is merged by id, field by field; any other file keeps the computer's copy and the
  server's is saved in the data folder under `sync/conflicts/`. It stops by itself instead of deleting more than a
  quarter of the files. The home page shows how it is doing, under the library folder.
- **Order and locks:** deletes go first, then each project's `project.json`, then the rest,
  so that a project whose pages arrive one by one keeps its id, names and places. Sync looks at a file again and puts it
  in place while nobody else writes in that project, on the computer and on the server, so a comment made at that moment
  stays.
- **Settings**: `sync.json` in the data folder (`~/Library/Application Support/Octopin Core` on a Mac, `/data` in the container). The computer has
  `{"server": "http://<server>:4860", "token": "…", "name": "homeserver"}`, the server `{"serveToken": "…"}`, the same token.
- **Server only**: `OCTOPIN_HOSTS` lists the names it answers to; `OCTOPIN_SNAPSHOTS` is a folder for a daily copy of the
  library made of hard links, 14 days kept (`scripts/server.sh` sets both up).

## Where things live

| What | Where |
|---|---|
| Your projects | `~/Octopin/`, one folder each, or inside a project folder |
| The pages | `<project>/pages/*.html`, with images in `<project>/assets/` |
| Comments and published versions | `<project>/.review/` |
| Earlier states of the pages | `<project>/.review/past/` |
| Deleted pages | `<project>/.review/trash/` |
| Settings and the key for Claude | Mac: `~/Library/Application Support/Octopin Core/`; Linux: the Docker volume `octopin-data` |

To back up, copy `~/Octopin`. Pages you add or change there by hand show up in the app by themselves.

## Working on it

| Folder | What |
|---|---|
| `src/core` | the server on Node: files, comments, MCP, screenshots. The Docker image runs it |
| `rust` | the same server in Rust, which the Mac app runs |
| `src/ui` | the canvas |
| `src/desktop` | the app window, `native.ts` (the core under launchd on a Mac) and `container.ts` (the container's settings) |
| `samples/demo-project` | the project a new library starts with |

`npm run check` runs the types, the tests and the build.

The two cores must do exactly the same, so a change in `src/core` needs the same change in `rust/src`. The script inside
the pages and what MCP says about its tools have one source, `src/core`: `node scripts/gen-rust.mjs` writes them to
`rust/gen` after a change. Then:

```sh
npm run build:rust     # build octopin-core
npm run check:rust     # also run the tests on it, and compare its answers and files with the Node core's
OCTOPIN_CORE_BIN=rust/target/release/octopin-core npx vitest run --root . test/core/store.test.ts   # one test on it
node scripts/compare-cores.mjs --library <folder> --shots 50   # compare on copies of a real library
```

## License

[MIT](LICENSE). The licences of everything it uses are in [LICENSE-CHECK.md](LICENSE-CHECK.md). Made with care by [Geek Partners](https://geek.partners) 🐙

Octopin is an independent project, not made by or connected to Anthropic.

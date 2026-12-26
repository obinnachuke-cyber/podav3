# Restore the public folders

On 2026-12-26 the public folder concept was switched off. The public site is now a plain Shop: pieces only. Folders still exist in Admin (release workspace), in the database, and in the code. Nothing was deleted. One switch controls it.

## What visitors no longer see

| Removed from the public site | Where it lives |
|---|---|
| "FOLDER 002", the Live / Building / Past tag and the folder title ("ground floor") above the Shop | `folderHeadHTML` and `liveFolderHTML` in `folders.js` |
| The FEED bar, the FEED side tab and the Feed panel on the Shop | `liveFolderHTML` in `folders.js`, styles `.ff-*` in `style.css` |
| "Past releases →" link under the Shop | `render()` inside `bootShop` in `folders.js` |
| The Ground Floor film banner and "Ground Floor.jpg" label | `groundFloorBannerHTML`, `mountGroundFloorBanner` in `folders.js` (only shown on the Building view) |
| The Building view (countdown, sealed tiles) as the homepage | `bootLanding` in `folders.js`, `#landingBuilding` in `index.html` |
| The 3D folder homepage and `?view=home` | `#landingHome` in `index.html`, `bootLanding` |
| The Archive page and folder pages | `archive.html`, `folder.html`, `bootArchive`, `bootFolder` |
| "Archive" and "Folders" header links | `SECONDARY` in `layout.js` |
| "Archive" and "Folders" links in the Inbox footer, "Exit" pointing at `/?view=home` | `inbox.html` |
| "Open Folder 00X →" on a note, "Open the folder →" on an Index entry, folder links on Inbox update rows | `note.html`, `study.js`, `script.js` |

The homepage `/` now always opens the Shop. `?view=shop` still works.

## The switch

Two constants, set to `false` today:

1. `PUBLIC_FOLDERS` near the top of `folders.js`
2. `PUBLIC_FOLDERS` in `layout.js`, just above `SECONDARY`. It also sets `window.PODA_PUBLIC_FOLDERS`, which `note.html`, `study.js` and `script.js` read.

## Put it back

1. `folders.js`: change `const PUBLIC_FOLDERS = false;` to `true`.
2. `layout.js`: change `const PUBLIC_FOLDERS = false;` to `true`. This brings back the Archive and Folders links and the folder links in notes, Index entries and Inbox updates.
3. `_worker.js`: delete the line under the comment "Public folders are switched off". Without this, `/archive` and `/folder` still redirect to `/`.
4. `inbox.html`: change `<a href="/">Exit</a>` back to `<a href="/?view=home">Exit</a>`. In the footer, add back `<a href="/archive">Archive</a><a href="/?view=home">Folders</a>` right after `<span>© poda 2026</span>`.
5. Deploy. Check: the Shop shows the folder header, the FEED bar and the Past releases link, and `/?view=home` shows the folder scene.

Behavior once restored: with `PUBLIC_FOLDERS = true`, `bootLanding` goes back to its old rule. `?view=shop` shows the Shop, `?view=home` shows the folders, and otherwise the homepage shows an open Building folder or the folder homepage. The homepage will no longer be the Shop by default.

## What was not touched

- Admin: release workspace, folder creation, scheduling, placements. Files `admin.html` and `admin*.js`.
- Database tables and views (`edits`, `public_releases`, `public_products`), and the worker endpoints that read them.
- `renderEditorialPreview` in `folders.js`: the Admin preview still shows the full folder look, including the Ground Floor banner.
- Checkout: `_worker.js` and `migrations/20261226_always_on_checkout.sql` (Buy works for any priced piece in a live or scheduled folder, so keep at least one release open in Admin so the Shop has pieces).

## Reference: the removed Shop header markup

`folderHeadHTML(folder, kind, extra)` rendered, in order: `FOLDER 002`, a state tag from `STATE_LABELS = { live: "Live", building: "Building", past: "Past" }`, and `<h1 class="ff-title">` with the folder title. The Shop page then showed a `<button class="ff-bar">` ("FEED", latest entry, "N NEW") above the items grid, plus `<button class="ff-edge">` and `<aside class="ff-panel" id="ffPanel">` for the drawer. All of it is still in `liveFolderHTML`: the early return under the comment "Plain Shop" skips it. Delete that early-return block to see it without flipping the switch.

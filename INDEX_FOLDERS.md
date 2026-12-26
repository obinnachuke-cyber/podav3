# Index folders

A folder groups Index entries. On the Index page it appears as a blue folder among the entries. It sits at the **average date of the entries inside it**. Clicking it opens a window with those entries.

No database change is needed. A folder is one row in the existing `studies` table, in the same shape as an Index entry, with `kind` set to `"folder"`.

## The format

```json
{
  "id": "folder_helmut-lang",
  "kind": "folder",
  "title": "Helmut Lang",
  "note": "Four pieces from the late-90s Helmut Lang line.",
  "status": "published",
  "members": ["kaikkaikaikaiaikai-5", "kaikkaikaikaiaikai-2", "kaikkaikaikaiaikai", "dobbyga"]
}
```

| Field | Rule |
|---|---|
| `id` | Unique. Use `folder_` plus a short name. The same id updates the folder instead of adding a copy. |
| `kind` | Always `"folder"`. |
| `title` | The folder name shown on the Index. Short. |
| `note` | Optional. One plain sentence shown at the top of the window. |
| `status` | `"published"` shows it. `"draft"` hides it. |
| `members` | The entries inside. Each item is an entry **slug**, an entry **id**, or an **@handle**. A handle picks the first entry from that account. Names that match nothing are ignored. At least one must match or the folder does not show. |

An entry's slug is the last part of its address: `podapodapoda.co/index/dobbyga` has slug `dobbyga`. A repeat post from the same account has a number on the end, like `kaikkaikaikaiaikai-5`.

Where the folder sits is worked out automatically from the `date` of each member. Nothing to set.

## Three ways to create one

1. **Admin, Index view.** Open the Index view in Admin. The Folders block is at the top. Press **+ New Folder**, name it, tick entries from the search list or paste slugs, and save.
2. **Script.** Add a folder to the `FOLDERS` list in `tools/seed_index_folders.py` and run `python tools\seed_index_folders.py`. It checks every slug exists first.
3. **Direct write, for an agent such as muse.** Sign in as the Admin account and upsert the JSON above into the `studies` table: `POST {SUPABASE_URL}/rest/v1/studies?on_conflict=id` with the body `{"id": "<same id>", "data": { …the JSON… }}`, the headers `apikey`, `Authorization: Bearer <admin token>`, `Content-Type: application/json` and `Prefer: resolution=merge-duplicates`. Only the Admin account can write this table.

## How muse should pick a folder

- Read the Index entries first: `GET /rest/v1/studies?select=data&order=created_at.desc`. Each entry's `framing` is a one-line description and `tracyInsights` is a longer read.
- Group **3 to 6** entries that share one clear idea: a designer, a type of piece, a material. Examples already made: Helmut Lang, Prada Sport, Jil Sander, Layered tops, Totes and bags.
- Name it with the idea alone, in plain words. Write the `note` as a fact about the group, not a pitch.
- Use each entry once per folder. An entry may sit in more than one folder.
- Prefer entries from different accounts, so the folder spans the Index and not one seller.
- Check before saving: every slug is in the Index, the title is not already used, `status` is `"draft"` until the user approves it.

## Not changed

Entries, the entry pages, the Inbox and the Shop never see folders. The page-reading code used by those pages skips every row whose `kind` is `"folder"`.

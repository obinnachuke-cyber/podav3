# Muse: turn every @selectpoda post into an Index folder

## The job

Every post on @selectpoda is a carousel. Slide 1 is a **cover page** that names the concept. The slides after it are the **index pictures**: one reference each.

Each post becomes **one folder** on the Index, named after the cover. Each index picture becomes **one Index entry** inside that folder.

```
Instagram post  →  folder "Jil Sander"      shows on the site as jilsander
  slide 1 cover →  the folder's name and note (the cover image itself is not stored)
  slide 2       →  Index entry 1, a member of the folder
  slide 3       →  Index entry 2, a member of the folder
  ...
```

Do the whole account, newest post first. Work one post at a time.

## Rules

- **Draft first.** Save every entry and folder with `"status": "draft"`. Show the user the list. Publish only after they approve.
- **Add only.** Never edit or delete an existing entry or folder.
- **Never invent.** A handle, caption or date you cannot read stays empty. Say so in your report.
- **Secrets.** Read the Admin email and password from `PODA_ADMIN_EMAIL` and `PODA_ADMIN_PASSWORD` in your environment. Never print them, log them, put them in a file or send them in chat. Never print the access token.
- **Stop on the first error.** Report it. Do not retry in a loop.

## 1. Sign in as Admin

Read `PODA_SUPABASE_URL` and `PODA_SUPABASE_ANON_KEY` from `supabase-config.js` in the repo. The anon key is public by design.

```
POST {URL}/auth/v1/token?grant_type=password
apikey: {ANON_KEY}
Content-Type: application/json

{"email": "<PODA_ADMIN_EMAIL>", "password": "<PODA_ADMIN_PASSWORD>"}
```

Keep `access_token` from the reply. Every write below sends `apikey: {ANON_KEY}` and `Authorization: Bearer <access_token>`. Tokens expire after about an hour: sign in again on a 401.

## 2. Read what exists

```
GET {URL}/rest/v1/studies?select=id,data
```

Build two things from it:
- every `data.slug` in use, so new slugs stay unique
- every `data.sourceUrl` and every folder id, so you do not add a post twice

Skip a post when a folder with `id = folder_ig_<shortcode>` exists. If an old single entry already has this post's link as its `sourceUrl`, do not duplicate it: list it for the user and ask.

## 3. For each post

The shortcode is the part after `/p/` in the link. The canonical link is `https://www.instagram.com/p/<SHORTCODE>/`.

**a. Read the cover.** Slide 1. Take the concept name from its text, for example `Jil Sander` or `Layered tops`. Use plain words. The site shows the name lowercase with no spaces. No cover text means the post has no concept: skip it and list it in the report.

**b. Read the slides after it.** For each one, get the image and the one line the post says about it, if any. Credit the account only when the slide names one.

**c. Upload each picture.** Keep it as posted: no crop. JPEG, under 10 MB.

```
POST {URL}/storage/v1/object/note-media/{path}
apikey: {ANON_KEY}
Authorization: Bearer <access_token>
Content-Type: image/jpeg

<the file bytes>
```

`{path}` is `<unix ms>-<6 random letters or digits>.jpg`. The picture's address is then
`{URL}/storage/v1/object/public/note-media/{path}`. Use that address as the entry's image.

**d. Write one entry per picture.** Entries first, folder last.

```
POST {URL}/rest/v1/studies?on_conflict=id
apikey: {ANON_KEY}
Authorization: Bearer <access_token>
Content-Type: application/json
Prefer: resolution=merge-duplicates

{"id": "<ENTRY_ID>", "data": { ...entry... }}
```

The entry:

```json
{
  "id": "study_<time in base 36><4 random letters or digits>",
  "kind": "brand",
  "status": "draft",
  "title": "<credited handle, or the first 40 characters of the caption, or Untitled>",
  "framing": "<one line on why it was picked, up to 280 characters, or empty>",
  "instagram": "<credited handle without @, or empty>",
  "credit": "",
  "sourceUrl": "https://www.instagram.com/p/<SHORTCODE>/",
  "date": "<the date the post went up, YYYY-MM-DD>",
  "coverImage": "<the picture address>",
  "images": ["<the picture address>"],
  "captions": [""],
  "relatedNoteId": "",
  "relatedDropId": "",
  "studyNumber": "",
  "releaseOrder": 0,
  "slug": "<see below>"
}
```

`id` and the row's `id` are the same value.

**Slug.** Take the title. Lowercase it. Drop accents. Turn every run of characters that is not a letter or digit into one hyphen. Trim hyphens from both ends. Cut to 50 characters. If the slug is already used, add `-2`, `-3` and so on until it is free. Add each new slug to your used list as you go.

**e. Write the folder.** Same endpoint. Use a fixed id so a re-run updates the folder instead of copying it.

```json
{
  "id": "folder_ig_<shortcode in lowercase>",
  "data": {
    "id": "folder_ig_<shortcode in lowercase>",
    "kind": "folder",
    "title": "<the cover's concept name>",
    "note": "<one plain sentence about the group, a fact, not a pitch>",
    "status": "draft",
    "sourceUrl": "https://www.instagram.com/p/<SHORTCODE>/",
    "members": ["<slug of slide 2>", "<slug of slide 3>", "..."]
  }
}
```

`members` lists the entry slugs in slide order. A folder sits on the Index at the average date of its entries, so the post date on each entry decides where it lands.

## 4. Report, then wait

After the batch, tell the user:
- posts done, as a list: folder name, number of pictures, post link
- posts skipped and why: no cover text, already added, could not read a slide
- anything left empty: handles or captions you could not read
- errors, with the step they happened on

Do not publish yet.

## 5. Publish, after the user says so

For each approved folder, write every member entry and then the folder again with `"status": "published"`, using the same ids. Entries first, folder last. Draft entries do not show on the Index, so a folder with draft entries shows empty.

## 6. Check

- `GET {URL}/rest/v1/studies?select=data&data->>kind=eq.folder` lists the folders. Each one's `members` must all match an existing entry slug.
- Open `https://podapodapoda.co/index`. A published folder appears as its name in lowercase with no spaces, for example `jilsander`. Click it: the pictures open in a window.
- In Admin, the Index tab shows the folder in the Folders block at the top.

## Notes

- The entries also still appear one by one in the Index grid, next to the folder. That is how folders work today.
- A mistake is undone in Admin: Index tab, press the folder, Delete. The entries stay: delete those from the list below it.
- The format of a folder is also in `INDEX_FOLDERS.md`.

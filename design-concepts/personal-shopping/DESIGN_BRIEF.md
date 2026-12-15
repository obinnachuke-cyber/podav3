# Edit: personal shopping — design brief

**Update, now built.** The form is one fixed-height strip: 72px on desktop and 190px on phones, the same through closed, step 1, step 2 and the confirmation. It uses the folder-page signup look: ink-bordered field, blue lowercase button, small consent line, with text at the same size as the closed bar. The three examples now cycle as ghost text in one line. The "take a look at the items we're looking at" heading stays, now above the Index grid. Sections 3 to 5 below describe the earlier two-column layout and are superseded by `style.css` and `edit.js`.

Status: design only. Nothing is built. Screens: `poda-edit-screens.jpg` in this folder. Source: `board.html`, `mock.html`, `concept.css`.

## 1. What it is

A request feature inside the Index. A visitor asks for brands, shops or pieces in poda's world. They get a short, personally reviewed edit by email within a day. Focus is discovery: archive, technical clothing, independent brands, understated pieces with interesting details.

It also replaces the drop portion of the homepage. The Shop folder, "the current drop", becomes Edit, "personal shopping".

## 2. What changes on the site

| Where | Today | After |
|---|---|---|
| Homepage folder, slot 2 | Shop, "The current drop" | Edit, "Personal shopping". Same blue folder, same slot |
| Header nav, first link | Shop | Edit, pointing to the Index with the form open |
| Shop page | "we're between drops." plus a signup box, or the live release | Retired from navigation. Release and checkout code stays in place, unused |
| Index | Page name, then the photo grid | Page name, one invitation row, then the grid |
| Admin | Index, Content, Shop and others | New Edits tab beside Index, plus a candidates view inside Index |

Archive, Inbox and Index folders do not change.

## 3. Visitor flow and exact copy

1. **Invitation, closed.** Under the "Index" page name, before the grid.
   - looking for something?
   - tell us what you like and we'll put together a short edit of brands, shops, or pieces from the poda index.
   - request an edit →
2. **Step 1, email first.** The row opens in place.
   - where can we reach you?
   - field placeholder: email
   - continue →
   - optional box, unchecked: also send me poda's Market Notes. unsubscribe anytime.
   - fine print: your email and request stay private. we only use them to send your edit.
3. **Step 2, the request.**
   - what are you looking for?
   - ghost text inside the box: brands similar to Prada Sport / archive stores with technical outerwear / more pieces like something in the Index
   - fine print: you can ask for a specific piece. we can't promise an exact match.
   - send request →, with a quiet "← change email" link beside it
4. **Confirmation, same space.**
   - got it.
   - we aim to get back to you within a day with your edit.
   - echo line: we'll write to the address they gave

No budget field. No size field. No redirect.

## 4. Visual direction

Everything reads from tokens already in `style.css`. No new colour, no new font.

- Question text: Fraunces 600, 1.1rem on the invitation, 1.6rem in the open form.
- Body and labels: Space Mono 10 to 11px, `--text-dim` and `--text-faint`.
- Accent: `--accent` cobalt, used only for the "request an edit →" link and the step indicator.
- Dividers: dotted `--border-light` above and below the row, as `.page-section` does.
- Fields: `--bg-box` fill, 1px `--border`, ink border on focus. Same as the Inquire gate.
- Primary button: solid ink, mono 12px, as `.inq__go`. No banner, no tinted panel, no photography.
- The open form is a two-column grid: question left, field right. It collapses to one column under 640px.
- Invitation height is about 64px, so the grid stays the focus.
- Ghost examples use `--text-faint` and disappear on typing. They are not chips, so nobody reads them as preselected answers.

## 5. Mobile

- Row stacks: question, sentence, link. Link keeps a 44px tap target.
- Fields use 16px type so iOS does not zoom.
- Buttons go full width under the field. "change email" sits below as a quiet link.
- Keyboard focus lands on the email field in step 1 and the request field in step 2.
- Grid underneath keeps its two columns.

## 6. States and edge cases

- Invalid email: "enter a valid email." in red mono under the field, as in the Inquire gate.
- Empty request: send stays disabled until at least a few characters are typed.
- Slow or failed send: keep the typed text, show "something went wrong. try again." Never clear the field.
- Double tap: button disables and reads "sending…".
- Escape and × close the form without losing typed text for the session.
- Escape hatch for spam: hidden honeypot field plus a per-address and per-IP limit in the worker.
- Returning visitor with a saved email: step 1 shows the saved address prefilled. One tap on continue.
- Reduced motion: the row opens with no animation.

## 7. Where the request goes

Follows the pattern already shipped for Inquire, plus Resend, which is already set up in `_worker.js`.

1. Step 1 saves the email as an `INQUIRY` subscriber with source `edit`, no consent, unless the Market Notes box is ticked. Same call as the Inquire gate.
2. Step 2 posts to a new worker endpoint, `/api/edit-request`, which writes a row to a new `edit_requests` table and sends Obinna an email through Resend.
3. The notification email goes to the existing `ADMIN_EMAIL`. Subject: the first line of the request. Body: the request text, the customer's address, the time. Reply-to is the customer's address, so Obinna answers by hitting reply.
4. `edit_requests` fields: id, email, request, status, shortlist, created_at, due_at, approved_at, sent_at. Row-level security allows admin read only. Visitors can only insert through the worker.
5. Statuses: `new`, `researching`, `ready`, `sent`.

Assumption to confirm: "Obinna's existing inbox" means the `ADMIN_EMAIL` mailbox that Resend already sends to.

## 8. Tracy and the review flow

Order of research, as given: the Index and Tracy's insights, then Instagram accounts Obinna follows, then the network around them, then the wider web. She reports only what she could open.

Shortlist, 3 to 5 picks, fewer when there are not enough good matches. Each pick carries:

- name
- link
- type
- why it fits
- where Tracy found it
- uncertainty

Screen 11 shows this. Each source is marked "viewed" or "not viewed", so a private profile or a blocked page is never reported as checked.

Approval:

- One button, "approve and send edit →", sends the email in screen 6 to the customer. Obinna can untick a pick, edit the email, or send the request back to Tracy.
- Nothing reaches a customer without that click.
- Due time shows in the queue, set to 24 hours after the request.

## 9. Growing the Index

- Tracy decides what counts as thin from the current Index and the quality of matches. The reason she gives goes on the candidate card, for example "no Index entry covers technical outerwear from a luxury house".
- Each candidate shows name, link, type, why it fits poda, and the source. Screen 12.
- Obinna approves each one: add to Index, not yet, or pass with a reason. Tracy learns from the reasons.
- A customer recommendation never becomes an Index entry on its own.
- Customer emails and requests never appear on candidate cards or anywhere public.

## 10. Build order

1. `edit_requests` table, worker endpoint, Resend notification. Test with a real send.
2. Invitation row and two-step form in `index-list.html`, with a small `edit.js`. CSS from `concept.css` moves into `style.css`.
3. Homepage folder swap and header link in `index.html`, `folders.js` and `layout.js`. Hide the Shop view.
4. Admin Edits tab: queue, shortlist view, approve and send.
5. Index candidates view and approve flow.
6. Check on phone widths, keyboard only, and with scripts failing.

## 11. Open questions for Obinna

1. **Folder name.** "Edit" matches your wording. Other options: "Ask", "Request". Recommendation: Edit.
2. **Shop when a drop is live.** The homepage swaps Shop for Edit. If a sourced folder goes live later, should it return as its own folder, or live inside Archive? Recommendation: return as its own folder at that point, so nothing is deleted now.
3. **Saved email.** Skip step 1 for returning visitors, or show it prefilled? Recommendation: prefilled, so the email step still happens as you described.
4. **Receipt email.** The brief has no automatic email on submit, only the on-screen "got it." Recommendation: none, so the only email a customer gets is the edit itself.
5. **Market Notes box.** Kept to match the Inquire gate and to grow the list. Say so if you want the step to be email only.

## 12. Notes on the screens

The JPG uses the real stylesheet and live Index photos and handles. Names in the shortlist, the candidate cards and the customer email are sample content. Veilance and the archive store are placeholders, not checked recommendations.

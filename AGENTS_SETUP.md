# Agents section

Admin, Agents. Five small tabs that run the supplier and growth flywheel.
The agents are Claude sessions: each tab gives you a brief to paste into
Claude and a box to paste its JSON answer back into. Nothing sends a message
for you.

## One-time setup

In the Supabase SQL editor, run `migrations/20261130_agents.sql`, then
reload the admin. It adds two tables, `agent_contacts` and `agent_posts`,
and deletes nothing. Run `MARKETPLACE_APPLY_PART1.sql` first if you have
not: it defines `is_admin()` and `suppliers`.

## The tabs

| Tab | What it does |
|---|---|
| Queue | Counts and next actions from every tab, plus pieces awaiting review and unshipped orders |
| Research | Reads your Index entries and your direction note. Copy the brief, paste the candidates back, then mark each one Contact, Reference only or Pass with a reason |
| Supply | The pipeline from Approved to Second batch. Default message says they are in the lookbook and points to onboarding at `/sell`. Mark sent sets a follow-up 4 days out |
| Growth | Subscriber counts by source, Index Instagram clicks, and a post queue. Copy the brief, paste planned posts back, approve, mark posted, record the result |
| Reporting | Supplier funnel with conversion per step, plus 30 day sales, poda kept, owed to sellers and unshipped orders |

## The loop

1. Save references in Index, with their Instagram handle and captions.
2. Research tab: write the direction, copy the brief into Claude, import the candidates.
3. Triage: Contact moves a candidate to Supply, Pass keeps a reason Research reads next time.
4. Supply tab: link the Index entry, copy the message, send it from Instagram or email, press Mark sent.
5. When a supplier replies, move them along with Next stage. When they sell, link them to a supplier under Supply, Suppliers and invite them.
6. Growth tab: post, record the result, and the next brief learns from it.

## Notes

- The direction note is saved in this browser only.
- The message links to the supplier's own Index page when you link one, and to `/lookbook.html` when you do not.
- Instagram messages stay manual. Email can be sent by hand from the same copied text.

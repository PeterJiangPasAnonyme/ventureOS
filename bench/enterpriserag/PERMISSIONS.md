# Who can read what

Every document has an access list: null means the whole company, otherwise it
names people and teams. `visibleDocuments` in `src/lib/access.ts` is the only rule, and it runs
inside the database query, before anything is ranked. The agent never receives a passage the
person asking may not read, so it cannot quote, summarize or hint at one.

The benchmark company has no permissions of its own. `access.ts` derives them:

| Source | Who can read it | Basis |
|---|---|---|
| Email | mailbox owner and colleagues on the thread | in the data |
| Confluence, restricted or unlabelled | owning team | in the data |
| Drive, personal files | owner and collaborators | in the data |
| Drive, finance, legal and people folders | owning team | our choice |
| Slack, `finance` and `people-ops` | owning team | our choice |
| Everything else | whole company | our choice |

2,643 of 10,641 documents are restricted. 207 of them have no reader, because nobody named on
them is in the employee directory.

## Results (2 January 2027)

| Check | Result |
|---|---|
| 167 employees x 10,641 documents, database rule against the source files | 0 wrong |
| 60 searches with a hidden document's own text and vectors, by someone who may not read it | 0 hidden passages |
| The same 60 searches by someone who may | found 60 |
| Search for a viewer who sees everything, before and after (30 questions) | same passages, same order |
| Median search without model steps: sees everything / one employee | 0.8 s / 0.9 s |

`npm run bench:leaks` repeats the first three. `npm run test:access` covers the app itself:
pages, tasks, saved runs, memories, figures, decisions, datasets and the "view as" switch.

## Beyond search

- A saved run keeps excerpts of what it read, so only the person who ran it can open it.
- Once a run reads something restricted, the tasks and memories it saves are private to that person.
- Background jobs belong to no one and read only what the whole company may read.
- "View as" lets an admin see the app as a colleague. It is off unless `ENABLE_VIEW_AS=true`, is
  checked on every request, and runs made this way record the admin.

## Known limits

- When the answer is in a document someone cannot read, the agent may answer from a similar
  document they can. Asked for the liability cap in a procurement SOP they cannot open, an engineer
  was given the cap from a different template, with that template cited.
- Meetings, objectives, competitors and market notes are visible to the whole company.
- Access lists are copied in when documents load. A real connector would have to keep them current.

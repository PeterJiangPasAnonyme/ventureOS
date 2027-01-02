/**
 * Access tests against a running server: signed out, signed in without a
 * membership, signed in to one company while reaching for another's data, and signed in
 * to the right company while reaching for a colleague's. Makes no model calls.
 *
 *   npm run test:access     (start the server with ENABLE_VIEW_AS=true to test that too)
 */
import fs from "fs";
import path from "path";
import { eq, inArray } from "drizzle-orm";
import { encode } from "next-auth/jwt";
import { getDb } from "../src/lib/db";
import {
  agentRuns,
  datasetRows,
  decisions,
  documents,
  memberships,
  metrics,
  organizations,
  tasks,
  users,
} from "../src/lib/db/schema";
import { personPrincipal, teamPrincipal, viewerFor, type Viewer } from "../src/lib/access";
import { ingestDocument } from "../src/lib/ai/ingest";
import { buildTools } from "../src/lib/ai/tools";
import { getRunWithSteps } from "../src/lib/db/queries";

// Ingest and search in this process fall back to their no-model paths.
delete process.env.OPENAI_API_KEY;

const BASE = process.env.EVAL_BASE_URL ?? "http://localhost:3001";
const API = path.join(__dirname, "..", "src", "app", "api");
/** Not company data behind a session: Auth.js itself, and Inngest's signed webhook. */
const EXEMPT = ["auth/[...nextauth]", "inngest"];
const COOKIE = "authjs.session-token";
const NO_ROW = "00000000-0000-0000-0000-000000000000";

let failures = 0;
function check(name: string, pass: boolean, detail: unknown = "") {
  if (!pass) failures++;
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${pass ? "" : `  (${detail})`}`);
}

async function cookieFor(email: string) {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("AUTH_SECRET is required");
  const token = await encode({ token: { sub: email, email }, secret, salt: COOKIE });
  return `${COOKIE}=${token}`;
}

function call(route: string, method = "GET", cookie?: string, body?: unknown) {
  return fetch(BASE + route, {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(30000),
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Read from disk so a new route is covered without anyone editing this file. */
function guardedRoutes() {
  return (fs.readdirSync(API, { recursive: true }) as string[])
    .filter((f) => path.basename(f) === "route.ts")
    .map((f) => path.dirname(f))
    .filter((r) => !EXEMPT.includes(r))
    .flatMap((r) => {
      const source = fs.readFileSync(path.join(API, r, "route.ts"), "utf8");
      const methods = Array.from(source.matchAll(/export (?:async function|const) (GET|POST|PUT|PATCH|DELETE)\b/g));
      return methods.map((m) => ({ route: `/api/${r.replace(/\[[^\]]+\]/g, NO_ROW)}`, method: m[1] }));
    });
}

/** One company, documents shared with one person, one team, and no one. */
async function colleagueTests(tag: string) {
  const db = getDb();
  const mail = (who: string) => `${tag}-${who}@example.test`;
  const [org] = await db.insert(organizations).values({ name: "Test C", slug: `${tag}-c` }).returning();
  const people = await db
    .insert(users)
    .values(["ann", "fin", "admin"].map((w) => ({ email: mail(w), name: w })))
    .returning();
  const [ann, fin, admin] = ["ann", "fin", "admin"].map((w) => people.find((p) => p.name === w)!);
  const cookies = await Promise.all([ann, fin, admin].map((p) => cookieFor(p.email)));
  const [annCookie, finCookie, adminCookie] = cookies;
  try {
    await db.insert(memberships).values([
      { orgId: org.id, userId: ann.id, teams: ["engineering"] },
      { orgId: org.id, userId: fin.id, teams: ["finance"] },
      { orgId: org.id, userId: admin.id, role: "admin" },
    ]);
    const word = "zorblatt";
    const add = async (title: string, access?: string[]) =>
      (
        await ingestDocument({
          orgId: org.id, title: `${tag} ${title}`, content: `The ${word} figure in ${title} is 42.`, docKind: "upload", access,
        })
      ).document;
    await add("open");
    const team = await add("finance only", [teamPrincipal("finance")]);
    await add("fin's mail", [personPrincipal(fin.email)]);
    await add("nobody", []);
    await db.insert(metrics).values({ orgId: org.id, documentId: team.id, kind: "record", metric: word, period: "Q1 2026", value: 42 });
    await db.insert(decisions).values({ orgId: org.id, documentId: team.id, topic: word, status: "decided", quote: word });
    await db.update(documents).set({ docKind: "dataset" }).where(eq(documents.id, (await add("salaries", [teamPrincipal("finance")])).id));
    const [salaries] = await db.select().from(documents).where(eq(documents.title, `${tag} salaries`));
    await db.insert(datasetRows).values({ orgId: org.id, documentId: salaries.id, sheet: "s", rowIndex: 0, data: { pay: 1 } });

    const annSees: Viewer = viewerFor(org.id, ann, ["engineering"]);
    const finSees: Viewer = viewerFor(org.id, fin, ["finance"]);
    const run = async (viewer: Viewer, name: string, args: unknown, tools = buildTools({ viewer, question: word }, [name])) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (tools as any)[name].execute(args, { toolCallId: "t", messages: [] });
    const titles = async (viewer: Viewer) =>
      ((await run(viewer, "retrieve_context", { queries: [`${word} finance only mail nobody`] })).sources as Array<{ documentTitle: string }>)
        .map((s) => s.documentTitle.replace(`${tag} `, ""))
        .sort()
        .join(", ");
    const annFound = await titles(annSees);
    check("search: engineering finds only the open document", annFound === "open", annFound);
    const finFound = await titles(finSees);
    check("search: finance finds open, team and own documents", finFound === "fin's mail, finance only, open", finFound);
    for (const [name, args, count] of [
      ["get_metric", { metric: word }, (r: { records: unknown[] }) => r.records.length],
      ["get_decision", { topic: word }, (r: { decisions: unknown[] }) => r.decisions.length],
      ["query_dataset", {}, (r: { matched: number }) => r.matched],
    ] as Array<[string, unknown, (r: never) => number]>) {
      const a = count((await run(annSees, name, args)) as never);
      const b = count((await run(finSees, name, args)) as never);
      check(`${name}: hidden from engineering, shown to finance`, a === 0 && b === 1, `${a}, ${b}`);
    }

    // What an agent saves after reading something private stays with the person who ran it.
    const both = ["get_metric", "save_memory", "create_task"];
    const leaky = buildTools({ viewer: finSees, question: word }, both);
    await run(finSees, "save_memory", { content: `${tag} before` }, leaky);
    await run(finSees, "get_metric", { metric: word }, leaky);
    await run(finSees, "save_memory", { content: `${tag} after` }, leaky);
    const { created } = await run(finSees, "create_task", { title: `${tag} private task` }, leaky);
    const settings = async (cookie: string) => (await call("/settings", "GET", cookie)).text();
    const annSettings = await settings(annCookie);
    check("memory saved before reading anything private is shared", annSettings.includes(`${tag} before`));
    check("memory saved after is hidden from colleagues", !annSettings.includes(`${tag} after`));
    check("and shown to its owner", (await settings(finCookie)).includes(`${tag} after`));
    const taskList = async (cookie: string) => (await call("/api/tasks", "GET", cookie)).text();
    check("private task is hidden from colleagues", !(await taskList(annCookie)).includes(created.id));
    check("private task is shown to its owner", (await taskList(finCookie)).includes(created.id));
    const edit = await call(`/api/tasks/${created.id}`, "PATCH", annCookie, { title: "stolen" });
    check("a colleague cannot edit a private task", edit.status === 404, edit.status);
    await call(`/api/tasks/${created.id}`, "DELETE", annCookie);
    check("or delete it", (await db.select().from(tasks).where(eq(tasks.id, created.id))).length === 1);

    const [saved] = await db.insert(agentRuns).values({ orgId: org.id, userId: fin.id, input: `${tag} asked about pay` }).returning();
    check("a colleague cannot open someone's run", (await getRunWithSteps(annSees, saved.id)) === null);
    check("its owner can", (await getRunWithSteps(finSees, saved.id)) !== null);
    const dash = async (cookie: string) => (await call("/dashboard", "GET", cookie)).text();
    check("dashboard hides a colleague's runs", !(await dash(annCookie)).includes(`${tag} asked about pay`));
    check("dashboard shows your own", (await dash(finCookie)).includes(`${tag} asked about pay`));

    const knowledge = async (cookie: string) => {
      const html = await (await call("/knowledge", "GET", cookie)).text();
      return ["open", "finance only", "mail", "nobody", "salaries"].filter((t) => html.includes(t === "mail" ? `${tag} fin` : `${tag} ${t}`)).join(", ");
    };
    const annPage = await knowledge(annCookie);
    check("knowledge page: engineering sees only the open document", annPage === "open", annPage);
    const adminPage = await knowledge(adminCookie);
    check("knowledge page: being an admin opens nothing by itself", adminPage === "open", adminPage);

    const viewAs = (cookie: string, userId: string | null) => call("/api/view-as", "POST", cookie, { userId });
    const byMember = await viewAs(annCookie, fin.id);
    check("a member cannot use view-as", byMember.status === 403, byMember.status);
    const forged = `ventureos-view-as=${encodeURIComponent(`${ann.id}:${fin.id}`)}`;
    const forgedPage = await knowledge(`${annCookie}; ${forged}`);
    check("or by forging its cookie", forgedPage === "open", forgedPage);
    const switched = await viewAs(adminCookie, fin.id);
    if (switched.status === 403) {
      console.log("SKIP  view-as is off on this server (ENABLE_VIEW_AS)");
      return;
    }
    const set = switched.headers.get("set-cookie")?.split(";")[0] ?? "";
    const asFin = await knowledge(`${adminCookie}; ${set}`);
    check("an admin viewing as finance sees what finance sees", asFin === "open, finance only, mail, salaries", asFin);
    const reused = await knowledge(`${annCookie}; ${set}`);
    check("the admin's cookie is useless to someone else", reused === "open", reused);
    const [stranger] = await db.select().from(users).where(eq(users.email, mail("alice")));
    const outside = await viewAs(adminCookie, stranger.id);
    check("an admin cannot view as someone in another company", outside.status === 404, outside.status);
    const crafted = `ventureos-view-as=${encodeURIComponent(`${admin.id}:${stranger.id}`)}`;
    const craftedPage = await knowledge(`${adminCookie}; ${crafted}`);
    check("or by editing the cookie", craftedPage === "open", craftedPage);
    await db.update(memberships).set({ role: "member" }).where(eq(memberships.userId, admin.id));
    const demoted = await knowledge(`${adminCookie}; ${set}`);
    check("losing the admin role ends view-as", demoted === "open", demoted);
  } finally {
    await db.delete(organizations).where(eq(organizations.id, org.id));
    await db.delete(users).where(inArray(users.id, people.map((p) => p.id)));
  }
}

async function main() {
  const db = getDb();
  const tag = `access-test-${Date.now()}`;
  const mail = (who: string) => `${tag}-${who}@example.test`;
  const [alice, bob, outsider] = await Promise.all(["alice", "bob", "outsider"].map((w) => cookieFor(mail(w))));

  const routes = guardedRoutes();
  check("found the API routes", routes.length >= 6, routes.length);
  for (const { route, method } of routes) {
    const body = method === "GET" ? undefined : {};
    const out = await call(route, method, undefined, body);
    check(`signed out: ${method} ${route} is 401`, out.status === 401, out.status);
    const non = await call(route, method, outsider, body);
    check(`no membership: ${method} ${route} is 403`, non.status === 403, non.status);
  }
  const forged = await call("/api/tasks", "GET", `${COOKIE}=not-a-real-token`);
  check("forged session is 401", forged.status === 401, forged.status);

  const orgs = await db
    .insert(organizations)
    .values([{ name: "Test A", slug: `${tag}-a` }, { name: "Test B", slug: `${tag}-b` }])
    .returning();
  const people = await db
    .insert(users)
    .values([{ email: mail("alice") }, { email: mail("bob") }])
    .returning();
  try {
    const [a, b] = orgs;
    await db.insert(memberships).values([
      { orgId: a.id, userId: people.find((p) => p.email === mail("alice"))!.id },
      { orgId: b.id, userId: people.find((p) => p.email === mail("bob"))!.id },
    ]);
    const [secret] = await db.insert(tasks).values({ orgId: b.id, title: `${tag} B secret task` }).returning();
    await db.insert(documents).values({ orgId: b.id, title: `${tag} B secret doc`, content: "secret" });

    const list = async (cookie: string) => (await (await call("/api/tasks", "GET", cookie)).json()) as { tasks: Array<{ id: string }> };
    check("B sees its own task", (await list(bob)).tasks.some((t) => t.id === secret.id));
    check("A's list is empty, not another company's", (await list(alice)).tasks.length === 0);

    const patch = await call(`/api/tasks/${secret.id}`, "PATCH", alice, { title: "stolen" });
    check("A cannot edit B's task", patch.status === 404, patch.status);
    await call(`/api/tasks/${secret.id}`, "DELETE", alice);
    const [after] = await db.select().from(tasks).where(eq(tasks.id, secret.id));
    check("B's task is intact after A's edit and delete", after?.title === secret.title, after?.title);

    const pageB = await (await call("/knowledge", "GET", bob)).text();
    check("B's knowledge page shows B's document", pageB.includes(`${tag} B secret doc`));
    const pageA = await call("/knowledge", "GET", alice);
    check("A's knowledge page hides B's document", pageA.status === 200 && !(await pageA.text()).includes(`${tag} B secret doc`), pageA.status);

    const made = await call("/api/tasks", "POST", alice, { title: `${tag} from A`, orgId: b.id });
    const row = ((await made.json()) as { task?: { orgId: string } }).task;
    check("A cannot choose B as the owner of a new task", row?.orgId === a.id, row?.orgId);

    await colleagueTests(tag);
  } finally {
    await db.delete(organizations).where(inArray(organizations.id, orgs.map((o) => o.id)));
    await db.delete(users).where(inArray(users.id, people.map((p) => p.id)));
  }
  console.log(failures ? `\n${failures} failed` : "\nAll access checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

/**
 * Access tests against a running server: signed out, signed in without a
 * membership, and signed in to one company while reaching for another's data.
 * Makes no model calls. Run with: npm run test:access
 */
import fs from "fs";
import path from "path";
import { eq, inArray } from "drizzle-orm";
import { encode } from "next-auth/jwt";
import { getDb } from "../src/lib/db";
import { documents, memberships, organizations, tasks, users } from "../src/lib/db/schema";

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

/**
 * Gives the benchmark company its people, teams and document permissions. Safe to rerun.
 *
 *   npm run bench:access
 *
 * The demo login becomes an admin of the company with no team, for the "view as" switch.
 */
import fs from "fs";
import path from "path";
import postgres from "postgres";
import { DEMO_USER } from "../../src/lib/demo";
import { BENCHMARK_USER, accessFor, employees, type BenchDocument } from "./access";

async function main() {
  const url = process.env.DATABASE_URL ?? "";
  if (!url.includes("neon.tech")) throw new Error("bench:access only writes to Neon; check .env.neon.local");
  const sql = postgres(url.replace("-pooler.", "."), { max: 1, onnotice: () => {} });
  const [org] = await sql<{ id: string }[]>`select id from organizations where slug = 'redwood-inference'`;

  const staff = [
    ...employees().map((e) => ({ name: e.name, email: e.email, role: "member", teams: [e.team] })),
    { ...DEMO_USER, role: "admin", teams: [] as string[] },
  ];
  const lines = fs.readFileSync(path.join(__dirname, "data", "documents.jsonl"), "utf8").split("\n").filter(Boolean);
  const rules = lines.map((l) => JSON.parse(l) as BenchDocument & { id: string }).map((d) => ({ id: d.id, access: accessFor(d) }));

  await sql.begin(async (tx) => {
    await tx`insert into users ${tx([BENCHMARK_USER, ...staff.map(({ name, email }) => ({ name, email }))], "name", "email")}
      on conflict (email) do nothing`;
    const wanted = tx.json(staff.map(({ email, role, teams }) => ({ email, role, teams })));
    await tx`update memberships m set role = w.role, teams = w.teams
      from jsonb_to_recordset(${wanted}) as w(email text, role text, teams text[]) join users u on u.email = w.email
      where m.user_id = u.id and m.org_id = ${org.id}`;
    await tx`insert into memberships (org_id, user_id, role, teams)
      select ${org.id}, u.id, w.role, w.teams
      from jsonb_to_recordset(${wanted}) as w(email text, role text, teams text[]) join users u on u.email = w.email
      where not exists (select 1 from memberships m where m.org_id = ${org.id} and m.user_id = u.id)`;
    // A document these rules do not know stays closed rather than open.
    await tx`update documents d set access = case when w.id is null then '{}'::text[] else w.access end
      from documents o left join jsonb_to_recordset(${tx.json(rules)}) as w(id text, access text[]) on w.id = o.metadata->>'benchId'
      where d.id = o.id and o.org_id = ${org.id}
        and d.access is distinct from (case when w.id is null then '{}'::text[] else w.access end)`;
    // Runs made before permissions existed read everything, so no employee may open them.
    await tx`update agent_runs set user_id = (select id from users where email = ${BENCHMARK_USER.email})
      where org_id = ${org.id} and user_id is null and triggered_by = 'benchmark'`;
  });

  const [n] = await sql`select count(*)::int documents, count(access)::int restricted,
    count(*) filter (where cardinality(access) = 1)::int "restricted, no employee can read",
    (select count(*)::int from memberships where org_id = ${org.id}) members,
    (select count(*)::int from agent_runs where org_id = ${org.id} and user_id is null) "runs without an owner"
    from documents where org_id = ${org.id}`;
  console.table(n);
  await sql.end();
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});

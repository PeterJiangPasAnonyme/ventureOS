import { and, eq } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { memberships, organizations, users } from "@/lib/db/schema";
import type { Organization } from "@/lib/db/schema";

export const DEMO_ORG_SLUG = "ventureos";
export const DEMO_USER = { email: "founder@ventureos.dev", name: "Demo Founder" };

/** The seeded demo org. For scripts only: requests must go through lib/org. */
export async function requireDemoOrg(): Promise<Organization> {
  const [org] = await getDb()
    .select()
    .from(organizations)
    .where(eq(organizations.slug, DEMO_ORG_SLUG))
    .limit(1);
  if (!org) throw new Error("Demo organization not found. Run `npm run db:seed`.");
  return org;
}

/** Makes the demo login a real member of the demo org. Safe to run repeatedly. */
export async function ensureDemoMember(): Promise<void> {
  const db = getDb();
  const org = await requireDemoOrg();
  await db.insert(users).values(DEMO_USER).onConflictDoNothing({ target: users.email });
  const [user] = await db.select().from(users).where(eq(users.email, DEMO_USER.email)).limit(1);
  const existing = await db
    .select({ id: memberships.id })
    .from(memberships)
    .where(and(eq(memberships.orgId, org.id), eq(memberships.userId, user.id)))
    .limit(1);
  if (!existing.length) {
    await db.insert(memberships).values({ orgId: org.id, userId: user.id, role: "owner" });
  }
}

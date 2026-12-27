import { NextResponse } from "next/server";
import { asc, eq } from "drizzle-orm";
import type { Session } from "next-auth";
import { auth } from "@/lib/auth";
import { getDb, isDbConfigured } from "@/lib/db";
import { memberships, organizations, users } from "@/lib/db/schema";
import type { Organization } from "@/lib/db/schema";

/**
 * The organization a signed-in email belongs to, or null if it belongs to none.
 * There is no fallback org: a user without a membership sees no company data.
 */
async function orgForEmail(email: string): Promise<Organization | null> {
  const [row] = await getDb()
    .select({ org: organizations })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .innerJoin(organizations, eq(organizations.id, memberships.orgId))
    .where(eq(users.email, email.toLowerCase()))
    .orderBy(asc(memberships.createdAt), asc(memberships.id))
    .limit(1);
  return row?.org ?? null;
}

/** For pages: the signed-in user's org, or null so the page can show a setup state. */
export async function getCurrentOrg(): Promise<Organization | null> {
  const email = (await auth())?.user?.email;
  if (!email || !isDbConfigured()) return null;
  try {
    return await orgForEmail(email);
  } catch (err) {
    console.error("getCurrentOrg failed:", err);
    return null;
  }
}

type ApiAccess =
  | { ok: true; org: Organization; session: Session }
  | { ok: false; response: NextResponse };

/**
 * For API routes: every handler that touches company data calls this first.
 * 401 when signed out, 403 when signed in without a membership.
 */
export async function authorizeApi(): Promise<ApiAccess> {
  const deny = (error: string, status: number): ApiAccess => ({
    ok: false,
    response: NextResponse.json({ error }, { status }),
  });

  const session = await auth();
  const email = session?.user?.email;
  if (!session || !email) return deny("Sign in required", 401);
  if (!isDbConfigured()) return deny("Database is not configured", 503);

  const org = await orgForEmail(email);
  if (!org) return deny("You are not a member of any organization", 403);
  return { ok: true, org, session };
}

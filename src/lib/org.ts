import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import type { Session } from "next-auth";
import { viewerFor, type Viewer } from "@/lib/access";
import { auth } from "@/lib/auth";
import { getDb, isDbConfigured } from "@/lib/db";
import { memberships, organizations, users } from "@/lib/db/schema";
import type { Organization } from "@/lib/db/schema";

export interface Person {
  id: string;
  name: string | null;
  email: string;
  teams: string[];
}

export interface Access {
  org: Organization;
  /** Whose permissions apply to everything read or written in this request. */
  viewer: Viewer;
  /** Set while an admin is looking at the app as this colleague. */
  viewingAs: Person | null;
  canViewAs: boolean;
}

export const VIEW_AS_COOKIE = "ventureos-view-as";
const ADMIN_ROLES = ["owner", "admin"];

/** Shows an admin what a colleague can see, their email included, so it is off unless turned on. */
const viewAsEnabled = () => process.env.ENABLE_VIEW_AS === "true";

const person = { id: users.id, name: users.name, email: users.email, teams: memberships.teams };

/** A colleague in this organization, or null if the id belongs to anyone else. */
export async function findMember(orgId: string, userId: string): Promise<Person | null> {
  if (!/^[0-9a-f-]{36}$/i.test(userId)) return null;
  const [row] = await getDb()
    .select(person)
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.orgId, orgId), eq(users.id, userId)))
    .limit(1);
  return row ?? null;
}

export async function listMembers(orgId: string): Promise<Person[]> {
  return getDb()
    .select(person)
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(eq(memberships.orgId, orgId))
    .orderBy(asc(users.name));
}

/** The cookie names the admin too, so it does nothing for the next person on this browser. */
export const viewAsValue = (adminId: string, memberId: string) => `${adminId}:${memberId}`;

/**
 * What a signed-in email may see, or null if it belongs to no organization.
 * There is no fallback org: a user without a membership sees no company data.
 */
async function accessForEmail(email: string): Promise<(Access & { self: Person }) | null> {
  const [row] = await getDb()
    .select({ org: organizations, role: memberships.role, self: person })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .innerJoin(organizations, eq(organizations.id, memberships.orgId))
    .where(eq(users.email, email.toLowerCase()))
    .orderBy(asc(memberships.createdAt), asc(memberships.id))
    .limit(1);
  if (!row) return null;
  const { org, self } = row;

  // Checked on every request: losing the admin role ends it, whatever the cookie says.
  const canViewAs = viewAsEnabled() && ADMIN_ROLES.includes(row.role);
  const [adminId, memberId] = (canViewAs && cookies().get(VIEW_AS_COOKIE)?.value.split(":")) || [];
  const viewingAs =
    memberId && adminId === self.id && memberId !== self.id ? await findMember(org.id, memberId) : null;
  const acting = viewingAs ?? self;
  return { org, self, viewer: viewerFor(org.id, acting, acting.teams), viewingAs, canViewAs };
}

/** For pages: what the signed-in user may see, or null so the page can show a setup state. */
export async function getCurrentAccess(): Promise<Access | null> {
  const email = (await auth())?.user?.email;
  if (!email || !isDbConfigured()) return null;
  try {
    return await accessForEmail(email);
  } catch (err) {
    console.error("getCurrentAccess failed:", err);
    return null;
  }
}

type ApiAccess =
  | ({ ok: true; session: Session; self: Person } & Access)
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

  const access = await accessForEmail(email);
  if (!access) return deny("You are not a member of any organization", 403);
  return { ok: true, session, ...access };
}

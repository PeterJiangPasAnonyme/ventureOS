import { and, arrayOverlaps, eq, isNull, or, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { documents, memories, tasks } from "@/lib/db/schema";

/**
 * Who a query runs for. Everything that reads documents takes one of these instead of an
 * organization id, so a query that forgets to ask "who is this for?" does not compile.
 */
export interface Viewer {
  orgId: string;
  /** Null for background jobs, which belong to no one. */
  userId: string | null;
  /** What this viewer matches in a document's access list, e.g. "email:ana@x.com", "team:finance". */
  principals: string[];
}

export const personPrincipal = (email: string) => `email:${email.trim().toLowerCase()}`;
export const teamPrincipal = (team: string) => `team:${team.trim().toLowerCase()}`;

export function viewerFor(orgId: string, user: { id: string; email: string }, teams: string[]): Viewer {
  return { orgId, userId: user.id, principals: [personPrincipal(user.email), ...teams.map(teamPrincipal)] };
}

/** For work no person asked for: sees only what the whole company may see. */
export const companyViewer = (orgId: string): Viewer => ({ orgId, userId: null, principals: [] });

/**
 * The one rule for reading documents, and anything joined to them. A null access list means
 * the whole company; an empty list means no one.
 */
export function visibleDocuments(viewer: Viewer): SQL {
  const shared = isNull(documents.access);
  return and(
    eq(documents.orgId, viewer.orgId),
    viewer.principals.length ? or(shared, arrayOverlaps(documents.access, viewer.principals)) : shared
  )!;
}

/** Rows that belong to one person, or to everyone when the owner column is null. */
const sharedOrOwn = (owner: PgColumn, viewer: Viewer): SQL =>
  viewer.userId ? or(isNull(owner), eq(owner, viewer.userId))! : isNull(owner);

export const visibleTasks = (viewer: Viewer): SQL =>
  and(eq(tasks.orgId, viewer.orgId), sharedOrOwn(tasks.privateTo, viewer))!;

export const visibleMemories = (viewer: Viewer): SQL =>
  and(eq(memories.orgId, viewer.orgId), sharedOrOwn(memories.privateTo, viewer))!;

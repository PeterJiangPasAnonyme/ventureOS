import { getDb } from "@/lib/db";
import {
  agentRuns,
  agentSteps,
  competitors,
  documents,
  integrations,
  marketNotes,
  meetings,
  memories,
  objectives,
  tasks,
} from "@/lib/db/schema";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { visibleDocuments, visibleMemories, visibleTasks, type Viewer } from "@/lib/access";

export async function getObjectives(orgId: string) {
  const db = getDb();
  return db
    .select()
    .from(objectives)
    .where(eq(objectives.orgId, orgId))
    .orderBy(desc(objectives.createdAt));
}

export async function getMeetings(orgId: string) {
  const db = getDb();
  return db
    .select()
    .from(meetings)
    .where(eq(meetings.orgId, orgId))
    .orderBy(desc(meetings.startsAt));
}

export async function getTasks(viewer: Viewer) {
  const db = getDb();
  return db
    .select()
    .from(tasks)
    .where(visibleTasks(viewer))
    .orderBy(desc(tasks.createdAt));
}

/** The most recent documents this person may read; a large company has far too many for one page. */
export async function getDocuments(viewer: Viewer, limit = 100) {
  const db = getDb();
  return db
    .select({
      id: documents.id,
      title: documents.title,
      source: documents.source,
      mimeType: documents.mimeType,
      content: documents.content,
      docDate: documents.docDate,
      datePrecision: documents.datePrecision,
      docKind: documents.docKind,
      series: documents.series,
      createdAt: documents.createdAt,
      access: documents.access,
      chunkCount: sql<number>`(select count(*)::int from chunks where chunks.document_id = documents.id)`,
    })
    .from(documents)
    .where(visibleDocuments(viewer))
    .orderBy(sql`${documents.docDate} desc nulls last`, desc(documents.createdAt))
    .limit(limit);
}

export async function countDocuments(viewer: Viewer): Promise<number> {
  const [row] = await getDb()
    .select({ count: sql<number>`count(*)::int` })
    .from(documents)
    .where(visibleDocuments(viewer));
  return row.count;
}

export async function getCompetitors(orgId: string) {
  const db = getDb();
  return db
    .select()
    .from(competitors)
    .where(eq(competitors.orgId, orgId))
    .orderBy(desc(competitors.updatedAt));
}

export async function getMarketNotes(orgId: string) {
  const db = getDb();
  return db
    .select()
    .from(marketNotes)
    .where(eq(marketNotes.orgId, orgId))
    .orderBy(desc(marketNotes.createdAt));
}

export async function getMemories(viewer: Viewer) {
  const db = getDb();
  return db
    .select()
    .from(memories)
    .where(visibleMemories(viewer))
    .orderBy(desc(memories.createdAt));
}

export async function getIntegrations(orgId: string) {
  const db = getDb();
  return db
    .select()
    .from(integrations)
    .where(eq(integrations.orgId, orgId));
}

/** Your own runs, plus background ones, which read only what the whole company may see. */
const visibleRuns = (viewer: Viewer) =>
  and(
    eq(agentRuns.orgId, viewer.orgId),
    viewer.userId ? or(isNull(agentRuns.userId), eq(agentRuns.userId, viewer.userId)) : isNull(agentRuns.userId)
  );

export async function getRecentRuns(viewer: Viewer, limit = 8) {
  const db = getDb();
  return db
    .select()
    .from(agentRuns)
    .where(visibleRuns(viewer))
    .orderBy(desc(agentRuns.createdAt))
    .limit(limit);
}

export async function getRunWithSteps(viewer: Viewer, runId: string) {
  const db = getDb();
  const [run] = await db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), visibleRuns(viewer)))
    .limit(1);
  if (!run) return null;
  const steps = await db
    .select()
    .from(agentSteps)
    .where(eq(agentSteps.runId, runId))
    .orderBy(agentSteps.order);
  return { run, steps };
}

export interface DashboardData {
  objectives: Awaited<ReturnType<typeof getObjectives>>;
  upcomingMeetings: Awaited<ReturnType<typeof getMeetings>>;
  followUps: Awaited<ReturnType<typeof getMemories>>;
  recentRuns: Awaited<ReturnType<typeof getRecentRuns>>;
  taskCounts: { todo: number; in_progress: number; blocked: number; done: number };
  docCount: number;
}

export async function getDashboardData(viewer: Viewer): Promise<DashboardData> {
  const { orgId } = viewer;
  const [obj, allMeetings, mems, recentRuns, allTasks, docs] = await Promise.all(
    [
      getObjectives(orgId),
      getMeetings(orgId),
      getMemories(viewer),
      getRecentRuns(viewer, 6),
      getTasks(viewer),
      countDocuments(viewer),
    ]
  );

  const now = Date.now();
  const upcomingMeetings = allMeetings
    .filter((m) => m.startsAt && new Date(m.startsAt).getTime() >= now - 864e5)
    .slice(0, 5);

  const followUps = mems
    .filter((m) => m.type === "follow_up" && m.resolved === 0)
    .slice(0, 6);

  const taskCounts = { todo: 0, in_progress: 0, blocked: 0, done: 0 };
  for (const t of allTasks) {
    taskCounts[t.status] = (taskCounts[t.status] ?? 0) + 1;
  }

  return {
    objectives: obj,
    upcomingMeetings,
    followUps,
    recentRuns,
    taskCounts,
    docCount: docs,
  };
}

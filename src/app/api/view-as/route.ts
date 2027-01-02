import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { VIEW_AS_COOKIE, authorizeApi, findMember, viewAsValue } from "@/lib/org";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({ userId: z.string().uuid().nullable() });

/** Lets an admin see the app as a colleague does. A null userId goes back to being yourself. */
export async function POST(req: NextRequest) {
  const access = await authorizeApi();
  if (!access.ok) return access.response;
  if (!access.canViewAs) return NextResponse.json({ error: "Not allowed" }, { status: 403 });

  const body = bodySchema.safeParse(await req.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  const { userId } = body.data;

  const res = NextResponse.json({ ok: true });
  if (!userId) {
    res.cookies.delete(VIEW_AS_COOKIE);
    return res;
  }
  if (!(await findMember(access.org.id, userId))) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  res.cookies.set(VIEW_AS_COOKIE, viewAsValue(access.self.id, userId), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
  });
  return res;
}

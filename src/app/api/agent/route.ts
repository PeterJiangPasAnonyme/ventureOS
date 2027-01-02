import { NextRequest } from "next/server";
import { z } from "zod";
import { authorizeApi } from "@/lib/org";
import { runAgent } from "@/lib/ai/orchestrator";
import { copilotTypeEnum } from "@/lib/db/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const bodySchema = z.object({
  input: z.string().min(1).max(4000),
  copilotType: z.enum(copilotTypeEnum.enumValues).default("general"),
});

export async function POST(req: NextRequest) {
  const access = await authorizeApi();
  if (!access.ok) return access.response;
  const { org, viewer, viewingAs, self, session } = access;

  let parsed;
  try {
    parsed = bodySchema.parse(await req.json());
  } catch {
    return new Response(JSON.stringify({ error: "Invalid request body" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  // The signed-in account's own inbox and calendar are not the colleague's.
  const googleAccessToken = viewingAs ? undefined : session.accessToken;

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const event of runAgent({
          org,
          viewer,
          copilotType: parsed.copilotType,
          input: parsed.input,
          googleAccessToken,
          triggeredBy: viewingAs ? `view-as:${self.email}` : "user",
        })) {
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "Agent failed";
        controller.enqueue(
          encoder.encode(JSON.stringify({ type: "error", message }) + "\n")
        );
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    },
  });
}

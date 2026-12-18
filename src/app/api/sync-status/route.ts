import { after } from "next/server";
import { isCronAuthorized } from "@/infrastructure/http/cron-authorization";
import { drainManualUpdate } from "@/application/ingestion/drain-manual-update";
export const maxDuration = 300;
import { getPublicSynchronizationStatus } from "@/infrastructure/database/synchronization-state-repository";

export async function GET(request: Request) {
  const runId = new URL(request.url).searchParams.get("runId");
  if (!runId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(runId)) {
    return new Response(null, { status: 400 });
  }
  const result = await getPublicSynchronizationStatus(runId);
  return Response.json(result?.status ?? null, {
    status: result ? 200 : 404,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function POST(request: Request) {
  if (!isCronAuthorized(request)) return new Response(null, { status: 401 });
  const body = await request.json().catch(() => null);
  if (typeof body?.runId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(body.runId)) {
    return new Response(null, { status: 400 });
  }
  after(() => drainManualUpdate(body.runId));
  return new Response(null, { status: 202 });
}

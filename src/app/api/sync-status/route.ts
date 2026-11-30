import { after } from "next/server";
import { revalidateTag } from "next/cache";
import { continueManualCatalogUpdate } from "@/application/ingestion/manual-catalog-update";
import { catalogCountCacheTag } from "@/infrastructure/database/vehicle-listing-repository";
export const maxDuration = 300;
import { getPublicSynchronizationStatus } from "@/infrastructure/database/synchronization-state-repository";

export async function GET(request: Request) {
  const runId = new URL(request.url).searchParams.get("runId");
  if (!runId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(runId)) {
    return new Response(null, { status: 400 });
  }
  const result = await getPublicSynchronizationStatus(runId);
  if (result?.advanceManualQueue) {
    after(async () => {
      if (await continueManualCatalogUpdate(runId)) {
        revalidateTag(catalogCountCacheTag, { expire: 0 });
      }
    });
  }
  return Response.json(result?.status ?? null, {
    status: result ? 200 : 404,
    headers: { "Cache-Control": "no-store" },
  });
}

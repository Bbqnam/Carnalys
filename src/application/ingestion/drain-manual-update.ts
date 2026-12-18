import { revalidateTag } from "next/cache";
import { prisma } from "@/infrastructure/database/prisma";
import { catalogCountCacheTag } from "@/infrastructure/database/vehicle-listing-repository";
import { continueManualCatalogUpdate } from "./manual-catalog-update";
import { manualCatalogBudgetMs, manualCatalogProvider } from "./synchronization-status";

async function closeIncomplete(runId: string) {
  await prisma.$transaction(async (tx) => {
    const result = await tx.importRun.updateMany({
      where: { id: runId, provider: manualCatalogProvider, status: "running" },
      data: { status: "completed_with_errors", phase: "completed", completedAt: new Date(), stopReason: "background_incomplete" },
    });
    if (result.count) await tx.synchronizationLock.deleteMany({ where: { provider: manualCatalogProvider, runId } });
  });
}

// Keep headroom for the last marketplace request and handing off to another invocation.
export async function drainManualUpdate(runId: string) {
  const handoffAt = Date.now() + 150_000;
  try {
    for (;;) {
      const run = await prisma.importRun.findFirst({
        where: { id: runId, provider: manualCatalogProvider, status: "running" },
        select: { phase: true, startedAt: true },
      });
      if (!run || !run.phase.startsWith("queued:")) return;
      if (Date.now() >= run.startedAt.getTime() + manualCatalogBudgetMs) {
        await closeIncomplete(runId);
        return;
      }
      if (Date.now() >= handoffAt) {
        const host = process.env.VERCEL_PROJECT_PRODUCTION_URL;
        const secret = process.env.CRON_SECRET;
        if (!secret || !host || process.env.VERCEL_ENV !== "production") {
          throw new Error("Missing production worker configuration");
        }
        const response = await fetch(`https://${host}/api/sync-status`, {
          method: "POST",
          headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
          body: JSON.stringify({ runId }),
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
        if (response.status !== 202) throw new Error(`Worker handoff failed: ${response.status}`);
        return;
      }
      if (!await continueManualCatalogUpdate(runId)) return;
      revalidateTag(catalogCountCacheTag, { expire: 0 });
    }
  } catch (error) {
    console.error("Manual update stopped", error);
    await closeIncomplete(runId);
  }
}

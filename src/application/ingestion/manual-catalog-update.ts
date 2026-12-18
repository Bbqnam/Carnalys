import { refreshStoredListingAnalyses } from "@/infrastructure/database/listing-analysis-repository";
import { prisma } from "@/infrastructure/database/prisma";
import { existingListingDetailPayloads, existingListingPayloads } from "@/infrastructure/database/listing-write-repository";
import { BlocketUnofficialImporter } from "@/infrastructure/marketplaces/blocket-unofficial/importer";
import { HedinImporter } from "@/infrastructure/marketplaces/hedin/importer";
import { AutoheroImporter } from "@/infrastructure/marketplaces/autohero/importer";
import { SynchronizationAlreadyRunningError } from "@/infrastructure/database/synchronization-state-repository";
import { refreshBatchDerivedData, synchronizeMarketplace } from "./synchronize-marketplace";
import { manualCatalogBudgetMs, manualCatalogCanAdvance, manualCatalogLeaseMs, manualCatalogProvider, manualCatalogQueueState } from "./synchronization-status";

const manualSyncSliceMs = 45_000;

// Only the server worker advances this queue.
export async function continueManualCatalogUpdate(runId: string) {
  const parent = await prisma.importRun.findFirst({
    where: { id: runId, provider: manualCatalogProvider, status: "running" },
  });
  if (!parent || !manualCatalogCanAdvance(parent.phase, parent.heartbeatAt)) return false;
  const deadline = parent.startedAt.getTime() + manualCatalogBudgetMs;
  if (Date.now() >= deadline) return false;
  const importers = [
    new BlocketUnofficialImporter(undefined, existingListingDetailPayloads),
    new HedinImporter(undefined, existingListingPayloads),
    new AutoheroImporter(undefined, existingListingPayloads),
  ];
  const providers = importers.map((importer) => importer.provider);
  const legacyQueue = parent.phase.split(":")[3] !== "v3";
  const latest = legacyQueue
    ? await prisma.importRun.findMany({
        where: { provider: { in: providers }, startedAt: { gte: parent.startedAt } },
        orderBy: { startedAt: "desc" },
        distinct: ["provider"],
        select: { provider: true, status: true },
      })
    : [];
  const queue = manualCatalogQueueState(parent.phase, parent.failedCount, providers, latest);
  const { index, inheritedFailures } = queue;
  if (index < 0 || !importers[index]) return false;
  let completedSources = queue.completedSources;
  const workingPhase = `working:${index}:${completedSources}:v3`;
  const now = new Date();
  const claimed = await prisma.importRun.updateMany({
    where: {
      id: runId, status: "running", phase: parent.phase,
      OR: [
        { phase: { startsWith: "queued:" } },
        { heartbeatAt: null },
        { heartbeatAt: { lt: new Date(now.getTime() - manualCatalogLeaseMs) } },
      ],
    },
    data: { phase: workingPhase, heartbeatAt: now },
  });
  if (!claimed.count) return false;

  let createdCount = 0;
  let updatedCount = 0;
  let failedCount = 0;
  let continueSource = false;
  try {
    const result = await synchronizeMarketplace(importers[index], {
      mode: "incremental",
      incrementalCatchUp: true,
      resumeSince: parent.startedAt,
      newestPagesOnly: true,
      incrementalSliceEndsAt: Math.min(deadline, now.getTime() + manualSyncSliceMs),
      incrementalLookbackHours: 30,
      analysisRefreshLimit: 250,
      deferDerivedData: true,
    });
    if (result.changedListingIds.length > 0) {
      await prisma.importRun.updateMany({
        where: { id: runId, phase: workingPhase, heartbeatAt: now },
        data: { pagesProcessed: { increment: 1 } },
      });
      try {
        await refreshStoredListingAnalyses(result.changedListingIds, 250);
      } catch (error) {
        failedCount++;
        console.error("Catalogue analysis refresh failed", error);
      }
    }
    // Counts are cumulative across slices. Book them once when the source ends.
    continueSource = result.status === "interrupted" && result.pagesProcessed > 0 &&
      Date.now() < deadline;
    if (!continueSource) {
      createdCount = result.createdCount;
      updatedCount = result.updatedCount;
      failedCount += result.status === "completed" && result.stopReason !== "recent_limit" ? 0 : 1;
    }
  } catch (error) {
    failedCount = 1;
    if (!(error instanceof SynchronizationAlreadyRunningError)) {
      console.error(`Catalogue source ${importers[index].provider} failed`, error);
    }
  }

  if (!continueSource) completedSources |= 1 << index;
  const exhausted = Date.now() >= deadline;
  const allAttempted = completedSources === (1 << importers.length) - 1;
  if (exhausted && !allAttempted) failedCount++;
  const finished = exhausted || allAttempted;
  let nextIndex = (index + 1) % importers.length;
  while (!finished && (completedSources & (1 << nextIndex))) {
    nextIndex = (nextIndex + 1) % importers.length;
  }
  if (finished && !exhausted && await refreshBatchDerivedData([])) failedCount++;
  return prisma.$transaction(async (transaction) => {
    const updated = await transaction.importRun.updateMany({
      where: { id: runId, phase: workingPhase, heartbeatAt: now },
      data: {
        phase: finished ? "completed" : `queued:${nextIndex}:${completedSources}:v3`,
        heartbeatAt: new Date(),
        createdCount: { increment: createdCount },
        updatedCount: { increment: updatedCount },
        failedCount: legacyQueue ? inheritedFailures + failedCount : { increment: failedCount },
        status: finished
          ? inheritedFailures + failedCount > 0 ? "completed_with_errors" : "completed"
          : "running",
        completedAt: finished ? new Date() : undefined,
        stopReason: finished ? "catalog_update_finished" : undefined,
      },
    });
    // A later invocation can reclaim a timed out lease. Its state takes priority.
    if (!updated.count) return false;
    if (finished) {
      await transaction.synchronizationLock.deleteMany({
        where: { provider: manualCatalogProvider, runId },
      });
    } else {
      await transaction.synchronizationLock.updateMany({
        where: { provider: manualCatalogProvider, runId },
        data: { heartbeatAt: new Date() },
      });
    }
    return true;
  });
}

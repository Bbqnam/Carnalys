import { pageCoversPreviousUpdate } from "./incremental-coverage";
import type {
  MarketplaceImporter,
  SynchronizationMode,
} from "./types";
import { refreshCatalogFacets } from "@/infrastructure/database/catalog-facet-repository";
import { refreshStoredListingAnalyses } from "@/infrastructure/database/listing-analysis-repository";
import {
  existingListingExternalIds,
  refreshedExternalIds,
  markMissingListingsRemovedSafely,
  refreshAllVehicleRepresentatives,
  upsertNormalizedListings,
} from "@/infrastructure/database/listing-write-repository";
import {
  advanceCheckpoint,
  checkpointPartition,
  ensureRootCheckpoint,
  failCheckpoint,
  failSynchronizationRun,
  finishSynchronizationRun,
  getLatestIncrementalCoverage,
  hasSynchronizationCheckpoints,
  freezeIncrementalCutoff,
  interruptSynchronizationRun,
  nextReconciliationCheckpoint,
  reconciliationCompletion,
  recordIncrementalProgress,
  recordRequestFailure,
  recordSynchronizationError,
  setSynchronizationPhase,
  splitCheckpoint,
  startCheckpoint,
  startSynchronizationRun,
  synchronizationRunResult,
  type SynchronizationRunHandle,
} from "@/infrastructure/database/synchronization-state-repository";

export interface SynchronizationOptions {
  mode?: SynchronizationMode;
  resumeOnly?: boolean;
  incrementalLookbackHours?: number;
  incrementalMaximumPages?: number;
  incrementalCatchUp?: boolean;
  resumeSince?: Date;
  newestPassUntil?: number;
  newestPagesOnly?: boolean;
  // A bounded repair can start directly in the price ranges below the feed cap.
  repairWindow?: { since: Date; alreadyReadSince: Date };
  incrementalSliceEndsAt?: number;
  incrementalKnownPageThreshold?: number;
  analysisRefreshLimit?: number;
  onProgress?: (message: string) => void;
  shouldStop?: () => boolean;
  /**
   * Skip the post-fetch analyses/facets/representatives refresh and instead
   * return the changed listing ids so the caller can refresh once for a whole
   * batch of sources. Used by the multi-source incremental sweep, where doing
   * it per source rebuilt the catalog-wide facets and representatives four
   * times over. Incremental mode only; reconciliation always refreshes inline.
   */
  deferDerivedData?: boolean;
}

export interface IncrementalRunResult {
  changedListingIds: readonly string[];
}

class SynchronizationStopRequestedError extends Error {
  constructor() {
    super("Synkroniseringen avbröts efter senast sparade sida.");
    this.name = "SynchronizationStopRequestedError";
  }
}

function positiveInteger(value: number | undefined, fallback: number) {
  return value && Number.isInteger(value) && value > 0 ? value : fallback;
}

async function incrementalCoverageCutoff(
  run: SynchronizationRunHandle,
  options: SynchronizationOptions,
) {
  const frozen = Number(run.sourceScope.split(":cutoff=")[1]);
  if (Number.isFinite(frozen) && frozen > 0) return new Date(frozen);
  if (options.repairWindow) {
    await freezeIncrementalCutoff(run, options.repairWindow.since);
    return options.repairWindow.since;
  }
  const previous = await getLatestIncrementalCoverage(run.provider, options.newestPagesOnly);
  const cutoff = previous
    ? new Date(previous.startedAt.getTime() - 15 * 60_000)
    : new Date(run.startedAt.getTime() - positiveInteger(options.incrementalLookbackHours, 30) * 3_600_000);
  await freezeIncrementalCutoff(run, cutoff);
  return cutoff;
}

function progress(options: SynchronizationOptions, message: string) {
  options.onProgress?.(message);
}

function stopIfRequested(options: SynchronizationOptions) {
  if (options.shouldStop?.()) throw new SynchronizationStopRequestedError();
}

function partitionPageListings(
  partition: Parameters<MarketplaceImporter["splitPartition"]>[0],
  listings: Awaited<ReturnType<MarketplaceImporter["fetchPage"]>>["listings"],
) {
  const inside = [] as typeof listings[number][];
  const outside = [] as typeof listings[number][];

  for (const listing of listings) {
    const mileageMil = listing.listing.mileageKm / 10;
    const isOutside =
      listing.vehicle.modelYear < partition.yearFrom ||
      listing.vehicle.modelYear > partition.yearTo ||
      listing.listing.priceAmount < partition.priceFrom ||
      (!partition.unboundedPriceTo &&
        listing.listing.priceAmount > partition.priceTo) ||
      mileageMil < partition.mileageFrom ||
      mileageMil > partition.mileageTo;
    (isOutside ? outside : inside).push(listing);
  }

  return { inside, outside };
}

function rememberChangedListings(
  rememberedIds: string[],
  newIds: readonly string[],
  limit: number,
) {
  for (const id of newIds) {
    if (rememberedIds.length >= limit) break;
    rememberedIds.push(id);
  }
}

async function refreshDerivedData(
  run: SynchronizationRunHandle,
  changedListingIds: readonly string[],
) {
  let failed = false;

  if (changedListingIds.length > 0) {
    try {
      await setSynchronizationPhase(run, "analyzing");
      await refreshStoredListingAnalyses(
        changedListingIds,
        changedListingIds.length,
      );
    } catch (error) {
      failed = true;
      await recordSynchronizationError(run, error, { phase: "analysis" });
    }
  }

  try {
    await setSynchronizationPhase(run, "refreshing_facets");
    await refreshCatalogFacets();
  } catch (error) {
    failed = true;
    await recordSynchronizationError(run, error, { phase: "facets" });
  }

  try {
    await refreshAllVehicleRepresentatives();
  } catch (error) {
    failed = true;
    await recordSynchronizationError(run, error, { phase: "representatives" });
  }

  return failed;
}

/**
 * The `deferDerivedData` counterpart of {@link refreshDerivedData}: one
 * analyses/facets/representatives pass for a whole batch of sources, with no
 * per-run bookkeeping (the runs it belongs to have already finished). Returns
 * true if any step failed; errors are logged, not thrown, so a facet-refresh
 * blip never masks a successful ingest.
 */
export async function refreshBatchDerivedData(
  changedListingIds: readonly string[],
): Promise<boolean> {
  let failed = false;

  if (changedListingIds.length > 0) {
    try {
      await refreshStoredListingAnalyses(
        changedListingIds,
        changedListingIds.length,
      );
    } catch (error) {
      failed = true;
      console.error("Batch-analys av ändrade annonser misslyckades.", error);
    }
  }

  try {
    await refreshCatalogFacets();
  } catch (error) {
    failed = true;
    console.error("Uppdatering av katalogfacetter misslyckades.", error);
  }

  try {
    await refreshAllVehicleRepresentatives();
  } catch (error) {
    failed = true;
    console.error("Uppdatering av fordonsrepresentanter misslyckades.", error);
  }

  return failed;
}

async function runIncrementalSynchronization(
  importer: MarketplaceImporter,
  run: SynchronizationRunHandle,
  options: SynchronizationOptions,
) {
  const catchUp = options.incrementalCatchUp;
  const maximumPages = catchUp
    ? Infinity
    : positiveInteger(options.incrementalMaximumPages, 40);
  const knownPageThreshold = positiveInteger(
    options.incrementalKnownPageThreshold,
    2,
  );
  const lookbackHours = positiveInteger(options.incrementalLookbackHours, 72);
  const analysisLimit = positiveInteger(options.analysisRefreshLimit, 250);
  const cutoff = catchUp
    ? await incrementalCoverageCutoff(run, options)
    : new Date(run.startedAt.getTime() - lookbackHours * 3_600_000);
  const changedListingIds: string[] = [];
  let consecutiveKnownOldPages = 0;
  let stopReason = "maximum_pages";

  await setSynchronizationPhase(run, "incremental");
  const savedRun = await synchronizationRunResult(run.id);
  const firstPage = catchUp ? savedRun.pagesProcessed + 1 : 1;
  for (let pageNumber = firstPage; pageNumber <= maximumPages; pageNumber += 1) {
    stopIfRequested(options);
    const page = await importer.fetchPage(
      { page: pageNumber, sortOrder: "PUBLISHED_DESC" },
      (failure) =>
        recordRequestFailure(run, failure, {
          phase: "incremental_fetch",
          page: pageNumber,
        }),
    );
    const externalIds = page.listings.map(
      ({ source }) => source.externalId,
    );
    const knownIds = await existingListingExternalIds(
      importer.provider,
      externalIds,
      catchUp ? cutoff : undefined,
    );
    const writeResult = await upsertNormalizedListings(
      page.listings,
      new Date(),
    );
    rememberChangedListings(
      changedListingIds,
      writeResult.changedListingIds,
      analysisLimit,
    );
    await recordIncrementalProgress(run, {
      processedCount: page.listings.length,
      rejectedCount: page.rejectedCount,
      createdCount: writeResult.createdCount,
      updatedCount: writeResult.updatedCount,
      unchangedCount: writeResult.unchangedCount,
      lastProcessedExternalId: externalIds.at(-1),
    });

    if (page.rejectedCount > 0) {
      await recordSynchronizationError(
        run,
        new Error(`${page.rejectedCount} annonser på sidan kunde inte normaliseras.`),
        { phase: "incremental_normalize", page: pageNumber },
      );
    }

    const oldestPublishedAt = page.listings.reduce<Date | undefined>(
      (oldest, listing) => {
        const publishedAt = listing.source.publishedAt;
        if (!publishedAt) return oldest;
        return !oldest || publishedAt < oldest ? publishedAt : oldest;
      },
      undefined,
    );
    const pageWasAlreadyKnown =
      externalIds.length > 0 && externalIds.every((id) => knownIds.has(id));
    const pageReachedLookback = catchUp
      ? page.rejectedCount === 0 && page.listings.every(({ source }) =>
          !source.publishedAt || source.publishedAt <= cutoff)
      : oldestPublishedAt !== undefined && oldestPublishedAt <= cutoff;
    const coveredPage = catchUp
      ? pageCoversPreviousUpdate(page.listings, page.rejectedCount, knownIds, cutoff)
      : pageWasAlreadyKnown && pageReachedLookback;
    consecutiveKnownOldPages =
      coveredPage
        ? consecutiveKnownOldPages + 1
        : 0;

    progress(
      options,
      `Sida ${pageNumber}/${Math.min(page.lastPage, maximumPages)}: ${writeResult.createdCount} nya, ${writeResult.updatedCount} ändrade, ${writeResult.unchangedCount} oförändrade.`,
    );

    // A quick pass never establishes full coverage, even at a provider page cap.
    if (options.newestPassUntil && (Date.now() >= options.newestPassUntil ||
        page.currentPage >= page.lastPage || consecutiveKnownOldPages >= knownPageThreshold)) {
      stopReason = "newest_pass";
      break;
    }
    if (consecutiveKnownOldPages >= (options.incrementalSliceEndsAt && !options.newestPagesOnly ? 1 : knownPageThreshold)) {
      stopReason = catchUp ? "covered_previous_sync" : "known_lookback_boundary";
      break;
    }
    if (catchUp && page.currentPage >= page.lastPage &&
        page.totalMatches > importer.maximumResultsPerPartition) {
      if (options.newestPagesOnly) {
        if (importer.provider !== "blocket_unofficial") {
          stopReason = "recent_limit";
          break;
        }
        await seedPriceRanges(importer, run);
        if (options.incrementalSliceEndsAt && Date.now() >= options.incrementalSliceEndsAt) {
          await interruptSynchronizationRun(run, "Continue with the saved price ranges.");
          return { changedListingIds };
        }
        return runReconciliation(importer, run, options, changedListingIds);
      }
      return runReconciliation(importer, run, options);
    }
    if (page.currentPage >= page.lastPage) {
      stopReason = "source_exhausted";
      break;
    }
    if (options.incrementalSliceEndsAt && Date.now() >= options.incrementalSliceEndsAt) {
      await interruptSynchronizationRun(run, "Continue from the next saved page.");
      return { changedListingIds } satisfies IncrementalRunResult;
    }
  }

  const derivedDataFailed = options.deferDerivedData
    ? false
    : await refreshDerivedData(run, changedListingIds);
  const beforeFinish = await synchronizationRunResult(run.id);
  await finishSynchronizationRun(run, {
    status:
      beforeFinish.failedCount > 0 || derivedDataFailed
        ? "completed_with_errors"
        : "completed",
    stopReason: options.newestPagesOnly && stopReason !== "recent_limit" ? "recent_covered" : stopReason,
  });

  return { changedListingIds } satisfies IncrementalRunResult;
}

async function seedPriceRanges(importer: MarketplaceImporter, run: SynchronizationRunHandle) {
  const root = importer.initialReconciliationPartition(10_000_000);
  const checkpoint = await ensureRootCheckpoint(run, root);
  if (checkpoint.status === "split") return;
  await splitCheckpoint(run, checkpoint, [
    { ...root, priceTo: 149_999, unboundedPriceTo: false },
    { ...root, priceFrom: 150_000, priceTo: 299_999, unboundedPriceTo: false },
    { ...root, priceFrom: 300_000, unboundedPriceTo: true },
  ]);
}

async function runReconciliation(
  importer: MarketplaceImporter,
  run: SynchronizationRunHandle,
  options: SynchronizationOptions,
  changedListingIds: string[] = [],
) {
  const analysisLimit = positiveInteger(options.analysisRefreshLimit, 250);
  const catchUp = run.mode === "incremental" && options.incrementalCatchUp;
  const cutoff = catchUp ? await incrementalCoverageCutoff(run, options) : run.startedAt;
  let activeCheckpoint:
    | Awaited<ReturnType<typeof nextReconciliationCheckpoint>>
    | undefined;

  try {
    await setSynchronizationPhase(run, run.resumed ? "resuming" : "discovering");
    if (!options.newestPagesOnly && (!run.resumed || catchUp && !await hasSynchronizationCheckpoints(run.id))) {
      const maximumPrice = await importer.discoverCurrentMaximumPrice((failure) =>
        recordRequestFailure(run, failure, { phase: "price_discovery", page: 1 }),
      );
      await ensureRootCheckpoint(
        run,
        importer.initialReconciliationPartition(maximumPrice),
      );
    }

    while ((activeCheckpoint = await nextReconciliationCheckpoint(run.id))) {
      stopIfRequested(options);
      await startCheckpoint(run, activeCheckpoint.id);
      const partition = checkpointPartition(activeCheckpoint);
      const page = await importer.fetchPage(
        {
          partition,
          page: activeCheckpoint.nextPage,
          sortOrder: "PUBLISHED_DESC",
        },
        (failure) =>
          recordRequestFailure(run, failure, {
            phase: "reconciliation_fetch",
            checkpointId: activeCheckpoint?.id,
            page: activeCheckpoint?.nextPage,
          }),
      );
      const partitionedListings = partitionPageListings(
        partition,
        page.listings,
      );

      const knownIds = catchUp
        ? await existingListingExternalIds(importer.provider, page.listings.map(({ source }) => source.externalId), cutoff)
        : new Set<string>();
      if (options.newestPagesOnly && page.listings.length > 0 && !partitionedListings.inside.length) {
        throw new Error("Blocket returned only listings outside the requested price range");
      }
      const covered = catchUp && pageCoversPreviousUpdate(page.listings, page.rejectedCount, knownIds, cutoff);
      if (!covered && page.totalMatches > importer.maximumResultsPerPartition &&
          (!options.newestPagesOnly || page.currentPage >= page.lastPage)) {
        const partitions = importer.splitPartition(partition);
        await splitCheckpoint(run, activeCheckpoint, partitions);
        progress(
          options,
          `Delade överfull partition ${activeCheckpoint.sequence} (${page.totalMatches.toLocaleString("sv-SE")} träffar).`,
        );
        activeCheckpoint = undefined;
        if (options.incrementalSliceEndsAt && Date.now() >= options.incrementalSliceEndsAt) {
          await interruptSynchronizationRun(run, "Continue the saved search partitions.");
          return { changedListingIds };
        }
        continue;
      }

      // Price ranges revisit the top of the feed. Keep the dates for boundary
      // checks but avoid writing the same ads a second time.
      const saved = options.newestPagesOnly
        ? await refreshedExternalIds(importer.provider, partitionedListings.inside.map(row => row.source.externalId),
            options.repairWindow?.alreadyReadSince ?? run.startedAt)
        : new Set<string>();
      const toSave = partitionedListings.inside.filter(row => !saved.has(row.source.externalId));
      const writeResult = toSave.length ? await upsertNormalizedListings(toSave, new Date())
        : { createdCount: 0, updatedCount: 0, unchangedCount: 0, changedListingIds: [] };
      rememberChangedListings(
        changedListingIds,
        writeResult.changedListingIds,
        analysisLimit,
      );
      await advanceCheckpoint(
        run,
        activeCheckpoint.id,
        covered ? { ...page, lastPage: page.currentPage } : page,
        {
          processedCount: page.listings.length,
          rejectedCount: page.rejectedCount + partitionedListings.outside.length,
          createdCount: writeResult.createdCount,
          updatedCount: writeResult.updatedCount,
          unchangedCount: writeResult.unchangedCount,
          lastProcessedExternalId: page.listings.at(-1)?.source.externalId,
        },
      );
      if (page.rejectedCount > 0) {
        await recordSynchronizationError(
          run,
          new Error(`${page.rejectedCount} annonser på sidan kunde inte normaliseras.`),
          {
            phase: "reconciliation_normalize",
            checkpointId: activeCheckpoint.id,
            page: page.currentPage,
          },
        );
      }
      if (partitionedListings.outside.length > 0) {
        const externalIds = partitionedListings.outside
          .slice(0, 5)
          .map((listing) => listing.source.externalId)
          .join(", ");
        await recordSynchronizationError(
          run,
          new Error(
            `${partitionedListings.outside.length} annonser låg utanför den begärda sökpartitionen och hoppades över (${externalIds}).`,
          ),
          {
            phase: "reconciliation_partition_mismatch",
            checkpointId: activeCheckpoint.id,
            page: page.currentPage,
          },
        );
      }
      progress(
        options,
        `Partition ${activeCheckpoint.sequence}, sida ${page.currentPage}/${page.lastPage}: ${writeResult.createdCount} nya, ${writeResult.updatedCount} ändrade, ${writeResult.unchangedCount} oförändrade.`,
      );
      activeCheckpoint = undefined;
      if (options.incrementalSliceEndsAt && Date.now() >= options.incrementalSliceEndsAt &&
          await nextReconciliationCheckpoint(run.id)) {
        await interruptSynchronizationRun(run, "Continue the saved search partitions.");
        return { changedListingIds };
      }
    }

    const completion = await reconciliationCompletion(run.id);
    let removedCount = completion.removedCount;
    if (completion.cleanupEligible && !completion.cleanupAppliedAt) {
      await setSynchronizationPhase(run, "reconciling_removals");
      removedCount = await markMissingListingsRemovedSafely(
        importer.provider,
        importer.scope,
        run.id,
        run.startedAt,
      );
    }
    const derivedDataFailed = options.deferDerivedData
      ? false
      : await refreshDerivedData(run, changedListingIds);
    await finishSynchronizationRun(run, {
      status:
        completion.failedCount > 0 ||
        completion.unfinishedCheckpointCount > 0 ||
        derivedDataFailed
          ? "completed_with_errors"
          : "completed",
      removedCount,
      failedCount: catchUp ? completion.failedCount : undefined,
      stopReason: options.newestPagesOnly ? "recent_covered" : catchUp ? "covered_previous_sync" : completion.cleanupEligible
        ? "full_traversal_verified"
        : "full_traversal_cleanup_withheld",
    });
    return { changedListingIds };
  } catch (error) {
    if (activeCheckpoint) {
      await failCheckpoint(run, activeCheckpoint.id, error);
    }
    throw error;
  }
}

export async function synchronizeMarketplace(
  importer: MarketplaceImporter,
  options: SynchronizationOptions = {},
) {
  const mode = options.mode ?? "incremental";
  const run = await startSynchronizationRun({
    provider: importer.provider,
    sourceScope: importer.scope,
    checkpointScope: options.newestPagesOnly
      ? `${importer.checkpointScope ?? importer.scope}:recent`
      : importer.checkpointScope,
    mode,
    resumeOnly: options.resumeOnly,
    resumeIncremental: options.incrementalCatchUp,
    resumeSince: options.resumeSince,
  });

  try {
    let incrementalRun: IncrementalRunResult | undefined;
    if (options.repairWindow && options.newestPagesOnly && importer.provider === "blocket_unofficial") {
      await seedPriceRanges(importer, run);
    }
    if (mode === "reconciliation" ||
        options.incrementalCatchUp && await hasSynchronizationCheckpoints(run.id)) {
      incrementalRun = await runReconciliation(importer, run, options);
    } else {
      incrementalRun = await runIncrementalSynchronization(importer, run, options);
    }
    const result = await synchronizationRunResult(run.id);
    return {
      ...result,
      changedListingIds: incrementalRun?.changedListingIds ?? [],
    };
  } catch (error) {
    if (error instanceof SynchronizationStopRequestedError) {
      await interruptSynchronizationRun(run, error.message);
      throw error;
    }
    await recordSynchronizationError(run, error, { phase: "fatal" }).catch(
      () => undefined,
    );
    await failSynchronizationRun(run, error).catch(() => undefined);
    throw error;
  }
}

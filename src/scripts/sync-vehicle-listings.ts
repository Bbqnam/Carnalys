import "dotenv/config";

import { synchronizeMarketplace } from "@/application/ingestion/synchronize-marketplace";
import type { SynchronizationMode } from "@/application/ingestion/types";
import { initializeDatabase, prisma } from "@/infrastructure/database/prisma";
import {
  NoResumableSynchronizationError,
  SynchronizationAlreadyRunningError,
} from "@/infrastructure/database/synchronization-state-repository";
import {
  existingListingDetailPayloads,
  existingListingPayloads,
} from "@/infrastructure/database/listing-write-repository";
import { BlocketUnofficialImporter } from "@/infrastructure/marketplaces/blocket-unofficial/importer";
import { HedinImporter } from "@/infrastructure/marketplaces/hedin/importer";
import { AutoheroImporter } from "@/infrastructure/marketplaces/autohero/importer";

function environmentInteger(name: string, fallback: number) {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const command = process.argv[2] ?? "incremental";
const sourceArgument = process.argv.find((argument) => argument.startsWith("--source="));
const source = sourceArgument?.split("=", 2)[1] ?? "blocket";
if (
  source !== "blocket" &&
  source !== "hedin" &&
  source !== "autohero"
) {
  throw new Error(
    `Okänd källa: ${source}. Välj blocket, hedin eller autohero.`,
  );
}
const watch = command === "watch" || process.argv.includes("--watch");
if (watch && source !== "blocket") {
  throw new Error(
    "Endast Blocket har watcher-läge. Kör en avgränsad synkronisering för övriga källor.",
  );
}
const mode: SynchronizationMode =
  command === "full" || command === "resume" ? "reconciliation" : "incremental";
const resumeOnly = command === "resume";
let stopping = false;

process.once("SIGINT", () => {
  stopping = true;
  console.log("Stoppar efter den pågående sidan har sparats…");
});
process.once("SIGTERM", () => {
  stopping = true;
});

async function runOnce() {
  console.log(
    mode === "reconciliation"
      ? resumeOnly
        ? "Återupptar avbruten full synkronisering…"
        : "Startar eller återupptar full synkronisering…"
      : "Hämtar de senaste fordonsannonserna…",
  );
  const importer =
    source === "hedin"
          ? new HedinImporter(undefined, existingListingPayloads)
          : source === "autohero"
            ? new AutoheroImporter(undefined, existingListingPayloads)
            : new BlocketUnofficialImporter(undefined, existingListingDetailPayloads);
  const envPrefix =
    source === "hedin"
          ? "HEDIN"
          : source === "autohero"
            ? "AUTOHERO"
            : "BLOCKET";
  const maxPagesEnv = `${envPrefix}_INCREMENTAL_MAX_PAGES`;
  const knownPagesEnv = `${envPrefix}_INCREMENTAL_KNOWN_PAGES`;
  const repair = source === "blocket" && process.argv.includes("--repair-recent");
  const latestFirst = repair || process.argv.includes("--latest-first");
  const repairWindow = repair ? {
    since: new Date(process.env.REPAIR_FROM ?? ""),
    alreadyReadSince: new Date(process.env.REPAIR_READ_SINCE ?? ""),
  } : undefined;
  if (repairWindow && !(repairWindow.since < repairWindow.alreadyReadSince && repairWindow.alreadyReadSince <= new Date())) {
    throw new Error("Invalid Blocket recovery window");
  }
  const result = await synchronizeMarketplace(importer, {
    mode,
    resumeOnly,
    newestPagesOnly: latestFirst,
    repairWindow,
    resumeSince: latestFirst ? new Date() : undefined,
    incrementalSliceEndsAt: repair ? Date.now() + 50 * 60_000 : latestFirst ? Date.now() + 22 * 60_000 : process.argv.includes("--bounded-recovery") ? Date.now() + 35 * 60_000 : undefined,
    incrementalCatchUp: latestFirst || process.argv.includes("--catch-up"),
    incrementalLookbackHours: environmentInteger(
      "BLOCKET_INCREMENTAL_LOOKBACK_HOURS",
      72,
    ),
    incrementalMaximumPages: latestFirst ? Number.MAX_SAFE_INTEGER : process.argv.includes("--sample")
      ? 1
      : environmentInteger(maxPagesEnv, source === "blocket" ? 40 : 20),
    incrementalKnownPageThreshold: environmentInteger(knownPagesEnv, 2),
    analysisRefreshLimit: environmentInteger("SYNC_ANALYSIS_REFRESH_LIMIT", 250),
    onProgress: console.log,
    shouldStop: () => stopping,
  });

  console.log(
    `Körning ${result.id} klar: ${result.createdCount} nya, ${result.updatedCount} ändrade, ${result.unchangedCount} oförändrade, ${result.failedCount} avvisade och ${result.removedCount} borttagna. Stopporsak: ${result.stopReason ?? "okänd"}.`,
  );
}

async function waitForNextRun(milliseconds: number) {
  const pollMilliseconds = Math.min(milliseconds, 30_000);
  let remaining = milliseconds;
  while (!stopping && remaining > 0) {
    const delay = Math.min(pollMilliseconds, remaining);
    await new Promise((resolve) => setTimeout(resolve, delay));
    remaining -= delay;
  }
}

async function main() {
  await initializeDatabase();
  if (!watch) {
    while (!stopping) {
      try {
        await runOnce();
        return;
      } catch (error) {
        if (!(error instanceof SynchronizationAlreadyRunningError)) throw error;
        console.log("Another writer owns this source. Waiting before continuing coverage.");
        await waitForNextRun(10_000);
      }
    }
    return;
  }

  const intervalMinutes = environmentInteger(
    "DATA_SYNC_WATCH_INTERVAL_MINUTES",
    15,
  );
  console.log(`Automatisk synkronisering kör var ${intervalMinutes}:e minut.`);
  while (!stopping) {
    try {
      await runOnce();
    } catch (error) {
      if (error instanceof SynchronizationAlreadyRunningError) {
        console.warn(error.message);
      } else {
        console.error(
          "Synkroniseringen misslyckades. Befintlig katalog används vidare.",
          error,
        );
      }
    }
    if (!stopping) {
      await waitForNextRun(intervalMinutes * 60 * 1_000);
    }
  }
}

main()
  .catch((error: unknown) => {
    if (
      error instanceof SynchronizationAlreadyRunningError ||
      error instanceof NoResumableSynchronizationError
    ) {
      console.error(error.message);
    } else {
      console.error(
        "Synkroniseringen misslyckades. Befintlig katalog används vidare.",
        error,
      );
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

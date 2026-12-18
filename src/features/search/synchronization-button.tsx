"use client";

import { useRouter } from "next/navigation";
import { useActionState, useCallback, useEffect, useState } from "react";
import { synchronizeLatestListings, type ManualSynchronizationState } from "@/app/actions";
import { manualCatalogBudgetMs, type SynchronizationStatus } from "@/application/ingestion/synchronization-status";
import type { Locale } from "./copy";
import { RefreshIcon } from "./icons";

const initialState: ManualSynchronizationState = { outcome: "idle" };
const autoDismissMilliseconds = 6_000;
const progressPollMilliseconds = 4_000;
const foregroundMilliseconds = 30_000;
const refreshMilliseconds = 12_000;
const noProgressMilliseconds = 4 * 60_000;

type FinishedUpdate = {
  runId: string;
  status: Exclude<SynchronizationStatus, { outcome: "running" }> | { outcome: "unavailable" | "background" };
};

function SynchronizationStatusMessage({ message }: { message: string }) {
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const timeout = setTimeout(() => setDismissed(true), autoDismissMilliseconds);
    return () => clearTimeout(timeout);
  }, []);

  if (dismissed) return null;

  return (
    <p
      aria-live="polite"
      className="absolute right-0 top-[calc(100%+0.5rem)] z-30 w-64 rounded-xl border border-border bg-surface px-3 py-2.5 text-xs leading-5 text-ink-muted shadow-[0_10px_30px_rgba(24,36,28,0.12)]"
      id="synchronization-status"
    >
      {message}
    </p>
  );
}

interface SynchronizationButtonProps {
  activeSynchronization?: {
    runId: string;
    startedAt: string;
    fetchedCount: number;
  };
  locale: Locale;
}

export function SynchronizationButton(props: SynchronizationButtonProps) {
  const [attempt, setAttempt] = useState(0);
  const reset = useCallback(() => setAttempt((value) => value + 1), []);
  return <UpdateAttempt key={attempt} timedOut={attempt > 0} {...props} onTimeout={reset} />;
}

function UpdateAttempt({
  onTimeout,
  timedOut,
  activeSynchronization,
  locale,
}: SynchronizationButtonProps & { onTimeout: () => void; timedOut: boolean }) {
  const [state, formAction, pending] = useActionState(
    synchronizeLatestListings,
    initialState,
  );
  const router = useRouter();
  const [progress, setProgress] = useState<{ runId: string; fetchedCount: number }>();
  const [finishedUpdate, setFinishedUpdate] = useState<FinishedUpdate>();
  const [backgroundRunId, setBackgroundRunId] = useState<string>();
  useEffect(() => {
    if (!pending) return;
    const timeout = setTimeout(onTimeout, foregroundMilliseconds);
    return () => clearTimeout(timeout);
  }, [pending, onTimeout]);
  const useActionRun = state.runId && (!activeSynchronization ||
    (state.startedAt ?? "") >= activeSynchronization.startedAt);
  const runId = useActionRun ? state.runId : activeSynchronization?.runId;
  const isBusy = Boolean(runId && finishedUpdate?.runId !== runId);
  const isBackground = isBusy && backgroundRunId === runId;

  useEffect(() => {
    if (!runId || !isBusy) return;
    const timer = setTimeout(() => setBackgroundRunId(runId), foregroundMilliseconds);
    return () => clearTimeout(timer);
  }, [runId, isBusy]);

  useEffect(() => {
    if (!runId || !isBusy || pending) return;
    const id = runId;
    let controller: AbortController | undefined;
    let cancelled = false;
    let timeout: ReturnType<typeof setTimeout>;
    let failures = 0;
    let fetchedCount = 0;
    let refreshedRevision = 0;
    let wantedRevision = 0;
    let lastRefresh = 0;
    const pollingSince = Date.now();
    let lastProgress = pollingSince;

    function finish(status: FinishedUpdate["status"]) {
      setFinishedUpdate({ runId: id, status });
      router.refresh();
    }

    async function poll() {
      if (document.visibilityState === "hidden") {
        lastProgress = Date.now();
        timeout = setTimeout(poll, 30_000);
        return;
      }
      controller = new AbortController();
      const requestTimeout = setTimeout(() => controller?.abort(), 10_000);
      try {
        const response = await fetch(`/api/sync-status?runId=${encodeURIComponent(id)}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (cancelled) return;
        if (response.status === 404) {
          finish({ outcome: "unavailable" });
          return;
        }
        if (!response.ok) throw new Error(`Sync status returned ${response.status}`);
        const status: SynchronizationStatus = await response.json();
        if (cancelled) return;
        failures = 0;

        if (status.outcome !== "running") {
          finish(status);
          return;
        }
        const now = Date.now();
        if (status.fetchedCount !== fetchedCount || (status.revision ?? 0) > wantedRevision) {
          fetchedCount = status.fetchedCount;
          wantedRevision = status.revision ?? 0;
          lastProgress = now;
          setProgress({ runId: id, fetchedCount });
        }
        if (wantedRevision > refreshedRevision && now - lastRefresh >= refreshMilliseconds) {
          refreshedRevision = wantedRevision;
          lastRefresh = now;
          router.refresh();
        }
        if (now - lastProgress >= noProgressMilliseconds) {
          finish({ outcome: "background" });
          return;
        }
      } catch {
        if (cancelled) return;
        failures += 1;
        if (failures >= 4) {
          finish({ outcome: "unavailable" });
          return;
        }
      } finally {
        clearTimeout(requestTimeout);
      }

      const interval = Date.now() - pollingSince >= foregroundMilliseconds ? 30_000 : progressPollMilliseconds;
      timeout = setTimeout(poll, interval * Math.max(1, failures));
    }

    const limit = setTimeout(() => {
      cancelled = true;
      controller?.abort();
      clearTimeout(timeout);
      finish({ outcome: "background" });
    }, manualCatalogBudgetMs + 10_000);
    void poll();
    return () => {
      clearTimeout(limit);
      cancelled = true;
      controller?.abort();
      clearTimeout(timeout);
    };
  }, [runId, isBusy, pending, router]);

  const english = locale === "en";
  const status = !pending && finishedUpdate?.runId === runId ? finishedUpdate?.status : undefined;
  const timeoutExpired = timedOut && state.outcome === "idle";
  const label = (() => {
    if (pending) return english ? "Starting…" : "Startar…";
    if (isBusy) {
      if (isBackground) return english ? "Still updating" : "Uppdatering pågår";
      return english ? "Checking ads…" : "Söker annonser…";
    }
    if (status?.outcome === "completed") {
      const { createdCount, updatedCount } = status;
      return english ? `${createdCount} new · ${updatedCount} updated` : `${createdCount} nya · ${updatedCount} uppdaterade`;
    }
    if (status?.outcome === "warning") return english ? "Partial update" : "Delvis uppdaterat";
    if (status?.outcome === "background") return english ? "Updating in background" : "Uppdaterar i bakgrunden";
    if (timeoutExpired || status?.outcome === "unavailable") return english ? "No response · Retry" : "Inget svar · Försök igen";
    if (status?.outcome === "failed" || state.outcome === "failed") return english ? "Failed · Retry" : "Fel · Försök igen";
    if (state.outcome === "busy") return english ? "Updated recently" : "Nyligen uppdaterad";
    return english ? "Update listings" : "Uppdatera annonser";
  })();
  const actionMessage = timeoutExpired
    ? english ? "No response from the server. Try again." : "Inget svar från servern. Försök igen."
    :
    status?.outcome === "completed"
      ? english
        ? `Done. ${status.createdCount} new and ${status.updatedCount} updated.`
        : `Klart. ${status.createdCount} nya och ${status.updatedCount} uppdaterade.`
      : status?.outcome === "warning"
        ? english
          ? `Partial update. ${status.createdCount} new, ${status.updatedCount} updated. Older ads are checked nightly.`
          : `Delvis uppdaterat. ${status.createdCount} nya, ${status.updatedCount} uppdaterade. Äldre annonser kontrolleras varje natt.`
        : status?.outcome === "unavailable"
          ? english ? "Could not check progress. Try again." : "Kunde inte kontrollera status. Försök igen."
          : status?.outcome === "background"
            ? english ? "Click to check progress." : "Klicka för att se status."
            : status?.outcome === "failed" || state.outcome === "failed"
            ? english ? "The update failed. Try again." : "Uppdateringen misslyckades. Försök igen."
            : isBackground
              ? english ? "Still checking ads. Click to check progress." : "Sökningen pågår. Klicka för att se status."
              : isBusy
                ? english ? "Checking for new listings…" : "Söker efter nya annonser…"
              : state.outcome === "busy"
                ? english ? "An update just ran. Try again shortly." : "En uppdatering kördes nyss. Försök igen om en stund."
                : undefined;

  const fetchedCount = progress?.runId === runId
    ? progress?.fetchedCount
    : activeSynchronization?.fetchedCount;
  const progressLabel = isBusy && !pending && fetchedCount
    ? fetchedCount.toLocaleString(english ? "en-SE" : "sv-SE")
    : undefined;

  return (
    <div className="relative flex items-center gap-2">
      {progressLabel ? (
        <span className="hidden shrink-0 whitespace-nowrap text-xs font-medium tabular-nums text-ink-muted sm:inline">
          {progressLabel}
        </span>
      ) : null}
      <form action={formAction} onSubmit={() => setFinishedUpdate(undefined)}>
        <button
          aria-describedby={
            actionMessage && !pending ? "synchronization-status" : undefined
          }
          aria-label={label}
          title={english ? "Update listings" : "Uppdatera annonser"}
          className="flex h-11 items-center gap-2 rounded-xl border border-border bg-surface-muted px-3.5 text-sm font-semibold text-accent-strong shadow-sm transition hover:border-border-strong hover:bg-surface hover:shadow-md active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-65"
          disabled={pending || (isBusy && !isBackground)}
          type="submit"
        >
          <RefreshIcon className={`size-4 ${pending || (isBusy && !isBackground) ? "animate-spin" : ""}`} />
          <span aria-live="polite" className="hidden sm:inline">
            {label}
          </span>
          <span className="sm:hidden text-xs" aria-live="polite">
            {pending || isBusy ? "…" : status?.outcome === "completed" ? `+${status.createdCount} / ↻${status.updatedCount}` : status || timeoutExpired || state.outcome !== "idle" ? "!" : ""}
          </span>
        </button>
      </form>
      {actionMessage && !pending ? (
        <SynchronizationStatusMessage key={actionMessage} message={actionMessage} />
      ) : null}
    </div>
  );
}

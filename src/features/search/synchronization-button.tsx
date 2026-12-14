"use client";

import { useRouter } from "next/navigation";
import { useActionState, useCallback, useEffect, useState } from "react";
import { synchronizeLatestListings, type ManualSynchronizationState } from "@/app/actions";
import type { SynchronizationStatus } from "@/application/ingestion/synchronization-status";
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
  status: Exclude<SynchronizationStatus, { outcome: "running" }> | { outcome: "unavailable" | "paused" };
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
  return <UpdateAttempt key={attempt} {...props} onTimeout={reset} />;
}

function UpdateAttempt({
  onTimeout,
  activeSynchronization,
  locale,
}: SynchronizationButtonProps & { onTimeout: () => void }) {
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
  const startedAt = useActionRun ? state.startedAt : activeSynchronization?.startedAt;
  const isBusy = Boolean(runId && finishedUpdate?.runId !== runId);
  const isBackground = isBusy && backgroundRunId === runId;

  useEffect(() => {
    if (!runId || !isBusy) return;
    const elapsed = startedAt ? Date.now() - Date.parse(startedAt) : 0;
    const timer = setTimeout(() => setBackgroundRunId(runId), Math.max(0, foregroundMilliseconds - elapsed));
    return () => clearTimeout(timer);
  }, [runId, isBusy, startedAt]);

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
    let lastProgress = Date.now();

    function finish(status: FinishedUpdate["status"]) {
      setFinishedUpdate({ runId: id, status });
      router.refresh();
    }

    async function poll() {
      if (document.visibilityState === "hidden") {
        lastProgress = Date.now();
        timeout = setTimeout(poll, progressPollMilliseconds);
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
          finish({ outcome: "paused" });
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

      timeout = setTimeout(poll, progressPollMilliseconds * Math.max(1, failures));
    }

    void poll();
    return () => {
      cancelled = true;
      controller?.abort();
      clearTimeout(timeout);
    };
  }, [runId, isBusy, pending, router]);

  const english = locale === "en";
  const label = pending
    ? english ? "Updating…" : "Uppdaterar…"
    : isBackground
      ? english ? "Update listings" : "Uppdatera annonser"
      : isBusy
        ? english ? "Update running" : "Uppdatering körs"
        : english ? "Update listings" : "Uppdatera annonser";

  const status = !pending && finishedUpdate?.runId === runId ? finishedUpdate?.status : undefined;
  const actionMessage =
    status?.outcome === "completed"
      ? english
        ? `Done. ${status.createdCount} new and ${status.updatedCount} updated.`
        : `Klart. ${status.createdCount} nya och ${status.updatedCount} uppdaterade.`
      : status?.outcome === "warning"
        ? english
          ? `Update incomplete. Sources requiring attention: ${status.failedSources?.join(", ") || "see source status"}.`
          : `Uppdateringen är ofullständig. Källor som behöver åtgärdas: ${status.failedSources?.join(", ") || "se källstatus"}.`
        : status?.outcome === "unavailable"
          ? english ? "Could not check progress. Tap Update to reconnect." : "Kunde inte kontrollera status. Tryck på Uppdatera för att återansluta."
          : status?.outcome === "paused"
            ? english ? "No recent progress. Tap Update to continue from the saved point." : "Inga nya framsteg. Tryck på Uppdatera för att fortsätta där synken pausades."
            : status?.outcome === "failed" || state.outcome === "failed"
            ? english ? "The update failed. Try again." : "Uppdateringen misslyckades. Försök igen."
            : isBackground
              ? undefined
              : isBusy
                ? english ? "Checking for new listings…" : "Söker efter nya annonser…"
              : state.outcome === "busy"
                ? english ? "An update just ran. Try again shortly." : "En uppdatering kördes nyss. Försök igen om en stund."
                : undefined;

  const fetchedCount = progress?.runId === runId
    ? progress?.fetchedCount
    : activeSynchronization?.fetchedCount;
  const progressLabel = isBusy && !isBackground && fetchedCount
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
          className="flex h-11 items-center gap-2 rounded-xl border border-border bg-surface-muted px-3.5 text-sm font-semibold text-accent-strong shadow-sm transition hover:border-border-strong hover:bg-surface hover:shadow-md active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-65"
          disabled={pending || (isBusy && !isBackground)}
          type="submit"
        >
          <RefreshIcon className={`size-4 ${pending || (isBusy && !isBackground) ? "animate-spin" : ""}`} />
          {/* The label used to disappear below xl, leaving a bare circle in a row
              where the sort and page-size controls beside it stay labelled — the
              one control whose purpose could not be guessed from its shape. It
              keeps its words down to sm and only drops them where the row is
              genuinely out of room. */}
          <span className="hidden sm:inline">{label}</span>
          <span className="sm:hidden" aria-hidden="true">
            {pending ? "…" : ""}
          </span>
          <span className="sr-only sm:hidden">{label}</span>
        </button>
      </form>
      {actionMessage && !pending ? (
        <SynchronizationStatusMessage key={actionMessage} message={actionMessage} />
      ) : null}
    </div>
  );
}

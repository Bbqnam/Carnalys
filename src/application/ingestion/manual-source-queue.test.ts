import assert from "node:assert/strict";
import test from "node:test";
import { manualCatalogQueueState } from "./synchronization-status";
import { listingSources } from "../../infrastructure/marketplaces/source-registry";

test("the active catalogue has three providers and preserves their progress", () => {
  const sources = Object.keys(listingSources);
  assert.deepEqual(sources, ["blocket_unofficial", "hedin", "autohero"]);
  assert.deepEqual(manualCatalogQueueState("queued:2:3:v3", 0, sources, []),
    { index: 2, completedSources: 3, inheritedFailures: 0 });
  assert.deepEqual(manualCatalogQueueState("queued:3:7:v2", 0, sources, [
    { provider: "bytbil", status: "completed" },
    { provider: "hedin", status: "completed" },
  ]), { index: 0, completedSources: 2, inheritedFailures: 0 });
});

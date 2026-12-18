// src/worker.ts — Temporal worker entry point (ADR-0007 M3-thin).
//
// Registers the AtlasCycle workflow + activities and InterventionSaga workflow + activities.
// Starts the worker on the appropriate task queues. Uses the Temporal TypeScript SDK.

import { Worker, NativeConnection } from "@temporalio/worker";
import * as activities from "./activities/atlasCycleActivities.js";
import * as interventionActivities from "./activities/interventionSagaActivities.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

async function run() {
  const address = process.env.TEMPORAL_ADDRESS || "localhost:7233";
  console.log(`[temporal-worker] Starting worker PID=${process.pid}, connecting to Temporal at ${address}`);
  const connection = await NativeConnection.connect({
    address,
  });

  const worker = await Worker.create({
    connection,
    workflowsPath: join(__dirname, "workflows"),
    activities: {
      ...activities,
      ...interventionActivities,
    },
    taskQueue: "atlas-cycle",
  });

  console.log("[temporal-worker] Worker started on taskQueue: atlas-cycle");
  await worker.run();
}

run().catch((err) => {
  console.error("[temporal-worker] Worker failed:", err);
  process.exit(1);
});

import { describe, expect, test, vi } from "vitest";

import { MAX_BATCH_SIZE } from "../shared/contracts";
import { callInBatches, CLIENT_BATCH_SIZE, submitInBatches } from "./batch";

/**
 * v0.6.1: `submitInBatches` serves RPCs WITHOUT truncation semantics (the
 * consistency repair). It must clamp every batch to the server's hard input
 * cap, preserve submission order, and expose each completed batch so a caller
 * can render partial results when a later batch throws.
 */
describe("submitInBatches", () => {
  test("submits serial bounded batches and aggregates results in order", async () => {
    const ids = Array.from({ length: 60 }, (_, index) => `id-${index}`);
    const batches: string[][] = [];
    const results = await submitInBatches(
      async (batch) => {
        batches.push(batch);
        return { results: batch.map((id) => ({ id, ok: true })) };
      },
      ids,
      undefined,
      CLIENT_BATCH_SIZE,
    );
    expect(batches).toHaveLength(Math.ceil(60 / CLIENT_BATCH_SIZE));
    expect(batches.flat()).toEqual(ids);
    expect(results.map((result) => result.id)).toEqual(ids);
  });

  test("clamps an oversized batch size to MAX_BATCH_SIZE", async () => {
    const ids = Array.from({ length: MAX_BATCH_SIZE * 2 + 5 }, (_, index) => `id-${index}`);
    const sizes: number[] = [];
    await submitInBatches(
      async (batch) => {
        sizes.push(batch.length);
        return { results: [] };
      },
      ids,
      undefined,
      MAX_BATCH_SIZE * 10,
    );
    expect(sizes.every((size) => size > 0 && size <= MAX_BATCH_SIZE)).toBe(true);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(ids.length);
  });

  test("onBatch observes completed batches even when a later batch throws", async () => {
    const ids = Array.from({ length: 50 }, (_, index) => `id-${index}`);
    const observed: string[] = [];
    let calls = 0;
    await expect(
      submitInBatches(
        async (batch) => {
          calls += 1;
          if (calls === 2) throw new Error("batch failed");
          return { results: batch };
        },
        ids,
        (results) => observed.push(...results),
        25,
      ),
    ).rejects.toThrow("batch failed");
    // Only the first batch completed; its results were observable before the throw.
    expect(observed).toEqual(ids.slice(0, 25));
  });

  test("an empty selection submits nothing", async () => {
    const submit = vi.fn(async () => ({ results: [] }));
    expect(await submitInBatches(submit, [])).toEqual([]);
    expect(submit).not.toHaveBeenCalled();
  });

  test("A2-ASC-1: keeps only the current batch's targets when the RPC returns the full snapshot", async () => {
    const ids = Array.from({ length: 60 }, (_, index) => `id-${index}`);
    const results = await submitInBatches(
      async (batch) => ({
        // Faithful server: a result for EVERY snapshot target — repaired for this
        // batch's confirmTargetIds, "Not in confirmTargetIds; skipped" for the rest.
        results: ids.map((id) => ({
          id,
          status: batch.includes(id) ? "repaired" : "skipped",
          error: batch.includes(id) ? null : "Not in confirmTargetIds; skipped",
        })),
      }),
      ids,
      undefined,
      CLIENT_BATCH_SIZE,
      (result) => result.id,
    );
    // Exactly N results in selection order, all repaired, no spurious skipped rows.
    expect(results).toHaveLength(ids.length);
    expect(results.map((result) => result.id)).toEqual(ids);
    expect(results.every((result) => result.status === "repaired")).toBe(true);
  });

  test("A2-ASC-1: onBatch only observes the current batch's targets on a mid-run failure", async () => {
    const ids = Array.from({ length: 50 }, (_, index) => `id-${index}`);
    const observed: Array<{ id: string; status: string }> = [];
    let calls = 0;
    await expect(
      submitInBatches(
        async (batch) => {
          calls += 1;
          if (calls === 2) throw new Error("batch failed");
          return {
            results: ids.map((id) => ({
              id,
              status: batch.includes(id) ? "repaired" : "skipped",
            })),
          };
        },
        ids,
        (results) => observed.push(...results),
        25,
        (result) => result.id,
      ),
    ).rejects.toThrow("batch failed");
    // Only the first batch's 25 targets were applied/observed — no other-batch skips.
    expect(observed).toHaveLength(25);
    expect(observed.map((result) => result.id)).toEqual(ids.slice(0, 25));
    expect(observed.every((result) => result.status === "repaired")).toBe(true);
  });
});

describe("callInBatches (cleanup truncation semantics, unchanged)", () => {
  test("a truncated batch stops the run and returns the disjoint remainder", async () => {
    const ids = Array.from({ length: 60 }, (_, index) => `id-${index}`);
    const { results, remainingIds } = await callInBatches(
      async ({ agentIds }) => ({
        results: agentIds.slice(0, 10),
        truncated: true,
        remainingIds: agentIds.slice(10),
      }),
      ids,
    );
    expect(results).toEqual(ids.slice(0, 10));
    expect(remainingIds).toEqual(ids.slice(10));
  });
});

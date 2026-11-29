import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const archivedSessionItemSchema = z.object({
  agentId: z.string(),
  provider: z.string(),
  title: z.string().nullable(),
  cwd: z.string(),
  archivedAt: z.string(),
});

export const cleanupResultSchema = z.object({
  agentId: z.string(),
  status: z.enum([
    "deleted",
    "not_found",
    "not_archived",
    "provider_unsupported",
    "provider_shared",
    "provider_failed",
    "paseo_failed",
  ]),
  providerDeleted: z.boolean(),
  paseoDeleted: z.boolean(),
  error: z.string().nullable(),
});

export const listArchivedSessions = defineRpc({
  name: "archived-cleanup.list",
  input: z.object({}),
  output: z.object({
    items: z.array(archivedSessionItemSchema),
  }),
});

export const cleanupArchivedSessions = defineRpc({
  name: "archived-cleanup.cleanup",
  input: z.object({
    agentIds: z.array(z.string()).min(1),
  }),
  output: z.object({
    results: z.array(cleanupResultSchema),
  }),
});

export const unarchiveResultSchema = z.object({
  agentId: z.string(),
  status: z.enum(["unarchived", "not_found", "failed"]),
  error: z.string().nullable(),
});

export const unarchiveArchivedSessions = defineRpc({
  name: "archived-cleanup.unarchive",
  input: z.object({
    agentIds: z.array(z.string()).min(1),
  }),
  output: z.object({
    results: z.array(unarchiveResultSchema),
  }),
});

export type ArchivedSessionItem = z.output<typeof archivedSessionItemSchema>;
export type CleanupResult = z.output<typeof cleanupResultSchema>;
export type UnarchiveResult = z.output<typeof unarchiveResultSchema>;

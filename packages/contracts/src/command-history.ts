import { z } from "zod";
import {
  CommandAttemptSchema,
  CommandRecordSchema,
  CommandStateSchema,
  CommandTypeSchema,
} from "./fabric.js";

export const CommandHistoryQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  state: CommandStateSchema.optional(),
  type: CommandTypeSchema.optional(),
  correlationId: z.string().trim().min(1).max(160).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
}).strict().superRefine((value, context) => {
  if (
    value.from
    && value.to
    && Date.parse(value.from) > Date.parse(value.to)
  ) {
    context.addIssue({
      code: "custom",
      path: ["from"],
      message: "from must not be later than to",
    });
  }
});
export type CommandHistoryQuery = z.infer<typeof CommandHistoryQuerySchema>;

export const CommandHistoryEntrySchema = z.object({
  command: CommandRecordSchema,
  attempts: z.array(CommandAttemptSchema).max(100),
}).strict();
export type CommandHistoryEntry = z.infer<typeof CommandHistoryEntrySchema>;

export const CommandHistoryPageSchema = z.object({
  items: z.array(CommandHistoryEntrySchema).max(100),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive().max(100),
  total: z.number().int().nonnegative(),
}).strict();
export type CommandHistoryPage = z.infer<typeof CommandHistoryPageSchema>;

import { z } from "zod";

// A Bug Reporter report reopened after it closed. The reporter's reason and
// files arrive as a separate evidence bundle. Entries are stored oldest first;
// investigations read them newest first so later evidence takes priority.
export const OdinReopeningSchema = z.object({
  id: z.string().regex(/^[\w-]{1,160}$/),
  reportId: z.string().regex(/^[\w-]{1,160}$/),
  artifactId: z.string().trim().min(1).max(160),
  reason: z.string().min(1).max(10_000),
  reopenedAt: z.string().datetime({ offset: true }),
  receivedAt: z.string().datetime({ offset: true }),
  reopenedBy: z.string().trim().min(1).max(240).optional(),
  attachmentCount: z.number().int().min(0).max(20),
}).strict();
export type OdinReopening = z.infer<typeof OdinReopeningSchema>;
export const MAX_ODIN_REOPENINGS = 20;

// Open projects (tabs). Display data only: the renderer never learns a project's absolute path.
import { z } from 'zod';

export const ProjectSummary = z
  .object({
    id: z.string(),
    /** Folder name once a folder is open in that project, else null. */
    name: z.string().nullable(),
    /** Agent runs in progress or waiting for a free slot. */
    agents: z.number().int().min(0),
    terminals: z.number().int().min(0),
    previewActive: z.boolean(),
  })
  .strict();
export type ProjectSummary = z.infer<typeof ProjectSummary>;
// There is no cap on open projects: Ctrl+1..9 reach the first nine, the rest are in the tab strip's overflow menu and
// the command bar.

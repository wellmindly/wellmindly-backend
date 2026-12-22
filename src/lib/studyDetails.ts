import { z } from 'zod';

/**
 * The optional study detail a student may share: year of study only. The database checks the
 * same values (migration 20261222500000_study_details). The other column from that migration is
 * no longer collected (privacy policy 2026-12-23): nothing writes or returns it, the PATCH below
 * refuses it as an unknown key, and it is omitted from every query (lib/prisma.ts). PREFER_NOT and "not given" (null) are reported to
 * universities as one "Not given" group, suppressed like any other (routes/university.ts).
 */
export const YEAR_OF_STUDY = ['FIRST', 'SECOND', 'THIRD', 'FOURTH_PLUS', 'POSTGRADUATE', 'PREFER_NOT'] as const;

export type YearOfStudy = (typeof YEAR_OF_STUDY)[number];

/** PATCH body: yearOfStudy (null clears it); any other key, faculty included, is refused. */
export const studyDetailsPatch = z
  .object({
    yearOfStudy: z.enum(YEAR_OF_STUDY).nullable().optional(),
  })
  .strict()
  .refine((b) => b.yearOfStudy !== undefined, { message: 'Nothing to update' });

/** The only selection of these fields outside university aggregates: the student's own. */
export const STUDY_DETAILS_SELECT = { yearOfStudy: true } as const;

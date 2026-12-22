import { z } from 'zod';

/**
 * Optional study details a student may share. The database checks the same values
 * (migration 20261222500000_study_details). PREFER_NOT and "not given" (null) are reported to
 * universities as one "Not given" group, suppressed like any other (routes/university.ts).
 */
export const YEAR_OF_STUDY = ['FIRST', 'SECOND', 'THIRD', 'FOURTH_PLUS', 'POSTGRADUATE', 'PREFER_NOT'] as const;
export const FACULTY = [
  'ARTS_HUMANITIES',
  'BUSINESS',
  'ENGINEERING_TECH',
  'HEALTH_MEDICINE',
  'LAW',
  'SCIENCES',
  'SOCIAL_SCIENCES',
  'OTHER',
  'PREFER_NOT',
] as const;

export type YearOfStudy = (typeof YEAR_OF_STUDY)[number];
export type Faculty = (typeof FACULTY)[number];

/** PATCH body: each field optional; null clears it; anything else must be an allowed value. */
export const studyDetailsPatch = z
  .object({
    yearOfStudy: z.enum(YEAR_OF_STUDY).nullable().optional(),
    faculty: z.enum(FACULTY).nullable().optional(),
  })
  .strict()
  .refine((b) => b.yearOfStudy !== undefined || b.faculty !== undefined, { message: 'Nothing to update' });

/** The only selection of these fields outside university aggregates: the student's own. */
export const STUDY_DETAILS_SELECT = { yearOfStudy: true, faculty: true } as const;

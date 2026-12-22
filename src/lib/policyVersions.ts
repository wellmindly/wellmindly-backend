/**
 * Current versions of what users accept. The single source for consent records
 * (src/lib/consent.ts). A version is the document's "Last updated" date as ISO
 * (yyyy-mm-dd), so it can be matched to the text the user saw.
 *
 * When the student app's legal text changes (wellmindly-frontend-student
 * src/pages/legal/legalContent.ts, the `updated` field), change the date here in
 * the same release. When the university staff notice text changes
 * (wellmindly-frontend-university), change its version: every university user is
 * then asked to accept it again.
 */
export const POLICY_VERSIONS = {
  terms: '2026-11-20',
  privacy: '2026-12-24',
  university_staff_notice: '2026-12-22',
} as const;

export type ConsentDocument = keyof typeof POLICY_VERSIONS;

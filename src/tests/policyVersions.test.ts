import { describe, it, expect } from 'vitest';
import { POLICY_VERSIONS } from '../lib/policyVersions';

// The versions recorded in ConsentRecord. Each must equal the "Last updated" date of the text the
// apps show (student legalContent.ts, the university portal's StaffNotice.tsx), so a change here
// ships with that text. Pinned on purpose: update this test with the text.
describe('POLICY_VERSIONS', () => {
  it('matches the current texts', () => {
    expect(POLICY_VERSIONS).toEqual({
      terms: '2026-11-20',
      privacy: '2026-12-24', // adds the Gemini self-discovery summaries; check-ins are a rating only
      university_staff_notice: '2026-12-22',
    });
  });

  it('every version is an ISO date', () => {
    for (const v of Object.values(POLICY_VERSIONS)) expect(v).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

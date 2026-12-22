/**
 * Who cancelled a counseling session (`CounselorSession.cancelledBy`, B-103). The status cannot
 * say it: an admin's cancel and a counselor's are both CANCELLED_BY_COUNSELOR. The database checks
 * the same values (migration 20261223100000_session_cancelled_by). NULL on rows cancelled before
 * the column existed; clients then fall back to the reason text.
 *
 * - STUDENT:   the student cancelled (POST /v1/students/sessions/:id/cancel)
 * - COUNSELOR: the counselor cancelled (PATCH /v1/counselors/me/sessions/:id/status)
 * - ADMIN:     a WellMindly admin cancelled (PUT /v1/admin/sessions/:id/cancel)
 * - SYSTEM:    WellMindly cancelled it automatically (the counselor's account was deleted)
 */
export const CANCELLED_BY = ['STUDENT', 'COUNSELOR', 'ADMIN', 'SYSTEM'] as const;
export type CancelledBy = (typeof CANCELLED_BY)[number];

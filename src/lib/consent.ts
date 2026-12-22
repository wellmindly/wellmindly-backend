import prisma from './prisma';
import { POLICY_VERSIONS, type ConsentDocument } from './policyVersions';

export type ConsentSource = 'signup' | 'signin' | 'google' | 'apple' | 'portal';

/**
 * Records that a user accepted the current version of each document. Idempotent: a version
 * already recorded keeps its first acceptedAt. Never throws: a failed write is logged (error
 * code only) and sign-in or sign-up carries on, exactly as before consent was recorded.
 */
export async function recordConsent(
  userId: string,
  documents: ConsentDocument[],
  source: ConsentSource
): Promise<boolean> {
  try {
    await prisma.consentRecord.createMany({
      data: documents.map((document) => ({ userId, document, version: POLICY_VERSIONS[document], source })),
      skipDuplicates: true,
    });
    return true;
  } catch (err) {
    const e = err as { code?: string; name?: string };
    console.warn(`[consent] could not record ${documents.join('+')} (${source}): ${e?.code || e?.name || 'error'}`);
    return false;
  }
}

/** Terms of Service and Privacy Policy: accepted by continuing on the sign-in and sign-up screens. */
export const SIGN_IN_DOCUMENTS: ConsentDocument[] = ['terms', 'privacy'];

/** A user's consent history, newest first. */
export async function listConsents(userId: string) {
  return prisma.consentRecord.findMany({
    where: { userId },
    select: { document: true, version: true, source: true, acceptedAt: true },
    orderBy: { acceptedAt: 'desc' },
  });
}

/** Whether the user has accepted the current version of a document. */
export async function hasCurrentConsent(userId: string, document: ConsentDocument): Promise<boolean> {
  const row = await prisma.consentRecord.findUnique({
    where: { userId_document_version: { userId, document, version: POLICY_VERSIONS[document] } },
    select: { id: true },
  });
  return !!row;
}

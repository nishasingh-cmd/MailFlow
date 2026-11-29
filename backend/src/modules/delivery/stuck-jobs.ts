import { prisma } from '../../config/db';

/** A job PROCESSING longer than this was interrupted (crash / restart mid-send). */
export const STUCK_AFTER_MS = 10 * 60 * 1000;

export const INTERRUPTED_MESSAGE =
  'Delivery was interrupted (server stopped mid-send); the outcome is unknown. Check with the recipient before retrying.';

/**
 * At-most-once recovery: stuck jobs are marked FAILED (visible in the Failed queue with a
 * clear reason) instead of being re-sent automatically, because the message may already have
 * been delivered. The user can retry explicitly.
 */
export async function recoverStuckJobs(
  now = new Date()
): Promise<{ email: number; whatsapp: number }> {
  const cutoff = new Date(now.getTime() - STUCK_AFTER_MS);
  const stuck = {
    status: 'PROCESSING' as const,
    OR: [{ lastAttemptAt: { lt: cutoff } }, { lastAttemptAt: null, updatedAt: { lt: cutoff } }],
  };

  const [email, whatsapp] = await Promise.all([
    prisma.emailQueue.updateMany({
      where: stuck,
      data: { status: 'FAILED', errorMessage: INTERRUPTED_MESSAGE },
    }),
    prisma.whatsappQueue.updateMany({
      where: stuck,
      data: { status: 'FAILED', errorMessage: INTERRUPTED_MESSAGE },
    }),
  ]);

  // Email log rows left in the transient SENDING state by an interrupted send.
  await prisma.emailLog.updateMany({
    where: { status: 'SENDING', createdAt: { lt: cutoff } },
    data: { status: 'FAILED', errorReason: INTERRUPTED_MESSAGE },
  });

  if (email.count || whatsapp.count) {
    console.warn(
      `[StuckJobs] Marked interrupted jobs as FAILED | email=${email.count} whatsapp=${whatsapp.count}`
    );
  }
  return { email: email.count, whatsapp: whatsapp.count };
}

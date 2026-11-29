import { QueueJobStatus, CampaignStatus } from '@prisma/client';
import { prisma } from '../../config/db';
import { WhatsappProviderFactory, WhatsappSendError } from './whatsapp-provider';

export class WhatsappWorker {
  private static isRunning = false;
  private static isProcessing = false;
  private static timerId: NodeJS.Timeout | null = null;

  static startWorker(intervalMs = 2500) {
    if (this.isRunning) return;
    this.isRunning = true;
    console.log('[WhatsappWorker] Background WhatsApp delivery queue worker started.');

    this.timerId = setInterval(async () => {
      try {
        await this.processQueueBatch();
      } catch (error) {
        console.error('[WhatsappWorker] Worker loop error:', error);
      }
    }, intervalMs);
  }

  static stopWorker() {
    if (this.timerId) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    this.isRunning = false;
    this.isProcessing = false;
    console.log('[WhatsappWorker] Background WhatsApp delivery queue worker stopped.');
  }

  static async processQueueBatch() {
    if (this.isProcessing) return;
    this.isProcessing = true;

    try {
      const now = new Date();

      const pendingJobs = await prisma.whatsappQueue.findMany({
        where: {
          status: 'PENDING' as QueueJobStatus,
          scheduledAt: { lte: now },
          // Respect campaign pause / cancel (non-campaign sends have no campaign).
          OR: [
            { campaignId: null },
            { campaign: { status: { notIn: ['PAUSED', 'CANCELLED'] as CampaignStatus[] } } },
          ],
        },
        take: 5,
        orderBy: { scheduledAt: 'asc' },
        include: { lead: { select: { id: true, name: true, phone: true } } },
      });

      if (pendingJobs.length === 0) return;

      for (const job of pendingJobs) {
        const activePhone = job.lead?.phone || job.phone;
        const attempts = job.attempts + 1;

        const lockResult = await prisma.whatsappQueue.updateMany({
          where: { id: job.id, status: 'PENDING' },
          data: {
            status: 'PROCESSING' as QueueJobStatus,
            phone: activePhone,
            attempts,
            lastAttemptAt: new Date(),
          },
        });

        if (lockResult.count === 0) {
          continue;
        }

        console.log(
          `[WhatsApp SEND] User: ${job.userId} | Lead: ${job.lead?.name || 'Unknown'} (${job.leadId}) | Phone: "${activePhone}" | Queue ID: ${job.id} | Attempt: ${attempts}/${job.maxRetries}`
        );

        let provider;
        let acceptedMessageId: string | null = null;
        try {
          provider = await WhatsappProviderFactory.getProviderForUser(job.userId);
          console.log(`[Provider] Selected Provider: ${provider.name} for Queue ID: ${job.id}`);

          const result = await provider.sendMessage({
            phone: activePhone,
            message: job.message,
            userId: job.userId,
            leadId: job.leadId,
            campaignId: job.campaignId || undefined,
            useTemplate: job.useTemplate || job.sendType === 'TEMPLATE',
            templateName: job.templateName || undefined,
            templateParams: (job.templateParams as string[]) || undefined,
          });
          acceptedMessageId = result.messageId; // Meta accepted it: must never be re-sent

          const sentTime = new Date();
          const finalSentMessage = result.finalMessage || job.message;

          console.log(
            `[WhatsappSend] Meta message accepted | wamid=${result.messageId} | leadId=${job.leadId} | phone="${activePhone}"`
          );

          // Transition status: PROCESSING -> SENT in queue
          await prisma.whatsappQueue.update({
            where: { id: job.id },
            data: {
              status: 'SENT' as QueueJobStatus,
              phone: activePhone,
              message: finalSentMessage,
              sentAt: sentTime,
              messageId: result.messageId,
            },
          });

          // Check if webhook already created or updated a log entry for this WAMID
          const existingLog = await prisma.whatsappLog.findFirst({
            where: { OR: [{ messageId: result.messageId }, { queueId: job.id }] },
          });

          let logEntry;
          if (existingLog) {
            const isHigherStatus = ['DELIVERED', 'READ'].includes(existingLog.status);
            logEntry = await prisma.whatsappLog.update({
              where: { id: existingLog.id },
              data: {
                messageId: result.messageId,
                queueId: job.id,
                phone: activePhone,
                message: finalSentMessage,
                sentAt: existingLog.sentAt || sentTime,
                ...(!isHigherStatus ? { status: 'SENT' } : {}),
              },
            });
          } else {
            // Create log entry in Delivery History
            logEntry = await prisma.whatsappLog.create({
              data: {
                userId: job.userId,
                campaignId: job.campaignId,
                leadId: job.leadId,
                queueId: job.id,
                phone: activePhone,
                message: finalSentMessage,
                status: 'SENT',
                provider: result.provider,
                retryCount: attempts - 1,
                messageId: result.messageId,
                sentAt: sentTime,
              },
            });
          }

          console.log(
            `[WhatsApp RESULT] Queue ID: ${job.id} | Status: ${logEntry.status} | Provider: ${result.provider} | Meta Message ID: ${result.messageId} | Log ID: ${logEntry.id}`
          );

          // Update Lead status to CONTACTED
          await prisma.lead
            .updateMany({ where: { id: job.leadId, status: 'NEW' }, data: { status: 'CONTACTED' } })
            .catch(() => {});
        } catch (error: unknown) {
          const err = error as Error;
          const errorMessage = err.message || 'WhatsApp delivery failed';
          const providerName = provider?.name || 'META_CLOUD';

          if (acceptedMessageId) {
            // The message WAS sent; only bookkeeping failed. Never mark it failed / re-send it.
            console.error(
              `[Worker] Queue ID ${job.id} sent (wamid=${acceptedMessageId}) but bookkeeping failed:`,
              errorMessage
            );
            await prisma.whatsappQueue
              .update({
                where: { id: job.id },
                data: {
                  status: 'SENT' as QueueJobStatus,
                  messageId: acceptedMessageId,
                  sentAt: new Date(),
                },
              })
              .catch(() => {});
            if (job.campaignId) await this.checkCampaignCompletion(job.userId, job.campaignId);
            continue;
          }

          const retriable = error instanceof WhatsappSendError && error.retriable;
          if (retriable && attempts < job.maxRetries) {
            // Transient failure: automatic retry with backoff (30s, 2m, 5m).
            const backoffMs = attempts === 1 ? 30_000 : attempts === 2 ? 120_000 : 300_000;
            const nextSchedule = new Date(Date.now() + backoffMs);
            console.warn(
              `[Worker] Queue ID ${job.id} transient failure (attempt ${attempts}/${job.maxRetries}); retrying at ${nextSchedule.toISOString()}: ${errorMessage}`
            );
            await prisma.whatsappQueue.update({
              where: { id: job.id },
              data: {
                status: 'PENDING' as QueueJobStatus,
                scheduledAt: nextSchedule,
                errorMessage: `Attempt ${attempts} failed: ${errorMessage}. Retrying automatically.`,
              },
            });
            continue;
          }

          console.error(
            `[Worker] ❌ Queue ID ${job.id} FAILED on attempt ${attempts}/${job.maxRetries}:`,
            err.stack || err
          );

          // Transition status: PROCESSING -> FAILED
          await prisma.whatsappQueue.update({
            where: { id: job.id },
            data: {
              status: 'FAILED' as QueueJobStatus,
              errorMessage,
            },
          });

          // Create log entry in Delivery History & Failed Queue
          const logEntry = await prisma.whatsappLog.create({
            data: {
              userId: job.userId,
              campaignId: job.campaignId,
              leadId: job.leadId,
              queueId: job.id,
              phone: activePhone,
              message: job.message,
              status: 'FAILED',
              provider: providerName,
              retryCount: attempts - 1,
              errorReason: errorMessage,
            },
          });

          console.log(
            `[Worker] Queue ID: ${job.id} status updated to FAILED | Log ID: ${logEntry.id} created in Delivery History & Failed Queue.`
          );
        }

        if (job.campaignId) {
          await this.checkCampaignCompletion(job.userId, job.campaignId);
        }
      }
    } finally {
      this.isProcessing = false;
    }
  }

  private static async checkCampaignCompletion(userId: string, campaignId: string) {
    const [emailPending, waPending] = await Promise.all([
      prisma.emailQueue.count({
        where: { campaignId, userId, status: { in: ['PENDING', 'PROCESSING'] } },
      }),
      prisma.whatsappQueue.count({
        where: { campaignId, userId, status: { in: ['PENDING', 'PROCESSING'] } },
      }),
    ]);

    if (emailPending + waPending === 0) {
      const [emailFailed, emailSent, waFailed, waSent] = await Promise.all([
        prisma.emailQueue.count({ where: { campaignId, userId, status: 'FAILED' } }),
        prisma.emailQueue.count({ where: { campaignId, userId, status: 'SENT' } }),
        prisma.whatsappQueue.count({ where: { campaignId, userId, status: 'FAILED' } }),
        prisma.whatsappQueue.count({ where: { campaignId, userId, status: 'SENT' } }),
      ]);

      const sentCount = emailSent + waSent;
      const failedCount = emailFailed + waFailed;

      let finalStatus = 'COMPLETED';
      if (sentCount > 0 && failedCount > 0) finalStatus = 'COMPLETED_WITH_ERRORS';
      else if (sentCount === 0 && failedCount > 0) finalStatus = 'FAILED';

      await prisma.campaign
        .update({
          where: { id: campaignId },
          data: { status: finalStatus as CampaignStatus, completedAt: new Date() },
        })
        .catch(() => {});
    }
  }
}

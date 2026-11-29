import { CampaignStatus, QueueJobStatus, Prisma } from '@prisma/client';
import { prisma } from '../../config/db';
import { personalizeText } from '../../utils/personalization';
import { SmtpService } from '../smtp/smtp.service';
import {
  toUserFacingSmtpError,
  assertSmtpAccepted,
  smtpResponseSummary,
} from '../smtp/smtp-errors';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { WhatsappGeneratorService } from '../whatsapp/whatsapp-generator.service';
import { WhatsappProviderFactory, WhatsappNotConnectedError } from '../whatsapp/whatsapp-provider';
import { isMockWhatsappEnabled } from '../../config/env';
import { TrackingService } from '../tracking/tracking.service';
import { findCampaignDraft, isSyntheticEmail, toEmailHtml } from './campaign-content';

export class MissingEmailDraftsError extends Error {
  constructor(public leadNames: string[]) {
    const shown = leadNames.slice(0, 5).join(', ');
    const more = leadNames.length > 5 ? ` and ${leadNames.length - 5} more` : '';
    super(
      `${leadNames.length} lead(s) have no saved email draft for this campaign's template (${shown}${more}). ` +
        'Generate and save a draft for each lead before launching — MailFlow never sends unreviewed generic emails.'
    );
    this.name = 'MissingEmailDraftsError';
  }
}

export class DeliveryService {
  /**
   * Get preview of personalized email for a campaign lead
   */
  static async getCampaignPreview(userId: string, campaignId: string, leadId?: string) {
    const campaign = await prisma.campaign.findFirst({
      where: { id: campaignId, userId },
      include: {
        _count: { select: { campaignLeads: true } },
        campaignLeads: {
          include: {
            lead: {
              include: {
                research: true,
                companyRef: true,
                emailDrafts: {
                  orderBy: { updatedAt: 'desc' },
                  take: 5,
                },
              },
            },
          },
        },
      },
    });

    if (!campaign) throw new Error('CAMPAIGN_NOT_FOUND');
    if (campaign.campaignLeads.length === 0) {
      throw new Error('No leads in this campaign to preview.');
    }

    const allLeads = campaign.campaignLeads.map((cl) => ({
      id: cl.lead.id,
      name: cl.lead.name,
      email: cl.lead.email,
      company: cl.lead.company,
      industry:
        cl.lead.research?.industry || cl.lead.companyRef?.industry || cl.lead.industry || null,
    }));

    const selectedCl = leadId
      ? campaign.campaignLeads.find((cl) => cl.leadId === leadId) || campaign.campaignLeads[0]
      : campaign.campaignLeads[0];

    const lead = selectedCl.lead;
    const draft = findCampaignDraft(campaign.templateId, lead.emailDrafts);

    // No generic fallback content: show an explicit notice instead of a fake email.
    const personalizedSubject = draft ? personalizeText(draft.subject, lead) : '';
    const personalizedBody = draft
      ? personalizeText(draft.body, lead)
      : 'No saved email draft for this lead yet. Generate and save a draft in the Email Generator before launching this campaign.';
    const missingDraftCount = campaign.campaignLeads.filter(
      (cl) =>
        !isSyntheticEmail(cl.lead.email) &&
        !findCampaignDraft(campaign.templateId, cl.lead.emailDrafts)
    ).length;

    let whatsappPreview = null;
    const channel = campaign.channel || 'EMAIL';
    if (channel === 'WHATSAPP' || channel === 'EMAIL_AND_WHATSAPP') {
      try {
        whatsappPreview = await WhatsappGeneratorService.generateTemplateVariables(userId, lead.id);
      } catch (err) {
        console.warn(
          `[DeliveryService] Error generating WhatsApp preview for lead ${lead.id}:`,
          err
        );
      }
    }

    return {
      campaignId: campaign.id,
      campaignName: campaign.name,
      channel,
      template: campaign.templateId || 'Cold Outreach',
      lead: {
        id: lead.id,
        name: lead.name,
        email: lead.email,
        phone: lead.phone,
        company: lead.company,
        industry: lead.industry,
      },
      leads: allLeads,
      subject: personalizedSubject,
      htmlBody: personalizedBody,
      hasDraft: Boolean(draft),
      missingDraftCount,
      whatsappPreview,
      totalLeads: campaign._count?.campaignLeads ?? campaign.campaignLeads.length,
    };
  }

  /**
   * Start sending campaign — supports Email, WhatsApp, and Email+WhatsApp multi-channel outreach.
   */
  static async startSending(
    userId: string,
    campaignId: string,
    options?: { speed?: 'FAST' | 'NORMAL' | 'SLOW' }
  ) {
    // 1. Fetch campaign and leads
    const campaign = await prisma.campaign.findFirst({
      where: { id: campaignId, userId },
      include: {
        campaignLeads: {
          include: {
            lead: {
              include: {
                research: true,
                companyRef: true,
                emailDrafts: {
                  orderBy: { updatedAt: 'desc' },
                  take: 5,
                },
              },
            },
          },
        },
      },
    });

    if (!campaign) throw new Error('CAMPAIGN_NOT_FOUND');
    if (campaign.campaignLeads.length === 0) {
      throw new Error('Cannot send campaign with 0 leads. Please add leads first.');
    }

    const channel = campaign.channel || 'EMAIL';
    const includesEmail = channel === 'EMAIL' || channel === 'EMAIL_AND_WHATSAPP';
    const includesWhatsapp = channel === 'WHATSAPP' || channel === 'EMAIL_AND_WHATSAPP';

    // 2. Validate everything BEFORE changing campaign status or queueing anything.
    let newEmailLeads: typeof campaign.campaignLeads = [];
    if (includesEmail) {
      const smtp = await SmtpService.getConfig(userId);
      if (!smtp || !smtp.hasPassword) {
        throw new Error(
          'SMTP configuration missing. Please configure and verify your SMTP settings in Settings before launching email campaigns.'
        );
      }

      const existingQueueJobs = await prisma.emailQueue.findMany({
        where: { campaignId, userId },
        select: { leadId: true },
      });
      const existingLeadIds = new Set(existingQueueJobs.map((j) => j.leadId));

      // Leads imported without an email carry a synthetic placeholder address — never email them.
      // Unsubscribed / bounced leads are never emailed.
      newEmailLeads = campaign.campaignLeads.filter(
        (cl) =>
          !existingLeadIds.has(cl.leadId) &&
          !isSyntheticEmail(cl.lead.email) &&
          cl.lead.status !== 'UNSUBSCRIBED' &&
          cl.lead.status !== 'BOUNCED'
      );

      const missingDrafts = newEmailLeads.filter(
        (cl) => !findCampaignDraft(campaign.templateId, cl.lead.emailDrafts)
      );
      if (missingDrafts.length > 0) {
        throw new MissingEmailDraftsError(missingDrafts.map((cl) => cl.lead.name || cl.lead.email));
      }

      const hasAnyEmailRecipient = existingLeadIds.size > 0 || newEmailLeads.length > 0;
      if (!hasAnyEmailRecipient && channel === 'EMAIL') {
        throw new Error('None of the leads in this campaign have an email address.');
      }
    }

    if (includesWhatsapp) {
      const connected = await WhatsappProviderFactory.isConnected(userId);
      if (!connected && !isMockWhatsappEnabled()) {
        throw new WhatsappNotConnectedError();
      }
    }

    // 3. Enqueue WhatsApp jobs first: errors propagate to the user (never swallowed) and
    //    nothing has been queued for email yet. Already-handled leads are skipped (idempotent).
    const speed = options?.speed || campaign.sendingSpeed || 'NORMAL';
    let whatsappQueued = 0;
    if (includesWhatsapp) {
      await prisma.whatsappQueue.updateMany({
        where: { campaignId, userId, status: 'CANCELLED' },
        data: { status: 'PENDING' },
      });
      const result = await WhatsappService.enqueueMessages(userId, {
        campaignId,
        leadIds: campaign.campaignLeads.map((cl) => cl.leadId),
        campaignResume: true,
      });
      whatsappQueued = result.count;
    }

    // 4. Enqueue Email jobs from the user-approved drafts.
    if (includesEmail) {
      if (newEmailLeads.length > 0) {
        const queueEntries = newEmailLeads.map((cl) => {
          const lead = cl.lead;
          const draft = findCampaignDraft(campaign.templateId, lead.emailDrafts) as {
            subject: string;
            body: string;
          };

          return {
            userId,
            campaignId,
            leadId: lead.id,
            recipientEmail: lead.email,
            subject: personalizeText(draft.subject, lead),
            htmlBody: toEmailHtml(personalizeText(draft.body, lead)),
            status: 'PENDING' as QueueJobStatus,
            attempts: 0,
            maxRetries: 3,
          };
        });

        await prisma.emailQueue.createMany({
          data: queueEntries,
          skipDuplicates: true,
        });
      }

      await prisma.emailQueue.updateMany({
        where: { campaignId, userId, status: 'CANCELLED' },
        data: { status: 'PENDING' },
      });
    }

    // 5. Everything queued — mark the campaign as sending.
    await prisma.campaign.update({
      where: { id: campaignId },
      data: {
        status: 'SENDING' as CampaignStatus,
        sendingSpeed: speed,
        startedAt: campaign.startedAt || new Date(),
      },
    });

    console.log(
      `[DeliveryService] Campaign ${campaignId} launched | email new=${newEmailLeads.length} | whatsapp queued=${whatsappQueued}`
    );
    return this.getCampaignProgress(userId, campaignId);
  }

  /**
   * Pause campaign sending
   */
  static async pauseSending(userId: string, campaignId: string) {
    const campaign = await prisma.campaign.findFirst({
      where: { id: campaignId, userId },
    });

    if (!campaign) throw new Error('CAMPAIGN_NOT_FOUND');

    await prisma.campaign.update({
      where: { id: campaignId },
      data: { status: 'PAUSED' as CampaignStatus },
    });

    return this.getCampaignProgress(userId, campaignId);
  }

  /**
   * Resume campaign sending
   */
  static async resumeSending(userId: string, campaignId: string) {
    return this.startSending(userId, campaignId);
  }

  /**
   * Cancel campaign sending (remaining pending jobs become CANCELLED)
   */
  static async cancelSending(userId: string, campaignId: string) {
    const campaign = await prisma.campaign.findFirst({
      where: { id: campaignId, userId },
    });

    if (!campaign) throw new Error('CAMPAIGN_NOT_FOUND');

    // Cancel all PENDING / PROCESSING queue jobs in both Email and WhatsApp queues
    await Promise.all([
      prisma.emailQueue.updateMany({
        where: {
          campaignId,
          userId,
          status: { in: ['PENDING', 'PROCESSING'] },
        },
        data: {
          status: 'CANCELLED' as QueueJobStatus,
        },
      }),
      prisma.whatsappQueue.updateMany({
        where: {
          campaignId,
          userId,
          status: { in: ['PENDING', 'PROCESSING'] },
        },
        data: {
          status: 'CANCELLED' as QueueJobStatus,
        },
      }),
    ]);

    // Update campaign status
    await prisma.campaign.update({
      where: { id: campaignId },
      data: {
        status: 'CANCELLED' as CampaignStatus,
        completedAt: new Date(),
      },
    });

    return this.getCampaignProgress(userId, campaignId);
  }

  /**
   * Get live real-time campaign progress with detailed metrics across Email and WhatsApp
   */
  static async getCampaignProgress(userId: string, campaignId: string) {
    const campaign = await prisma.campaign.findFirst({
      where: { id: campaignId, userId },
      include: {
        _count: { select: { campaignLeads: true } },
      },
    });

    if (!campaign) throw new Error('CAMPAIGN_NOT_FOUND');

    const [emailCounts, waCounts] = await Promise.all([
      prisma.emailQueue.groupBy({
        by: ['status'],
        where: { campaignId, userId },
        _count: { id: true },
      }),
      prisma.whatsappQueue.groupBy({
        by: ['status'],
        where: { campaignId, userId },
        _count: { id: true },
      }),
    ]);

    let emailTotal = 0;
    let emailSent = 0;
    let emailFailed = 0;
    let emailPending = 0;

    emailCounts.forEach((c) => {
      const cnt = c._count.id;
      emailTotal += cnt;
      if (c.status === 'SENT') emailSent += cnt;
      else if (c.status === 'FAILED') emailFailed += cnt;
      else if (c.status === 'PENDING' || c.status === 'PROCESSING') emailPending += cnt;
    });

    let waTotal = 0;
    let waSent = 0;
    let waFailed = 0;
    let waPending = 0;

    waCounts.forEach((c) => {
      const cnt = c._count.id;
      waTotal += cnt;
      if (c.status === 'SENT') waSent += cnt;
      else if (c.status === 'FAILED') waFailed += cnt;
      else if (c.status === 'PENDING' || c.status === 'PROCESSING') waPending += cnt;
    });

    // Fallback if queues were cleared but logs exist
    if (
      emailTotal === 0 &&
      waTotal === 0 &&
      (campaign.status === 'COMPLETED' || campaign.status === 'COMPLETED_WITH_ERRORS')
    ) {
      const [emailLogsCount, waLogsCount] = await Promise.all([
        prisma.emailLog.count({
          where: { campaignId, userId, status: { in: ['SENT', 'OPENED'] } },
        }),
        prisma.whatsappLog.count({ where: { campaignId, userId, status: 'DELIVERED' } }),
      ]);
      if (emailLogsCount > 0 || waLogsCount > 0) {
        emailSent = emailLogsCount;
        emailTotal = emailLogsCount;
        waSent = waLogsCount;
        waTotal = waLogsCount;
      }
    }

    const total = emailTotal + waTotal;
    const sent = emailSent + waSent;
    const failed = emailFailed + waFailed;
    const pending = emailPending + waPending;

    const percentage = total > 0 ? Math.round(((sent + failed) / total) * 100) : 0;
    const successRate = sent + failed > 0 ? Math.round((sent / (sent + failed)) * 100) : 100;

    // Calculate time taken
    let timeTaken = '—';
    if (campaign.startedAt) {
      const endTime = campaign.completedAt || new Date();
      const diffSec = Math.floor(
        (endTime.getTime() - new Date(campaign.startedAt).getTime()) / 1000
      );
      const mins = Math.floor(diffSec / 60);
      const secs = diffSec % 60;
      timeTaken = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
    }

    return {
      campaignId: campaign.id,
      campaignName: campaign.name,
      channel: campaign.channel,
      totalLeads: campaign._count?.campaignLeads ?? 0,
      status: campaign.status,
      total,
      sent,
      failed,
      pending,
      percentage,
      currentRecipient: campaign.lastSentEmail,
      sendingSpeed: (campaign.sendingSpeed || 'NORMAL') as 'FAST' | 'NORMAL' | 'SLOW',
      startedAt: campaign.startedAt?.toISOString() || null,
      completedAt: campaign.completedAt?.toISOString() || null,
      timeTaken,
      successRate,
      emailStats: {
        total: emailTotal,
        sent: emailSent,
        failed: emailFailed,
        pending: emailPending,
      },
      whatsappStats: {
        total: waTotal,
        sent: waSent,
        failed: waFailed,
        pending: waPending,
      },
    };
  }

  /**
   * Get paginated delivery logs with search & sort
   */
  static async getDeliveryLogs(
    userId: string,
    query: {
      search?: string;
      status?: string;
      campaignId?: string;
      sortBy?: 'createdAt' | 'recipientEmail' | 'subject';
      sortOrder?: 'asc' | 'desc';
      page?: number;
      limit?: number;
    }
  ) {
    const page = query.page || 1;
    const limit = query.limit || 20;
    const skip = (page - 1) * limit;

    const where: Prisma.EmailLogWhereInput = { userId };

    if (query.status && query.status !== 'ALL') {
      where.status = query.status;
    }

    if (query.campaignId) {
      where.campaignId = query.campaignId;
    }

    if (query.search) {
      where.OR = [
        { recipientEmail: { contains: query.search, mode: 'insensitive' } },
        { subject: { contains: query.search, mode: 'insensitive' } },
        { lead: { name: { contains: query.search, mode: 'insensitive' } } },
      ];
    }

    const sortField = query.sortBy || 'createdAt';
    const sortDir = query.sortOrder || 'desc';

    const [logs, total] = await Promise.all([
      prisma.emailLog.findMany({
        where,
        orderBy: { [sortField]: sortDir },
        skip,
        take: limit,
        include: {
          lead: { select: { name: true, email: true, company: true } },
          campaign: { select: { name: true } },
        },
      }),
      prisma.emailLog.count({ where }),
    ]);

    return {
      logs,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Get paginated failed queue items
   */
  static async getFailedQueue(
    userId: string,
    query: { search?: string; campaignId?: string; page?: number; limit?: number }
  ) {
    const page = query.page || 1;
    const limit = query.limit || 20;
    const skip = (page - 1) * limit;

    const where: Prisma.EmailQueueWhereInput = {
      userId,
      status: 'FAILED',
    };

    if (query.campaignId) {
      where.campaignId = query.campaignId;
    }

    if (query.search) {
      where.OR = [
        { recipientEmail: { contains: query.search, mode: 'insensitive' } },
        { subject: { contains: query.search, mode: 'insensitive' } },
        { lead: { name: { contains: query.search, mode: 'insensitive' } } },
      ];
    }

    const [jobs, total] = await Promise.all([
      prisma.emailQueue.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        skip,
        take: limit,
        include: {
          lead: { select: { name: true, email: true, company: true } },
          campaign: { select: { name: true } },
        },
      }),
      prisma.emailQueue.count({ where }),
    ]);

    return {
      jobs,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Retry failed queue jobs (selected or all)
   */
  static async retryFailedJobs(userId: string, jobIds?: string[]) {
    const where: Prisma.EmailQueueWhereInput = {
      userId,
      status: 'FAILED',
    };

    if (jobIds && jobIds.length > 0) {
      where.id = { in: jobIds };
    }

    const failedJobs = await prisma.emailQueue.findMany({ where });
    for (const job of failedJobs) {
      await prisma.emailQueue.update({
        where: { id: job.id },
        data: {
          status: 'PENDING',
          // Preserve attempts so every retry is counted in attempts, and expand maxRetries to allow manual user retries
          maxRetries: Math.max(job.maxRetries, job.attempts + 2),
          errorMessage: null,
          scheduledAt: new Date(),
        },
      });
    }

    // Re-open associated campaign status to SENDING
    const affectedJobs = await prisma.emailQueue.findMany({
      where: { userId, status: 'PENDING' },
      select: { campaignId: true },
      distinct: ['campaignId'],
    });

    for (const job of affectedJobs) {
      await prisma.campaign.updateMany({
        where: {
          id: job.campaignId,
          status: { in: ['FAILED', 'COMPLETED', 'COMPLETED_WITH_ERRORS'] },
        },
        data: { status: 'SENDING' },
      });
    }

    return {
      message: `${failedJobs.length} failed email job(s) re-queued for sending.`,
      count: failedJobs.length,
    };
  }

  /**
   * Delete failed queue jobs (selected or all)
   */
  static async deleteFailedJobs(userId: string, jobIds?: string[]) {
    const where: Prisma.EmailQueueWhereInput = {
      userId,
      status: 'FAILED',
    };

    if (jobIds && jobIds.length > 0) {
      where.id = { in: jobIds };
    }

    const deleted = await prisma.emailQueue.deleteMany({
      where,
    });

    return {
      message: `${deleted.count} failed job(s) deleted.`,
      count: deleted.count,
    };
  }

  /**
   * Send single email directly to a lead using user's configured SMTP credentials
   */
  static async sendSingleEmail(
    userId: string,
    input: { leadId: string; subject: string; body: string }
  ) {
    if (!input.leadId || !input.subject || !input.body) {
      throw new Error('Lead ID, subject, and body are required.');
    }

    const lead = await prisma.lead.findFirst({
      where: { id: input.leadId, userId },
    });

    if (!lead) {
      throw new Error('LEAD_NOT_FOUND: Recipient lead not found.');
    }

    if (isSyntheticEmail(lead.email)) {
      throw new Error('Lead does not have a valid email address.');
    }
    if (lead.status === 'UNSUBSCRIBED') {
      throw new Error('This lead has unsubscribed from emails.');
    }

    // Obtain user SMTP transport
    const { transporter, fromName, fromEmail, provider } =
      await SmtpService.getTransporterForUser(userId);

    const sentTime = new Date();

    // Log row first (its id is embedded in the tracking pixel); SENDING until accepted by SMTP.
    const log = await prisma.emailLog.create({
      data: {
        userId,
        leadId: lead.id,
        recipientEmail: lead.email,
        subject: input.subject,
        status: 'SENDING',
        provider: provider,
        retryCount: 0,
      },
    });

    try {
      // Tracking + HTTPS unsubscribe only with a valid public HTTPS PUBLIC_BACKEND_URL;
      // otherwise original links, no pixel, mailto: unsubscribe.
      const email = await TrackingService.decorateOutgoingEmail({
        html: input.body.replace(/\n/g, '<br />'),
        text: input.body,
        logId: log.id,
        leadId: lead.id,
        fromEmail,
      });

      const info = await transporter.sendMail({
        from: `"${fromName}" <${fromEmail}>`,
        to: lead.email,
        subject: input.subject,
        html: email.html,
        text: email.text,
        headers: email.headers,
      });
      // Success = the SMTP server accepted the recipient (not confirmed inbox delivery).
      assertSmtpAccepted(info);
      console.log(
        `[DeliveryService] One-to-one email accepted by SMTP server (${smtpResponseSummary(info) || 'no reply code'})`
      );

      const messageId = info?.messageId || null;

      await prisma.emailLog
        .update({
          where: { id: log.id },
          data: { status: 'SENT', messageId, sentAt: new Date() },
        })
        .catch((e) =>
          console.error(
            '[DeliveryService] Sent, but log status update failed:',
            (e as Error).message
          )
        );

      // Update lead status to CONTACTED
      await prisma.lead
        .updateMany({ where: { id: lead.id, status: 'NEW' }, data: { status: 'CONTACTED' } })
        .catch(() => {});

      // Mark any pending/saved draft for this lead as SENT
      await prisma.emailDraft
        .updateMany({
          where: { leadId: lead.id, userId },
          data: { status: 'SENT' },
        })
        .catch(() => {});

      return {
        success: true,
        message: `Email sent to ${lead.email} — accepted by your mail server. Inbox delivery isn't confirmed by SMTP.`,
        recipientEmail: lead.email,
        sentAt: sentTime,
      };
    } catch (error: unknown) {
      // Auth failures (SMTP 535) get a clear, actionable message instead of the raw provider text.
      const errorMessage = toUserFacingSmtpError(error);

      // Update log to FAILED
      await prisma.emailLog
        .update({
          where: { id: log.id },
          data: {
            status: 'FAILED',
            errorReason: errorMessage,
          },
        })
        .catch(() => {});

      throw new Error(`Failed to send email: ${errorMessage}`);
    }
  }

  /**
   * Get Email delivery statistics
   */
  static async getStats(userId: string) {
    const [totalSent, openedCount, failedLogs, pendingQueue, failedQueue, smtpConfig] =
      await Promise.all([
        prisma.emailLog.count({
          where: { userId, status: { in: ['SENT', 'OPENED'] } },
        }),
        prisma.emailLog.count({
          where: { userId, status: 'OPENED' },
        }),
        prisma.emailLog.count({
          where: { userId, status: 'FAILED' },
        }),
        prisma.emailQueue.count({
          where: { userId, status: { in: [QueueJobStatus.PENDING, QueueJobStatus.PROCESSING] } },
        }),
        prisma.emailQueue.count({
          where: { userId, status: QueueJobStatus.FAILED },
        }),
        prisma.smtpConfig.findUnique({
          where: { userId },
        }),
      ]);

    const totalFailed = failedLogs + failedQueue;
    const totalAttempted = totalSent + totalFailed;
    // "Sent" = accepted by the SMTP server. Plain SMTP gives no delivery confirmation, so
    // delivered / deliveryRate are reported as unknown (null) instead of being assumed.
    const successRate = totalAttempted > 0 ? Math.round((totalSent / totalAttempted) * 100) : 100;
    const openRate = totalSent > 0 ? Math.round((openedCount / totalSent) * 100) : 0;

    let provider = 'NOT_CONFIGURED';
    if (smtpConfig) {
      provider = smtpConfig.provider || 'CUSTOM';
    }

    return {
      totalSent,
      accepted: totalSent,
      delivered: null,
      deliveryTracking: 'UNAVAILABLE' as const,
      opened: openedCount,
      pending: pendingQueue,
      failed: totalFailed,
      successRate,
      deliveryRate: null,
      openRate,
      // Open/click tracking only works with a valid public HTTPS PUBLIC_BACKEND_URL.
      trackingEnabled: TrackingService.getEmailTrackingStatus().enabled,
      provider,
    };
  }
}

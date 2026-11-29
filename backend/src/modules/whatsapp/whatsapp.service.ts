import { QueueJobStatus, Prisma } from '@prisma/client';
import { prisma } from '../../config/db';
import { WhatsappGeneratorService } from './whatsapp-generator.service';
import { resolveCampaignTemplateVariables } from './whatsapp-variable-resolver';
import { env, isMockWhatsappEnabled } from '../../config/env';
import { WhatsappProviderFactory, WhatsappNotConnectedError } from './whatsapp-provider';
import { leadsToEnqueueForCampaign } from '../delivery/campaign-content';

export class WhatsappService {
  /**
   * Save or update WhatsApp draft message for a lead
   */
  static async saveDraft(
    userId: string,
    input: { leadId: string; campaignId?: string; message: string }
  ) {
    const existing = await prisma.whatsappDraft.findFirst({
      where: { userId, leadId: input.leadId },
    });

    if (existing) {
      const updated = await prisma.whatsappDraft.update({
        where: { id: existing.id },
        data: {
          message: input.message,
          campaignId: input.campaignId || null,
          status: 'DRAFT',
        },
      });
      return updated;
    }

    const draft = await prisma.whatsappDraft.create({
      data: {
        userId,
        leadId: input.leadId,
        campaignId: input.campaignId || null,
        message: input.message,
        status: 'DRAFT',
      },
    });

    return draft;
  }

  /**
   * Queue WhatsApp messages for Sending (Individually, Selected, or All)
   */
  static async enqueueMessages(
    userId: string,
    input: {
      leadId?: string;
      leadIds?: string[];
      campaignId?: string;
      templateId?: string;
      templateName?: string;
      templateParams?: string[];
      message?: string;
      variables?: Record<string, string>;
      sendAll?: boolean;
      phone?: string;
      /** Campaign (re)launch: leads already handled for this campaign are skipped silently. */
      campaignResume?: boolean;
    }
  ) {
    // Never pretend to send: an account without its own WhatsApp connection gets a clear error
    // (the simulated provider is only available when WHATSAPP_PROVIDER=MOCK outside production).
    if (!isMockWhatsappEnabled() && !(await WhatsappProviderFactory.isConnected(userId))) {
      throw new WhatsappNotConnectedError();
    }

    let targetLeads: Array<{
      id: string;
      name: string;
      email: string;
      company: string | null;
      phone: string | null;
      lastInboundMessageAt?: Date | null;
    }>;

    const rawLeadIds = input.leadIds || (input.leadId ? [input.leadId] : []);

    if (input.campaignId) {
      const campaign = await prisma.campaign.findFirst({
        where: { id: input.campaignId, userId },
        include: { campaignLeads: { include: { lead: true } } },
      });
      if (!campaign) throw new Error('CAMPAIGN_NOT_FOUND');
      targetLeads = campaign.campaignLeads.map((cl) => cl.lead);
    } else if (input.sendAll) {
      targetLeads = await prisma.lead.findMany({
        where: { userId },
        select: {
          id: true,
          name: true,
          email: true,
          company: true,
          phone: true,
          lastInboundMessageAt: true,
        },
      });
    } else if (rawLeadIds.length > 0) {
      targetLeads = await prisma.lead.findMany({
        where: { userId, id: { in: rawLeadIds } },
        select: {
          id: true,
          name: true,
          email: true,
          company: true,
          phone: true,
          lastInboundMessageAt: true,
        },
      });
    } else {
      throw new Error('Please select at least one recipient lead.');
    }

    if (targetLeads.length === 0) {
      throw new Error('No valid leads selected for WhatsApp outreach.');
    }

    // Campaign idempotency: a lead already sent / failed / queued for this campaign is never
    // queued again on resume or re-launch (failed jobs are retried only via explicit Retry).
    let skippedAlreadyHandled = 0;
    if (input.campaignId) {
      const existingJobs = await prisma.whatsappQueue.findMany({
        where: { userId, campaignId: input.campaignId },
        select: { leadId: true, status: true },
      });
      const remaining = leadsToEnqueueForCampaign(targetLeads, existingJobs);
      skippedAlreadyHandled = targetLeads.length - remaining.length;
      targetLeads = remaining;
      if (targetLeads.length === 0) {
        return {
          message: 'All campaign leads were already handled — nothing new to queue.',
          count: 0,
          jobs: [],
        };
      }
    }

    const campaign = input.campaignId
      ? await prisma.campaign.findFirst({
          where: { id: input.campaignId, userId },
          select: {
            id: true,
            whatsappTemplateName: true,
            whatsappVariableMapping: true,
            templateId: true,
          },
        })
      : null;

    const userWithProfile = await prisma.user.findUnique({
      where: { id: userId },
      include: { businessProfile: true },
    });
    const senderContext = {
      user: userWithProfile,
      businessProfile: userWithProfile?.businessProfile,
    };

    const queueItems: Prisma.WhatsappQueueUncheckedCreateInput[] = [];

    for (const lead of targetLeads) {
      // A phone override only makes sense for a single recipient.
      const activePhone =
        (targetLeads.length === 1 ? input.phone?.trim() : undefined) || lead.phone?.trim();

      if (!activePhone) {
        if (targetLeads.length === 1) {
          throw new Error(
            `Lead "${lead.name}" has no phone number. Please update the phone number in Lead Management.`
          );
        }
        console.warn(`[Lead] Skipping lead ${lead.id} (${lead.name}) — missing phone number.`);
        continue;
      }

      // Idempotency check: Skip if an active job is already PENDING or PROCESSING for this lead
      const activeJob = await prisma.whatsappQueue.findFirst({
        where: {
          userId,
          leadId: lead.id,
          campaignId: input.campaignId || null,
          status: { in: ['PENDING', 'PROCESSING'] },
        },
      });

      if (activeJob) {
        console.warn(
          `[WhatsApp ENQUEUE] ⚠️ Lead "${lead.name}" (${lead.id}) already has an active queue job (${activeJob.id}) — skipping duplicate enqueue.`
        );
        continue;
      }

      // Check 24-hour customer service window
      const lastInbound = lead.lastInboundMessageAt;
      const isWithin24h =
        !!lastInbound && Date.now() - new Date(lastInbound).getTime() < 24 * 60 * 60 * 1000;

      let sendType: 'TEMPLATE' | 'TEXT' = 'TEXT';
      let useTemplate = false;
      let templateName: string | null = null;
      let templateParams: string[] | null = null;

      let messageText: string = input.message || '';

      // Product rule: outbound WhatsApp is ALWAYS an approved Meta template. The only exception
      // is a free-text reply the user typed themselves, to a single lead, inside the 24-hour
      // customer service window. AI never generates free-form WhatsApp text.
      const canSendUserTypedText =
        !input.campaignId && isWithin24h && Boolean(input.message?.trim()) && !input.templateName;

      if (
        campaign?.whatsappVariableMapping &&
        typeof campaign.whatsappVariableMapping === 'object' &&
        Object.keys(campaign.whatsappVariableMapping).length > 0
      ) {
        sendType = 'TEMPLATE';
        useTemplate = true;
        templateName =
          campaign.whatsappTemplateName ||
          input.templateName ||
          env.WHATSAPP_DEFAULT_TEMPLATE_NAME ||
          'cold_outreach';

        const resolved = resolveCampaignTemplateVariables(
          campaign.whatsappVariableMapping as Record<string, string>,
          lead,
          senderContext
        );
        templateParams = resolved.params;
      } else if (!canSendUserTypedText) {
        sendType = 'TEMPLATE';
        useTemplate = true;
        templateName = input.templateName || env.WHATSAPP_DEFAULT_TEMPLATE_NAME || 'cold_outreach';
        if (input.templateParams) {
          templateParams = input.templateParams;
        } else if (templateName === 'hello_world') {
          templateParams = [];
        } else {
          try {
            const aiGenerated = await WhatsappGeneratorService.generateTemplateVariables(
              userId,
              lead.id,
              templateName
            );
            templateParams = aiGenerated.templateParams;
            if (!messageText) {
              messageText = aiGenerated.previewText;
            }
          } catch {
            templateParams = [lead.name ? lead.name.trim() : 'there'];
          }
        }
      }

      if (useTemplate) {
        if (!messageText) {
          if (templateName === 'hello_world') {
            messageText = 'Hello World';
          } else {
            const leadFullName = lead.name ? lead.name.trim() : 'there';
            const companyName = lead.company || leadFullName || 'your company';
            const defaultBody =
              "Hi {{1}} 👋 Hope you're having a great week! I came across {{2}} and wanted to reach out regarding our services. Let me know if you'd be open to a quick 5-minute chat!";
            const params =
              templateParams && templateParams.length > 0
                ? templateParams
                : [leadFullName, companyName];
            let rendered = defaultBody;
            params.forEach((param, idx) => {
              rendered = rendered.replace(new RegExp(`\\{\\{${idx + 1}\\}\\}`, 'g'), param);
            });
            messageText = rendered;
          }
        }
      }
      // else: TEXT send of the user's own typed message (messageText = input.message).

      queueItems.push({
        userId,
        campaignId: input.campaignId || null,
        leadId: lead.id,
        phone: activePhone,
        message: messageText,
        sendType,
        useTemplate,
        templateName,
        templateParams: templateParams
          ? (templateParams as unknown as Prisma.InputJsonValue)
          : Prisma.JsonNull,
        status: 'PENDING' as QueueJobStatus,
        attempts: 0,
        maxRetries: 3,
      });
    }

    if (queueItems.length === 0) {
      if (input.campaignResume && skippedAlreadyHandled > 0) {
        return { message: 'No new WhatsApp messages to queue.', count: 0, jobs: [] };
      }
      throw new Error('No leads with valid phone numbers were found to queue.');
    }

    // Insert into database queue using transaction for verified commit and explicit logging
    const createdJobs = await prisma.$transaction(
      queueItems.map((item) =>
        prisma.whatsappQueue.create({
          data: item,
        })
      )
    );

    return {
      message: `${createdJobs.length} WhatsApp message(s) queued for sending.`,
      count: createdJobs.length,
      jobs: createdJobs,
    };
  }

  /**
   * Get paginated WhatsApp delivery logs & history
   */
  static async getWhatsappHistory(
    userId: string,
    query: { search?: string; status?: string; campaignId?: string; page?: number; limit?: number }
  ) {
    const page = query.page || 1;
    const limit = query.limit || 20;
    const skip = (page - 1) * limit;

    const where: Prisma.WhatsappLogWhereInput = { userId };

    if (query.status && query.status !== 'ALL') {
      where.status = query.status;
    }

    if (query.campaignId) {
      where.campaignId = query.campaignId;
    }

    if (query.search) {
      where.OR = [
        { phone: { contains: query.search, mode: 'insensitive' } },
        { message: { contains: query.search, mode: 'insensitive' } },
        { messageId: { contains: query.search, mode: 'insensitive' } },
        { lead: { name: { contains: query.search, mode: 'insensitive' } } },
      ];
    }

    const [logs, total] = await Promise.all([
      prisma.whatsappLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          lead: { select: { name: true, email: true, phone: true, company: true } },
          campaign: { select: { name: true } },
        },
      }),
      prisma.whatsappLog.count({ where }),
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
   * Get failed WhatsApp queue items
   */
  static async getFailedQueue(
    userId: string,
    query: { search?: string; campaignId?: string; page?: number; limit?: number }
  ) {
    const page = query.page || 1;
    const limit = query.limit || 20;
    const skip = (page - 1) * limit;

    const where: Prisma.WhatsappQueueWhereInput = {
      userId,
      status: 'FAILED',
    };

    if (query.campaignId) {
      where.campaignId = query.campaignId;
    }

    if (query.search) {
      where.OR = [
        { phone: { contains: query.search, mode: 'insensitive' } },
        { message: { contains: query.search, mode: 'insensitive' } },
        { lead: { name: { contains: query.search, mode: 'insensitive' } } },
      ];
    }

    const [jobs, total] = await Promise.all([
      prisma.whatsappQueue.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        skip,
        take: limit,
        include: {
          lead: { select: { name: true, email: true, phone: true, company: true } },
          campaign: { select: { name: true } },
        },
      }),
      prisma.whatsappQueue.count({ where }),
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
   * Retry failed WhatsApp jobs
   */
  static async retryFailedJobs(userId: string, jobIds?: string[]) {
    const where: Prisma.WhatsappQueueWhereInput = {
      userId,
      status: 'FAILED',
    };

    if (jobIds && jobIds.length > 0) {
      where.id = { in: jobIds };
    }

    const failedJobs = await prisma.whatsappQueue.findMany({
      where,
      include: {
        lead: { select: { id: true, name: true, phone: true, lastInboundMessageAt: true } },
      },
    });

    let reQueuedCount = 0;
    for (const job of failedJobs) {
      const activePhone = job.lead?.phone || job.phone;

      // Re-check 24-hour customer service window
      const lastInbound = job.lead?.lastInboundMessageAt;
      const isWithin24h =
        !!lastInbound && Date.now() - new Date(lastInbound).getTime() < 24 * 60 * 60 * 1000;

      let sendType: 'TEMPLATE' | 'TEXT' = 'TEXT';
      let useTemplate = false;
      let templateName: string | null = null;
      let templateParams: Prisma.InputJsonValue | typeof Prisma.JsonNull = Prisma.JsonNull;

      // Template jobs stay templates. Only a user-typed TEXT reply may be re-sent as text,
      // and only while the 24-hour service window is still open.
      const wasTemplate = job.useTemplate || job.sendType === 'TEMPLATE';
      if (isWithin24h && !wasTemplate) {
        sendType = 'TEXT';
        useTemplate = false;
        templateName = null;
        templateParams = Prisma.JsonNull;
      } else {
        sendType = 'TEMPLATE';
        useTemplate = true;
        templateName = job.templateName || env.WHATSAPP_DEFAULT_TEMPLATE_NAME || 'cold_outreach';
        const existingParams = Array.isArray(job.templateParams)
          ? (job.templateParams as string[])
          : [];
        const leadName = job.lead?.name || 'there';
        templateParams = (
          existingParams.length > 0 ? existingParams : [leadName]
        ) as Prisma.InputJsonValue;
      }

      await prisma.whatsappQueue.update({
        where: { id: job.id },
        data: {
          phone: activePhone,
          sendType,
          useTemplate,
          templateName,
          templateParams,
          status: 'PENDING',
          // Preserve attempts so every retry is counted in attempts, and expand maxRetries to allow manual user retries
          maxRetries: Math.max(job.maxRetries, job.attempts + 2),
          errorMessage: null,
          scheduledAt: new Date(),
        },
      });
      reQueuedCount++;
    }

    return {
      message: `${reQueuedCount} failed WhatsApp job(s) re-queued with latest recipient phone numbers.`,
      count: reQueuedCount,
    };
  }

  /**
   * Delete failed WhatsApp queue jobs
   */
  static async deleteFailedJobs(userId: string, jobIds?: string[]) {
    const where: Prisma.WhatsappQueueWhereInput = {
      userId,
      status: 'FAILED',
    };

    if (jobIds && jobIds.length > 0) {
      where.id = { in: jobIds };
    }

    const deleted = await prisma.whatsappQueue.deleteMany({
      where,
    });

    return {
      message: `${deleted.count} failed job(s) deleted.`,
      count: deleted.count,
    };
  }

  /**
   * Get WhatsApp statistics
   */
  static async getStats(userId: string) {
    const [totalSent, deliveredCount, readCount, pending, failed, config] = await Promise.all([
      prisma.whatsappLog.count({
        where: { userId, status: { in: ['SENT', 'DELIVERED', 'READ'] } },
      }),
      prisma.whatsappLog.count({ where: { userId, status: { in: ['DELIVERED', 'READ'] } } }),
      prisma.whatsappLog.count({ where: { userId, status: 'READ' } }),
      prisma.whatsappQueue.count({ where: { userId, status: { in: ['PENDING', 'PROCESSING'] } } }),
      prisma.whatsappQueue.count({ where: { userId, status: 'FAILED' } }),
      prisma.whatsappConfig.findUnique({ where: { userId } }),
    ]);

    const totalProcessed = totalSent + failed;
    const successRate = totalProcessed > 0 ? Math.round((totalSent / totalProcessed) * 100) : 100;
    const deliveryRate = totalSent > 0 ? Math.round((deliveredCount / totalSent) * 100) : 0;
    const readRate = totalSent > 0 ? Math.round((readCount / totalSent) * 100) : 0;

    return {
      totalSent,
      delivered: deliveredCount,
      read: readCount,
      pending,
      failed,
      successRate,
      deliveryRate,
      readRate,
      provider: config?.provider || 'MOCK',
    };
  }

  /**
   * Get single WhatsApp message log or queue details by ID
   */
  static async getMessageById(userId: string, id: string) {
    const log = await prisma.whatsappLog.findFirst({
      where: { id, userId },
      include: {
        lead: { select: { name: true, email: true, phone: true, company: true } },
        campaign: { select: { name: true } },
      },
    });

    if (log) return log;

    const queue = await prisma.whatsappQueue.findFirst({
      where: { id, userId },
      include: {
        lead: { select: { name: true, email: true, phone: true, company: true } },
        campaign: { select: { name: true } },
      },
    });

    return queue;
  }
}

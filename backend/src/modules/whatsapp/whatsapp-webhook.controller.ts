import { Request, Response } from 'express';
import { prisma } from '../../config/db';
import { env } from '../../config/env';
import { decrypt } from '../../utils/crypto';
import { verifyMetaSignature } from '../../utils/meta-signature';
import { phonesMatch } from '../../utils/phone';

/** App secrets of tenant-configured Meta apps (manual setup), which may also sign webhooks. */
async function getTenantAppSecrets(): Promise<string[]> {
  const secrets = new Set<string>();
  const configs = await prisma.whatsappConfig.findMany({
    where: { appSecret: { not: null } },
    select: { appSecret: true },
  });
  for (const c of configs) {
    try {
      const secret = decrypt(c.appSecret as string);
      if (secret) secrets.add(secret);
    } catch {
      // unreadable tenant secret — skip it
    }
  }
  return [...secrets];
}

type WebhookValue = Record<string, unknown> | undefined;

/** Resolve the owning tenant for a webhook by phone number id, falling back to WABA id. */
async function findOwningConfig(wabaId: string | undefined, phoneNumberId: string | undefined) {
  if (phoneNumberId) {
    const byPhone = await prisma.whatsappConfig.findFirst({ where: { phoneNumberId } });
    if (byPhone) return byPhone;
  }
  if (wabaId) return prisma.whatsappConfig.findFirst({ where: { businessAccountId: wabaId } });
  return null;
}

/** account_update / template status / quality events. Never destructive. */
async function handleAccountEvent(wabaId: string, field: string, value: WebhookValue) {
  const event = String((value?.event as string) || '');
  console.log(`[WhatsappWebhook] ${field} | waba=${wabaId} | event=${event || 'n/a'}`);
  const disconnecting = ['PARTNER_REMOVED', 'PARTNER_APP_UNINSTALLED', 'ACCOUNT_DELETED'];
  if (field === 'account_update' && disconnecting.includes(event)) {
    // Flag (do not erase) the connection so the user sees it needs attention.
    await prisma.whatsappConfig.updateMany({
      where: { businessAccountId: wabaId, status: { not: 'DISCONNECTED' } },
      data: {
        status: 'FAILED',
        errorMessage: `Meta reported "${event}" for this WhatsApp Business Account. Please reconnect WhatsApp.`,
      },
    });
  }
}

/**
 * Coexistence echoes: messages the business sent from the WhatsApp Business App on its phone.
 * Recorded as OUTBOUND history on the matching lead of the owning tenant only.
 */
async function handleMessageEchoes(wabaId: string, value: WebhookValue): Promise<number> {
  const echoes = (value?.message_echoes as Array<Record<string, unknown>>) || [];
  if (echoes.length === 0) return 0;
  const metadata = value?.metadata as { phone_number_id?: string } | undefined;
  const config = await findOwningConfig(wabaId, metadata?.phone_number_id);
  if (!config) return 0;

  const leads = await prisma.lead.findMany({
    where: { userId: config.userId, phone: { not: null } },
    select: { id: true, phone: true },
  });

  let recorded = 0;
  for (const echo of echoes) {
    const messageId = echo.id as string | undefined;
    const to = echo.to as string | undefined;
    if (!messageId || !to) continue;
    if (await prisma.whatsappLog.findFirst({ where: { messageId } })) continue;
    const lead = leads.find((l) => phonesMatch(l.phone, to));
    if (!lead) continue;
    const sentAt = new Date((Number(echo.timestamp) || Math.floor(Date.now() / 1000)) * 1000);
    await prisma.whatsappLog.create({
      data: {
        userId: config.userId,
        leadId: lead.id,
        phone: to,
        message:
          ((echo.text as { body?: string } | undefined)?.body as string) ||
          `[${(echo.type as string) || 'message'} sent from WhatsApp Business App]`,
        status: 'SENT',
        direction: 'OUTBOUND',
        provider: 'META_CLOUD',
        messageId,
        sentAt,
      },
    });
    recorded++;
  }
  return recorded;
}

export class WhatsappWebhookController {
  /**
   * GET /api/whatsapp/webhook
   * Verification endpoint for Meta Webhook subscription
   */
  static async verifyWebhook(req: Request, res: Response): Promise<void> {
    try {
      const mode = req.query['hub.mode'] as string;
      const token = req.query['hub.verify_token'] as string;
      const challenge = req.query['hub.challenge'] as string;

      if (mode !== 'subscribe' || !token) {
        res.status(403).json({ error: 'Forbidden: Invalid mode or missing verify token.' });
        return;
      }

      // The platform verify token is checked first (no DB dependency for Meta's handshake).
      if (env.WHATSAPP_WEBHOOK_VERIFY_TOKEN && token === env.WHATSAPP_WEBHOOK_VERIFY_TOKEN) {
        console.log(
          '[WhatsappWebhook] ✅ Webhook verified successfully — returning hub.challenge.'
        );
        res.status(200).send(challenge);
        return;
      }

      // Otherwise check tokens explicitly saved on tenant configurations
      const matchingConfigs = await prisma.whatsappConfig.findMany({
        where: { webhookVerifyToken: { not: null } },
        select: { webhookVerifyToken: true },
      });

      // Only explicitly configured tokens are accepted. Old built-in defaults that may still be
      // stored on legacy rows are ignored unless the operator configured one explicitly in env.
      const LEGACY_DEFAULT_TOKENS = new Set([
        'mailflow_verify_token',
        'mailflow_webhook_secret',
        'mailflow_verify_2026_x7k9',
      ]);
      const validTokens = new Set(
        matchingConfigs
          .map((c) => c.webhookVerifyToken)
          .filter((t): t is string => Boolean(t) && !LEGACY_DEFAULT_TOKENS.has(t as string))
      );
      if (env.WHATSAPP_WEBHOOK_VERIFY_TOKEN) validTokens.add(env.WHATSAPP_WEBHOOK_VERIFY_TOKEN);

      if (validTokens.has(token)) {
        console.log(
          '[WhatsappWebhook] ✅ Webhook verified successfully — returning hub.challenge.'
        );
        res.status(200).send(challenge);
        return;
      }

      console.warn('[WhatsappWebhook] Verify token mismatch (token not logged).');
      res.status(403).send('Forbidden: Token mismatch');
    } catch (error) {
      console.error('[WhatsappWebhook.verifyWebhook] Error:', error);
      res.status(500).send('Internal Server Error');
    }
  }

  /**
   * POST /api/whatsapp/webhook
   * Receive real-time message status updates (sent, delivered, read, failed)
   */
  static async receiveWebhook(req: Request, res: Response): Promise<void> {
    try {
      const signature = req.headers['x-hub-signature-256'] as string | undefined;
      const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
      // Enforced X-Hub-Signature-256 verification over the exact raw request bytes.
      // The platform app secret is checked first (no DB access for forged requests).
      const platformSecrets = env.WHATSAPP_APP_SECRET ? [env.WHATSAPP_APP_SECRET] : [];
      let verified = verifyMetaSignature(rawBody, signature, platformSecrets);
      let secretCount = platformSecrets.length;
      if (!verified && (signature || secretCount === 0)) {
        const tenantSecrets = await getTenantAppSecrets();
        secretCount += tenantSecrets.length;
        verified = verifyMetaSignature(rawBody, signature, tenantSecrets);
      }

      if (secretCount === 0) {
        if (env.IS_PRODUCTION) {
          console.error(
            '[WhatsappWebhook] Rejected: no app secret configured to verify signatures.'
          );
          res.status(503).json({ error: 'Webhook signature verification is not configured.' });
          return;
        }
        console.warn(
          '[WhatsappWebhook] WARNING: no WHATSAPP_APP_SECRET — accepting UNVERIFIED webhook (development only).'
        );
      } else if (!verified) {
        console.warn('[WhatsappWebhook] Rejected: missing or invalid X-Hub-Signature-256.');
        res.status(401).json({ error: 'Invalid signature' });
        return;
      }

      const body = req.body;

      // Ensure object is whatsapp_business_account
      if (body?.object !== 'whatsapp_business_account') {
        res.status(200).json({ status: 'ignored' });
        return;
      }

      const entries = body.entry || [];
      let processedCount = 0;

      for (const entry of entries) {
        const changes = entry.changes || [];
        for (const change of changes) {
          const value = change.value;
          const field = change.field as string | undefined;

          // Account-level events (no messaging_product)
          if (
            field === 'account_update' ||
            field === 'message_template_status_update' ||
            field === 'phone_number_quality_update'
          ) {
            await handleAccountEvent(entry.id, field, value);
            processedCount++;
            continue;
          }
          // Coexistence: messages the business sent from the WhatsApp Business App
          if (field === 'smb_message_echoes') {
            processedCount += await handleMessageEchoes(entry.id, value);
            continue;
          }
          // Coexistence contact / history sync is intentionally not requested or imported.
          if (field === 'history' || field === 'smb_app_state_sync') {
            console.log(`[WhatsappWebhook] Ignoring "${field}" event (sync not enabled).`);
            continue;
          }

          if (!value || value.messaging_product !== 'whatsapp') continue;

          // 1. Process Status Events (sent, delivered, read, failed)
          const statuses = value.statuses || [];

          // Status progression precedence: PENDING (0) < SENT (1) < DELIVERED (2) < READ (3)
          const STATUS_RANK: Record<string, number> = {
            PENDING: 0,
            SENT: 1,
            DELIVERED: 2,
            READ: 3,
          };

          for (const st of statuses) {
            const messageId = st.id;
            if (!messageId) continue;

            const statusStr = ((st.status as string) || '').toLowerCase(); // 'sent' | 'delivered' | 'read' | 'failed'
            const timestampSec = Number(st.timestamp) || Math.floor(Date.now() / 1000);
            const statusDate = new Date(timestampSec * 1000);
            const recipientId = st.recipient_id;

            console.log(
              `[WhatsappWebhook] Received status | wamid=${messageId} | status=${statusStr} | recipient=${recipientId || 'unknown'}`
            );

            // Match exact message by Meta WAMID (messageId)
            let logEntry = await prisma.whatsappLog.findFirst({
              where: { messageId },
            });

            const queueEntry = await prisma.whatsappQueue.findFirst({
              where: { messageId },
            });

            // If logEntry was not created yet but queueEntry exists, create logEntry to keep history synchronized
            if (!logEntry && queueEntry) {
              logEntry = await prisma.whatsappLog.create({
                data: {
                  userId: queueEntry.userId,
                  campaignId: queueEntry.campaignId,
                  leadId: queueEntry.leadId,
                  queueId: queueEntry.id,
                  phone: queueEntry.phone,
                  message: queueEntry.message,
                  status: 'SENT',
                  provider: 'META_CLOUD',
                  retryCount: queueEntry.attempts,
                  messageId: queueEntry.messageId,
                  sentAt: queueEntry.sentAt || statusDate,
                },
              });
            }

            if (!logEntry && !queueEntry) {
              console.warn(`[WhatsappWebhook] No message found for WAMID | wamid=${messageId}`);
              continue;
            }

            console.log(
              `[WhatsappWebhook] Matched message | databaseMessageId=${logEntry?.id || queueEntry?.id} | wamid=${messageId}`
            );

            const currentStatus = (logEntry?.status || 'SENT').toUpperCase();
            const currentRank = STATUS_RANK[currentStatus] ?? 1;

            if (statusStr === 'sent') {
              if (currentRank < 1) {
                console.log(
                  `[WhatsappWebhook] Updated status | wamid=${messageId} | oldStatus=${currentStatus} | newStatus=SENT`
                );
                if (logEntry) {
                  await prisma.whatsappLog.update({
                    where: { id: logEntry.id },
                    data: {
                      status: 'SENT',
                      sentAt: logEntry.sentAt || statusDate,
                    },
                  });
                }
                if (queueEntry) {
                  await prisma.whatsappQueue.update({
                    where: { id: queueEntry.id },
                    data: {
                      status: 'SENT',
                      sentAt: queueEntry.sentAt || statusDate,
                    },
                  });
                }
              } else {
                // Idempotent / preserve existing higher status (DELIVERED or READ)
                if (logEntry && !logEntry.sentAt) {
                  await prisma.whatsappLog.update({
                    where: { id: logEntry.id },
                    data: { sentAt: statusDate },
                  });
                }
                if (queueEntry && !queueEntry.sentAt) {
                  await prisma.whatsappQueue.update({
                    where: { id: queueEntry.id },
                    data: { sentAt: statusDate },
                  });
                }
              }
            } else if (statusStr === 'delivered') {
              if (currentRank < 2) {
                console.log(
                  `[WhatsappWebhook] Updated status | wamid=${messageId} | oldStatus=${currentStatus} | newStatus=DELIVERED`
                );
                if (logEntry) {
                  await prisma.whatsappLog.update({
                    where: { id: logEntry.id },
                    data: {
                      status: 'DELIVERED',
                      deliveredAt: logEntry.deliveredAt || statusDate,
                    },
                  });
                }
                if (queueEntry) {
                  await prisma.whatsappQueue.update({
                    where: { id: queueEntry.id },
                    data: {
                      deliveredAt: queueEntry.deliveredAt || statusDate,
                    },
                  });
                }
              } else {
                // Already READ (rank 3) or DELIVERED (rank 2) — preserve status, set timestamp if missing
                if (logEntry && !logEntry.deliveredAt) {
                  await prisma.whatsappLog.update({
                    where: { id: logEntry.id },
                    data: { deliveredAt: statusDate },
                  });
                }
                if (queueEntry && !queueEntry.deliveredAt) {
                  await prisma.whatsappQueue.update({
                    where: { id: queueEntry.id },
                    data: { deliveredAt: statusDate },
                  });
                }
              }
            } else if (statusStr === 'read') {
              if (currentStatus !== 'READ') {
                console.log(
                  `[WhatsappWebhook] Updated status | wamid=${messageId} | oldStatus=${currentStatus} | newStatus=READ`
                );
              }
              if (logEntry) {
                await prisma.whatsappLog.update({
                  where: { id: logEntry.id },
                  data: {
                    status: 'READ',
                    readAt: logEntry.readAt || statusDate,
                    deliveredAt: logEntry.deliveredAt || statusDate,
                  },
                });
              }
              if (queueEntry) {
                await prisma.whatsappQueue.update({
                  where: { id: queueEntry.id },
                  data: {
                    readAt: queueEntry.readAt || statusDate,
                    deliveredAt: queueEntry.deliveredAt || statusDate,
                  },
                });
              }
            } else if (statusStr === 'failed') {
              const errObj = st.errors?.[0];
              const errCode = errObj?.code;
              const errTitle = errObj?.title || 'Meta Delivery Failure';
              const errMsg = errObj?.message || '';
              const errDetails = errObj?.error_data?.details
                ? ` (${errObj.error_data.details})`
                : '';

              const fullErrorStr = `[Meta Error #${errCode || 'unknown'}] ${errTitle}${errMsg ? ': ' + errMsg : ''}${errDetails}`;

              console.error(
                `[WhatsappWebhook] ❌ Meta Delivery Failed | wamid=${messageId} | ${fullErrorStr}`
              );

              // Only transition to FAILED if message hasn't already been confirmed DELIVERED or READ
              if (currentRank < 2) {
                console.log(
                  `[WhatsappWebhook] Updated status | wamid=${messageId} | oldStatus=${currentStatus} | newStatus=FAILED`
                );
                if (logEntry) {
                  await prisma.whatsappLog.update({
                    where: { id: logEntry.id },
                    data: {
                      status: 'FAILED',
                      errorReason: fullErrorStr,
                    },
                  });
                }
                if (queueEntry) {
                  await prisma.whatsappQueue.update({
                    where: { id: queueEntry.id },
                    data: {
                      status: 'FAILED',
                      errorMessage: fullErrorStr,
                    },
                  });
                }
              }
            }
            processedCount++;
          }

          // 2. Handle Inbound Lead Messages (value.messages)
          const messages = value.messages || [];
          if (messages.length > 0) {
            const phoneNumberId = value.metadata?.phone_number_id;
            const wabaId = entry.id;

            let config = null;
            if (phoneNumberId) {
              config = await prisma.whatsappConfig.findFirst({
                where: { phoneNumberId },
              });
            }
            if (!config && wabaId) {
              config = await prisma.whatsappConfig.findFirst({
                where: { businessAccountId: wabaId },
              });
            }
            if (!config) {
              console.warn(
                `[WhatsappWebhook] Inbound message dropped: No account found matching phoneNumberId="${phoneNumberId}" or wabaId="${wabaId}". Strict tenant isolation enforced.`
              );
              continue;
            }

            const owningUserId = config.userId;

            for (const msg of messages) {
              const rawFrom = msg.from;
              if (!rawFrom) continue;

              const msgId = msg.id || `inbound_${Date.now()}`;

              // Idempotency check: Don't duplicate inbound message processing
              const existingInbound = await prisma.whatsappLog.findFirst({
                where: { messageId: msgId },
              });
              if (existingInbound) {
                console.log(
                  `[WhatsappWebhook] Inbound message ${msgId} already processed. Skipping.`
                );
                continue;
              }

              const timestampSec = Number(msg.timestamp) || Math.floor(Date.now() / 1000);
              const inboundDate = new Date(timestampSec * 1000);

              const messageText =
                msg.text?.body ||
                msg.button?.text ||
                msg.interactive?.button_reply?.title ||
                msg.type ||
                'Inbound WhatsApp Message';

              // Strict tenant isolation: only leads owned by the account that owns this number.
              // (There is deliberately no cross-tenant fallback.)
              const candidates = await prisma.lead.findMany({
                where: { userId: owningUserId, phone: { not: null } },
                select: { id: true, userId: true, phone: true },
              });
              const matchedLead = candidates.find((l) => phonesMatch(l.phone, rawFrom));

              if (matchedLead) {
                await prisma.lead.update({
                  where: { id: matchedLead.id },
                  data: { lastInboundMessageAt: inboundDate },
                });

                await prisma.whatsappLog.create({
                  data: {
                    userId: matchedLead.userId,
                    leadId: matchedLead.id,
                    phone: rawFrom,
                    message: messageText,
                    status: 'RECEIVED',
                    direction: 'INBOUND',
                    provider: 'META_CLOUD',
                    messageId: msgId,
                    sentAt: inboundDate,
                  },
                });

                console.log(
                  `[WhatsappWebhook] ✅ Captured inbound reply from Lead ID ${matchedLead.id} (${rawFrom}). Updated lastInboundMessageAt.`
                );
                processedCount++;
              } else {
                console.warn(
                  `[WhatsappWebhook] ⚠️ Received inbound message from ${rawFrom}, but no matching lead was found.`
                );
              }
            }
          }
        }
      }

      res.status(200).json({ success: true, processedCount });
    } catch (error) {
      console.error('[WhatsappWebhook.receiveWebhook] Error:', error);
      // Non-2xx so Meta retries delivery; processing is idempotent (wamid / status rank).
      res.status(500).json({ success: false, error: 'Internal Error processing webhook' });
    }
  }
}

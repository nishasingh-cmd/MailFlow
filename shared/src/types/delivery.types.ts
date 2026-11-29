export type SmtpProviderType = 'GMAIL' | 'OUTLOOK' | 'CUSTOM';
export type SmtpEncryption = 'TLS' | 'SSL' | 'NONE';
export type QueueJobStatus = 'PENDING' | 'PROCESSING' | 'SENT' | 'FAILED' | 'CANCELLED';
import type { SendingSpeed } from './lead.types';
export type { SendingSpeed };

export interface SmtpConfig {
  id: string;
  userId: string;
  provider: SmtpProviderType;
  host: string;
  port: number;
  username: string;
  password?: string;
  hasPassword?: boolean;
  encryption: SmtpEncryption;
  fromName: string;
  fromEmail: string;
  createdAt: string;
  updatedAt: string;
}

export interface SaveSmtpRequest {
  provider: SmtpProviderType;
  host: string;
  port: number;
  username: string;
  password?: string;
  encryption: SmtpEncryption;
  fromName: string;
  fromEmail: string;
}

export interface TestSmtpRequest {
  provider?: SmtpProviderType;
  host: string;
  port: number;
  username: string;
  password?: string;
  encryption: SmtpEncryption;
  fromName?: string;
  fromEmail?: string;
}

export interface TestSmtpResponse {
  success: boolean;
  message: string;
}

export interface EmailQueueItem {
  id: string;
  userId: string;
  campaignId: string;
  leadId: string;
  recipientEmail: string;
  subject: string;
  htmlBody: string;
  status: QueueJobStatus;
  attempts: number;
  maxRetries: number;
  messageId?: string | null;
  scheduledAt: string;
  sentAt?: string | null;
  lastAttemptAt?: string | null;
  errorMessage?: string | null;
  createdAt: string;
  updatedAt: string;
  lead?: {
    name: string;
    email: string;
    company?: string | null;
  };
  campaign?: {
    name: string;
  };
}

export interface EmailLogItem {
  id: string;
  userId: string;
  campaignId: string;
  leadId: string;
  queueId?: string | null;
  recipientEmail: string;
  subject: string;
  status: 'SENT' | 'OPENED' | 'FAILED' | string;
  provider?: string | null;
  retryCount: number;
  messageId?: string | null;
  errorReason?: string | null;
  sentAt?: string | null;
  openedAt?: string | null;
  createdAt: string;
  lead?: {
    name: string;
    email: string;
    company?: string | null;
  };
  campaign?: {
    name: string;
  };
}

export interface ChannelStats {
  total: number;
  sent: number;
  failed: number;
  pending: number;
}

export interface CampaignProgress {
  campaignId: string;
  campaignName: string;
  channel?: 'EMAIL' | 'WHATSAPP' | 'EMAIL_AND_WHATSAPP';
  totalLeads?: number;
  status: string;
  total: number;
  sent: number;
  failed: number;
  pending: number;
  percentage: number;
  currentRecipient?: string | null;
  sendingSpeed: SendingSpeed;
  startedAt?: string | null;
  completedAt?: string | null;
  timeTaken?: string | null;
  successRate?: number;
  emailStats?: ChannelStats;
  whatsappStats?: ChannelStats;
}

export interface CompletionSummaryData {
  campaignId: string;
  campaignName: string;
  channel?: 'EMAIL' | 'WHATSAPP' | 'EMAIL_AND_WHATSAPP';
  totalLeads?: number;
  total: number;
  sent: number;
  failed: number;
  timeTaken: string;
  successRate: number;
  emailStats?: ChannelStats;
  whatsappStats?: ChannelStats;
}

export interface DeliveryLogsQuery {
  search?: string;
  status?: 'SENT' | 'OPENED' | 'FAILED' | 'ALL';
  campaignId?: string;
  sortBy?: 'createdAt' | 'recipientEmail' | 'subject';
  sortOrder?: 'asc' | 'desc';
  page?: number;
  limit?: number;
}

export interface PaginatedDeliveryLogsResponse {
  logs: EmailLogItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface FailedQueueQuery {
  search?: string;
  campaignId?: string;
  page?: number;
  limit?: number;
}

export interface PaginatedFailedQueueResponse {
  jobs: EmailQueueItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface EmailStats {
  /** Emails accepted by the SMTP server ("sent"). NOT the same as delivered. */
  totalSent: number;
  accepted?: number;
  /** null = delivery is not confirmed by the provider (plain SMTP has no delivery events). */
  delivered: number | null;
  deliveryTracking?: 'UNAVAILABLE' | 'AVAILABLE';
  opened: number;
  pending: number;
  failed: number;
  successRate: number;
  deliveryRate: number | null;
  openRate: number;
  /** false = no valid public HTTPS PUBLIC_BACKEND_URL: no pixel / click tracking, mailto unsubscribe. */
  trackingEnabled?: boolean;
  provider: string;
}

/**
 * MailFlow — Phase 2: WhatsApp Business Embedded Signup
 * Onboarding Service
 *
 * Handles:
 *  1. OAuth code → access token exchange via Meta Graph API
 *  2. Fetching WABA and phone number details
 *  3. Encrypted credential storage in WhatsappConfig
 *  4. Connection verification (GET phone number endpoint)
 *  5. Refresh (re-sync phone/WABA info)
 *  6. Disconnect (clear credentials, preserve history)
 *
 * Security rules:
 *  - Never log access tokens, authorization headers, or secrets
 *  - Encrypt before DB write; decrypt only inside this service for API calls
 *  - Never return raw token in any response
 */
import { prisma } from '../../config/db';
import { encrypt, decrypt } from '../../utils/crypto';
import { env, publicWebhookUrl } from '../../config/env';

// ─── Meta API response types ──────────────────────────────────────────────────

interface MetaTokenResponse {
  access_token?: string;
  token_type?: string;
  error?: { message?: string; code?: number; type?: string };
}

interface MetaPhoneNumberResponse {
  id?: string;
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: string;
  status?: string;
  platform_type?: string;
  error?: { message?: string; code?: number };
}

interface MetaWabaResponse {
  id?: string;
  name?: string;
  error?: { message?: string; code?: number };
}

// ─── Normalised WhatsappConfig shape returned by service methods ──────────────

export interface WhatsappConfigSnapshot {
  id?: string;
  provider: 'MOCK' | 'META_CLOUD';
  businessAccountId?: string | null;
  businessName?: string | null;
  phoneNumberId?: string | null;
  displayPhone?: string | null;
  hasAccessToken: boolean;
  webhookVerifyToken?: string | null;
  hasAppSecret?: boolean;
  graphApiVersion?: string | null;
  webhookUrl?: string | null;
  status: 'MOCK_ACTIVE' | 'CONNECTED' | 'DISCONNECTED' | 'FAILED';
  errorMessage?: string | null;
  lastTestedAt?: string | null;
  connectedAt?: string | null;
}

// ─── Helper: build normalised snapshot from Prisma record ────────────────────

function buildSnapshot(
  wa: Record<string, unknown> | null,
  _userId: string
): WhatsappConfigSnapshot {
  if (!wa) {
    return {
      provider: 'MOCK',
      businessAccountId: null,
      businessName: null,
      phoneNumberId: null,
      displayPhone: null,
      hasAccessToken: false,
      webhookVerifyToken: 'mailflow_verify_token',
      hasAppSecret: false,
      graphApiVersion: env.WHATSAPP_GRAPH_API_VERSION || 'v25.0',
      webhookUrl: publicWebhookUrl(),
      status: 'MOCK_ACTIVE',
      errorMessage: null,
      lastTestedAt: null,
      connectedAt: null,
    };
  }

  return {
    id: wa.id as string | undefined,
    provider: (wa.provider as 'MOCK' | 'META_CLOUD') || 'MOCK',
    businessAccountId: (wa.businessAccountId as string | null) ?? null,
    businessName: (wa.businessName as string | null) ?? null,
    phoneNumberId: (wa.phoneNumberId as string | null) ?? null,
    displayPhone: (wa.displayPhone as string | null) ?? null,
    hasAccessToken: Boolean(wa.accessToken),
    webhookVerifyToken: (wa.webhookVerifyToken as string | null) ?? 'mailflow_verify_token',
    hasAppSecret: Boolean(wa.appSecret),
    graphApiVersion:
      (wa.graphApiVersion as string | null) ?? env.WHATSAPP_GRAPH_API_VERSION ?? 'v25.0',
    webhookUrl: publicWebhookUrl(),
    status: (wa.status as 'MOCK_ACTIVE' | 'CONNECTED' | 'DISCONNECTED' | 'FAILED') ?? 'MOCK_ACTIVE',
    errorMessage: (wa.errorMessage as string | null) ?? null,
    lastTestedAt: wa.lastTestedAt ? new Date(wa.lastTestedAt as string).toISOString() : null,
    connectedAt: wa.connectedAt ? new Date(wa.connectedAt as string).toISOString() : null,
  };
}

async function exchangeCodeForToken(code: string, redirectUri?: string): Promise<string> {
  const appId = env.WHATSAPP_APP_ID;
  const appSecret = env.WHATSAPP_APP_SECRET;
  const graphVersion = env.WHATSAPP_GRAPH_API_VERSION || 'v25.0';

  if (!appId || !appSecret) {
    throw new Error(
      'Meta App ID and App Secret are required for Embedded Signup. Please configure WHATSAPP_APP_ID and WHATSAPP_APP_SECRET in your .env file.'
    );
  }

  const url = `https://graph.facebook.com/${graphVersion}/oauth/access_token`;

  const doFetch = async (useRedirectUri: boolean) => {
    const paramObj: Record<string, string> = {
      client_id: appId,
      client_secret: appSecret,
      code,
    };
    if (useRedirectUri && redirectUri) {
      paramObj.redirect_uri = redirectUri;
    }
    const params = new URLSearchParams(paramObj);
    const response = await fetch(`${url}?${params.toString()}`, { method: 'GET' });
    const resData = (await response.json()) as MetaTokenResponse;
    return { ok: response.ok && !!resData.access_token, resData, status: response.status };
  };

  // For JS SDK popup flows, exchange without redirect_uri first to avoid domain lock
  let attempt = await doFetch(false);
  if (!attempt.ok && redirectUri) {
    attempt = await doFetch(true);
  }

  if (!attempt.ok || !attempt.resData.access_token) {
    const rawMsg =
      attempt.resData?.error?.message || `Token exchange failed (HTTP ${attempt.status}).`;
    console.error('[WhatsappOnboardingService] Token exchange failed from Meta:', {
      status: attempt.status,
      errorCode: attempt.resData?.error?.code,
      errorType: attempt.resData?.error?.type,
      errorMessage: rawMsg,
      fullMetaResponse: attempt.resData,
    });

    let englishMsg = rawMsg;
    if (
      rawMsg.includes('URL लोड') ||
      rawMsg.includes('डोमेन') ||
      rawMsg.toLowerCase().includes("can't load url") ||
      rawMsg.toLowerCase().includes("domain of this url isn't included")
    ) {
      englishMsg =
        "Can't load URL: The domain of this URL is not included in the app's domains. Please add this domain to App Domains in Meta App Settings.";
    } else if (/[\u0900-\u097F]/.test(rawMsg)) {
      englishMsg =
        'Meta OAuth Error: The current domain or redirect URL is not authorized in your Meta App Settings. Please check App Domains in Meta Developer Console.';
    }

    throw new Error(englishMsg);
  }

  console.log('[WhatsappOnboardingService] Token exchange completed successfully.');
  return attempt.resData.access_token;
}

// ─── Helper: fetch phone number details from Meta ─────────────────────────────

async function fetchPhoneNumberDetails(
  phoneNumberId: string,
  accessToken: string
): Promise<{
  displayPhone: string | null;
  verifiedName: string | null;
  qualityRating: string | null;
  platformType: string | null; // 'CLOUD_API' once registered for Cloud API
}> {
  const graphVersion = env.WHATSAPP_GRAPH_API_VERSION || 'v25.0';
  const url = `https://graph.facebook.com/${graphVersion}/${phoneNumberId}?fields=id,display_phone_number,verified_name,quality_rating,status,platform_type`;

  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const resData = (await response.json()) as MetaPhoneNumberResponse;

  if (!response.ok || resData.error) {
    const errCode = resData?.error?.code;
    const errMsg = resData?.error?.message || `HTTP ${response.status}`;
    console.error('[WhatsappOnboardingService] Phone number validation failed:', {
      status: response.status,
      errorCode: errCode,
      message: errMsg,
    });

    if (errCode === 190) {
      throw new Error(
        'Access token is invalid or expired. Please generate a new permanent token from Meta Business Manager → System Users and paste it in the Manual Token field.'
      );
    } else if (errCode === 100) {
      throw new Error(
        `The access token does not have permission to access Phone Number ID "${phoneNumberId}". ` +
          'A User Access Token from FB.login cannot manage production WhatsApp Business numbers. ' +
          'Please generate a permanent System User Access Token from Meta Business Manager → Settings → System Users, ' +
          'assign whatsapp_business_management + whatsapp_business_messaging permissions, and paste it in Settings → WhatsApp → Manual Token Setup.'
      );
    }
    throw new Error(`Meta API validation failed (code ${errCode || response.status}): ${errMsg}`);
  }

  return {
    displayPhone: resData.display_phone_number ?? null,
    verifiedName: resData.verified_name ?? null,
    qualityRating: resData.quality_rating ?? null,
    platformType: resData.platform_type ?? null,
  };
}

// ─── Helper: fetch WABA details ───────────────────────────────────────────────

async function fetchWabaDetails(
  wabaId: string,
  accessToken: string
): Promise<{ name: string | null }> {
  const graphVersion = env.WHATSAPP_GRAPH_API_VERSION || 'v25.0';
  const url = `https://graph.facebook.com/${graphVersion}/${wabaId}?fields=id,name`;

  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const resData = (await response.json()) as MetaWabaResponse;

  if (!response.ok || resData.error) {
    // Non-fatal — WABA name is optional for connection
    console.warn('[WhatsappOnboardingService] WABA details fetch warning:', {
      status: response.status,
      errorCode: resData?.error?.code,
    });
    return { name: null };
  }

  return { name: resData.name ?? null };
}

// ─── Helper: inspect a token via Meta debug_token (app access token) ─────────

export interface TokenDebugInfo {
  isValid: boolean;
  type: string | null; // e.g. USER, SYSTEM_USER, PAGE
  expiresAt: Date | null; // null = never expires
  wabaIds: string[]; // WABAs granted to this token via granular scopes
}

async function debugAccessToken(accessToken: string): Promise<TokenDebugInfo | null> {
  if (!env.WHATSAPP_APP_ID || !env.WHATSAPP_APP_SECRET) return null;
  const graphVersion = env.WHATSAPP_GRAPH_API_VERSION || 'v25.0';
  const params = new URLSearchParams({
    input_token: accessToken,
    access_token: `${env.WHATSAPP_APP_ID}|${env.WHATSAPP_APP_SECRET}`,
  });
  try {
    const response = await fetch(
      `https://graph.facebook.com/${graphVersion}/debug_token?${params}`
    );
    const body = (await response.json()) as {
      data?: {
        is_valid?: boolean;
        type?: string;
        expires_at?: number;
        granular_scopes?: Array<{ scope: string; target_ids?: string[] }>;
      };
    };
    const data = body.data;
    if (!response.ok || !data) return null;
    const wabaIds = new Set<string>();
    for (const g of data.granular_scopes || []) {
      if (g.scope.startsWith('whatsapp_business'))
        (g.target_ids || []).forEach((id) => wabaIds.add(id));
    }
    return {
      isValid: Boolean(data.is_valid),
      type: data.type ?? null,
      expiresAt: data.expires_at ? new Date(data.expires_at * 1000) : null,
      wabaIds: [...wabaIds],
    };
  } catch (err) {
    console.warn('[WhatsappOnboardingService] debug_token lookup failed:', (err as Error).message);
    return null;
  }
}

async function listWabaPhoneNumbers(
  wabaId: string,
  accessToken: string
): Promise<Array<{ id: string; display_phone_number?: string }>> {
  const graphVersion = env.WHATSAPP_GRAPH_API_VERSION || 'v25.0';
  const response = await fetch(
    `https://graph.facebook.com/${graphVersion}/${wabaId}/phone_numbers?fields=id,display_phone_number`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  const body = (await response.json()) as {
    data?: Array<{ id: string; display_phone_number?: string }>;
  };
  return response.ok ? body.data || [] : [];
}

/**
 * Resolve the tenant's WABA ID and phone number ID strictly from the signup event or from
 * the tenant's own token. Never falls back to platform (env) IDs.
 */
async function resolveTenantWhatsappIds(
  accessToken: string,
  wabaId?: string,
  phoneNumberId?: string
): Promise<{ wabaId: string | null; phoneNumberId: string; tokenInfo: TokenDebugInfo | null }> {
  const tokenInfo = await debugAccessToken(accessToken);
  let resolvedWaba = wabaId?.trim() || null;
  let resolvedPhone = phoneNumberId?.trim() || null;

  if (!resolvedWaba && tokenInfo?.wabaIds.length === 1) {
    resolvedWaba = tokenInfo.wabaIds[0];
  }
  if (!resolvedPhone && resolvedWaba) {
    const phones = await listWabaPhoneNumbers(resolvedWaba, accessToken);
    if (phones.length === 1) resolvedPhone = phones[0].id;
    else if (phones.length > 1) {
      throw new Error(
        'Your WhatsApp Business Account has multiple phone numbers. Please reconnect and select the number to use.'
      );
    }
  }
  if (!resolvedPhone) {
    throw new Error(
      'Phone Number ID could not be determined from the signup flow. Please reconnect and ensure a phone number is selected.'
    );
  }
  return { wabaId: resolvedWaba, phoneNumberId: resolvedPhone, tokenInfo };
}

// ─── Tech Provider post-signup steps ─────────────────────────────────────────

async function graphPost(
  path: string,
  accessToken: string,
  body?: Record<string, unknown>
): Promise<{ ok: boolean; message?: string }> {
  const graphVersion = env.WHATSAPP_GRAPH_API_VERSION || 'v25.0';
  try {
    const response = await fetch(`https://graph.facebook.com/${graphVersion}/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await response.json().catch(() => ({}))) as {
      success?: boolean;
      error?: { message?: string; error_user_msg?: string };
    };
    if (response.ok && data.success !== false) return { ok: true };
    return {
      ok: false,
      message: data.error?.error_user_msg || data.error?.message || `HTTP ${response.status}`,
    };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}

export type OnboardingType = 'new' | 'active';

/** A phone number may belong to only one MailFlow account (inbound routing is per number). */
async function assertNumberNotOwnedByAnotherTenant(userId: string, phoneNumberId: string) {
  const other = await prisma.whatsappConfig.findFirst({
    where: { phoneNumberId, userId: { not: userId }, status: { not: 'DISCONNECTED' } },
    select: { id: true },
  });
  if (other) {
    throw new Error(
      'This WhatsApp number is already connected to another MailFlow account. Disconnect it there first.'
    );
  }
}

/**
 * Steps Meta requires of a Tech Provider after Embedded Signup:
 *  1. Subscribe this app to the customer's WABA webhooks (POST /{waba}/subscribed_apps).
 *  2. New numbers only: register the number for Cloud API with the customer's 6-digit PIN
 *     (POST /{phone}/register). Coexistence (WhatsApp Business App) numbers must NOT be
 *     registered — that would break the app connection.
 * Non-fatal: problems are returned as warnings so the user can act on them.
 */
async function completeTechProviderSetup(opts: {
  accessToken: string;
  wabaId: string | null;
  phoneNumberId: string;
  platformType: string | null;
  onboardingType: OnboardingType;
  pin?: string;
}): Promise<string[]> {
  const warnings: string[] = [];

  if (opts.wabaId) {
    const sub = await graphPost(`${opts.wabaId}/subscribed_apps`, opts.accessToken);
    if (!sub.ok) {
      warnings.push(
        `Could not subscribe MailFlow to your WhatsApp Business Account webhooks (${sub.message}). Delivery/read receipts and replies will not be received until this succeeds — use "Refresh" to retry.`
      );
    }
  } else {
    warnings.push(
      'WhatsApp Business Account ID unknown — webhook subscription skipped. Reconnect to enable delivery receipts and replies.'
    );
  }

  if (opts.onboardingType === 'new' && opts.platformType !== 'CLOUD_API') {
    if (opts.pin) {
      const reg = await graphPost(`${opts.phoneNumberId}/register`, opts.accessToken, {
        messaging_product: 'whatsapp',
        pin: opts.pin,
      });
      if (!reg.ok) {
        warnings.push(
          `Phone number registration failed (${reg.message}). If the number already has a two-step verification PIN, enter that PIN and reconnect.`
        );
      }
    } else {
      warnings.push(
        'This phone number is not yet registered for the WhatsApp Cloud API. Reconnect and enter a 6-digit PIN to finish registration before sending.'
      );
    }
  }
  return warnings;
}

// ─── Main Service ─────────────────────────────────────────────────────────────

export class WhatsappOnboardingService {
  /**
   * GET /api/whatsapp/status
   * Returns the current WhatsApp connection status for the user
   */
  static async getStatus(userId: string): Promise<{
    connected: boolean;
    config: WhatsappConfigSnapshot;
    appId: string;
  }> {
    const wa = await prisma.whatsappConfig.findUnique({ where: { userId } });
    const config = buildSnapshot(wa as Record<string, unknown> | null, userId);
    const connected = config.status === 'CONNECTED';
    const appId = env.WHATSAPP_APP_ID || '';

    return { connected, config, appId };
  }

  /**
   * POST /api/whatsapp/connect
   * Returns Meta App config needed for the frontend to initialise the FB SDK.
   * @param onboardingType 'new' = register a new number; 'active' = migrate an
   *   existing WhatsApp Business App number. When 'active', the dedicated
   *   WHATSAPP_CONFIG_ID_ACTIVE is used if configured (it must enable the
   *   "WhatsApp Business App onboarding" flow in Meta App Dashboard).
   */
  static async initConnect(onboardingType: 'new' | 'active' = 'new'): Promise<{
    appId: string;
    configId: string;
    graphApiVersion: string;
  }> {
    if (!env.WHATSAPP_APP_ID) throw new Error('WHATSAPP_APP_ID is not configured.');
    if (!env.WHATSAPP_CONFIG_ID) throw new Error('WHATSAPP_CONFIG_ID is not configured.');

    // Use a separate config for migrating an existing active number if provided
    const configId =
      onboardingType === 'active' && env.WHATSAPP_CONFIG_ID_ACTIVE
        ? env.WHATSAPP_CONFIG_ID_ACTIVE
        : env.WHATSAPP_CONFIG_ID;

    return {
      appId: env.WHATSAPP_APP_ID,
      configId,
      graphApiVersion: env.WHATSAPP_GRAPH_API_VERSION || 'v25.0',
    };
  }

  /**
   * POST /api/whatsapp/callback
   * Handles the OAuth code returned by Meta Embedded Signup.
   * 1. Exchange code for access token (forwarding redirectUri to Meta)
   * 2. Fetch WABA + phone number details from Meta
   * 3. Encrypt and upsert WhatsappConfig
   * 4. Return normalised config snapshot
   *
   * `redirectUri` must be the URL of the page that called FB.login() on the
   * frontend (window.location.href). Meta's JS SDK implicitly ties the
   * generated code to that URL — omitting it causes error_subcode 36008.
   *
   * Supports two flows:
   *  - Direct token: frontend provides accessToken from FB.login authResponse
   *    → no code exchange needed, token used directly (preferred for dev)
   *  - Code exchange: frontend provides code → exchanged via /oauth/access_token
   *    (requires matching redirect_uri, works reliably on production domains)
   */
  static async handleCallback(
    userId: string,
    code?: string,
    accessToken?: string,
    wabaId?: string,
    phoneNumberId?: string,
    redirectUri?: string,
    options: { onboardingType?: OnboardingType; pin?: string } = {}
  ): Promise<{ config: WhatsappConfigSnapshot; warnings: string[] }> {
    const onboardingType: OnboardingType = options.onboardingType === 'active' ? 'active' : 'new';
    console.log(
      `[WhatsappOnboardingService] Callback received for user ${userId}. Flow: ${accessToken ? 'direct_token' : 'code_exchange'} | onboarding=${onboardingType}`
    );

    if (!code && !accessToken) {
      throw new Error(
        'Either authorization code or access token is required to complete WhatsApp connection.'
      );
    }

    // 1. Get access token — either directly or by exchanging the code
    const resolvedToken = accessToken
      ? accessToken
      : await exchangeCodeForToken(code!, redirectUri);

    console.log('[WhatsappOnboardingService] Access token resolved. Proceeding with WABA setup...');

    // 2. Determine WABA + phone number ID from the signup event or the tenant's own token
    //    (never from platform env IDs — that would bind this tenant to the platform's number).
    const ids = await resolveTenantWhatsappIds(resolvedToken, wabaId, phoneNumberId);
    const resolvedPhoneNumberId = ids.phoneNumberId;
    const resolvedWabaId = ids.wabaId;
    if (ids.tokenInfo) {
      console.log(
        `[WhatsappOnboardingService] Token type=${ids.tokenInfo.type || 'unknown'} expires=${
          ids.tokenInfo.expiresAt ? ids.tokenInfo.expiresAt.toISOString() : 'never'
        }`
      );
    }

    await assertNumberNotOwnedByAnotherTenant(userId, resolvedPhoneNumberId);

    // 3. Fetch phone number details from Meta
    const phoneDetails = await fetchPhoneNumberDetails(resolvedPhoneNumberId, resolvedToken);
    console.log(
      `[WhatsappOnboardingService] Connection verified. Phone: ${phoneDetails.displayPhone || 'N/A'}`
    );

    // 4. Fetch WABA business name (non-fatal)
    let businessName: string | null = null;
    if (resolvedWabaId) {
      const wabaDetails = await fetchWabaDetails(resolvedWabaId, resolvedToken);
      businessName = wabaDetails.name;
    }

    // 4b. Tech Provider steps: webhook subscription + (new numbers) Cloud API registration
    const pin = options.pin && /^\d{6}$/.test(options.pin) ? options.pin : undefined;
    const warnings = await completeTechProviderSetup({
      accessToken: resolvedToken,
      wabaId: resolvedWabaId,
      phoneNumberId: resolvedPhoneNumberId,
      platformType: phoneDetails.platformType,
      onboardingType,
      pin,
    });
    const expiresAt = ids.tokenInfo?.expiresAt;
    if (expiresAt && expiresAt.getTime() - Date.now() < 7 * 24 * 60 * 60 * 1000) {
      warnings.push(
        `The access token Meta issued expires on ${expiresAt.toUTCString()}. Reconnect before then, or use a permanent System User token via manual setup.`
      );
    }

    // 5. Encrypt access token before storage
    const encryptedToken = encrypt(resolvedToken);
    const now = new Date();

    // 6. Upsert WhatsappConfig
    const wa = await (
      prisma.whatsappConfig as unknown as Record<
        string,
        (args: unknown) => Promise<Record<string, unknown>>
      >
    ).upsert({
      where: { userId },
      create: {
        userId,
        provider: 'META_CLOUD',
        businessAccountId: resolvedWabaId || null,
        businessName,
        phoneNumberId: resolvedPhoneNumberId,
        displayPhone: phoneDetails.displayPhone,
        accessToken: encryptedToken,
        graphApiVersion: env.WHATSAPP_GRAPH_API_VERSION || 'v25.0',
        webhookVerifyToken: env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || null,
        status: 'CONNECTED',
        connectedAt: now,
        lastTestedAt: now,
        errorMessage: null,
      },
      update: {
        provider: 'META_CLOUD',
        businessAccountId: resolvedWabaId || null,
        businessName,
        phoneNumberId: resolvedPhoneNumberId,
        displayPhone: phoneDetails.displayPhone,
        accessToken: encryptedToken,
        graphApiVersion: env.WHATSAPP_GRAPH_API_VERSION || 'v25.0',
        status: 'CONNECTED',
        connectedAt: now,
        lastTestedAt: now,
        errorMessage: null,
      },
    });

    console.log(
      `[WhatsappOnboardingService] Connection successful. Status: CONNECTED | User: ${userId} | warnings=${warnings.length}`
    );
    return { config: buildSnapshot(wa, userId), warnings };
  }

  /**
   * POST /api/whatsapp/manual-connect
   * Directly saves a permanent System User Access Token + Phone Number ID.
   * Use this when the FB.login embedded signup token lacks the required
   * whatsapp_business_management / whatsapp_business_messaging permissions.
   *
   * Steps to get a valid token:
   *  1. Meta Business Manager → Settings → System Users
   *  2. Create/select a System User with Admin role
   *  3. Assign your WhatsApp app (whatsapp_business_management + whatsapp_business_messaging)
   *  4. Generate Token → copy it here
   */
  static async manualConnect(
    userId: string,
    accessToken: string,
    phoneNumberId: string,
    wabaId?: string
  ): Promise<WhatsappConfigSnapshot> {
    console.log(
      `[WhatsappOnboardingService] Manual connect initiated for user ${userId} | Phone ID: ${phoneNumberId}`
    );

    if (!accessToken?.trim()) throw new Error('Access token is required.');
    if (!phoneNumberId?.trim()) throw new Error('Phone Number ID is required.');

    await assertNumberNotOwnedByAnotherTenant(userId, phoneNumberId.trim());

    // Validate token + phone ID against Meta before storing
    const phoneDetails = await fetchPhoneNumberDetails(phoneNumberId.trim(), accessToken.trim());
    console.log(
      `[WhatsappOnboardingService] Manual connect validated. Phone: ${phoneDetails.displayPhone}`
    );

    let businessName: string | null = null;
    const resolvedWabaId =
      wabaId?.trim() || (await debugAccessToken(accessToken.trim()))?.wabaIds?.[0] || null;
    if (resolvedWabaId) {
      try {
        const wabaDetails = await fetchWabaDetails(resolvedWabaId, accessToken.trim());
        businessName = wabaDetails.name;
      } catch {
        // Non-fatal: WABA name is optional
      }
    }

    const encryptedToken = encrypt(accessToken.trim());
    const now = new Date();

    const wa = await (
      prisma.whatsappConfig as unknown as Record<
        string,
        (args: unknown) => Promise<Record<string, unknown>>
      >
    ).upsert({
      where: { userId },
      create: {
        userId,
        provider: 'META_CLOUD',
        businessAccountId: resolvedWabaId,
        businessName,
        phoneNumberId: phoneNumberId.trim(),
        displayPhone: phoneDetails.displayPhone,
        accessToken: encryptedToken,
        graphApiVersion: env.WHATSAPP_GRAPH_API_VERSION || 'v25.0',
        webhookVerifyToken: env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || null,
        status: 'CONNECTED',
        connectedAt: now,
        lastTestedAt: now,
        errorMessage: null,
      },
      update: {
        provider: 'META_CLOUD',
        businessAccountId: resolvedWabaId,
        businessName,
        phoneNumberId: phoneNumberId.trim(),
        displayPhone: phoneDetails.displayPhone,
        accessToken: encryptedToken,
        graphApiVersion: env.WHATSAPP_GRAPH_API_VERSION || 'v25.0',
        status: 'CONNECTED',
        connectedAt: now,
        lastTestedAt: now,
        errorMessage: null,
      },
    });

    console.log(
      `[WhatsappOnboardingService] Manual connect successful. Status: CONNECTED | User: ${userId}`
    );
    return buildSnapshot(wa, userId);
  }

  /**
   * POST /api/whatsapp/refresh
   * Re-fetches latest phone number details from Meta without requiring re-auth.
   * Updates displayPhone, qualityRating, businessName in DB.
   */
  static async refresh(userId: string): Promise<WhatsappConfigSnapshot> {
    console.log(`[WhatsappOnboardingService] Refresh started for user ${userId}`);

    const wa = await prisma.whatsappConfig.findUnique({ where: { userId } });
    const waAny = wa as Record<string, unknown> | null;

    if (!wa || !wa.phoneNumberId || !wa.accessToken) {
      throw new Error(
        'No active Meta WhatsApp connection found. Please connect your WhatsApp Business Account first.'
      );
    }

    // Decrypt access token for API call
    const rawToken = decrypt(wa.accessToken);

    const phoneDetails = await fetchPhoneNumberDetails(wa.phoneNumberId, rawToken);

    let businessName = (waAny?.businessName as string | null) ?? null;
    if (wa.businessAccountId) {
      const wabaDetails = await fetchWabaDetails(wa.businessAccountId, rawToken);
      businessName = wabaDetails.name ?? businessName;
      // Idempotent: (re)subscribe this app to the WABA's webhooks.
      const sub = await graphPost(`${wa.businessAccountId}/subscribed_apps`, rawToken);
      if (!sub.ok) {
        console.warn(
          `[WhatsappOnboardingService] subscribed_apps on refresh failed: ${sub.message}`
        );
      }
    }

    const now = new Date();
    const updated = await (
      prisma.whatsappConfig as unknown as Record<
        string,
        (args: unknown) => Promise<Record<string, unknown>>
      >
    ).update({
      where: { userId },
      data: {
        displayPhone: phoneDetails.displayPhone,
        businessName,
        status: 'CONNECTED',
        lastTestedAt: now,
        errorMessage: null,
      },
    });

    console.log(`[WhatsappOnboardingService] Refresh completed for user ${userId}`);
    return buildSnapshot(updated, userId);
  }

  /**
   * POST /api/whatsapp/disconnect
   * Clears all Meta credentials, sets status to DISCONNECTED.
   * PRESERVES: WhatsappLog, WhatsappQueue, WhatsappDraft (historical records).
   */
  static async disconnect(userId: string): Promise<void> {
    console.log(`[WhatsappOnboardingService] Disconnecting WhatsApp for user ${userId}`);

    await (
      prisma.whatsappConfig as unknown as Record<
        string,
        (args: unknown) => Promise<Record<string, unknown>>
      >
    ).upsert({
      where: { userId },
      create: {
        userId,
        provider: 'MOCK',
        status: 'DISCONNECTED',
        businessAccountId: null,
        businessName: null,
        phoneNumberId: null,
        displayPhone: null,
        accessToken: null,
        appSecret: null,
        connectedAt: null,
        errorMessage: null,
        webhookVerifyToken: env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || null,
      },
      update: {
        provider: 'MOCK',
        status: 'DISCONNECTED',
        businessAccountId: null,
        businessName: null,
        phoneNumberId: null,
        displayPhone: null,
        accessToken: null,
        appSecret: null,
        connectedAt: null,
        errorMessage: null,
      },
    });

    console.log(`[WhatsappOnboardingService] Disconnected successfully for user ${userId}`);
  }
}

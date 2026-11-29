/**
 * MailFlow — Phase 2: WhatsApp Business Embedded Signup
 * Onboarding Controller — thin layer, all business logic in service
 */
import { Response } from 'express';
import { AuthenticatedRequest } from '../../middleware/auth.middleware';
import { WhatsappOnboardingService } from './whatsapp-onboarding.service';

export class WhatsappOnboardingController {
  /**
   * GET /api/whatsapp/status
   * Returns current connection status + config snapshot + app ID for SDK
   */
  static async getStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const result = await WhatsappOnboardingService.getStatus(userId);
      res.status(200).json({ success: true, data: result });
    } catch (error: unknown) {
      console.error('[WhatsappOnboardingController] getStatus error:', (error as Error).message);
      res.status(500).json({ success: false, error: 'Failed to load WhatsApp connection status.' });
    }
  }

  /**
   * POST /api/whatsapp/connect
   * Returns Meta App ID and SDK config needed for frontend to open the Embedded Signup popup.
   * Body: { onboardingType?: 'new' | 'active' }
   */
  static async initConnect(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const onboardingType = (req.body?.onboardingType as 'new' | 'active') || 'new';
      const config = await WhatsappOnboardingService.initConnect(onboardingType);
      res.status(200).json({ success: true, data: config });
    } catch (error: unknown) {
      const err = error as Error;
      console.error('[WhatsappOnboardingController] initConnect error:', err.message);
      res
        .status(400)
        .json({ success: false, error: err.message || 'Failed to initialise connection.' });
    }
  }

  /**
   * POST /api/whatsapp/callback
   * Receives OAuth code from Meta Embedded Signup (via frontend relay).
   * Exchanges code for token, stores credentials, verifies connection.
   */
  static async handleCallback(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { code, accessToken, wabaId, phoneNumberId, redirectUri, onboardingType, pin } =
        req.body as {
          code?: string;
          accessToken?: string;
          wabaId?: string;
          phoneNumberId?: string;
          redirectUri?: string;
          onboardingType?: 'new' | 'active';
          pin?: string;
        };

      if (!code && !accessToken) {
        res.status(400).json({
          success: false,
          error: 'Either authorization code or access token is required.',
        });
        return;
      }
      if (pin !== undefined && pin !== '' && !/^\d{6}$/.test(String(pin))) {
        res.status(400).json({ success: false, error: 'The PIN must be exactly 6 digits.' });
        return;
      }

      // The PIN is used once for Meta registration and is never stored or logged.
      const { config, warnings } = await WhatsappOnboardingService.handleCallback(
        userId,
        code,
        accessToken,
        wabaId,
        phoneNumberId,
        redirectUri,
        { onboardingType, pin: pin ? String(pin) : undefined }
      );

      res.status(200).json({
        success: true,
        message: warnings.length
          ? 'WhatsApp Business connected — action needed (see warnings).'
          : '✅ WhatsApp Business connected successfully!',
        data: { config, warnings },
      });
    } catch (error: unknown) {
      const err = error as Error;
      console.error('[WhatsappOnboardingController] handleCallback error:', err.message);
      // Never expose stack traces or token-related details in the response
      res.status(400).json({
        success: false,
        error: err.message || 'Failed to complete WhatsApp connection. Please try again.',
      });
    }
  }

  /**
   * POST /api/whatsapp/manual-connect
   * Saves a permanent System User Access Token directly (bypasses FB.login popup).
   * Required when the embedded signup user token lacks WhatsApp API permissions.
   */
  static async manualConnect(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { accessToken, phoneNumberId, wabaId } = req.body as {
        accessToken?: string;
        phoneNumberId?: string;
        wabaId?: string;
      };

      if (!accessToken?.trim()) {
        res.status(400).json({ success: false, error: 'accessToken is required.' });
        return;
      }
      if (!phoneNumberId?.trim()) {
        res.status(400).json({ success: false, error: 'phoneNumberId is required.' });
        return;
      }

      const config = await WhatsappOnboardingService.manualConnect(
        userId,
        accessToken,
        phoneNumberId,
        wabaId
      );

      res.status(200).json({
        success: true,
        message: '✅ WhatsApp Business connected successfully via manual token!',
        data: { config },
      });
    } catch (error: unknown) {
      const err = error as Error;
      console.error('[WhatsappOnboardingController] manualConnect error:', err.message);
      res.status(400).json({
        success: false,
        error:
          err.message ||
          'Failed to save WhatsApp credentials. Please check your token and phone number ID.',
      });
    }
  }

  /**
   * POST /api/whatsapp/refresh
   * Re-fetches latest phone number & WABA details from Meta without re-auth
   */
  static async refresh(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      const config = await WhatsappOnboardingService.refresh(userId);

      res.status(200).json({
        success: true,
        message: 'Connection details refreshed successfully.',
        data: { config },
      });
    } catch (error: unknown) {
      const err = error as Error;
      console.error('[WhatsappOnboardingController] refresh error:', err.message);
      res.status(400).json({
        success: false,
        error: err.message || 'Failed to refresh connection details.',
      });
    }
  }

  static async disconnect(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user!.userId;
      await WhatsappOnboardingService.disconnect(userId);

      res.status(200).json({
        success: true,
        message: 'WhatsApp account disconnected. All message history has been preserved.',
      });
    } catch (error: unknown) {
      const err = error as Error;
      console.error('[WhatsappOnboardingController] disconnect error:', err.message);
      res.status(500).json({
        success: false,
        error: err.message || 'Failed to disconnect WhatsApp account.',
      });
    }
  }
}

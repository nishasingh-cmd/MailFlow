import { Request, Response } from 'express';
import { TrackingService } from './tracking.service';

// 1x1 transparent PNG binary buffer
const TRANSPARENT_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function simplePage(title: string, bodyHtml: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(
    title
  )}</title></head><body style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:64px auto;padding:0 16px;color:#1f2937;line-height:1.6">${bodyHtml}</body></html>`;
}

export class TrackingController {
  /**
   * Serve 1x1 transparent PNG pixel and record email open
   */
  static async handleOpen(req: Request, res: Response): Promise<void> {
    const { logId } = req.params;

    // Immediately send transparent pixel back to mail client with aggressive no-cache headers
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Content-Length', TRANSPARENT_PNG.length.toString());
    res.setHeader(
      'Cache-Control',
      'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0'
    );
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.end(TRANSPARENT_PNG);

    // Asynchronously record open in DB without delaying HTTP response
    if (logId) {
      TrackingService.recordOpen(logId).catch((err) => {
        console.error('[TrackingController] Failed to record open asynchronously:', err);
      });
    }
  }

  /**
   * Handle tracked link clicks. Never acts as an open redirect: see
   * TrackingService.resolveClickTarget for the rules.
   */
  static async handleClick(req: Request, res: Response): Promise<void> {
    const { logId } = req.params;
    const targetUrl = typeof req.query.url === 'string' ? req.query.url : undefined;
    const signature = typeof req.query.sig === 'string' ? req.query.sig : undefined;

    let resolution: Awaited<ReturnType<typeof TrackingService.resolveClickTarget>> = null;
    try {
      resolution = logId
        ? await TrackingService.resolveClickTarget(logId, targetUrl, signature)
        : null;
    } catch (err) {
      console.error('[TrackingController] Click target lookup failed:', (err as Error).message);
      res.status(503).send('This link is temporarily unavailable. Please try again shortly.');
      return;
    }

    if (!resolution) {
      res.status(400).send('This link is invalid or has expired.');
      return;
    }

    TrackingService.recordClick(logId, resolution.url).catch((err) => {
      console.error('[TrackingController] Failed to record click asynchronously:', err);
    });

    if (resolution.mode === 'redirect') {
      res.redirect(302, resolution.url);
      return;
    }

    // Legacy unsigned link: ask the user to confirm instead of redirecting automatically.
    const safeUrl = escapeHtml(resolution.url);
    res
      .status(200)
      .type('html')
      .send(
        simplePage(
          'Leaving MailFlow',
          `<h2 style="margin:0 0 12px">You are leaving this page</h2><p>This link goes to:</p><p style="word-break:break-all"><strong>${safeUrl}</strong></p><p><a href="${safeUrl}" rel="noopener noreferrer" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Continue</a></p>`
        )
      );
  }

  /** GET: confirmation page (link scanners prefetch GETs, so GET never unsubscribes). */
  static async showUnsubscribe(req: Request, res: Response): Promise<void> {
    const { leadId } = req.params;
    const sig = typeof req.query.sig === 'string' ? req.query.sig : undefined;
    if (!TrackingService.verifyUnsubscribeSignature(leadId, sig)) {
      res
        .status(400)
        .type('html')
        .send(simplePage('Invalid link', '<p>This unsubscribe link is invalid.</p>'));
      return;
    }
    const action = `${req.baseUrl}/unsubscribe/${encodeURIComponent(leadId)}?sig=${encodeURIComponent(
      sig as string
    )}`;
    res
      .status(200)
      .type('html')
      .send(
        simplePage(
          'Unsubscribe',
          `<h2 style="margin:0 0 12px">Unsubscribe from these emails?</h2><form method="post" action="${escapeHtml(
            action
          )}"><button type="submit" style="background:#4f46e5;color:#fff;border:0;padding:10px 18px;border-radius:8px;font-size:15px;cursor:pointer">Unsubscribe</button></form>`
        )
      );
  }

  /** POST: performs the unsubscribe (also used by RFC 8058 one-click List-Unsubscribe-Post). */
  static async handleUnsubscribe(req: Request, res: Response): Promise<void> {
    const { leadId } = req.params;
    const sig = typeof req.query.sig === 'string' ? req.query.sig : undefined;
    if (!TrackingService.verifyUnsubscribeSignature(leadId, sig)) {
      res
        .status(400)
        .type('html')
        .send(simplePage('Invalid link', '<p>This unsubscribe link is invalid.</p>'));
      return;
    }
    try {
      await TrackingService.unsubscribeLead(leadId);
      res
        .status(200)
        .type('html')
        .send(
          simplePage(
            'Unsubscribed',
            '<h2 style="margin:0 0 12px">You have been unsubscribed</h2><p>You will no longer receive these emails.</p>'
          )
        );
    } catch (err) {
      console.error('[TrackingController] Unsubscribe failed:', (err as Error).message);
      res
        .status(503)
        .type('html')
        .send(simplePage('Try again', '<p>Please try again shortly.</p>'));
    }
  }
}

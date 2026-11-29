import { Router } from 'express';
import { TrackingController } from './tracking.controller';

const router = Router();

// Public endpoints accessible without authentication for mail clients loading pixel
router.get('/open/:logId', TrackingController.handleOpen);
router.get('/open/:logId.png', TrackingController.handleOpen);

// Public endpoint for smart link click tracking
router.get('/click/:logId', TrackingController.handleClick);

// Public signed unsubscribe links (GET = confirmation page, POST = unsubscribe / RFC 8058 one-click)
router.get('/unsubscribe/:leadId', TrackingController.showUnsubscribe);
router.post('/unsubscribe/:leadId', TrackingController.handleUnsubscribe);

export default router;

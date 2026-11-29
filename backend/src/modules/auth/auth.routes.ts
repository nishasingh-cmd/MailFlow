import { Router } from 'express';
import { AuthController } from './auth.controller';
import { authenticateUser } from '../../middleware/auth.middleware';
import {
  forgotPasswordRateLimiter,
  loginRateLimiter,
  registerRateLimiter,
  verifyCodeRateLimiter,
  resendVerificationRateLimiter,
} from '../../middleware/rate-limit.middleware';

const router = Router();

router.post('/register', registerRateLimiter, AuthController.register);
router.post('/login', loginRateLimiter, AuthController.login);
router.post('/refresh', AuthController.refresh);
router.post('/logout', authenticateUser, AuthController.logout);
router.post('/forgot-password', forgotPasswordRateLimiter, AuthController.forgotPassword);
router.post('/reset-password', AuthController.resetPassword);
router.get('/verify-email', verifyCodeRateLimiter, AuthController.verifyEmail);
router.post('/verify-email', verifyCodeRateLimiter, AuthController.verifyEmail);
router.post('/verify-code', verifyCodeRateLimiter, AuthController.verifyCode);
router.post(
  '/resend-verification',
  resendVerificationRateLimiter,
  AuthController.resendVerification
);

export default router;

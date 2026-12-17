import { Router } from 'express';
import { sendEmail, getEmailHealth, runEmailDiagnostics } from '../controllers/emailController.js';
import { requireAdminAuth } from '../middleware/auth.js';
import { emailRateLimiter } from '../middleware/rateLimiter.js';

export const emailRouter = Router();

// Protected health check & full SMTP diagnostics for administrators
emailRouter.get('/emails/health', requireAdminAuth, getEmailHealth);
emailRouter.post('/emails/diagnostics', requireAdminAuth, emailRateLimiter, runEmailDiagnostics);

// Protected individual email sending endpoint
// Enforces: Administrator JWT authentication, Rate Limiter, and Body validation
emailRouter.post('/emails/send', requireAdminAuth, emailRateLimiter, sendEmail);

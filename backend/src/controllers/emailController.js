import { executeSendIndividualEmail } from '../services/emailService.js';
import { verifySmtpConnection, runSmtpDiagnostics } from '../services/smtpService.js';
import { quotaService } from '../services/quotaService.js';
import { smtpDispatchCoordinator } from '../services/smtpDispatchCoordinator.js';
import { config } from '../config/env.js';

export async function sendEmail(req, res, next) {
  try {
    const result = await executeSendIndividualEmail(req.body, req.user, req.admin);
    return res.status(result.statusCode).json(result.body);
  } catch (error) {
    next(error);
  }
}

export async function getEmailHealth(req, res, next) {
  try {
    const smtpHealth = await verifySmtpConnection();
    const isHealthy = smtpHealth.connected;

    return res.status(isHealthy ? 200 : 503).json({
      status: isHealthy ? 'operational' : 'degraded',
      service: 'Individual Email Dispatch Gateway',
      smtp: {
        host: 'smtp.gmail.com:465',
        tlsStrict: true,
        authenticated: isHealthy,
        ...(isHealthy ? {} : { error: smtpHealth.error }),
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    next(error);
  }
}

export async function runEmailDiagnostics(req, res, next) {
  try {
    const { sendTestEmail = false, testRecipientEmail = '', testRecipientName = 'SNPSUNEXUS Administrator' } = req.body || {};

    if (sendTestEmail) {
      const quota = await quotaService.getSenderQuotaState(config.gmailUser || 'unconfigured').catch(() => null);
      if (quota?.is_cooldown_active) {
        return res.status(429).json({
          success: false,
          error: {
            code: 'QUOTA_COOLDOWN_ACTIVE',
            message: quota.blocked_reason || 'Daily sending limit reached. Test emails are paused until quota resets.',
          },
          data: {
            connectionStatus: 'SMTP Connected',
            testEmailStatus: 'Test Email Failed',
            error: quota.blocked_reason || 'Daily sending limit reached.',
          },
        });
      }

      const lock = await smtpDispatchCoordinator.acquireDispatch('smtp_diagnostic', {
        adminId: req.user?.id || null,
        to: testRecipientEmail,
      });
      if (!lock.success) {
        return res.status(409).json({
          success: false,
          error: {
            code: 'SMTP_DISPATCH_BUSY',
            message: lock.reason || 'Another SMTP send is currently in progress. Retry in a few seconds.',
          },
        });
      }
    }

    try {
      const result = await runSmtpDiagnostics({
        sendTestEmail: Boolean(sendTestEmail),
        testRecipientEmail,
        testRecipientName,
      });

      return res.status(200).json({
        success: result.connected && (!sendTestEmail || result.testEmailStatus === 'Test Email Accepted'),
        data: result,
      });
    } finally {
      if (sendTestEmail) {
        smtpDispatchCoordinator.releaseDispatch('smtp_diagnostic');
      }
    }
  } catch (error) {
    next(error);
  }
}

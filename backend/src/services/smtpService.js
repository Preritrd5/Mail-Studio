import nodemailer from 'nodemailer';
import { config } from '../config/env.js';
import { classifySmtpError } from './quotaService.js';

let transporterInstance = null;
let transporterKey = '';

/**
 * Creates or retrieves the singleton reusable Nodemailer transporter.
 * Keeps a persistent pooled TLS connection open across sequential bulk emails
 * so 591+ recipients never waste ~1-2s per message repeating TCP/TLS/AUTH handshakes.
 */
export function getSmtpTransporter() {
  const desiredKey = `${config.gmailUser || ''}:${Boolean(config.gmailAppPassword)}`;
  if (!transporterInstance || (typeof transporterInstance._isCustomMock !== 'boolean' && transporterKey !== desiredKey)) {
    if (transporterInstance && typeof transporterInstance.close === 'function') {
      try {
        transporterInstance.close();
      } catch {
        // Ignore close error on stale pool
      }
    }
    transporterInstance = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true, // Port 465 uses SSL/TLS
      auth: {
        user: config.gmailUser,
        pass: config.gmailAppPassword,
      },
      tls: {
        rejectUnauthorized: true, // Strict certificate validation enabled
      },
      pool: true,
      maxConnections: 1, // Strict sequential sender keeps 1 warm persistent connection
      maxMessages: 500,
      socketTimeout: 15000,
      connectionTimeout: 10000,
      greetingTimeout: 10000,
    });
    transporterKey = desiredKey;
  }
  return transporterInstance;
}

/**
 * Gracefully closes the pooled SMTP transporter on worker shutdown.
 */
export function closeSmtpTransporter() {
  if (transporterInstance && typeof transporterInstance.close === 'function') {
    try {
      transporterInstance.close();
    } catch {
      // Ignore shutdown error
    }
  }
  transporterInstance = null;
  transporterKey = '';
}

/**
 * Sets a custom or mocked transporter (used in automated testing)
 */
export function setSmtpTransporter(customTransporter) {
  if (customTransporter) {
    customTransporter._isCustomMock = true;
  }
  transporterInstance = customTransporter;
  transporterKey = 'custom_mock';
}

/**
 * Verifies SMTP connectivity and authentication during startup or health checks
 */
export async function verifySmtpConnection() {
  const transporter = getSmtpTransporter();
  try {
    await transporter.verify();
    return {
      connected: true,
      authenticated: true,
      host: 'smtp.gmail.com:465',
      secure: true,
      tlsStrict: true,
    };
  } catch (err) {
    console.error('[SMTP Service] Verification notice:', err.message);
    const classified = classifySmtpError(err);
    return {
      connected: false,
      authenticated: classified.category === 'auth_failure' ? false : false,
      authFailed: classified.category === 'auth_failure',
      host: 'smtp.gmail.com:465',
      secure: true,
      tlsStrict: true,
      error: err.message,
      errorCategory: classified.category,
    };
  }
}

/**
 * Administrator-only SMTP diagnostic probe:
 * 1. Config availability (`GMAIL_USER`, `GMAIL_APP_PASSWORD` - never returns secrets)
 * 2. Live TLS handshake & authentication (`verify()`)
 * 3. Optional test email submission ONLY to an explicitly specified admin-authorized inbox
 * Never claims SMTP acceptance proves inbox placement.
 */
export async function runSmtpDiagnostics({
  sendTestEmail = false,
  testRecipientEmail = '',
  testRecipientName = 'SNPSUNEXUS Administrator',
} = {}) {
  const checkedAt = new Date().toISOString();
  const hasGmailUser = Boolean(config.gmailUser);
  const hasAppPassword = Boolean(config.gmailAppPassword);

  if (!hasGmailUser || !hasAppPassword) {
    return {
      checkedAt,
      configAvailable: false,
      senderAddress: config.gmailUser || null,
      replyToAddress: config.replyToEmail || config.gmailUser || null,
      host: 'smtp.gmail.com',
      port: 465,
      tlsStrict: true,
      pooled: true,
      connectionStatus: 'Authentication Failed',
      testEmailStatus: 'Delivery Not Yet Verified',
      connected: false,
      authenticated: false,
      error: 'Missing GMAIL_USER or GMAIL_APP_PASSWORD server environment variables.',
    };
  }

  const conn = await verifySmtpConnection();
  const connectionStatus = conn.connected ? 'SMTP Connected' : 'Authentication Failed';

  if (!conn.connected || !sendTestEmail) {
    return {
      checkedAt,
      configAvailable: true,
      senderAddress: config.gmailUser,
      replyToAddress: config.replyToEmail || config.gmailUser,
      host: 'smtp.gmail.com',
      port: 465,
      tlsStrict: true,
      pooled: true,
      connectionStatus,
      testEmailStatus: 'Delivery Not Yet Verified',
      connected: conn.connected,
      authenticated: conn.connected,
      error: conn.error || null,
      note: conn.connected
        ? 'SMTP authentication succeeded. Send a diagnostic test email to an authorized inbox to confirm transmission.'
        : 'Fix Gmail App Password / SMTP connectivity before attempting campaign dispatches.',
    };
  }

  const cleanTarget = String(testRecipientEmail || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanTarget)) {
    const err = new Error('Provide a valid administrator-authorized test recipient email address.');
    err.statusCode = 400;
    err.code = 'INVALID_TEST_RECIPIENT';
    throw err;
  }

  const smtpRes = await sendEmailViaSmtp({
    to: cleanTarget,
    toName: testRecipientName,
    subject: `SNPSUNEXUS SMTP Diagnostic Test (${new Date().toISOString()})`,
    html: `<p>Hello <strong>${testRecipientName.replace(/[<>&]/g, '')}</strong>,</p><p>This is an administrator-authorized SMTP diagnostic transmission from SNPSUNEXUS Mail Studio.</p><p>Server Timestamp: ${checkedAt}</p>`,
    text: `Hello ${testRecipientName},\n\nThis is an administrator-authorized SMTP diagnostic transmission from SNPSUNEXUS Mail Studio.\nServer Timestamp: ${checkedAt}`,
  });

  if (smtpRes.outcomeType === 'sent') {
    return {
      checkedAt,
      configAvailable: true,
      senderAddress: config.gmailUser,
      replyToAddress: config.replyToEmail || config.gmailUser,
      host: 'smtp.gmail.com',
      port: 465,
      tlsStrict: true,
      pooled: true,
      connectionStatus: 'SMTP Connected',
      testEmailStatus: 'Test Email Accepted',
      deliveryNotice: 'Delivery Not Yet Verified — Gmail SMTP accepted the message for relay; check destination inbox manually.',
      connected: true,
      authenticated: true,
      messageId: smtpRes.messageId,
      smtpResponse: smtpRes.response,
      smtpDurationMs: smtpRes.smtpDurationMs,
      error: null,
    };
  }

  return {
    checkedAt,
    configAvailable: true,
    senderAddress: config.gmailUser,
    replyToAddress: config.replyToEmail || config.gmailUser,
    host: 'smtp.gmail.com',
    port: 465,
    tlsStrict: true,
    pooled: true,
    connectionStatus: smtpRes.errorCategory === 'auth_failure' ? 'Authentication Failed' : 'SMTP Connected',
    testEmailStatus: 'Test Email Failed',
    connected: smtpRes.errorCategory !== 'auth_failure',
    authenticated: smtpRes.errorCategory !== 'auth_failure',
    smtpDurationMs: smtpRes.smtpDurationMs ?? null,
    error: smtpRes.failureReason || 'SMTP rejected diagnostic test email.',
  };
}

const PUBLIC_LOGO_URL = `${config.publicAssetBaseUrl}/assets/snpsunexus-logo.png`;

/**
 * Resolves relative, localhost, or legacy CID SNPSUNEXUS logo references in outgoing
 * emails to the verified public HTTPS asset URL so Gmail renders the logo inline inside
 * the header and footer without showing a separate attachment pill in the inbox list.
 */
export function prepareOutgoingHtmlAndAssets(html) {
  if (!html || typeof html !== 'string') {
    return {
      html: '',
      attachments: [],
      hasInlineLogo: false,
      logoDeliveryMode: 'none',
      resolvedLogoUrl: null,
    };
  }

  const logoRegex =
    /(?:(?:https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)?\/?assets\/snpsunexus-logo\.png|cid:snpsunexus-logo@snpsunexus)/gi;
  const usesOfficialLogo = logoRegex.test(html) || html.includes(PUBLIC_LOGO_URL);

  if (!usesOfficialLogo) {
    return {
      html,
      attachments: [],
      hasInlineLogo: false,
      logoDeliveryMode: 'none',
      resolvedLogoUrl: null,
    };
  }

  const rewrittenHtml = html.replace(logoRegex, PUBLIC_LOGO_URL);

  return {
    html: rewrittenHtml,
    hasInlineLogo: true,
    logoDeliveryMode: 'public_https',
    resolvedLogoUrl: PUBLIC_LOGO_URL,
    attachments: [],
  };
}

/**
 * Sends a single email with strict outcome categorization and multipart/alternative + CID asset support
 * @param {Object} options
 * @param {string} options.to - Recipient email
 * @param {string} options.toName - Recipient full name
 * @param {string} options.subject - Sanitized subject line
 * @param {string} [options.html] - Sanitized HTML body
 * @param {string} [options.text] - Plain text body
 * @returns {Promise<{ success: boolean, messageId?: string, response?: string, outcomeType: 'sent' | 'failed' | 'outcome_unknown', failureReason?: string, mimeDiagnostics?: Object }>}
 */
export async function sendEmailViaSmtp({ to, toName, subject, html, text }) {
  const transporter = getSmtpTransporter();

  const {
    html: finalHtml,
    attachments,
    hasInlineLogo,
    logoDeliveryMode,
    resolvedLogoUrl,
  } = prepareOutgoingHtmlAndAssets(html);

  const mailOptions = {
    from: `"${config.senderName}" <${config.gmailUser}>`,
    ...(config.replyToEmail ? { replyTo: config.replyToEmail } : {}),
    to: `"${toName.replace(/["\r\n]/g, '')}" <${to}>`,
    subject: subject,
    ...(text ? { text } : {}),
    ...(finalHtml ? { html: finalHtml } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  };

  const mimeDiagnostics = {
    has_html: Boolean(finalHtml && finalHtml.trim().length > 0),
    has_text: Boolean(text && text.trim().length > 0),
    has_inline_logo: hasInlineLogo,
    logo_delivery_mode: logoDeliveryMode,
    resolved_logo_url: resolvedLogoUrl,
    attachment_count: attachments.length,
    html_bytes: finalHtml ? Buffer.byteLength(finalHtml, 'utf8') : 0,
    text_bytes: text ? Buffer.byteLength(text, 'utf8') : 0,
  };

  const smtpStartMs = Date.now();
  try {
    const info = await transporter.sendMail(mailOptions);
    const smtpDurationMs = Date.now() - smtpStartMs;

    // Case A: Accepted by SMTP
    return {
      success: true,
      messageId: info.messageId || `msg_${Date.now()}`,
      response: info.response || '250 2.0.0 OK',
      outcomeType: 'sent',
      errorCategory: null,
      smtpDurationMs,
      mimeDiagnostics,
    };
  } catch (err) {
    const smtpDurationMs = Date.now() - smtpStartMs;
    const classified = classifySmtpError(err);

    if (classified.isQuotaLimit) {
      console.warn(`[SMTP Service] Daily sending quota limit detected: ${classified.reason}`);
      return {
        success: false,
        outcomeType: 'quota_blocked',
        errorCategory: classified.category,
        isQuotaLimit: true,
        failureReason: classified.reason,
        rawResponse: String(err?.response || err?.message || ''),
        smtpDurationMs,
        mimeDiagnostics,
      };
    }

    if (classified.outcomeType === 'outcome_unknown') {
      // Case C: Uncertain outcome (e.g., connection lost after DATA command was sent)
      // Must NOT be blindly retried automatically; do not fabricate SMTP completion timing
      console.warn(`[SMTP Service] Uncertain transmission outcome for recipient [masked]: ${err.message || classified.reason}`);
      return {
        success: false,
        outcomeType: 'outcome_unknown',
        errorCategory: classified.category,
        failureReason: classified.reason,
        smtpDurationMs: null,
        mimeDiagnostics,
      };
    }

    // Case B: Explicit SMTP rejection (5xx, authentication, or syntax error)
    console.warn(`[SMTP Service] Explicit SMTP rejection for recipient [masked]: ${classified.reason}`);
    return {
      success: false,
      outcomeType: 'failed',
      errorCategory: classified.category,
      failureReason: classified.reason,
      smtpDurationMs,
      mimeDiagnostics,
    };
  }
}

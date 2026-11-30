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
    const verified = await transporter.verify();
    return {
      connected: true,
      host: 'smtp.gmail.com:465',
      secure: true,
      tlsStrict: true,
    };
  } catch (err) {
    console.error('[SMTP Service] Verification notice:', err.message);
    return {
      connected: false,
      host: 'smtp.gmail.com:465',
      secure: true,
      tlsStrict: true,
      error: err.message,
    };
  }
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

import rateLimit from 'express-rate-limit';

export const emailRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 60, // Limit each IP to 60 requests per windowMs
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
  message: (req) => ({
    success: false,
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many email requests from this IP. Please try again after 1 minute.',
      requestId: req.requestId,
    },
  }),
});

export const apiRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // Generous ceiling for UI navigation/filters across multi-hour campaign runs
  standardHeaders: true,
  legacyHeaders: false,
  // Exempt read-only live queue polling, health, session checks, and DB-locked /queue/step dispatches
  skip: (req) =>
    req.path === '/queue/step' ||
    (req.method === 'GET' &&
      (req.path === '/health' ||
        req.path === '/system/status' ||
        req.path === '/auth/session' ||
        req.path.startsWith('/queue'))),
  message: (req) => ({
    success: false,
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many requests from this IP. Please try again later.',
      requestId: req.requestId,
    },
  }),
});

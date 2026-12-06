// Base URL can be overridden with GSM_ARENA_URL (trailing slash is stripped).
export const baseUrl = (process.env.GSM_ARENA_URL || 'https://www.gsmarena.com').replace(/\/+$/, '');

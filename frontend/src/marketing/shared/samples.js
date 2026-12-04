// Where Marketing may show its sample data: dev and local only (Neil,
// 12/02/2026 - production never shows a sample figure). An allowlist: a host
// nobody thought of shows no made-up numbers.
export function samplesAllowed(host) {
  return /^(localhost|127\.0\.0\.1|dev\.nexus\.greensglobal\.com)$/.test(host)
    || /(^|\.)greens-nexus-dev\.pages\.dev$/.test(host)
}

export const SHOW_SAMPLES = samplesAllowed(typeof window === 'undefined' ? '' : window.location.hostname)

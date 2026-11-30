// Where Marketing may show its sample data. Insights, SEO Research and Leads
// have no real source yet, so on the production site they are hidden, and
// nothing built on sample figures reaches the alerts or the Analyst there.
// An allowlist: a host nobody thought of shows no made-up numbers.
export function samplesAllowed(host) {
  return /^(localhost|127\.0\.0\.1|dev\.nexus\.greensglobal\.com)$/.test(host)
    || /(^|\.)greens-nexus-dev\.pages\.dev$/.test(host)
}

export const SHOW_SAMPLES = samplesAllowed(typeof window === 'undefined' ? '' : window.location.hostname)

// The tabs that are sample data from top to bottom.
export const SAMPLE_TABS = ['insights', 'seo', 'leads']

export function tabAvailable(tab, showSamples = SHOW_SAMPLES) {
  return showSamples || !SAMPLE_TABS.includes(tab)
}

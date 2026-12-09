import { useState, useEffect, useCallback } from "react";
import { SkeletonBlocks, Spinner } from "../components/AsyncState";
import { RefreshCw, Download, AlertTriangle, ChevronDown, ChevronUp, ExternalLink } from "lucide-react";
import { api } from "../api";
import { pollWhileVisible } from '../lib/pollWhileVisible';
import PageTrail, { useTrailCrumbs } from "../components/PageTrail";
import ModuleTabs from "../components/ModuleTabs";

// Asset Management tab removed Jun 12 (Visesh) - the legacy hardware_assets
// flow is superseded by the Items module; equipment lives on the items table.
// Website Management removed 10/31/2026 (Neil): five hard-coded sites, a frozen
// date, and anything added was lost on refresh. An old /it/it-websites link
// lands here, on the network.
export default function IT() {
  return (
    <div style={{ animation: 'fadeIn var(--transition-normal) ease-in-out' }}>
      <NetworkDashboard />
    </div>
  );
}

const CACHE_KEY = "unifi_overview_cache";

function WanPortDot({ plugged }) {
  const color = plugged ? "hsl(var(--color-green))" : "hsl(var(--color-red))";
  return <span style={{ display: "inline-block", width: 7, height: 7, borderRadius: "50%", background: color, boxShadow: `0 0 4px ${color}`, flexShrink: 0 }} />;
}

function IssueTypeBadge({ period }) {
  if (period.wan_downtime) return <span style={{ fontSize: 11, background: "hsla(0,80%,50%,0.12)", color: "hsl(var(--color-red))", padding: "1px 6px", borderRadius: 4, fontWeight: 600 }}>WAN DOWN</span>;
  if (period.packet_loss)  return <span style={{ fontSize: 11, background: "hsla(38,90%,50%,0.12)", color: "hsl(var(--color-orange))", padding: "1px 6px", borderRadius: 4, fontWeight: 600 }}>PACKET LOSS</span>;
  if (period.not_reported) return <span style={{ fontSize: 11, background: "hsla(215,100%,50%,0.1)", color: "hsl(var(--color-blue))", padding: "1px 6px", borderRadius: 4, fontWeight: 600 }}>UNREPORTED</span>;
  return null;
}

function NetworkDashboard() {
  const [view, setView] = useState("overview");
  const [sites, setSites] = useState(() => {
    try { return JSON.parse(sessionStorage.getItem(CACHE_KEY)) || []; } catch { return []; }
  });
  const [detail, setDetail] = useState(null);
  const [currentSite, setCurrentSite] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [lastUpdated, setLastUpdated] = useState(null);

  // All calls go through api.js (req/reqBlob): it carries the session cookie in
  // BFF mode or the Bearer token in MSAL mode, retries transient failures, and
  // feeds the shared reconnecting banner. The old direct-fetch layer here sent
  // a self-acquired Bearer token straight to the Azure host, which cookie-mode
  // logins can't produce - every request 401ed.
  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.unifiOverview();
      const fresh = data.data || [];
      setSites(fresh);
      sessionStorage.setItem(CACHE_KEY, JSON.stringify(fresh));
      setLastUpdated(new Date().toLocaleTimeString('en-US'));
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadDetail = useCallback(async (siteId) => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.unifiStats(siteId);
      setDetail(data);
      setLastUpdated(new Date().toLocaleTimeString('en-US'));
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOverview();
    return pollWhileVisible(loadOverview, 60000);
  }, [loadOverview]);

  function openDetail(site) {
    setCurrentSite(site);
    setDetail(null);
    setView("detail");
    loadDetail(site.siteId);
  }

  function backToOverview() {
    setView("overview");
    setCurrentSite(null);
    setDetail(null);
    setError(null);
  }

  async function exportCSV() {
    // A plain <a href> can't carry credentials - download via reqBlob instead.
    if (!currentSite) return;
    try {
      const { blob } = await api.unifiExportCsv(currentSite.siteId);
      const url  = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `unifi_${currentSite.siteId}_${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e.message || "Export failed");
    }
  }

  const allOffline       = sites.flatMap(s => s.offline_devices.map(d => ({ ...d, siteName: s.name, siteId: s.siteId })));
  const allOutdated      = sites.flatMap(s => s.outdated_devices.map(d => ({ ...d, siteName: s.name, siteId: s.siteId })));
  const allIssues        = sites.filter(s => s.has_internet_issues).map(s => ({ siteName: s.name, siteId: s.siteId, isp: s.isp_name }));
  const allCritical      = sites.filter(s => s.critical_notifications > 0).map(s => ({ siteName: s.name, siteId: s.siteId, count: s.critical_notifications }));
  const totalAlerts      = allOffline.length + allOutdated.length + allIssues.length + allCritical.length;

  const detailOfflineCount = detail ? (detail.offline_wired_devices || 0) + (detail.offline_wifi_devices || 0) : 0;

  // A site sits under the Network Dashboard: IT / NETWORK DASHBOARD over its name.
  useTrailCrumbs(view === "detail" ? [{ label: "Network Dashboard", onClick: backToOverview }] : null, backToOverview);

  // IT has one page: it publishes no tabs, only its name to the top header
  // (Neil, 11/06/2026), so the overview needs no title of its own; a site
  // keeps its name as the record's title. The buttons stay in the page.
  return (
    <div>
      <ModuleTabs tabs={[]} active="" onChange={() => {}} />
      {/* The overview has no title, so Refresh stands at the end of the sites
          line - the hairline over the sites - instead of on a row of its own
          above it (12/09/2026). A site keeps its own header below. */}
      {view === "overview" && (
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16 }}>
          {sites.length > 0 && (
            <span style={{ fontSize: 13, color: "var(--text-muted)", whiteSpace: "nowrap" }}>
              {`${sites.length} ${sites.length === 1 ? "site" : "sites"}${lastUpdated ? ` - updated ${lastUpdated}` : ""}`}
            </span>
          )}
          <div aria-hidden="true" style={{ flex: "1 1 auto", minWidth: 24, borderTop: "1px solid var(--wk-line, var(--border-color))" }} />
          {!sites.length && lastUpdated && <span style={{ fontSize: 13, color: "var(--text-muted)", whiteSpace: "nowrap" }}>Updated {lastUpdated}</span>}
          <button className="secondary-btn" style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}
            onClick={() => loadOverview()} disabled={loading}>
            <RefreshCw style={{ width: 14, height: 14, animation: loading ? "spin 1s linear infinite" : "none" }} />
            {loading ? "Loading..." : "Refresh"}
          </button>
        </div>
      )}
      {view === "detail" && <div className="view-header">
        {view === "detail" && <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div className="view-title-group">
            <PageTrail title={currentSite?.name} />
            <h2>
              {currentSite?.name}
              {view === "detail" && detail?.firmware_version && (
                <span style={{ fontSize: "0.75rem", fontWeight: 400, color: "var(--text-muted)", marginLeft: 10 }}>OS {detail.firmware_version}</span>
              )}
            </h2>
            <p>{`${detail?.isp_name || ""}${detail?.location?.text ? ` · ${detail.location.text}` : ""}`}</p>
          </div>
        </div>}
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {lastUpdated && <span style={{ fontSize: 13, color: "var(--text-muted)" }}>Updated {lastUpdated}</span>}
          {view === "detail" && detail?.hostId && (
            <a
              href={`https://unifi.ui.com/consoles/${detail.hostId}/network/default/dashboard`}
              target="_blank" rel="noopener noreferrer"
              className="secondary-btn" style={{ display: "inline-flex", alignItems: "center", gap: 6, textDecoration: "none" }}>
              <ExternalLink style={{ width: 14, height: 14 }} /> Open in UniFi
            </a>
          )}
          {view === "detail" && (
            <button className="secondary-btn" style={{ display: "inline-flex", alignItems: "center", gap: 6 }} onClick={exportCSV}>
              <Download style={{ width: 14, height: 14 }} /> Export CSV
            </button>
          )}
          <button className="secondary-btn" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
            onClick={() => view === "overview" ? loadOverview() : loadDetail(currentSite.siteId)} disabled={loading}>
            <RefreshCw style={{ width: 14, height: 14, animation: loading ? "spin 1s linear infinite" : "none" }} />
            {loading ? "Loading..." : "Refresh"}
          </button>
        </div>
      </div>}

      {error && (
        <div style={{ background: "hsla(0,80%,50%,0.08)", border: "1px solid hsla(0,80%,50%,0.25)", color: "hsl(var(--color-red))", borderRadius: 8, padding: "12px 16px", marginBottom: 20, fontSize: "0.875rem" }}>
          ⚠ {error}
        </div>
      )}

      {/* ── Overview ── */}
      {view === "overview" && (
        <>
          {totalAlerts > 0 && (
            <div style={{ background: "hsla(38,90%,50%,0.08)", border: "1px solid hsla(38,90%,50%,0.25)", borderRadius: 8, marginBottom: 20, overflow: "hidden" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 16px", cursor: "pointer", userSelect: "none" }} onClick={() => setAlertsOpen(o => !o)}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, color: "hsl(var(--color-orange))", fontSize: 13, fontWeight: 600 }}>
                  <AlertTriangle style={{ width: 14, height: 14 }} />
                  {[
                    allOffline.length   && `${allOffline.length} OFFLINE`,
                    allOutdated.length  && `${allOutdated.length} FIRMWARE`,
                    allIssues.length    && `${allIssues.length} INTERNET ISSUES`,
                    allCritical.length  && `${allCritical.reduce((a, s) => a + s.count, 0)} CRITICAL`,
                  ].filter(Boolean).join(" · ")}
                  <span style={{ background: "hsl(var(--color-orange-solid))", color: "#000", fontSize: 11, fontWeight: 700, padding: "1px 7px", borderRadius: 10 }}>{totalAlerts}</span>
                </div>
                {alertsOpen ? <ChevronUp style={{ width: 14, height: 14, color: "hsl(var(--color-orange))" }} /> : <ChevronDown style={{ width: 14, height: 14, color: "hsl(var(--color-orange))" }} />}
              </div>
              {alertsOpen && (
                <div style={{ borderTop: "1px solid hsla(38,90%,50%,0.15)" }}>
                  {allOffline.length > 0 && <>
                    <div style={{ padding: "6px 16px 2px", fontSize: 11, letterSpacing: "0.1em", textTransform: "uppercase", color: "hsl(var(--color-red))", opacity: 0.8 }}>Offline Devices</div>
                    {allOffline.map((d, i) => (
                      <div key={i} style={{ display: "flex", alignItems: "center", gap: 12, padding: "7px 16px", borderTop: "1px solid hsla(38,90%,50%,0.08)", fontSize: 13 }}>
                        <div style={{ width: 5, height: 5, borderRadius: "50%", background: "hsl(var(--color-red-solid))", flexShrink: 0 }} />
                        <span style={{ fontWeight: 600 }}>{d.name}</span>
                        <span style={{ color: "var(--text-secondary)" }}>{d.model}</span>
                        <button className="secondary-btn" style={{ marginLeft: "auto", padding: "2px 8px", fontSize: 11 }} onClick={() => openDetail({ siteId: d.siteId, name: d.siteName })}>{d.siteName}</button>
                      </div>
                    ))}
                  </>}
                  {allOutdated.length > 0 && <>
                    <div style={{ padding: "6px 16px 2px", fontSize: 11, letterSpacing: "0.1em", textTransform: "uppercase", color: "hsl(var(--color-orange))", opacity: 0.8 }}>Firmware Updates</div>
                    {allOutdated.map((d, i) => (
                      <div key={i} style={{ display: "flex", alignItems: "center", gap: 12, padding: "7px 16px", borderTop: "1px solid hsla(38,90%,50%,0.08)", fontSize: 13 }}>
                        <div style={{ width: 5, height: 5, borderRadius: "50%", background: "hsl(var(--color-orange-solid))", flexShrink: 0 }} />
                        <span style={{ fontWeight: 600 }}>{d.name}</span>
                        <span style={{ color: "var(--text-secondary)" }}>{d.model} · v{d.version}</span>
                        <button className="secondary-btn" style={{ marginLeft: "auto", padding: "2px 8px", fontSize: 11 }} onClick={() => openDetail({ siteId: d.siteId, name: d.siteName })}>{d.siteName}</button>
                      </div>
                    ))}
                  </>}
                  {allIssues.length > 0 && <>
                    <div style={{ padding: "6px 16px 2px", fontSize: 11, letterSpacing: "0.1em", textTransform: "uppercase", color: "hsl(var(--color-red))", opacity: 0.8 }}>Internet Issues</div>
                    {allIssues.map((s, i) => (
                      <div key={i} style={{ display: "flex", alignItems: "center", gap: 12, padding: "7px 16px", borderTop: "1px solid hsla(38,90%,50%,0.08)", fontSize: 13 }}>
                        <div style={{ width: 5, height: 5, borderRadius: "50%", background: "hsl(var(--color-red-solid))", flexShrink: 0 }} />
                        <span style={{ fontWeight: 600 }}>{s.siteName}</span>
                        {s.isp && <span style={{ color: "var(--text-secondary)" }}>{s.isp}</span>}
                        <button className="secondary-btn" style={{ marginLeft: "auto", padding: "2px 8px", fontSize: 11 }} onClick={() => openDetail({ siteId: s.siteId, name: s.siteName })}>View</button>
                      </div>
                    ))}
                  </>}
                  {allCritical.length > 0 && <>
                    <div style={{ padding: "6px 16px 2px", fontSize: 11, letterSpacing: "0.1em", textTransform: "uppercase", color: "hsl(var(--color-orange))", opacity: 0.8 }}>Critical Notifications</div>
                    {allCritical.map((s, i) => (
                      <div key={i} style={{ display: "flex", alignItems: "center", gap: 12, padding: "7px 16px", borderTop: "1px solid hsla(38,90%,50%,0.08)", fontSize: 13 }}>
                        <div style={{ width: 5, height: 5, borderRadius: "50%", background: "hsl(var(--color-orange-solid))", flexShrink: 0 }} />
                        <span style={{ fontWeight: 600 }}>{s.siteName}</span>
                        <span style={{ color: "var(--text-secondary)" }}>{s.count} notification{s.count !== 1 ? "s" : ""}</span>
                        <button className="secondary-btn" style={{ marginLeft: "auto", padding: "2px 8px", fontSize: 11 }} onClick={() => openDetail({ siteId: s.siteId, name: s.siteName })}>View</button>
                      </div>
                    ))}
                  </>}
                </div>
              )}
            </div>
          )}

          {sites.length === 0 && loading && (
            <div style={{ textAlign: "center", padding: 60, color: "var(--text-secondary)" }}>
              <div style={{ display: "flex", justifyContent: "center", marginBottom: 14 }}><Spinner size="section" /></div>
              <div style={{ fontSize: 15 }}>Connecting to UniFi backend…</div>
              <div style={{ fontSize: 13, marginTop: 6, color: "var(--text-muted)" }}>This may take a few seconds on first load.</div>
            </div>
          )}
          {sites.length === 0 && !loading && !error && (
            <div style={{ textAlign: "center", padding: 60, color: "var(--text-secondary)", border: "1px dashed var(--border-color)", borderRadius: 12 }}>
              No sites found - check that the backend is running and the UniFi API key is configured.
            </div>
          )}
          {sites.length > 0 && (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))", gap: 16 }}>
              {sites.map(site => {
                const hasOffline   = site.offline_devices.length > 0;
                const hasOutdated  = site.outdated_devices.length > 0;
                const hasIssues    = site.has_internet_issues;
                const hasCritical  = site.critical_notifications > 0;
                const highRetry    = (site.tx_retry_pct || 0) >= 5;
                const dotColor = hasOffline || hasIssues ? "hsl(var(--color-red))" : hasOutdated || hasCritical ? "hsl(var(--color-orange))" : "hsl(var(--color-green))";
                const wanEntries   = Object.entries(site.wans || {});
                return (
                  <div key={site.siteId} onClick={() => openDetail(site)}
                    className="motion-card"
                    style={{ background: "var(--bg-card)", border: `1px solid ${hasOffline || hasIssues ? "hsla(0,80%,50%,0.3)" : "var(--border-color)"}`, borderRadius: 12, padding: 20, cursor: "pointer", display: "flex", flexDirection: "column", gap: 12, transition: "border-color 0.15s, box-shadow 0.15s" }}
                    onMouseEnter={e => e.currentTarget.style.boxShadow = "var(--shadow-md, 0 4px 12px rgba(0,0,0,0.1))"}
                    onMouseLeave={e => e.currentTarget.style.boxShadow = "none"}>

                    {/* Header row */}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
                      <div>
                        <div style={{ fontWeight: 700, fontSize: 15 }}>{site.name}</div>
                        {site.isp_name && <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>{site.isp_name}</div>}
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 3 }}>
                        {/* WAN port indicators */}
                        {(site.wan_ports || []).map((wp, i) => (
                          <div key={i} style={{ display: "flex", alignItems: "center", gap: 3 }}>
                            <WanPortDot plugged={wp.plugged} />
                            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{wp.type}</span>
                          </div>
                        ))}
                        <div style={{ width: 8, height: 8, borderRadius: "50%", background: dotColor, boxShadow: `0 0 6px ${dotColor}`, marginLeft: 4 }} />
                      </div>
                    </div>

                    {/* Devices + Clients */}
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                      <div>
                        <div style={{ fontSize: 11, letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--text-muted)", marginBottom: 4 }}>Devices</div>
                        <div style={{ fontSize: 32, fontWeight: 700, lineHeight: 1, color: hasOffline ? "hsl(var(--color-red))" : "hsl(var(--color-green))" }}>
                          {site.online_devices}<span style={{ fontSize: 15, color: "var(--text-muted)", fontWeight: 400 }}>/{site.total_devices}</span>
                        </div>
                        <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 3 }}>
                          {site.total_wifi_devices > 0 && `${site.total_wifi_devices} WiFi`}
                          {site.total_wifi_devices > 0 && site.total_wired_devices > 0 && " · "}
                          {site.total_wired_devices > 0 && `${site.total_wired_devices} wired`}
                        </div>
                      </div>
                      <div>
                        <div style={{ fontSize: 11, letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--text-muted)", marginBottom: 4 }}>Clients</div>
                        <div style={{ fontSize: 32, fontWeight: 700, lineHeight: 1, color: "hsl(var(--color-blue))" }}>{site.wifi_clients + site.wired_clients}</div>
                        <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 3 }}>{site.wifi_clients} WiFi · {site.wired_clients} wired</div>
                      </div>
                    </div>

                    {/* Per-WAN uptime row */}
                    {wanEntries.length > 0 && (
                      <div style={{ display: "flex", gap: 12 }}>
                        {wanEntries.map(([key, wan]) => (
                          <div key={key} style={{ fontSize: "0.75rem" }}>
                            <span style={{ color: "var(--text-muted)" }}>{key}: </span>
                            <span style={{ fontWeight: 600, color: wan.uptime >= 99 ? "hsl(var(--color-green))" : wan.uptime >= 95 ? "hsl(var(--color-orange))" : "hsl(var(--color-red))" }}>
                              {wan.uptime}%
                            </span>
                          </div>
                        ))}
                        {highRetry && (
                          <div style={{ fontSize: "0.75rem" }}>
                            <span style={{ color: "var(--text-muted)" }}>TX Retry: </span>
                            <span style={{ fontWeight: 600, color: "hsl(var(--color-orange))" }}>{site.tx_retry_pct}%</span>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Badge row */}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingTop: 10, borderTop: "1px solid var(--border-color)" }}>
                      <div style={{ display: "flex", gap: 5, flexWrap: "wrap", alignItems: "center" }}>
                        {hasOffline    && <span className="status-badge status-rejected" style={{ fontSize: 11 }}>{site.offline_devices.length} OFFLINE</span>}
                        {hasOutdated   && <span className="status-badge" style={{ background: "hsla(38,90%,50%,0.12)", color: "hsl(var(--color-orange))", fontSize: 11 }}>{site.outdated_devices.length} FIRMWARE</span>}
                        {hasCritical   && <span className="status-badge" style={{ background: "hsla(0,80%,50%,0.1)", color: "hsl(var(--color-red))", fontSize: 11 }}>{site.critical_notifications} CRITICAL</span>}
                        {hasIssues     && <span className="status-badge status-rejected" style={{ fontSize: 11 }}>WAN ISSUE</span>}
                        {site.pending_updates > 0 && <span className="status-badge" style={{ background: "hsla(215,100%,50%,0.1)", color: "hsl(var(--color-blue))", fontSize: 11 }}>{site.pending_updates} PENDING</span>}
                      </div>
                      <span style={{ fontSize: "0.75rem", color: "hsl(var(--color-blue))", fontWeight: 600 }}>VIEW →</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* ── Detail ── */}
      {view === "detail" && (
        <>
          {!detail && loading && <div style={{ padding: "16px 0" }}><SkeletonBlocks count={4} height={48} /></div>}
          {detail && (
            <>
              {/* Stat strip */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(120px, 1fr))", gap: 1, background: "var(--border-color)", border: "1px solid var(--border-color)", borderRadius: 10, overflow: "hidden", marginBottom: 20 }}>
                {[
                  { label: "Total Devices",    value: detail.total_devices,          color: "hsl(var(--color-blue))" },
                  { label: "Online",           value: detail.online_devices,          color: "hsl(var(--color-green))" },
                  { label: "Offline",          value: detailOfflineCount,             color: detailOfflineCount > 0 ? "hsl(var(--color-red))" : "var(--text-secondary)" },
                  { label: "Pending Updates",  value: detail.pending_updates || 0,    color: detail.pending_updates > 0 ? "hsl(var(--color-orange))" : "var(--text-secondary)", link: detail.pending_updates > 0 && detail.hostId ? `https://unifi.ui.com/consoles/${detail.hostId}/network/default/dashboard` : null },
                  { label: "Critical Alerts",  value: detail.critical_notifications || 0, color: detail.critical_notifications > 0 ? "hsl(var(--color-red))" : "var(--text-secondary)" },
                  { label: "WiFi Clients",     value: detail.wifi_clients,            color: "hsl(var(--color-blue))" },
                  { label: "Wired Clients",    value: detail.wired_clients,           color: "hsl(var(--color-blue))" },
                  { label: "TX Retry",         value: `${detail.tx_retry_pct || 0}%`, color: (detail.tx_retry_pct || 0) >= 5 ? "hsl(var(--color-orange))" : "var(--text-secondary)" },
                ].map(s => (
                  s.link
                    ? <a key={s.label} href={s.link} target="_blank" rel="noopener noreferrer"
                        style={{ background: "var(--bg-card)", padding: "16px 14px", textDecoration: "none", display: "block", cursor: "pointer" }}
                        title="Open in UniFi">
                        <div style={{ fontSize: 11, letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--text-muted)", marginBottom: 8 }}>{s.label} ↗</div>
                        <div style={{ fontSize: 24, fontWeight: 700, lineHeight: 1, color: s.color }}>{s.value}</div>
                      </a>
                    : <div key={s.label} style={{ background: "var(--bg-card)", padding: "16px 14px" }}>
                        <div style={{ fontSize: 11, letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--text-muted)", marginBottom: 8 }}>{s.label}</div>
                        <div style={{ fontSize: 24, fontWeight: 700, lineHeight: 1, color: s.color }}>{s.value}</div>
                      </div>
                ))}
              </div>

              {/* WAN section */}
              {Object.keys(detail.wans || {}).length > 0 && (
                <div style={{ marginBottom: 20 }}>
                  <div style={{ fontSize: "0.75rem", letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--text-muted)", fontWeight: 600, marginBottom: 10 }}>WAN Connections</div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: 12 }}>
                    {Object.entries(detail.wans).map(([key, wan]) => {
                      const port = (detail.wan_ports || []).find(p => p.type === key);
                      const isPlugged = port ? port.plugged : wan.uptime > 0;
                      // Only surface issues on ports that are actually connected
                      const hasWanIssues = isPlugged && wan.issues?.length > 0;
                      return (
                        <div key={key} style={{ background: "var(--bg-card)", border: `1px solid ${hasWanIssues ? "hsla(0,80%,50%,0.3)" : "var(--border-color)"}`, borderRadius: 10, padding: "16px 18px" }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                            <span style={{ fontWeight: 700, fontSize: 14 }}>{key}</span>
                            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                              {port && <WanPortDot plugged={port.plugged} />}
                              {port && <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{port.plugged ? "Link up" : "No link"}</span>}
                            </div>
                          </div>
                          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, fontSize: 13 }}>
                            <div>
                              <div style={{ color: "var(--text-muted)", fontSize: 11, textTransform: "uppercase", marginBottom: 2 }}>Uptime</div>
                              <div style={{ fontWeight: 700, color: wan.uptime >= 99 ? "hsl(var(--color-green))" : wan.uptime >= 95 ? "hsl(var(--color-orange))" : "hsl(var(--color-red))" }}>{wan.uptime}%</div>
                            </div>
                            {(wan.external_ip || port?.ip) && (
                              <div>
                                <div style={{ color: "var(--text-muted)", fontSize: 11, textTransform: "uppercase", marginBottom: 2 }}>External IP</div>
                                <div style={{ fontFamily: "monospace", fontSize: 13, color: "var(--text-secondary)" }}>{wan.external_ip || port?.ip}</div>
                              </div>
                            )}
                            {port?.speed && (
                              <div>
                                <div style={{ color: "var(--text-muted)", fontSize: 11, textTransform: "uppercase", marginBottom: 2 }}>Speed</div>
                                <div style={{ color: "var(--text-primary)" }}>{port.speed}</div>
                              </div>
                            )}
                            {hasWanIssues && (
                              <div>
                                <div style={{ color: "var(--text-muted)", fontSize: 11, textTransform: "uppercase", marginBottom: 2 }}>Issues</div>
                                <div style={{ color: "hsl(var(--color-red))", fontWeight: 600 }}>{wan.issues.length} event{wan.issues.length !== 1 ? "s" : ""}</div>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Internet issues 5min - only shown when at least one connected WAN is unhealthy */}
              {(detail.internet_issues_5min || []).filter(p => p.wan_downtime || p.packet_loss || p.not_reported).length > 0 &&
               Object.entries(detail.wans || {}).some(([key, wan]) => {
                 const port = (detail.wan_ports || []).find(p => p.type === key);
                 return (port ? port.plugged : wan.uptime > 0) && wan.uptime < 100;
               }) && (
                <div style={{ marginBottom: 20, background: "var(--bg-card)", border: "1px solid hsla(0,80%,50%,0.25)", borderRadius: 10, padding: "14px 18px" }}>
                  <div style={{ fontSize: "0.75rem", letterSpacing: "0.1em", textTransform: "uppercase", color: "hsl(var(--color-red))", fontWeight: 600, marginBottom: 10 }}>
                    Internet Issues - Last 5 Minutes
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {detail.internet_issues_5min.filter(p => p.wan_downtime || p.packet_loss || p.not_reported).map((p, i) => (
                      <div key={i} style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13 }}>
                        <IssueTypeBadge period={p} />
                        {p.count && <span style={{ color: "var(--text-secondary)" }}>{p.count} occurrence{p.count !== 1 ? "s" : ""}</span>}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Devices table */}
              <div style={{ marginBottom: 20 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, paddingBottom: 10, borderBottom: "1px solid var(--border-color)" }}>
                  <span style={{ fontSize: "0.75rem", letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--text-muted)", fontWeight: 600 }}>Devices</span>
                  <span className="status-badge" style={{ background: "hsla(215,100%,50%,0.1)", color: "hsl(var(--color-blue))" }}>{detail.devices?.length || 0}</span>
                </div>
                <div style={{ background: "var(--bg-card)", border: "1px solid var(--border-color)", borderRadius: 8, overflow: "hidden" }}>
                  <table className="req-table stack-table">
                    <thead>
                      <tr>
                        <th>Name</th>
                        <th>Model</th>
                        <th>Product Line</th>
                        <th>IP Address</th>
                        <th>MAC</th>
                        <th>Firmware</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {!detail.devices?.length
                        ? <tr><td colSpan={7} style={{ textAlign: "center", color: "var(--text-secondary)", padding: 32 }}>No devices found</td></tr>
                        : detail.devices.map((d, i) => (
                          <tr key={i}>
                            <td>
                              <div style={{ fontWeight: 600 }}>{d.name || "-"}</div>
                              {d.isConsole && (
                                <a href={`https://unifi.ui.com/consoles/${detail.hostId}/network/default/dashboard`}
                                   target="_blank" rel="noopener noreferrer"
                                   style={{ fontSize: 11, color: "hsl(var(--color-blue))", fontWeight: 600, textDecoration: "none" }}>
                                  CONSOLE ↗
                                </a>
                              )}
                            </td>
                            <td data-th="Model"><span className="status-badge" style={{ background: "var(--border-color)", color: "var(--text-secondary)", fontSize: 11 }}>{d.model || "-"}</span></td>
                            <td data-th="Product line" style={{ fontSize: 13, color: "var(--text-secondary)", textTransform: "capitalize" }}>{d.productLine || "-"}</td>
                            <td data-th="IP" style={{ fontFamily: "monospace", fontSize: 13, color: "var(--text-secondary)" }}>{d.ip || "-"}</td>
                            <td data-th="MAC" style={{ fontFamily: "monospace", fontSize: 13, color: "var(--text-muted)" }}>{d.mac || "-"}</td>
                            <td data-th="Firmware">
                              {!d.firmwareStatus || d.firmwareStatus === "upToDate"
                                ? <span className="status-badge status-approved">Up to date</span>
                                : d.firmwareStatus === "upgradeable"
                                  ? <a href={`https://unifi.ui.com/consoles/${detail.hostId}/network/default/dashboard`} target="_blank" rel="noopener noreferrer" style={{ textDecoration: "none" }}>
                                      <span className="status-badge" style={{ background: "hsla(38,90%,50%,0.12)", color: "hsl(var(--color-orange))", cursor: "pointer" }}>Update available ↗</span>
                                    </a>
                                  : <span className="status-badge" style={{ background: "var(--border-color)", color: "var(--text-secondary)" }}>{d.firmwareStatus}</span>
                              }
                            </td>
                            <td data-th="Status"><span className={`status-badge ${d.status === "online" ? "status-approved" : "status-rejected"}`}>{d.status || "-"}</span></td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Offline breakdown cards */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 12 }}>
                {[
                  { label: "Offline Wired Devices",   value: detail.offline_wired_devices || 0,  color: "hsl(var(--color-red))",    total: detail.total_wired_devices || 0 },
                  { label: "Offline WiFi Devices",    value: detail.offline_wifi_devices || 0,   color: "hsl(var(--color-orange))", total: detail.total_wifi_devices || 0  },
                  { label: "WiFi Clients",            value: detail.wifi_clients,                color: "hsl(var(--color-blue))",   total: null },
                  { label: "Wired Clients",           value: detail.wired_clients,               color: "hsl(var(--color-blue))",   total: null },
                ].map(c => (
                  <div key={c.label} className="motion-card" style={{ background: "var(--bg-card)", border: "1px solid var(--border-color)", borderRadius: 8, padding: "16px 18px" }}>
                    <div style={{ fontSize: 11, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--text-muted)", marginBottom: 8 }}>{c.label}</div>
                    <div style={{ fontSize: 32, fontWeight: 700, color: c.value > 0 && c.label.startsWith("Offline") ? c.color : c.label.includes("Client") ? c.color : "var(--text-secondary)" }}>{c.value}</div>
                    {c.total !== null && <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginTop: 4 }}>of {c.total} total</div>}
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

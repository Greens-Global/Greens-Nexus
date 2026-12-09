// Passwords - the login's tile (the site's own icon, else two letters in its
// department's color) and a person's initials. The stat strip that used to
// live here (KPI tiles, department bars, Rotates Next) left the screen with
// the one-list rebuild (Neil, 11/18/2026): its numbers are the sentence above
// the list and the audit export (auditExport.js).
import { useMemo, useState } from "react";
import { logoSources } from "../components/LinkIcon";
import { usePhotoMap } from "../lib/peoplePhotos";
import { colorForKey } from "../tasks/theme";
import { siteOf } from "./vaultModel";

export const DEPT_COLORS = ["#2b45e1", "#dc7a18", "#248f4b", "#8a31c9", "#b8860b", "#0e7490", "#be123c"];
export function deptColor(name, depts) {
  const i = Math.max(0, depts.indexOf(name));
  return DEPT_COLORS[i % DEPT_COLORS.length];
}

const twoLetters = (name) => {
  const words = (name || "?").trim().split(/\s+/);
  return ((words[0]?.[0] || "") + (words[1]?.[0] || words[0]?.[1] || "")).toUpperCase();
};

/** Two-letter tile in the department's color - the credential's "avatar". */
export function Monogram({ name, dept, depts, size = 36 }) {
  const color = deptColor(dept, depts);
  return (
    <span className="cv-mono-tile" style={{ width: size, height: size, background: `${color}1a`, color, fontSize: Math.round(size * 0.36) }} aria-hidden="true">{twoLetters(name)}</span>
  );
}

/** "portal.azure.com" -> "azure.com"; "shop.example.co.uk" -> "example.co.uk". */
export function mainDomain(host) {
  const parts = String(host || "").split(".");
  const twoPartEnding = parts.length > 2 && parts[parts.length - 1].length === 2 && parts[parts.length - 2].length <= 3;
  return parts.slice(twoPartEnding ? -3 : -2).join(".");
}

/** The site's own icon when the login has a link, else the monogram. The logo
 *  comes the way every Links tile gets it (LinkIcon.logoSources): our own
 *  cached copy first, then the outside resolvers - never every browser
 *  straight to icon.horse, which rate-limits an office's one address (Aug 31).
 *  The monogram holds the tile until a real picture has loaded, so a slow or
 *  empty answer never shows as a blank square (12/09/2026). */
export function SiteIcon({ cred, depts, size = 32 }) {
  const host = siteOf(cred.url);
  // Our cached copy is asked for the site itself; the outside resolvers for its main domain, because for a
  // subdomain they do not know (portal.azure.com) they draw a grey letter instead of failing.
  const sources = useMemo(() => {
    if (!host) return [];
    const px = Math.max(size * 3, 96);
    return [...logoSources(`https://${host}`, px).slice(0, 1), ...logoSources(`https://${mainDomain(host)}`, px).slice(1)];
  }, [host, size]);
  const [attempt, setAttempt] = useState(0);
  const [shown, setShown] = useState("");
  const src = sources[attempt];
  const mono = <Monogram name={cred.name} dept={cred.dept} depts={depts} size={size} />;
  if (!src) return mono;
  const next = () => { setShown(""); setAttempt((n) => n + 1); };
  return (
    <span className="cv-site" style={{ width: size, height: size }}>
      {shown !== src && mono}
      <img key={src} className={`cv-site-icon${shown === src ? " is-in" : ""}`} src={src} alt="" loading="lazy"
        onLoad={(e) => (e.currentTarget.naturalWidth > 1 ? setShown(src) : next())} onError={next} />
    </span>
  );
}

/** A person's face before their name (Pranshu, 12/09/2026: "should have profile
 *  pictures"): their Nexus People photo - the same cached directory every
 *  avatar in Nexus reads (lib/peoplePhotos) - else their initials in the color
 *  the rest of Nexus gives them. The initials are drawn by CSS from the
 *  attribute, so the row's text is still the name alone. */
export function Face({ email = "", name = "", size = 24 }) {
  const photo = usePhotoMap()[String(email || "").toLowerCase()] || "";
  const box = { width: size, height: size };
  if (photo) return <img className="cv-av cv-av-photo" src={photo} alt="" style={box} loading="lazy" />;
  return <span className="cv-av" data-initials={twoLetters(name || email)} aria-hidden="true" style={{ ...box, background: colorForKey(email || name), color: "#fff" }} />;
}

"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { Icon } from "@/components/icons";
import { Logo, LogoMark } from "@/components/logo";
import { BAR_PLACES, type MenuLink, placeOf } from "@/lib/studio-menu";

const onHash = (changed: () => void) => {
  window.addEventListener("hashchange", changed);
  window.addEventListener("popstate", changed);
  return () => {
    window.removeEventListener("hashchange", changed);
    window.removeEventListener("popstate", changed);
  };
};

/**
 * The studio's menu (795 [WB1]; the places are lib/studio-menu.ts), the same on every studio page: a column at the
 * left of a computer, the same column narrowed to icons over their words on a tablet, and a bar at the bottom of a
 * phone with the four places used most and "More" for the rest (app/studio/menu.css).
 *
 * "More" is a <details>, so it opens with no JavaScript; with it, Escape, a click elsewhere and opening a place
 * close it. A link never loads its page before the click (prefetch off): a studio page drawn is counted against the
 * store's window (lib/studio-allowance-rules.ts, STUDIO_PAGE_UNITS). To a part of the page open it is a plain link.
 *
 * A screen whose place this person's role may not open is marked under Home, where the links to it are.
 */
export function StudioMenu({ links }: { links: MenuLink[] }) {
  const pathname = usePathname() ?? "";
  // A next/link to another part of this page says no "hashchange": Next draws this again for it, and the part is read then.
  useSearchParams();
  const hash = useSyncExternalStore(onHash, () => window.location.hash, () => "");
  const place = placeOf(pathname, hash);
  const here = place === null || links.some((link) => link.id === place) ? place : "home";
  const more = useRef<HTMLDetailsElement>(null);

  // A plain link to a part of the page changes the address without Next, whose next refresh (after something is saved)
  // would put the old one back. This tells it, as its documentation has it for window.history.
  useEffect(() => {
    const tell = () => window.history.replaceState(window.history.state, "", window.location.href);
    window.addEventListener("hashchange", tell);
    return () => window.removeEventListener("hashchange", tell);
  }, []);

  useEffect(() => {
    const close = (event: Event) => {
      const box = more.current;
      if (!box?.open) return;
      if (event instanceof KeyboardEvent) {
        if (event.key !== "Escape") return;
        box.open = false;
        box.querySelector("summary")?.focus();
      } else if (event.target instanceof Node && !box.querySelector("summary")?.contains(event.target)) box.open = false;
    };
    for (const type of ["click", "keydown"]) document.addEventListener(type, close);
    return () => ["click", "keydown"].forEach((type) => document.removeEventListener(type, close));
  }, []);

  const entry = ({ id, label, icon, href }: MenuLink) => {
    const at = href.indexOf("#");
    // "#top" is the top of any page, for the browser: the home is one more part of the page already open.
    const part = pathname !== "/studio" ? null : id === "home" ? "#top" : at === -1 ? null : href.slice(at);
    const props = {
      className: "sm-link",
      "aria-current": id === here ? (id === "home" && pathname === "/studio" ? ("page" as const) : ("true" as const)) : undefined,
      children: (
        <>
          <Icon name={icon} size={20} />
          <span>{label}</span>
        </>
      ),
    };
    return part ? <a href={part} {...props} /> : <Link href={href} prefetch={false} {...props} />;
  };
  // A bar of five holds them all: "More" is drawn only when it has two or more places to hold.
  const split = links.length > BAR_PLACES + 1 ? BAR_PLACES : links.length;
  const rest = links.slice(split);

  return (
    <nav aria-label="Studio" data-studio-menu="">
      <Link href="/" prefetch={false} className="sm-brand" aria-label="Marktmorgen, home">
        <span className="sm-full"><Logo /></span>
        <span className="sm-mark"><LogoMark /></span>
      </Link>
      <ul>
        {links.map((link, i) => (
          <li key={link.id} className={i < split ? undefined : "sm-rest"}>{entry(link)}</li>
        ))}
        {rest.length ? (
          <li className="sm-more">
            <details ref={more}>
              <summary className="sm-link" aria-current={rest.some((link) => link.id === here) ? "true" : undefined}>
                <Icon name="menu" size={20} />
                <span>More</span>
              </summary>
              <ul>{rest.map((link) => <li key={link.id}>{entry(link)}</li>)}</ul>
            </details>
          </li>
        ) : null}
      </ul>
    </nav>
  );
}

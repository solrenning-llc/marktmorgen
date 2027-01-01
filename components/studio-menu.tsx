"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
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

const target = () => {
  const id = window.location.hash.slice(1);
  return id ? document.getElementById(id) : null;
};
/** On the studio home, the place of the part the address names; the home itself when it names none (app/studio/places.css). */
const openPlace = () => target()?.closest<HTMLElement>("[data-place]")?.dataset.place ?? "home";
const beforePaint = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * The studio's menu (795 [WB1]; the places are lib/studio-menu.ts), the same on every studio page: a column at the
 * left of a computer, the same column narrowed to icons over their words on a tablet, and a bar at the bottom of a
 * phone with the four places used most and "More" for the rest (app/studio/menu.css).
 *
 * "More" is a <details>, so it opens with no JavaScript; with it, Escape, a click elsewhere and opening a place
 * close it. A link never loads its page before the click (prefetch off): a studio page drawn is counted against the
 * store's window (lib/studio-allowance-rules.ts, STUDIO_PAGE_UNITS). To a part of the page already open it is a
 * plain link, which the browser follows without drawing the page again.
 */
export function StudioMenu({ links }: { links: MenuLink[] }) {
  const pathname = usePathname() ?? "";
  const hash = useSyncExternalStore(onHash, () => window.location.hash, () => "");
  const atHome = pathname === "/studio";
  const open = useSyncExternalStore(onHash, openPlace, () => "home");
  const here = atHome ? open : placeOf(pathname);
  const more = useRef<HTMLDetailsElement>(null);

  // Shows one place of the studio home: its top, or the part the address names.
  beforePaint(() => {
    if (!atHome) return;
    const page = document.documentElement;
    page.dataset.studioAt = open;
    const part = target();
    // A place opens at its top, its title first; any other part where it is. Said again on the next frame, because
    // the browser makes its own way to the part once it is drawn.
    const go = () => {
      if (hash && links.some((link) => link.href.endsWith(hash))) window.scrollTo({ top: 0, behavior: "instant" });
      else part?.scrollIntoView({ behavior: "instant" });
    };
    go();
    const again = requestAnimationFrame(go);
    return () => {
      cancelAnimationFrame(again);
      delete page.dataset.studioAt;
    };
  }, [atHome, open, hash, links]);

  // A link to another part of the same page is left to the browser, so every one of them says that the part changed.
  useEffect(() => {
    const follow = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href*='#']") : null;
      if (!link || link.target || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const { origin, pathname: path, search } = window.location;
      if (link.origin !== origin || link.pathname !== path || link.search !== search || !link.hash) return;
      event.preventDefault();
      window.location.hash = link.hash;
    };
    document.addEventListener("click", follow, true);
    return () => document.removeEventListener("click", follow, true);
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
    document.addEventListener("click", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", close);
    };
  }, []);

  const entry = ({ id, label, icon, href }: MenuLink) => {
    const at = href.indexOf("#");
    const samePage = at !== -1 && atHome;
    const props = {
      className: "sm-link",
      "aria-current": id === here ? (id === "home" && atHome ? ("page" as const) : ("true" as const)) : undefined,
      children: (
        <>
          <Icon name={icon} size={20} />
          <span>{label}</span>
        </>
      ),
    };
    return samePage ? <a href={href.slice(at)} {...props} /> : <Link href={href} prefetch={false} {...props} />;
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

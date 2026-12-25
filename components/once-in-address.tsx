"use client";

import { useEffect } from "react";

/**
 * Takes a word out of the page's address once the page it asked for is drawn, so drawing it again (a reload, a step
 * back, or the refresh after a change on the page) does not ask for it, and pay for it, again (#4304). What was drawn
 * stays on the page.
 *
 * After every drawing, not only the first: the same page asked for again (a count that failed, pressed once more) keeps
 * this in place and puts the word back.
 *
 * With a state of null, so Next's router takes the new address as its own; asked again right after the first round
 * when the router is not listening yet, as components/store-pixels.tsx does.
 */
export function OnceInAddress({ name }: { name: string }) {
  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(name)) return;
    url.searchParams.delete(name);
    const listens = () => Object.prototype.hasOwnProperty.call(window.history, "replaceState");
    if (listens()) {
      window.history.replaceState(null, "", url.href);
      return;
    }
    window.history.replaceState(window.history.state, "", url.href);
    setTimeout(() => {
      if (listens() && window.location.href === url.href) window.history.replaceState(null, "", url.href);
    }, 0);
  });
  return null;
}

import type { FocusEvent } from "react";

/**
 * Brings a control reached by keyboard wholly into view inside a row that scrolls sideways (WCAG 2.4.12, #4805).
 *
 * Chromium scrolls a focused control into view only when it is wholly out of sight, so on a phone a link half past
 * the row's edge kept most of itself, and its focus ring, cut off. Put this on the row as `onFocus`: React's focus
 * events bubble, so it hears every control inside. "nearest" moves nothing when the control is already in view.
 *
 * Only focus the browser shows (`:focus-visible`), never the focus a press gives: a row that moved under the pointer
 * between press and release would take the click away.
 */
export function revealFocused(event: FocusEvent<HTMLElement>): void {
  const target = event.target;
  if (target === event.currentTarget || !target.matches(":focus-visible")) return;
  target.scrollIntoView({ block: "nearest", inline: "nearest" });
}

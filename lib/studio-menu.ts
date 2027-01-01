/**
 * The studio's menu (795 [WB1], phase 7): seven places, always the same and always in this order, and which of them
 * each studio screen belongs to, so the menu says where the person is. Pure data and pure helpers; nothing is read.
 *
 * A place is shown only to a role that may open it. Its permission is the one the part it opens asks for. The five
 * that open a part of the studio home name the id of that part.
 *
 * Every folder of app/studio with a page is in one place's `screens` or in NO_MENU with why it is in neither
 * (tests/studio-menu.test.ts).
 */
import type { IconName } from "@/components/icons";
import type { Permission } from "@/lib/team-roles";

export type MenuPlace = {
  id: "home" | "products" | "orders" | "customers" | "store" | "insights" | "settings";
  label: string;
  icon: IconName;
  permission: Permission | "member";
  /** The screen it opens, app/studio/<segment>, or "" for the studio home. */
  segment: string;
  /** On the studio home: the part it opens. */
  anchor?: string;
  /** The other parts of the studio home that belong to it. */
  parts: readonly string[];
  /** The screens that belong to it. */
  screens: readonly string[];
};

export const STUDIO_MENU: readonly MenuPlace[] = [
  { id: "home", label: "Home", icon: "home", permission: "member", segment: "", parts: [], screens: ["add", "growth", "path"] },
  { id: "products", label: "Products", icon: "basket", permission: "products", segment: "", anchor: "products", parts: [], screens: ["bundles", "check-in", "course", "funnels", "learning-paths", "pages", "podcast", "students"] },
  { id: "orders", label: "Orders", icon: "receipt", permission: "orders", segment: "", anchor: "sales", parts: [], screens: ["agreements", "declines", "disputes", "requests"] },
  { id: "customers", label: "Customers", icon: "users", permission: "orders", segment: "people", parts: [], screens: ["affiliates", "community", "companies", "deals", "discord", "email", "inbox", "labels", "outreach", "people", "reviews"] },
  { id: "store", label: "Store", icon: "store", permission: "page", segment: "", anchor: "look", parts: ["details", "links"], screens: ["blog", "card", "forms", "site"] },
  { id: "insights", label: "Insights", icon: "chart", permission: "stats", segment: "", anchor: "numbers", parts: [], screens: ["memberships", "totals"] },
  { id: "settings", label: "Settings", icon: "sliders", permission: "member", segment: "", anchor: "account", parts: ["api", "billing", "calendar", "sale-title", "stripe", "ways-to-pay", "webhooks"], screens: ["agent", "calendar", "checkup", "closing-refunds", "copy", "devices", "import", "integrations", "invite", "invoices", "meetings", "moved", "notifications", "phone", "refund", "tax", "team"] },
];

/** Studio screens drawn without the studio's header, so without its menu, each with why. */
export const NO_MENU: Readonly<Record<string, string>> = {
  new: "Makes a store, so there is no store yet for a menu to move around in.",
  paused: "Shown in place of the studio while its requests for the period are used up.",
};

/** How many places the bar at the bottom of a phone holds before "More": the first four, the ones used most. */
export const BAR_PLACES = 4;

/** The link of one place, as the menu draws it. */
export type MenuLink = Pick<MenuPlace, "id" | "label" | "icon"> & { href: string };

/** The places this person may open, in the menu's order; `href` is the address of a studio screen on this store. */
export function menuFor(may: (permission: Permission) => boolean, href: (segment: string) => string): MenuLink[] {
  return STUDIO_MENU.filter((place) => place.permission === "member" || may(place.permission)).map(({ id, label, icon, segment, anchor }) => ({
    id,
    label,
    icon,
    href: anchor ? `${href(segment)}#${anchor}` : href(segment),
  }));
}

/** The place a studio address belongs to: on the studio home by the part in its hash, elsewhere by its screen; null for neither. */
export function placeOf(pathname: string, hash: string): MenuPlace["id"] | null {
  const [root, segment = ""] = pathname.split("/").filter(Boolean);
  if (root !== "studio") return null;
  if (segment) return STUDIO_MENU.find((place) => place.screens.includes(segment))?.id ?? null;
  const part = hash.replace(/^#/, "");
  return STUDIO_MENU.find((place) => part !== "" && (place.anchor === part || place.parts.includes(part)))?.id ?? "home";
}

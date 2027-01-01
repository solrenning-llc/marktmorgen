/**
 * The studio's menu (795 [WB1], phase 7): seven places, always the same and always in this order, and which of them
 * each studio screen belongs to, so the menu says where the person is. Pure data and pure helpers; nothing is read.
 *
 * A place is shown only to a role that may open it: its permission is the one the part it opens asks for.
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
  /** The screens that belong to it. */
  screens: readonly string[];
};

export const STUDIO_MENU: readonly MenuPlace[] = [
  { id: "home", label: "Home", icon: "home", permission: "member", segment: "", screens: ["add", "growth", "path"] },
  { id: "products", label: "Products", icon: "basket", permission: "products", segment: "", anchor: "products", screens: ["bundles", "check-in", "course", "funnels", "learning-paths", "pages", "podcast", "students"] },
  { id: "orders", label: "Orders", icon: "receipt", permission: "orders", segment: "", anchor: "sales", screens: ["agreements", "declines", "disputes", "requests"] },
  { id: "customers", label: "Customers", icon: "users", permission: "orders", segment: "", anchor: "customers", screens: ["affiliates", "community", "companies", "deals", "discord", "email", "inbox", "labels", "outreach", "people", "reviews"] },
  { id: "store", label: "Store", icon: "store", permission: "page", segment: "", anchor: "look", screens: ["blog", "card", "forms", "site"] },
  { id: "insights", label: "Insights", icon: "chart", permission: "stats", segment: "", anchor: "numbers", screens: ["memberships", "totals"] },
  { id: "settings", label: "Settings", icon: "sliders", permission: "member", segment: "", anchor: "account", screens: ["agent", "calendar", "checkup", "closing-refunds", "copy", "devices", "import", "integrations", "invite", "invoices", "meetings", "moved", "notifications", "phone", "refund", "tax", "team"] },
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

/** The place a studio screen belongs to; the studio home is "home", whichever of its places is open; null for neither. */
export function placeOf(pathname: string): MenuPlace["id"] | null {
  const [root, segment = ""] = pathname.split("/").filter(Boolean);
  if (root !== "studio") return null;
  return STUDIO_MENU.find((place) => (segment ? place.screens.includes(segment) : place.id === "home"))?.id ?? null;
}

/** The studio home's tools, each under the place its screen belongs to, in the menu's order; a place with none is left out. */
export function toolsByPlace<T extends { href: string }>(tools: readonly T[]): { place: MenuPlace; tools: T[] }[] {
  return STUDIO_MENU.map((place) => ({ place, tools: tools.filter((tool) => (placeOf(tool.href.split(/[?#]/)[0]) ?? "home") === place.id) })).filter((group) => group.tools.length > 0);
}

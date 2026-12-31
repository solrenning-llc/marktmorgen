/**
 * Every code sample on /developers can be scrolled with the keyboard (#4155; WCAG 2.2 SC 2.1.1 and 2.1.3). A long line
 * scrolls sideways inside its block. Some browsers give no focus by themselves to a block that scrolls: there, one with
 * no tabindex could be scrolled only with a mouse or a finger.
 * The real page, drawn to HTML.
 */
import { renderToStaticMarkup } from "react-dom/server";
import DevelopersPage from "@/app/developers/page";
import { done, is, part } from "./check";

part("Every code sample that scrolls");
const blocks = [...renderToStaticMarkup(DevelopersPage()).matchAll(/<pre\b[^>]*>/g)].map((block) => block[0]);
is("(setup) the page has code samples, and all of them scroll", [blocks.length > 10, blocks.every((block) => block.includes("overflow-x-auto"))], [true, true]);
is("takes the keyboard focus", blocks.filter((block) => !block.includes('tabindex="0"')).length, 0);
is("and has a role and a name", blocks.filter((block) => !block.includes('role="group"') || !/aria-label="[^"]+"/.test(block)).length, 0);
done();

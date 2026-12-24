/**
 * What of an outsider's email page goes on from this site's own address: its words (lib/page-words.ts, #4616). The page
 * itself used to: a look-alike "Your payouts are paused" with a dressed button, a form or a tracking picture reached
 * the creator from Marktmorgen's sending domain. Synthetic only.
 */
import { pageWords } from "@/lib/page-words";
import { done, is, part } from "./check";

part("The words are kept as they read");
is("lines, lists, cells and spaces", pageWords("<div>Hi,\n  there</div><p>One<br>two</p><ul>\n<li>a</li>\n<li>b</li><li></li></ul><table><tr><td>x</td><td>y</td></tr></table>"), "Hi, there\n\nOne\ntwo\n\n- a\n\n- b\n\nx y");
is("character references, each read once", pageWords("a &amp;lt; b &#233; &#xE9; &nbsp;&rsquo;&bogus; &#0;&#xD800;c &NBSP;d"), "a &lt; b é é ’&bogus; c d");
is("a sign that is no tag", pageWords("I <3 it, 1 < 2"), "I <3 it, 1 < 2");
is("a letter that grows when made small does not move the rest", pageWords(`${"İ".repeat(9)}<style>p{}</style>after`), `${"İ".repeat(9)}after`);
is("a picture is its description", pageWords('<img src="https://t.example/p.gif" alt="Our logo"><img src="https://t.example/q.gif">Hi'), "[Our logo] Hi");

part("What is not words is gone");
is("scripts, styles, comments and titles, closed or not", [
  pageWords("<title>t</title><style>a{}</style><script>alert(1)</script><!-- <b>c</b> -->ok"),
  pageWords("ok<script>alert(1)"),
  pageWords("ok<!-- hidden"),
  pageWords('ok<a href="https://x.example'),
], ["ok", "ok", "ok", "ok"]);
is("a form and its button leave their words alone", pageWords('<form action="https://evil.example"><input value="x"><button>Sign in</button></form>'), "Sign in");

part("A link says where it really leads");
is("beside its label", pageWords('Go <a class="b" href="https://evil.example/login?a=1&amp;b=2">stripe.com/login</a> now'), "Go stripe.com/login (https://evil.example/login?a=1&b=2) now");
is("a name written before the site, or a look-alike letter, does not hide it", [
  pageWords("<a href='https://stripe.com@evil.example/x'>pay</a>"),
  pageWords('<a href="https://str\u0456pe.com">pay</a>'),
], ["pay (https://evil.example/x)", "pay (https://xn--strpe-p2e.com/)"]);
is("once when the label is the address", [pageWords('<a href="https://a.example">https://a.example</a>'), pageWords("<a href=mailto:jo@example.com>jo@example.com</a>"), pageWords('<a href="tel:+15551234">+15551234</a>')], ["https://a.example", "jo@example.com", "+15551234"]);
is("one that would run something, or leads nowhere here, is only its label", [pageWords('<a href="javascript:alert(1)">x</a>'), pageWords('<a href=" JaVaScRiPt:alert(1)">x</a>'), pageWords('<a href="/login">x</a>'), pageWords('<a href="https://">x</a>'), pageWords('<a href="data:text/html,1">x</a>')], ["x", "x", "x", "x", "x"]);
is("one never closed still says it", pageWords('<a href="https://a.example/1">one<a href="https://a.example/2">two'), "one (https://a.example/1) two (https://a.example/2)");
is("a mail address with hidden marks in it is shown without them", pageWords('<a href="mailto:a\u202eb@example.com">write</a>'), "write (mailto:ab@example.com)");

part("Any page takes about as long as its length");
{
  const started = performance.now();
  for (const piece of ["<", "<a ", "<style>", "<!--", '<a href="', "</a>", "&#", "<li>", " \n", "<a href=https://a.example>"]) pageWords(piece.repeat(Math.ceil(400_000 / piece.length)));
  is("ten pages of 400,000 characters of one thing in under ten seconds", performance.now() - started < 10_000, true);
}

done();

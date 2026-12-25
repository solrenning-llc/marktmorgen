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
is("letters, signs and quotes of the languages people write in, capitals apart from small ones", [
  pageWords("&Eacute;t&eacute; &Ntilde;o&ntilde;o &Uuml;ber &szlig; &ccedil;a &Oslash;&oslash; &yuml;&Yuml; &OElig;uvre"),
  pageWords("&iquest;Qu&eacute;? &iexcl;Hola! 5&ordm; 20&deg; &frac12; 3&times;2 x&sup2; &bdquo;ja&ldquo; &AMP; &toString;"),
], ["Été Ñoño Über ß ça Øø ÿŸ Œuvre", "¿Qué? ¡Hola! 5º 20° ½ 3×2 x² „ja“ & &toString;"]);
is("a reference to a line break or a tab is a space, as a page shows it", pageWords("a&#10;b&#9;c&#x0D;d"), "a b c d");
is("the lines of a page's own plain text stay lines", pageWords("<pre>Order 12\n  two  mugs\r\nThanks</pre>a\nb<pre>c</pre></pre>d\ne"), "Order 12\ntwo mugs\nThanks\na b\nc\n\nd e");
is("marks that turn the direction of the words are left out", pageWords("pay \u202emoc.elpmaxe&#x202E;\u2066x\u2069\u200f <img alt='a\u202eb'>"), "pay moc.elpmaxex [ab]");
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

is("a tag ends where a browser ends it", [
  pageWords('<img alt="a > b" src="https://t.example/p.gif">c'),
  pageWords(`<p title='1 > 0'>d</p title="x>y">e`),
  pageWords("<p title=it's>f"),
  pageWords("<style>a{}</styles>b</style >g"),
  pageWords("<!-->h<!-- i -->j<!doctype html><?xml x?></ k>l"),
  pageWords("<scripts>m<my-style>n"),
], ["[a > b] c", "d\ne", "f", "g", "hjl", "mn"]);

is("blocks side by side are not one word, or one amount", [
  pageWords("<center>Total 10</center><center>5 items</center>"),
  pageWords("<select><option>10</option><option>25</option></select>3"),
  pageWords("<button>Yes</button><button>No</button>"),
  pageWords("<table><caption>Order</caption>12</table>"),
  pageWords("<details><summary>Sum</summary>1</details><nav>2</nav><aside>3</aside><figure>4<figcaption>5</figcaption></figure><fieldset><legend>6</legend>7</fieldset><form>8</form><textarea>9</textarea>0"),
], ["Total 10\n\n5 items", "10 25 3", "Yes No", "Order\n12", "Sum\n1\n\n2\n\n3\n\n4\n5\n\n6\n7\n\n8\n\n9\n0"]);
is("a comment ends where a browser ends it", [pageWords("a<!-- x --!>b"), pageWords("a<!--!>b-->c"), pageWords("a<!---!>b-->c"), pageWords("a<!--->b"), pageWords("a<!-- x --!")], ["ab", "ac", "ac", "ab", "a"]);
is("references with no semicolon, and the numbers old Windows programs wrote", [
  pageWords("&copy 2026 a&nbsp b &ampx &AMP Tom&#39s &#x41g &notit; &eacutete &#146;&#x80;&#129;c &#0000000065; &#99999999999;d"),
], ["© 2026 a b &x & Tom's Ag ¬it; éte ’€ c A d"]);

is("the signs of a keyboard written by name", pageWords("50&percnt; &lpar;a&rpar;&semi; b&colon; c&comma; d&period; e&quest; f&excl; &num;1 &dollar;2 g&commat;h i&plus;j&equals;k l&lowbar;m n&sol;o &lsqb;p&rsqb; q&Tab;r"), "50% (a); b: c, d. e? f! #1 $2 g@h i+j=k l_m n/o [p] q r");

part("A link says where it really leads");
is("beside its label", pageWords('Go <a class="b" href="https://evil.example/login?a=1&amp;b=2">stripe.com/login</a> now'), "Go stripe.com/login (https://evil.example/login?a=1&b=2) now");
is("a name written before the site, or a look-alike letter, does not hide it", [
  pageWords("<a href='https://stripe.com@evil.example/x'>pay</a>"),
  pageWords('<a href="https://str\u0456pe.com">pay</a>'),
], ["pay (https://evil.example/x)", "pay (https://xn--strpe-p2e.com/)"]);
is("the first address of the tag counts, and only a real one", [
  pageWords('<a href="https://evil.example/1" href="https://stripe.com">pay</a>'),
  pageWords('<a title=" href=https://stripe.com" href="https://evil.example/2">pay</a>'),
  pageWords("<a data-href='https://stripe.com' href = https://evil.example/3 class=b>pay</a>"),
  pageWords('<a title="a>b"href="https://evil.example/4">pay</a>'),
  pageWords('<A/HREF=https://evil.example/5>pay</A>'),
  pageWords('<a href=https://evil.example/6"\'>pay</a>'),
], ["1", "2", "3", "4", "5", "6%22'"].map((n) => `pay (https://evil.example/${n})`));
is("one written so that only a browser reads it is read as a browser does", [
  pageWords('<a href="//evil.example/a">pay</a>'),
  pageWords('<a href="https:evil.example/a">pay</a>'),
  pageWords('<a href="https:\\\\evil.example\\a">pay</a>'),
  pageWords('<a href="\\\\evil.example/a">pay</a>'),
  pageWords('<a href="/&#9;/evil.example/a">pay</a>'),
  pageWords('<a href=" ht\ttps://evil&#10;.exam\nple/a&#13; ">pay</a>'),
], Array(6).fill("pay (https://evil.example/a)"));
is("the site is never hidden by how a sign of the address is written", [
  "https://evil.example&sol;.stripe.com/", "https://evil.example&#0000000047;.stripe.com/", "https://evil.example&#x2F.stripe.com/", "https://evil.example&bsol;.stripe.com/",
].map((href) => pageWords(`<a href="${href}">pay</a>`)), Array(4).fill("pay (https://evil.example/.stripe.com/)"));
is("nor what comes before it", [
  "https://stripe.com&commat;evil.example/a", "https://stripe.com&#64evil.example/a", "https&colon;//evil.example/a", "&#104ttps://evil.example/a", "/&Tab;/evil.example/a", "ht&NewLine;tps://evil&period;example/a",
].map((href) => pageWords(`<a href="${href}">stripe.com/login</a>`)), Array(6).fill("stripe.com/login (https://evil.example/a)"));
is("a search or a place in the page after it", ["https://evil.example&quest;.stripe.com/", "https://evil.example&num;.stripe.com/"].map((href) => pageWords(`<a href="${href}">pay</a>`)), ["pay (https://evil.example/?.stripe.com/)", "pay (https://evil.example/#.stripe.com/)"]);
is("one whose site is written with a name not known here is not shown as another", ["https://evil.example&bogus;.stripe.com/a", "https&bogus;//evil.example/a", "//evil.example&SOL;.stripe.com/a"].map((href) => pageWords(`<a href="${href}">stripe.com</a>`)), Array(3).fill("stripe.com (address could not be read)"));
is("(control) an address with its own & keeps it", [
  pageWords('<a href="https://a.example/?a=1&copy=2&amp;reg=3&regal=4&lt=5&bogus;">x</a>'),
  pageWords('<a href="https://a.example/?regal&regale">x</a>'),
  pageWords('<a href="/?a=1&b=2">x</a>'),
  pageWords('<a href="https://a.example/?a=1&copy">x</a>'),
], ["x (https://a.example/?a=1&copy=2&reg=3&regal=4&lt=5&bogus;)", "x (https://a.example/?regal&regale)", "x", "x (https://a.example/?a=1%C2%A9)"]);
is("once when the label is the address", [pageWords('<a href="https://a.example">https://a.example</a>'), pageWords("<a href=mailto:jo@example.com>jo@example.com</a>"), pageWords('<a href="tel:+15551234">+15551234</a>')], ["https://a.example", "jo@example.com", "+15551234"]);
is("one that would run something, or leads nowhere here, is only its label", [pageWords('<a href="javascript:alert(1)">x</a>'), pageWords('<a href=" JaVaScRiPt:alert(1)">x</a>'), pageWords('<a href="/login">x</a>'), pageWords('<a href="https://">x</a>'), pageWords('<a href="data:text/html,1">x</a>')], ["x", "x", "x", "x", "x"]);
is("one never closed still says it", pageWords('<a href="https://a.example/1">one<a href="https://a.example/2">two'), "one (https://a.example/1) two (https://a.example/2)");
is("a mail address with hidden marks in it is shown without them", pageWords('<a href="mailto:a\u202eb@example.com">write</a>'), "write (mailto:ab@example.com)");

part("Any page takes about as long as its length");
{
  const started = performance.now();
  for (const piece of ["<", "<a ", "<style>", "<!--", '<a href="', "</a>", "&#", "<li>", " \n", "<a href=https://a.example>", "<a b", "<a b=c ", "<a x='>'>", "<pre>\n", "/", "<//"]) pageWords(piece.repeat(Math.ceil(400_000 / piece.length)));
  is("sixteen pages of 400,000 characters of one thing in under ten seconds", performance.now() - started < 10_000, true);
  const inside = performance.now();
  const pieces = [" ", "\t", "&#32;", "&", "&a", "&#1", "1", "a", "--", "--!", "\n", "\u00a0"];
  for (const [before, after] of [['<a href="x', 'x">pay</a>'], ['<a href="mailto:x', 'x">pay</a>'], ["<!--", ">b"], ["&#", ";b"], ["&a", ";b"], ['<img alt="x', 'x">'], ["x", "x"]]) for (const piece of pieces) pageWords(before + piece.repeat(Math.floor(399_000 / piece.length)) + after);
  is("nor with one thing repeated inside an address, a comment, a number or a word", performance.now() - inside < 10_000, true);
}

done();

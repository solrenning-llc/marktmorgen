/**
 * Board #5285, row #2593 (Claude 5's LEVE on #2593, a Codex PR): #2593 took the "usually arrives within a minute"
 * promise out of the waitlist page, because sending an email proves only that the sender accepted it, never when it
 * reaches the inbox (VR item 2). The same promise stayed in the sibling copy outside its diff, in every language:
 * giving.ts expiredRecover, affiliates.ts sentBody, moved-purchases.ts openOne and openMany, and the studio sign-in
 * form. Claude 5's note on the same review: the Italian waitlist sentence said "Se non la trovi" (feminine) of "un
 * pulsante" (masculine).
 */
import { readFileSync } from "node:fs";
import { affiliatesWords } from "@/lib/buyer-words/affiliates";
import { givingWords } from "@/lib/buyer-words/giving";
import { movedPurchaseWords } from "@/lib/buyer-words/moved-purchases";
import { ordersWords } from "@/lib/buyer-words/orders";
import { thanksWords } from "@/lib/buyer-words/thanks";
import { LANGUAGE_CODES, type LanguageCode } from "@/lib/store-language";
import { done, is, part } from "./check";

const DEADLINE: Record<LanguageCode, RegExp> = {
  en: /minute/i,
  es: /minuto/i,
  fr: /minute/i,
  de: /minute/i,
  it: /minut/i,
  nl: /minu/i,
  pt: /minuto/i,
};
const STORE = "Harbor Kitchen";
const ORDERS = "https://marktmorgen.com/@harbor/orders";
const EMAIL = "reader@example.test";

part("No sibling copy promises when an email reaches the inbox");
for (const code of LANGUAGE_CODES) {
  const texts: [string, string][] = [
    ["giving.expiredRecover", givingWords(code).expiredRecover],
    ["affiliates.sentBody", affiliatesWords(code).sentBody(STORE)],
    ["moved.openOne", movedPurchaseWords(code).openOne(ORDERS, EMAIL)],
    ["moved.openMany", movedPurchaseWords(code).openMany(ORDERS, EMAIL)],
    // The page of a purchase for several, once its link is sent (the open finding on #5435).
    ["giving.groupNotices.sent", givingWords(code).groupNotices.sent.body],
    // The page a buyer lands on while the payment is still being read.
    ["thanks.checking", thanksWords(code).notices.checking.body],
    // The page a buyer reads after asking for the link to what they bought.
    ["orders.sentBody", ordersWords(code).sentBody(STORE)],
  ];
  for (const [name, text] of texts) {
    is(`${code} ${name}: no inbox deadline`, DEADLINE[code].test(text), false);
    is(`${code} ${name}: nothing left unfilled`, /undefined|NaN|\$\{|\[object/.test(text), false);
  }
  is(`${code} affiliates.sentBody: keeps the store and the spam guidance`, [affiliatesWords(code).sentBody(STORE).includes(STORE), /spam/i.test(affiliatesWords(code).sentBody(STORE))], [true, true]);
  is(`${code} moved: keeps the orders page and the address`, [ORDERS, EMAIL].every((part) => movedPurchaseWords(code).openOne(ORDERS, EMAIL).includes(part)), true);
}

part("The studio sign-in form keeps its spam guidance without a deadline");
const signin = readFileSync("components/signin-form.tsx", "utf8");
is("no 'within a minute'", /within a minute/i.test(signin), false);
is("still says where to look", signin.includes("Look in spam or promotions."), true);

part("The page templates a creator starts from keep it too");
const starters = readFileSync("lib/funnel-starters.ts", "utf8");
is("both say to look in spam, and neither says when the email arrives", [starters.split("If it is not there, look in your spam or promotions folder.").length - 1, /there in a/.test(starters)], [2, false]);

part("The Italian waitlist sentence agrees with 'un pulsante'");
const italian = givingWords("it").waitSentBody("The Bread Book", STORE);
is("'Se non lo trovi', not 'Se non la trovi'", [italian.includes("Se non lo trovi"), italian.includes("Se non la trovi")], [true, false]);

done();

import { readFileSync } from "node:fs";
import { membershipWords } from "@/lib/buyer-words/membership";
import { LANGUAGE_CODES, type LanguageCode } from "@/lib/store-language";
import { done, is, part } from "./check";

const EXPECTED_NOTE: Record<LanguageCode, string> = {
  en: "If that address has a membership with Harbor Kitchen, we try to email a link to it. It works for one hour. We say the same thing whether or not it does, so nobody can use this page to find out who is a member.",
  es: "Si esa dirección tiene una membresía en Harbor Kitchen, intentamos enviarle un enlace por email. Funciona durante una hora. Decimos lo mismo tanto si la tiene como si no, para que nadie pueda usar esta página para averiguar quién es miembro.",
  fr: `Si cette adresse a un abonnement chez Harbor Kitchen, nous essayons de lui envoyer un lien par e-mail. Il fonctionne pendant une heure. Nous affichons le même message dans tous les cas, pour que personne ne puisse utiliser cette page pour savoir qui est membre.`,
  de: "Wenn diese Adresse eine Mitgliedschaft bei Harbor Kitchen hat, versuchen wir, einen Link dorthin per E-Mail zu senden. Er funktioniert eine Stunde lang. Wir sagen dasselbe, ob das der Fall ist oder nicht, damit niemand mit dieser Seite herausfinden kann, wer Mitglied ist.",
  it: "Se quell'indirizzo ha un abbonamento con Harbor Kitchen, proviamo a inviare un link via email. Funziona per un'ora. Diciamo la stessa cosa in ogni caso, così nessuno può usare questa pagina per scoprire chi è membro.",
  nl: "Als dat adres een lidmaatschap bij Harbor Kitchen heeft, proberen we er per e-mail een link naartoe te sturen. Die werkt een uur. We zeggen hetzelfde, of dat nu zo is of niet, zodat niemand via deze pagina kan uitzoeken wie lid is.",
  pt: "Se esse endereço tiver uma subscrição com Harbor Kitchen, tentamos enviar-lhe uma ligação por email. Funciona durante uma hora. Dizemos o mesmo quer tenha quer não, para que ninguém possa usar esta página para descobrir quem é membro.",
};

const EXPECTED_SENT: Record<LanguageCode, string> = {
  en: "If that address has a membership with Harbor Kitchen, look in its inbox for a link from Harbor Kitchen via Marktmorgen. It can take a few minutes. If nothing comes, look in the spam folder, then ask again.",
  es: "Si esa dirección tiene una membresía en Harbor Kitchen, busca en su bandeja de entrada un enlace de Harbor Kitchen a través de Marktmorgen. Puede tardar unos minutos. Si no llega nada, mira en la carpeta de spam y vuelve a pedirlo.",
  fr: "Si cette adresse a un abonnement chez Harbor Kitchen, cherchez dans sa boîte de réception un lien de Harbor Kitchen via Marktmorgen. Cela peut prendre quelques minutes. Si rien n'arrive, regardez dans les spams, puis redemandez.",
  de: "Wenn diese Adresse eine Mitgliedschaft bei Harbor Kitchen hat, sehen Sie in ihrem Posteingang nach einem Link von Harbor Kitchen über Marktmorgen. Das kann einige Minuten dauern. Kommt nichts an, sehen Sie im Spam-Ordner nach und fragen Sie dann erneut.",
  it: "Se quell'indirizzo ha un abbonamento con Harbor Kitchen, cerca nella sua casella di posta un link di Harbor Kitchen tramite Marktmorgen. Può volerci qualche minuto. Se non arriva nulla, guarda nella cartella spam, poi chiedilo di nuovo.",
  nl: "Als dat adres een lidmaatschap bij Harbor Kitchen heeft, kijk dan in de inbox van dat adres voor een link van Harbor Kitchen via Marktmorgen. Dat kan een paar minuten duren. Komt er niets, kijk dan bij spam en vraag het opnieuw.",
  pt: "Se esse endereço tiver uma subscrição com Harbor Kitchen, procure na respetiva caixa de entrada uma ligação de Harbor Kitchen através da Marktmorgen. Pode demorar alguns minutos. Se não chegar nada, veja na pasta de spam e peça novamente.",
};

part("Membership-link copy describes an attempt without an inbox deadline");
is("all seven buyer languages remain present", LANGUAGE_CODES.length, 7);
for (const code of LANGUAGE_CODES) {
  const words = membershipWords(code);
  const note = words.linkNote("Harbor Kitchen", 1);
  const sent = words.sentBody("Harbor Kitchen");
  is(`${code}: renders the complete request note`, note, EXPECTED_NOTE[code]);
  is(`${code}: renders the complete sent status`, sent, EXPECTED_SENT[code]);
  is(`${code}: keeps the store and spam guidance`, [note.includes("Harbor Kitchen"), sent.includes("Harbor Kitchen"), /spam/i.test(sent)], [true, true, true]);
  is(`${code}: preserves the link lifetime`, words.linkNote("Harbor Kitchen", 2) !== note, true);
  is(`${code}: has no unresolved interpolation`, /undefined|NaN|\$\{|\[object/.test(`${note} ${sent}`), false);
}

const manage = readFileSync("lib/membership-manage.ts", "utf8");
is("an email not sent goes to the log, never to the answer (#5949)", manage.includes('const sent = await sendEmail') && manage.includes('if (!sent) throw new Error("the email was not sent");'), true);
is("the request path has no delivery-status event", /delivery(?:Status|Event|Receipt)/.test(manage), false);
done();

/** Exact, conditional buyer copy: no delivery or inbox deadline is promised. */
import { readFileSync } from "node:fs";
import { coursesWords } from "@/lib/buyer-words/courses";
import { LANGUAGE_CODES, type LanguageCode } from "@/lib/store-language";
import { done, is, part } from "./check";
const expected: Record<LanguageCode, string> = {
  "en": "If that address has access to this podcast, look in its inbox for a link to its feed. It can take a few minutes. If nothing comes, look in the spam folder, then ask again. If it still does not come, write to the creator.",
  "es": "Si esa dirección tiene acceso a este pódcast, busca en su bandeja de entrada un enlace a su feed. Puede tardar unos minutos. Si no llega nada, mira en la carpeta de spam y vuelve a pedirlo. Si sigue sin llegar, escribe al creador.",
  "fr": "Si cette adresse a accès à ce podcast, cherchez dans sa boîte de réception un lien vers son flux. Cela peut prendre quelques minutes. Si rien n'arrive, regardez dans les spams, puis redemandez. Si rien n'arrive toujours, écrivez au créateur.",
  "de": "Wenn diese Adresse Zugang zu diesem Podcast hat, sehen Sie in ihrem Posteingang nach einem Link zu ihrem Feed. Das kann einige Minuten dauern. Kommt nichts an, sehen Sie im Spam-Ordner nach und fragen Sie dann erneut. Kommt er dann immer noch nicht, schreiben Sie dem Ersteller.",
  "it": "Se quell'indirizzo ha accesso a questo podcast, cerca nella sua casella di posta un link al suo feed. Può volerci qualche minuto. Se non arriva nulla, guarda nella cartella spam, poi chiedilo di nuovo. Se ancora non arriva, scrivi al creatore.",
  "nl": "Als dat adres toegang heeft tot deze podcast, kijk dan in de inbox van dat adres voor een link naar de feed. Dat kan een paar minuten duren. Komt er niets, kijk dan bij spam en vraag het opnieuw. Komt hij dan nog niet, schrijf de maker.",
  "pt": "Se esse endereço tiver acesso a este podcast, procure na respetiva caixa de entrada uma ligação para o feed. Pode demorar alguns minutos. Se não chegar nada, veja na pasta de spam e peça novamente. Se continuar sem chegar, escreva ao criador."
};
part("Each language promises no email, and says what to do when none comes (#5949)");
for (const code of LANGUAGE_CODES) {
  is(`${code}: exact sentence, with no email promised`, coursesWords(code).podcastNotices.sent.body, expected[code]);
}
part("The sent result must not disclose access or certify inbox delivery");
const source = readFileSync("lib/podcast-access.ts", "utf8");
is("no access sends nothing, after the same answer", source.includes('if (!(await mayListen(store, product.id, raw))) return;'), true);
is("an email not sent goes to the log, never to the answer", source.includes('if (!sent) throw new Error("the email was not sent");'), true);
done();

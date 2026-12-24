/**
 * The question before a link sent to one address opens in a browser that is here as another (lib/pass-switch.ts), in
 * each language a store can speak. Browser-safe: plain data and small functions, nothing from the server.
 */
import { type LanguageCode, parseLanguage } from "@/lib/store-language";

export type PassSwitchWords = {
  title: string;
  /** Whose link it is, and who this browser is here now. */
  who: (store: string, link: string, here: string) => string;
  /** What opening it does. */
  what: (link: string) => string;
  open: (link: string) => string;
  stay: (here: string) => string;
};

const WORDS: Record<LanguageCode, PassSwitchWords> = {
  en: {
    title: "This link is for another email",
    who: (store, link, here) => `The link was sent to ${link}. In this browser, you are using ${store} as ${here}.`,
    what: (link) => `If you open it, this browser changes to ${link} at this store: you will see what that email bought, and what you do here will be under it. Open it only if that email is yours.`,
    open: (link) => `Change to ${link}`,
    stay: (here) => `Stay as ${here}`,
  },
  es: {
    title: "Este enlace es para otro correo",
    who: (store, link, here) => `El enlace se envió a ${link}. En este navegador usas ${store} como ${here}.`,
    what: (link) => `Si lo abres, este navegador pasa a ${link} en esta tienda: verás lo que compró ese correo, y lo que hagas aquí quedará a su nombre. Ábrelo solo si ese correo es tuyo.`,
    open: (link) => `Cambiar a ${link}`,
    stay: (here) => `Seguir como ${here}`,
  },
  fr: {
    title: "Ce lien est destiné à une autre adresse",
    who: (store, link, here) => `Le lien a été envoyé à ${link}. Dans ce navigateur, vous utilisez ${store} avec ${here}.`,
    what: (link) => `Si vous l'ouvrez, ce navigateur passe à ${link} dans cette boutique : vous verrez les achats de cette adresse, et ce que vous ferez ici sera à son nom. Ne l'ouvrez que si cette adresse est la vôtre.`,
    open: (link) => `Passer à ${link}`,
    stay: (here) => `Rester avec ${here}`,
  },
  de: {
    title: "Dieser Link ist für eine andere E-Mail-Adresse",
    who: (store, link, here) => `Der Link wurde an ${link} gesendet. In diesem Browser nutzen Sie ${store} als ${here}.`,
    what: (link) => `Wenn Sie ihn öffnen, wechselt dieser Browser in diesem Shop zu ${link}: Sie sehen, was mit dieser Adresse gekauft wurde, und was Sie hier tun, läuft unter ihr. Öffnen Sie ihn nur, wenn die Adresse Ihnen gehört.`,
    open: (link) => `Zu ${link} wechseln`,
    stay: (here) => `Bei ${here} bleiben`,
  },
  it: {
    title: "Questo link è per un'altra email",
    who: (store, link, here) => `Il link è stato inviato a ${link}. In questo browser usi ${store} come ${here}.`,
    what: (link) => `Se lo apri, questo browser passa a ${link} in questo negozio: vedrai gli acquisti di quell'email, e quello che farai qui sarà a suo nome. Aprilo solo se quell'email è tua.`,
    open: (link) => `Passa a ${link}`,
    stay: (here) => `Resta come ${here}`,
  },
  nl: {
    title: "Deze link is voor een ander e-mailadres",
    who: (store, link, here) => `De link is gestuurd naar ${link}. In deze browser gebruik je ${store} als ${here}.`,
    what: (link) => `Als je hem opent, stapt deze browser in deze winkel over op ${link}: je ziet wat met dat adres is gekocht, en wat je hier doet, staat op dat adres. Open hem alleen als dat adres van jou is.`,
    open: (link) => `Overstappen op ${link}`,
    stay: (here) => `Doorgaan als ${here}`,
  },
  pt: {
    title: "Esta ligação é para outro email",
    who: (store, link, here) => `A ligação foi enviada para ${link}. Neste navegador, usa ${store} como ${here}.`,
    what: (link) => `Se a abrir, este navegador passa para ${link} nesta loja: verá o que esse email comprou, e o que fizer aqui ficará em nome dele. Abra-a apenas se esse email for seu.`,
    open: (link) => `Mudar para ${link}`,
    stay: (here) => `Continuar como ${here}`,
  },
};

export const passSwitchWords = (language: unknown): PassSwitchWords => WORDS[parseLanguage(language)];

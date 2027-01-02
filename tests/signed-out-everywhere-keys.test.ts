/**
 * What the login page says to someone who just logged out of all devices (#4138, item 8).
 *
 * An API key is not a session, so it keeps working. The page that logs out the other devices said so; this one, where
 * "Log out of all devices" ends, said only that it was done, in a toast that goes by itself. Now both are in a box.
 */
import SignInPage from "@/app/signin/page";
import { answering } from "./security/next-headers";
import { done, is, part } from "./check";

async function main(): Promise<void> {
  answering(new Request("https://marktmorgen.com/signin", { headers: { host: "marktmorgen.com" } }));
  const shown = async (status: string) => {
    const tree = JSON.stringify(await SignInPage({ searchParams: Promise.resolve({ status }) }), (key, value: unknown) => (key.startsWith("_") || key === "type" ? undefined : value));
    return {
      box: tree.includes('notice notice-success mt-6'),
      done: tree.includes("You're logged out of all devices"),
      keys: tree.includes("API keys are not affected.") && tree.includes("until you log in and revoke the key in the API section of your studio"),
      toast: tree.includes('"param":"status"'),
      others: tree.includes("So this press could not log out your other devices."),
    };
  };

  part("Logged out of all devices");
  is("it is said, with what keeps working, in a box that stays", await shown("out-everywhere"), { box: true, done: true, keys: true, toast: false, others: false });

  part("Everything else as it was");
  is("a plain log out is still a toast, and says nothing of keys", await shown("out"), { box: false, done: false, keys: false, toast: true, others: false });
  const unknown = await shown("out-everywhere-unknown");
  is("not known to be done: never said as done", [unknown.done, unknown.box], [false, false]);
  const already = await shown("out-already");
  is("pressed where nobody was logged in: never said as done, and that this press could not log out the others", [already.done, already.box, already.others, already.toast], [false, false, true, false]);
  is("the page opened plainly says neither", await shown(""), { box: false, done: false, keys: false, toast: false, others: false });
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

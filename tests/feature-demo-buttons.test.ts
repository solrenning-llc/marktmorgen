/**
 * The two checkout previews on the feature pages each have a button that looks like it pays. Pressing it did nothing
 * at all. It now says that this is a preview, and what the button does on a real store, at the price it shows.
 */
import { BumpDemo, OptionsDemo, demoPressedWords } from "@/components/feature-demos";
import { done, is, part } from "./check";
import { find, mount, texts } from "./client-hooks";

type Press = { onSubmit: (event: { preventDefault: () => void }) => void };
type Change = { onChange: (event: { target: { checked: boolean } }) => void };

async function demo(component: unknown) {
  const view = await mount(component as never, {} as never);
  const said = () => texts(find(view.tree(), (n) => n.props?.role === "status")).join("");
  let stopped = 0;
  const press = async () => {
    (find(view.tree(), (n) => n.type === "form")[0].props as unknown as Press).onSubmit({ preventDefault: () => { stopped += 1; } });
    await view.settle();
  };
  const pick = async (at: number, checked = true) => {
    (find(view.tree(), (n) => n.type === "input")[at].props as unknown as Change).onChange({ target: { checked } });
    await view.settle();
  };
  const button = () => texts(find(view.tree(), (n) => n.type === "button")).join("").replace(/\s/g, "");
  return { said, press, pick, button, stopped: () => stopped };
}

async function main() {
  part("A product with several prices");
  const options = await demo(OptionsDemo);
  is("nothing is said before the button is pressed", options.said(), "");
  await options.press();
  is("then what it would do, at the price chosen, and nothing is sent", [options.said(), options.stopped()], [demoPressedWords(39), 1]);
  await options.pick(0);
  is("another choice clears it", options.said(), "");
  await options.press();
  is("and is said at its own price", options.said(), demoPressedWords(27));

  part("The box at checkout");
  const bump = await demo(BumpDemo);
  await bump.press();
  is("the product alone", [bump.said(), bump.button().includes("$39")], [demoPressedWords(39), true]);
  await bump.pick(2);
  is("the box clears it", bump.said(), "");
  await bump.press();
  is("with the box", [bump.said(), bump.button().includes("$43")], [demoPressedWords(43), true]);
  await bump.pick(1);
  is("paying in parts clears it", bump.said(), "");
  await bump.press();
  is("paid in parts, what is paid today", [bump.said(), bump.button()], [demoPressedWords(17, "today"), "StarttheplanwithRecipecards:$17today"]);
  done();
}
void main();

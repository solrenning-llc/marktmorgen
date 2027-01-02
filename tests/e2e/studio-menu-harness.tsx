/**
 * The studio's menu alone in a browser page, for tests/e2e/studio-menu-parts.mjs: the real component
 * (components/studio-menu.tsx) over a synthetic page long enough to scroll. No server, no store, no real person.
 */
import { createRoot } from "react-dom/client";
import { StudioMenu } from "@/components/studio-menu";
import { menuFor } from "@/lib/studio-menu";
import { type Role, can } from "@/lib/team-roles";

const page = window as unknown as Window & { draw: (role?: Role) => void };
const root = createRoot(document.getElementById("root")!);
page.draw = (role = "owner") =>
  root.render(
    <>
      <StudioMenu links={menuFor((permission) => can(role, permission), (segment) => `/studio${segment ? `/${segment}` : ""}?store=s1`)} />
      <main>
        {["products", "sales", "look", "numbers", "account"].map((id) => (
          <section key={id} id={id} style={{ height: 900 }}>
            <h2>{id}</h2>
            <button type="button">Save {id}</button>
          </section>
        ))}
      </main>
    </>,
  );
page.draw();

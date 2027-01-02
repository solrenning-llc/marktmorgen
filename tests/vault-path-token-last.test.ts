/**
 * A vault path carries a file's token only on its last piece (board #5285, row #4356: Codex L's and Codex X5's LOW on
 * #4356). vaultPath writes `vault/<folder>/<owner>/<16-hex token>-<name>`, and a stamped copy (lib/pdf-stamp.ts)
 * `vault/<folder>/stamped/<24 hex>/<24 hex>/<name>`: the "token-name" shape is a file's own last piece and nothing else.
 * isVaultPath accepted it on every piece after the folder. A short "token-name" is also a plain name (KEY_NAME_PATTERN
 * takes "-" and up to 120 characters), so the shape itself is refused before the last piece, whatever its length.
 *
 * Pure function; no Redis, no network.
 */
import { isVaultPath, readVaultPath } from "@/lib/vault-rules";
import { done, is, part } from "./check";

const FOLDER = "a".repeat(32);
const TOKEN = "0011223344556677";

part("The token-name shape is a file's own last piece only");
const LONG = "x".repeat(110); // a "token-name" piece of 127 characters: longer than any plain name
is("in the middle, under a plain last piece: refused", isVaultPath(`vault/${FOLDER}/${TOKEN}-${LONG}/notes.pdf`), false);
is("a short one, which is a plain name too: refused as well", isVaultPath(`vault/${FOLDER}/${TOKEN}-a/notes.pdf`), false);
is("as the owner piece of a four-piece path: refused", isVaultPath(`vault/${FOLDER}/${TOKEN}-${LONG}/${TOKEN}-other.pdf`), false);
is("in the middle of a copy's folder: refused", isVaultPath(`vault/${FOLDER}/stamped/${TOKEN}-${LONG}/${"b".repeat(24)}/My-Guide.pdf`), false);

is("and names no product, whose place it stands in", readVaultPath(`vault/${FOLDER}/${TOKEN}-a/${TOKEN}-other.pdf`), null);

part("Controls: what the store writes is still accepted");
is("a file, as vaultPath writes it", isVaultPath(`vault/${FOLDER}/82f9fc6354/${TOKEN}-My-Guide.pdf`), true);
is("a stamped copy, as lib/pdf-stamp.ts writes it", isVaultPath(`vault/${FOLDER}/stamped/${"a".repeat(24)}/${"b".repeat(24)}/My-Guide.pdf`), true);
is("a file whose name is the longest kept (120)", isVaultPath(`vault/${FOLDER}/82f9fc6354/${TOKEN}-${"x".repeat(120)}`), true);

is("which is read as the product's", readVaultPath(`vault/${FOLDER}/82f9fc6354/${TOKEN}-My-Guide.pdf`), { folder: FOLDER, ownerId: "82f9fc6354", name: "My-Guide.pdf" });

part("Everything else a store's path must be");
// A last piece longer than a plain name (120) is a file's own only with its whole token and the "-" after it.
is("a long last piece whose first 16 are no token", isVaultPath(`vault/${FOLDER}/82f9fc6354/${"z".repeat(16)}-${LONG}`), false);
is("a long last piece with another sign after its token", isVaultPath(`vault/${FOLDER}/82f9fc6354/${TOKEN}.${LONG}`), false);
is("another folder than the vault", isVaultPath(`files/${FOLDER}/82f9fc6354/${TOKEN}-My-Guide.pdf`), false);
is("a store's folder in no shape a folder has", isVaultPath(`vault/${FOLDER.slice(1)}/82f9fc6354/${TOKEN}-My-Guide.pdf`), false);
is("a file with no product's piece", isVaultPath(`vault/${FOLDER}/${TOKEN}-My-Guide.pdf`), false);
done();

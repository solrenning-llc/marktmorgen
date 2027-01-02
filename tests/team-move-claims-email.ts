/** Who tests/team-move-claims.test.ts is told an email was sent to: nothing leaves, and the rest of lib/email is as it is. */
export * from "../lib/email";

export const told: string[] = [];
export async function sendEmail(message: { to: string | string[] }): Promise<boolean> {
  told.push(...[message.to].flat());
  return true;
}

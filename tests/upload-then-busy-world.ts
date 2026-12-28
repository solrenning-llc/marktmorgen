/** A stand-in for lib/sold-file-upload in tests/upload-then-busy.test.ts: every file goes up, and is counted. */
export const world = { sent: 0 };
export async function uploadSoldFile(file: File): Promise<string> {
  world.sent += 1;
  return `stores/synthetic/${file.name}`;
}
export const uploadReason = () => "server_error";
export const uploadWords = () => null;

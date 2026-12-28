/** A private file of the store, handed out in pieces and counted, for tests/community-picture-head.test.ts. */
export const file = { pieces: [] as Uint8Array[], read: 0, stopped: false, type: "image/jpeg" };
export async function get() {
  let at = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const piece = file.pieces[at];
        if (!piece) return controller.close();
        at += 1;
        file.read += 1;
        controller.enqueue(piece);
      },
      cancel() {
        file.stopped = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { statusCode: 200, stream };
}
export async function head() {
  return { size: file.pieces.reduce((sum, piece) => sum + piece.length, 0), contentType: file.type };
}
export async function del() {}

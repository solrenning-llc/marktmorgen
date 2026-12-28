const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * Asks the studio to save, and asks again after a moment, three times at the most, while another change holds what it
 * saves ("busy"): for a save that comes after a file went up, which a creator should not send again because a save
 * elsewhere took a second (issue #5010). Any other answer is handed back at once.
 */
export async function askPatiently<A extends { ok?: boolean; error?: string }>(ask: () => Promise<A>): Promise<A> {
  for (let attempt = 0; ; attempt += 1) {
    const answer = await ask();
    if (answer.ok || answer.error !== "busy" || attempt >= 3) return answer;
    await pause(1_200);
  }
}

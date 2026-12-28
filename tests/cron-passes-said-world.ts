/**
 * Stand-ins for the passes of the reminders, courses and closing jobs, for tests/cron-passes-said.test.ts: each answers
 * an empty count, and one named in `world.fails` throws, so each route's own answer is what is tested. Synthetic only.
 */
export const world = { fails: new Set<string>(), ran: [] as string[] };
const pass = <T>(name: string, answer: T) => async (): Promise<T> => {
  world.ran.push(name);
  if (world.fails.has(name)) throw new Error("synthetic: Redis request timed out");
  return answer;
};
export const cronAllowed = async () => true;
export const isBillingConfigured = () => true;
export const isSenderConfigured = () => true;
export const sendReminders = pass("sendReminders", { trials: 0, renewals: 0 });
export const sendFailedPlanNotices = pass("sendFailedPlanNotices", 0);
export const runBreaks = pass("runBreaks", { told: 0, restarted: 0, failed: 0, dropped: 0 });
export const sendTrialNudges = pass("sendTrialNudges", 0);
export const sendDueReminders = pass("sendDueReminders", { sent: 0, skipped: 0 });
export const sendDripEmails = pass("sendDripEmails", { sent: 0 });
export const sweepTaskUploads = pass("sweepTaskUploads", [] as string[]);
export const sweepCommunityUploads = pass("sweepCommunityUploads", 0);
export const sweepSubmissions = pass("sweepSubmissions", 0);
export const settleSubmissionSlots = pass("settleSubmissionSlots", { settled: 0 });
export const noticeHeldStores = pass("noticeHeldStores", 0);
// Not a pass on main yet: the closing job runs it once drafts are given back at a release (lib/closing-holds.ts); unused until then.
export const draftsBack = pass("draftsBack", { on: 0, left: 0 });
export const releaseRestarted = pass("releaseRestarted", [] as { state: string }[]);
export const retryPlanUndos = pass("retryPlanUndos", { left: 0 });
export const finishPlanRefunds = pass("finishPlanRefunds", { left: 0 });
export const retryStoreForgets = pass("retryStoreForgets", { done: 0, failed: 0, gaveUp: 0, left: 0 });
export const closeEnded = pass("closeEnded", [] as { state: string }[]);
/** Only handed on by the routes to the passes above. */
export const storeForHandle = async () => null;
export const readCourse = async () => null;
export const deleteFile = async () => {};
export const tellStaysOpen = async () => {};

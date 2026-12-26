import { agreementsAllowed } from "@/lib/agreement-rules";
import { readFlowListRaw, readFlowListStrict } from "@/lib/flow-list";
import { changesWhatItDoes, dropFlowVersions, flowHistorySize, keepFlowVersion, keepFlowVersionOnce, payFlowHistory, readFlowVersions, versionedFlowIds } from "@/lib/flow-versions";
import { restoreBytes, restoreTryBytes } from "@/lib/flow-versions-rules";
import { FLOW_TRIGGERS, type FlowTrigger, LAYOUT_HOLD_START, MAX_FLOW_WAIT_HOURS } from "@/lib/flow-rules";
import { MAX_FLOWS, MAX_RETRIES_BY_YOU, MAX_STEPS, MAX_WAIT_DAYS_PER_STEP, RUN_KEEP_SECONDS, SES_PARKS_PER_RUN, SES_WAKE_PER_JOB, activeFlowLimit, dailyRunLimit, startableFlows } from "@/lib/flow-limits";
import { FIRST_DELAY_SECONDS, type WaitReason, looksUsed, nextTry, stopWaiting } from "@/lib/flow-retry";
import { allowanceWindow } from "@/lib/allowance-window";
import { END, afterIndex, checkRoutes, elseIndex } from "@/lib/flow-paths";
import { ANY_GEN, RUN_EVENT_BYTES, RUN_RECORD_CHARS, type Settled, admitRuns, claimAttempts, countRefused, genOf, leaseAndGenCommand, countRetry, countWaits, firstStepNeverQueued, forgetHeldCommand, giveBackRuns, holdRuns, forgetIndexCommand, forgetPersonCommands, noteRuns, openRuns, personOf, readRun, refuseRuns, releaseHold, runPeople, runStampCommand, settleAttempts, settleLeftIfRun, countSesParks } from "@/lib/flow-runs";
import { readTeam } from "@/lib/team";
import { can } from "@/lib/team-roles";
/**
 * Automatic sequences: emails that go out by themselves, a set time after
 * somebody joins the list, gets one of the creator's products, or is given a
 * label by another sequence. A step can also act instead of writing: give a
 * label, take one off, or start another sequence (lib/flow-rules.ts,
 * FlowAction), which is how one sequence hands somebody to the next.
 *
 * Each person goes through a sequence once. Every step is checked again just
 * before it is sent — the person must still be on the list, the sequence
 * still switched on, the step still there — so an unsubscribe, a pause or an
 * edit takes effect on the next email, not the one after. A sequence can end
 * early for somebody once they buy, and an email can go only to some of the
 * people in it (lib/flow-rules.ts); both are read at that same moment.
 *
 * From 17 October 2026 a sequence is a workflow: a step can branch (IF/ELSE,
 * forward only, lib/flow-paths.ts), a step can only wait or make a teammate
 * responsible for a deal, a workflow can end when somebody gets a label, and
 * it can start when somebody opens a course or leaves a checkout they agreed
 * to hear about. Every run keeps its history (lib/flow-runs.ts): each step
 * attempted, confirmed, failed or uncertain, and an uncertain one holds the
 * run instead of being repeated. The numbers that bound all this are in
 * lib/flow-limits.ts: steps, workflows, active workflows and runs a day.
 * New workflows are saved paused; switching one on is its own action.
 *
 *   nl:mail:flows:<listId>              the store's sequences (JSON)
 *   nl:mail:flowq                       steps due, scored by when
 *   nl:mail:enr:<flowId>:<address key>  who has started a sequence
 */
import { emitEvent } from "@/lib/webhooks";
import { hasPlaceholder } from "@/lib/mail-body";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { normaliseEmail } from "@/lib/auth";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor } from "@/lib/redis-reply";
import { DataRoomError, giveData, needData, takeData } from "@/lib/store-data";
import { contentRoomFor, dataBytes } from "@/lib/store-data-rules";
import { isMailable, leadsKey, mailable, parseContact } from "@/lib/contacts";
import { MAX_MAIL_BODY, MAX_SUBJECT, SENDER_WAIT_NOTE, giveBackToMonth, monthlyAllowance, sendTo, senderRoom, takeFromMonth } from "@/lib/mail";
import { isSesConfigured, sesReady } from "@/lib/ses";
import type { Store } from "@/lib/store";
import { hasProduct, idsOfKind } from "@/lib/catalog";
import { stepCampaign } from "@/lib/mail-links";
import {
  type FlowAction,
  type FlowGoal,
  type Otherwise,
  type StepCondition,
  cleanTag,
  goalClash,
  halfOf,
  holds,
  isCourseIf,
  readAction,
  readCondition,
  readGoal,
  readsEmailBefore,
  reached,
  sameLabel,
} from "@/lib/flow-rules";
import { changeLabels, readTags } from "@/lib/contacts";
import { type ActionContext } from "@/lib/flow-rules";
import { CrmDealReadUnavailable, CrmPersonGone, readGenerations, readDealExact, readFieldsWhole, readPipelines, readStages, readDeals, setValue, writeDeal, writeDealOver } from "@/lib/crm";
import { type Held, holdLock, releaseLock, takeLock } from "@/lib/redis-lock";
import { type Deal, allStages, newCrmId, pipelineOf } from "@/lib/crm-rules";
import { personKey } from "@/lib/person-key";
import { readForm } from "@/lib/form-store";
import { NIMBUS_FROM, isSenderConfigured, sendEmail } from "@/lib/email";
import { SITE_URL } from "@/lib/site-url";
import { usedLinkIn } from "@/lib/mail-clicks";
import { ERASURE_SECONDS } from "@/lib/waitlist";
import { courseProgress } from "@/lib/learn";
// As a namespace, so it never clashes with a named import of the same helpers elsewhere in this file.
import * as exactReply from "@/lib/redis-reply";

export { MAX_FLOWS, MAX_STEPS };
export const MAX_DELAY_HOURS = MAX_FLOW_WAIT_HOURS;
export const MAX_FLOW_NAME = 80;

export type FlowStep = {
  id: string;
  delayHours: number;
  /** An email's subject and words; both empty on a step that acts instead (`action`). */
  subject: string;
  body: string;
  /** Instead of an email: a label given or taken off, or another sequence started. */
  action?: FlowAction;
  /** Sent only to those this holds for (lib/flow-rules.ts); absent for everyone. */
  when?: StepCondition;
  /** For those it does not hold for: skip to the next email, leave the sequence, or jump to `jump`. */
  otherwise?: Otherwise;
  /** The later step those it does not hold for go to, when `otherwise` is "jump" (lib/flow-paths.ts). */
  jump?: string;
  /** After this step: a later step to go to, or "end". Absent for the next step in the list. */
  next?: string;
};
export type Flow = {
  id: string;
  name: string;
  /**
   * "joined": agreed to hear from the creator; "product": got or bought one
   * product; "bought": paid for anything at all, the first time they do;
   * "tagged": a step of a sequence gave them the label `tag`; "finished":
   * did every lesson of the course `productId` is (added 12 October 2026,
   * lib/course-finish.ts); "form": sent the store's form `formId` with their
   * address in it, while on the list (added 13 October 2026); "started":
   * opened the course `productId` is for the first time; "abandoned": left a
   * checkout of `productId` unpaid after agreeing, on Stripe's page, to hear
   * from the creator, while also on the list (both added 17 October 2026);
   * "stage": the store's team made or moved a deal with their address into
   * the stage `stageId` of one of its pipelines (added 17 October 2026,
   * lib/deal-stage-trigger.ts), while they are on the list and agreed to
   * hear from the creator; "signed": signed a proposal or an agreement of
   * the store's, with the address it was sent to (635 [GL3], added 2 November
   * 2026, lib/agreement-flow-trigger.ts), while they are on the list and
   * agreed to hear from the creator; "paid_request": paid one of the store's
   * payment requests, sent to their address (635 [GL3], lib/payment-flow-
   * trigger.ts), while they are on the list and agreed to hear from the
   * creator.
   */
  trigger: FlowTrigger;
  productId: string | null;
  /** The label that starts it, for "tagged". */
  tag?: string;
  /** The deal stage that starts it, for "stage": at most one workflow a stage (saveFlow). */
  stageId?: string;
  /** The form that starts it, for "form" (lib/forms.ts). */
  formId?: string;
  /**
   * For "form" on a quiz: only those who got this result start it (added 17
   * October 2026, for scored quizzes and results alike). Absent for everyone
   * who sends the form.
   */
  formOutcome?: string;
  steps: FlowStep[];
  active: boolean;
  createdAt: number;
  /**
   * When a save last changed the steps' places (one added in between, removed or moved; positionsChanged), in
   * seconds. People wait in the queue by a step's position, so anyone queued before this moment may now be at a
   * different step: they are held for the creator instead of being sent anything (sendDueSteps). Words, delays or a
   * step added at the end change no place and leave it as it was. Absent until the first such save.
   */
  layoutAt?: number;
  /**
   * Made from emails that had already gone out (lib/mail-reuse.ts, "Keep
   * sending it"), which is how the next one kept finds the sequence to join.
   * It changes nothing about how the sequence is sent, and it stays through
   * an edit in the studio.
   */
  kept?: boolean;
  /**
   * One of the two sequences written for the creator and left switched off
   * (lib/mail-starters.ts). Says where it came from; changes nothing about
   * how it is sent, and stays through an edit.
   */
  starter?: "welcome" | "bought";
  /** Ends for anyone who gets this product, or has bought anything (lib/flow-rules.ts). */
  goal?: FlowGoal;
};

const QUEUE = "nl:mail:flowq";
/**
 * Steps taken off the queue by a run, until it has sent or put them back. A
 * run stopped mid-way (a timeout, an error) leaves them here, and the next run
 * returns those whose time is up to the queue, so no contact is dropped.
 */
const LEASE = "nl:mail:flowq:lease";
export const LEASE_SECONDS = 15 * 60;
/**
 * Steps waiting only for room at Amazon SES stay in the queue at this score
 * plus the earliest time they may be woken (waitOrStop): far beyond any real
 * time, so no job takes them by time and they cost nothing while they wait.
 * Being in the queue, everything that removes a person from it (a stop step,
 * an erasure, a deleted workflow) removes them there too. wakeSesWaits brings
 * them back to now when Amazon's room is confirmed.
 */
const SES_PARK_SCORE = 100_000_000_000;

/**
 * Wakes steps parked for Amazon SES room: only when there are some, and only
 * as many as Amazon's confirmed room for list email, at most SES_WAKE_PER_JOB,
 * the longest waiting first. A woken step is only moved to now (XX: one taken
 * out meanwhile is not put back), and its try is an ordinary one: with room
 * gone again in between, it is parked again, never stopped.
 */
async function wakeSesWaits(nowSeconds: number): Promise<void> {
  const [found] = await redisPipeline([["ZRANGEBYSCORE", QUEUE, SES_PARK_SCORE, SES_PARK_SCORE + nowSeconds, "LIMIT", 0, SES_WAKE_PER_JOB]]);
  const parked = Array.isArray(found) ? found.filter((m): m is string => typeof m === "string") : [];
  if (!parked.length) return;
  const room = await senderRoom(true);
  if (!(room >= 1)) return;
  const woken = parked.slice(0, Math.min(parked.length, Math.floor(Math.min(room, SES_WAKE_PER_JOB))));
  await redisPipeline(woken.map((member) => ["ZADD", QUEUE, "XX", nowSeconds, member]));
}
/**
 * Moves each member from one sorted set to another, at a score, in one step (CX-123 rule 24): a member is written to
 * KEYS[2] only by whoever took it off KEYS[1], and the answer is 1 or 0 for each, in order. Taking due runs off the
 * queue into the lease, and putting them back, never leaves a run in neither: a reply lost after it ran leaves the run
 * moved, where the next run's orphan pass (or the queue itself) finds it.
 */
export const FLOW_MOVE = `-- marktmorgen:flow-move:v1
local out = {}
for i = 2, #ARGV do
  if redis.call('ZREM', KEYS[1], ARGV[i]) == 1 then
    redis.call('ZADD', KEYS[2], ARGV[1], ARGV[i])
    out[#out + 1] = 1
  else
    out[#out + 1] = 0
  end
end
return out`;

/** Moves `members` from `from` to `to` at `score`: true for each one this call moved. An answer of another shape throws. */
async function moveMembers(from: string, to: string, score: number, members: string[]): Promise<boolean[]> {
  if (!members.length) return [];
  const reply = repliesFor(await redisPipeline([["EVAL", FLOW_MOVE, 2, from, to, score, ...members]]), 1);
  const moved = reply?.[0];
  if (!Array.isArray(moved) || moved.length !== members.length) throw new UnknownReplyError("a move in the sequence queue");
  return moved.map((value) => {
    const n = countOf(value);
    if (n !== 0 && n !== 1) throw new UnknownReplyError("a move in the sequence queue");
    return n === 1;
  });
}

/**
 * Puts this take's own lease entries back on the queue, in one step: each member of ARGV[3..] is moved from KEYS[1]
 * (the lease) to KEYS[2] (the queue, at ARGV[2]) only while it is held at the score this run's take wrote (ARGV[1],
 * leaseScore), never one a later run took over (Codex G2, #2287), and never left in neither (CX-123 rule 24, as
 * FLOW_MOVE). The answer: 1 or 0 for each member, in order.
 */
export const FLOW_MOVE_OWN = `-- marktmorgen:flow-move-own:v1
local out = {}
for i = 3, #ARGV do
  local held = redis.call('ZSCORE', KEYS[1], ARGV[i])
  if held and tonumber(held) == tonumber(ARGV[1]) then
    redis.call('ZREM', KEYS[1], ARGV[i])
    redis.call('ZADD', KEYS[2], ARGV[2], ARGV[i])
    out[#out + 1] = 1
  else
    out[#out + 1] = 0
  end
end
return out`;

/** Moves this take's own `members` from the lease back to the queue at `at` (FLOW_MOVE_OWN). An answer of another shape throws. */
async function moveOwnBack(take: number, at: number, members: string[]): Promise<boolean[]> {
  if (!members.length) return [];
  const reply = repliesFor(await redisPipeline([["EVAL", FLOW_MOVE_OWN, 2, LEASE, QUEUE, String(take), at, ...members]]), 1);
  const moved = reply?.[0];
  if (!Array.isArray(moved) || moved.length !== members.length) throw new UnknownReplyError("a move back in the sequence queue");
  return moved.map((value) => {
    const n = countOf(value);
    if (n !== 0 && n !== 1) throw new UnknownReplyError("a move back in the sequence queue");
    return n === 1;
  });
}

/**
 * The score one take of the queue writes in the lease: its time up, plus a fraction of a second drawn for that take
 * alone (k/2^21, kept exactly at this size of number). A write checked at it (lib/crm.ts, setValue's lease) is this
 * take's only: the same entry taken again by a later run, after a deletion took it from this one and the person came
 * back, has another score (Codex G2, #2287).
 */
export function leaseScore(now: number): number {
  return now + LEASE_SECONDS + randomInt(1, 2 ** 20) / 2 ** 21;
}
/**
 * Queues a run's next attempt only while this step's lease entry is still there at the score this run's take wrote
 * (leaseScore), in one command: a stop step of another workflow removes that entry (act, "stop"), and a later run that
 * took the same entry again wrote its own score, and then nothing of this run is queued again (Codex G2, #2287: an
 * old run went on with the steps of the run that took over). KEYS: the lease, the queue; ARGV: the lease member, the
 * queue score, the queue member, the take's score. 1 when queued, 0 when the run was taken out or taken over.
 */
const QUEUE_IF_LEASED = `-- marktmorgen:flow-queue-if-leased:v2
local held = redis.call('ZSCORE', KEYS[1], ARGV[1])
if held and tonumber(held) == tonumber(ARGV[4]) then
  redis.call('ZADD', KEYS[2], ARGV[2], ARGV[3])
  return 1
end
return 0`;

/**
 * Takes this run's own lease entries away: each member of ARGV[2..] only while it is held at the score this run's take
 * wrote (ARGV[1]), never one a later run took over. KEYS: the lease. The answer: 1 or 0 for each member, in order.
 */
const DROP_OWN_LEASES = `-- marktmorgen:flow-lease-drop-own:v1
local out = {}
for i = 2, #ARGV do
  local held = redis.call('ZSCORE', KEYS[1], ARGV[i])
  if held and tonumber(held) == tonumber(ARGV[1]) then
    redis.call('ZREM', KEYS[1], ARGV[i])
    out[#out + 1] = 1
  else
    out[#out + 1] = 0
  end
end
return out`;

/** Who of `emails` this take of `group` still holds at its own score; nobody when the answer is not exact. */
async function stillHeld(group: string, emails: string[], score: number): Promise<string[]> {
  if (!emails.length) return [];
  const reply: unknown = await redisPipeline(emails.map((email) => ["ZSCORE", LEASE, `${group}|${email}`])).catch(() => null);
  if (!Array.isArray(reply) || reply.length !== emails.length) return [];
  return emails.filter((_, i) => (typeof reply[i] === "string" || typeof reply[i] === "number") && Number(reply[i]) === score);
}

/** Which of `members` this take held and took away (DROP_OWN_LEASES); none when the answer is not exactly one 0 or 1 each. */
async function dropOwnLeases(members: string[], score: number): Promise<boolean[]> {
  if (!members.length) return [];
  const reply: unknown = await redisPipeline([["EVAL", DROP_OWN_LEASES, 1, LEASE, String(score), ...members]]);
  const answer = Array.isArray(reply) && reply.length === 1 ? reply[0] : undefined;
  if (!Array.isArray(answer) || answer.length !== members.length || answer.some((one) => one !== 0 && one !== 1)) return members.map(() => false);
  return answer.map((one) => one === 1);
}
const flowsKey = (listId: string) => `nl:mail:flows:${listId}`;
const enrolledKey = (flowId: string, email: string) =>
  `nl:mail:enr:${flowId}:${createHash("sha256").update(`nimbus-flow:${normaliseEmail(email)}`).digest("hex").slice(0, 32)}`;
const statsKey = (flowId: string) => `nl:mail:flowstats:${flowId}`;
/** A person's start of a sequence, kept 400 days once it is queued (FLOW_QUEUED). */
const ENROLLED_KEEP_SECONDS = 400 * 86_400;
/** A start claimed and not yet queued: it lapses within the hour if it never is, so a failed start is never lost for 400 days. */
const PENDING_START = "pending";
const PENDING_START_SECONDS = 3_600;
/**
 * Queues the first step of each claimed start and keeps its claim 400 days, in one step: a claim still pending for
 * this start (ARGV[3]) is turned into the mark; one that is gone (erased meanwhile) is neither queued nor recreated.
 * KEYS: the queue, the sequence's stats, then each person's claim; ARGV: the step's time, the mark's lifetime, the
 * pending value, then each queue member. Answers how many were queued.
 */
const FLOW_QUEUED = `-- marktmorgen:flow-queued:v1
local queued = 0
for i = 3, #KEYS do
  if redis.call('GET', KEYS[i]) == ARGV[3] then
    redis.call('SET', KEYS[i], '1', 'EX', ARGV[2])
    redis.call('ZADD', KEYS[1], ARGV[1], ARGV[i + 1])
    queued = queued + 1
  end
end
if queued > 0 then redis.call('HINCRBY', KEYS[2], 'started', queued) end
return queued`;
export const FLOW_ID = /^[0-9a-f]{16}$/;

const newId = () => randomBytes(8).toString("hex");

function cleanStep(raw: unknown, known: (productId: string) => boolean, isFlow: (flowId: string) => boolean, isCourse: (productId: string) => boolean, ctx: ActionContext = {}): FlowStep | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const delay = Number(value.delayHours);
  const action = readAction(value.action, isFlow, ctx);
  if (action === "bad") return null;
  // A step that acts writes nothing: whatever words came with it are not kept.
  const subject = action ? "" : typeof value.subject === "string" ? value.subject.replace(/\s+/g, " ").trim().slice(0, MAX_SUBJECT) : "";
  const body = action ? "" : typeof value.body === "string" ? value.body.replace(/\r\n?/g, "\n").trim().slice(0, MAX_MAIL_BODY) : "";
  if (!Number.isInteger(delay) || delay < 0 || delay > MAX_DELAY_HOURS || (!action && (!subject || !body))) return null;
  const when = readCondition(value.when, known, isCourse);
  if (when === "bad") return null;
  const step: FlowStep = { id: typeof value.id === "string" && FLOW_ID.test(value.id) ? value.id : newId(), delayHours: delay, subject, body, ...(action ? { action } : {}) };
  if (when) {
    step.when = when;
    step.otherwise = value.otherwise === "end" ? "end" : value.otherwise === "jump" ? "jump" : "skip";
    // Where a jump goes is checked against the whole workflow once every step is read (checkRoutes).
    if (step.otherwise === "jump") step.jump = typeof value.jump === "string" ? value.jump : "";
  }
  if (value.next !== undefined && value.next !== null && value.next !== "") {
    if (typeof value.next !== "string" || (value.next !== END && !FLOW_ID.test(value.next))) return null;
    step.next = value.next;
  }
  return step;
}

/** How many bytes the store's sequences hold, before they are read (lib/mcp-tools.ts, emailsTool); null when it did not come back. */
export async function flowsBytes(listId: string | null): Promise<number | null> {
  if (!listId || !isRedisConfigured()) return 0;
  // Exactly one whole number from zero up (a list with none is 0); anything else did not come back (CX-123 rule 24).
  const reply = exactReply.repliesFor(await redisPipeline([["STRLEN", flowsKey(listId)]]), 1);
  return reply ? exactReply.countOf(reply[0]) : null;
}

/**
 * The store's workflows, read exactly (CX-123 rule 24): none only when Redis says nil. A reply missing, extra, of
 * another type or not a list of workflows throws UnknownReplyError, never "no workflows": a closed store's erasure
 * (lib/closed-store-data.ts marksOf) and a person's copy (lib/person-copy.ts) must not go on without them. Callers
 * that can do without (data-recount, buyer-profile, checkout-sweep) catch it themselves.
 */
export async function readFlows(listId: string | null): Promise<Flow[]> {
  if (!listId || !isRedisConfigured()) return [];
  return readFlowsExact(listId);
}


/**
 * The store's workflows for the sender (sendDueSteps): none only when Redis says exactly nil; a reply that is missing
 * or of another shape, a string that is not a JSON list, or a list with any element that is not a workflow, throws, so
 * the due batch goes back in the queue for a later run instead of being dropped (CX-123 rule 24; a garbled '{', '{}'
 * or '[1]' is unknown, not "no workflows" or "this workflow is gone": #2861).
 */
async function readFlowsExact(listId: string): Promise<Flow[]> {
  const reply = repliesFor(await redisPipeline([["GET", flowsKey(listId)]]), 1);
  if (!reply || (reply[0] !== null && typeof reply[0] !== "string")) throw new UnknownReplyError("the store's workflows");
  if (reply[0] === null) return [];
  let list: unknown;
  try {
    list = JSON.parse(reply[0]);
  } catch {
    throw new UnknownReplyError("the store's workflows");
  }
  if (!Array.isArray(list) || !list.every(isFlowShape)) throw new UnknownReplyError("the store's workflows");
  return list as Flow[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A workflow as writeFlows stores it: a string id, a boolean active and a list of steps that are each an object. */
const isFlowShape = (value: unknown): boolean =>
  isRecord(value) && typeof value.id === "string" && typeof value.active === "boolean" && Array.isArray(value.steps) && value.steps.every(isRecord);

export class FlowWriteUnconfirmed extends Error {
  constructor() {
    super("Sequence write could not be confirmed");
    this.name = "FlowWriteUnconfirmed";
  }
}

/**
 * Writes the store's workflows, after taking their room in the store's data
 * room (DataRoomError when they do not fit; shorter ones give it back).
 */
/**
 * Writes the store's workflows only over the text they were read from
 * (`expected`, null for none yet): 1 when written, 0 when they changed in
 * between, so nothing is written over a change made meanwhile (a pause, a
 * save, a removal; Codex G2 on #1927). What they were read as is sent as its
 * SHA-1 (ARGV[2]), never as a second copy of them, so a save moves what it
 * moved before (Claude 5 on #1927). Modelled by lib/redis-memory.ts.
 */
export const WRITE_FLOWS_IF = `-- marktmorgen:flows-write-if:v2
local now = redis.call('GET', KEYS[1])
if ARGV[1] == '0' then
  if now then return 0 end
elseif not now or redis.sha1hex(now) ~= ARGV[2] then
  return 0
end
redis.call('SET', KEYS[1], ARGV[3])
return 1`;

/**
 * Three saves in a row lost to other changes of the same workflows: nothing was written (Claude 1 cloud's LOW 2 on
 * #1927). A FlowWriteUnconfirmed, so every caller that handles one is unchanged; the mail route says it as busy.
 */
export class FlowsBusy extends FlowWriteUnconfirmed {
  constructor() {
    super();
    this.message = "The workflows kept changing while this was being saved; nothing was saved";
    this.name = "FlowsBusy";
  }
}

/** Runs WRITE_FLOWS_IF: true when written, false when the list was no longer `expected`; an answer not known throws. */
async function replaceFlows(listId: string, json: string, expected: string | null): Promise<boolean> {
  let replies: unknown;
  try {
    replies = await redisPipeline([["EVAL", WRITE_FLOWS_IF, 1, flowsKey(listId), expected === null ? "0" : "1", expected === null ? "" : createHash("sha1").update(expected, "utf8").digest("hex"), json]]);
  } catch {
    throw new FlowWriteUnconfirmed();
  }
  if (!Array.isArray(replies) || replies.length !== 1 || (replies[0] !== 0 && replies[0] !== 1)) throw new FlowWriteUnconfirmed();
  return replies[0] === 1;
}

/** The workflows changed between their read and this write: nothing was written. */
class FlowsChanged extends Error {
  constructor() {
    super("The workflows changed while this was being saved");
    this.name = "FlowsChanged";
  }
}

async function writeFlows(store: Store, listId: string, flows: Flow[], expected: string | null): Promise<void> {
  const json = JSON.stringify(flows);
  const bytes = dataBytes([json], 1 + flows.length);
  // The room only grows before the write and only shrinks once the write is confirmed: a write refused or not known
  // never leaves it below what is kept (Claude 5 on #1927).
  const before = expected === null ? 0 : dataBytes([expected], 1 + keptFlowCount(expected));
  // The room is only ever moved by what this write changes, from the exact text it replaces (WRITE_FLOWS_IF checks
  // it), never set: changes add up whatever order they land in, so a second save written and counted between this
  // write and its room is never counted short (Claude 4 on #1927), and a save alone is counted once.
  const grows = Math.max(0, bytes - before);
  if (grows > 0) await needData(store, [{ slot: "wf:defs", bytes: grows }]);
  if (!(await replaceFlows(listId, json, expected))) {
    // Nothing was written: only what this write took is given back; what the other change kept stays counted by it.
    if (grows > 0) await giveData(store, [{ slot: "wf:defs", bytes: grows }]);
    throw new FlowsChanged();
  }
  // Confirmed: it replaced exactly what was read, so what it freed is given back (never throws; left counted if not).
  if (before > bytes) await giveData(store, [{ slot: "wf:defs", bytes: before - bytes }]);
}

/** How many workflows a kept list holds, for its room; one that cannot be read counts none. */
function keptFlowCount(raw: string): number {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.length : 0;
  } catch {
    return 0;
  }
}

/** Runs a change of the workflows again, read afresh, when they changed under it; past three tries it is unconfirmed. */
async function changing<T>(run: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof FlowsChanged)) throw error;
      if (tries >= 3) throw new FlowsBusy();
    }
  }
}

const starterOf = (raw: unknown): Flow["starter"] => (raw === "welcome" || raw === "bought" ? raw : undefined);

export type FlowResult =
  // `kept`, when putting a version back: whether the version it replaced was kept (false when nothing changed).
  | { ok: true; flows: Flow[]; kept?: boolean }
  | { ok: false; reason: "name" | "trigger" | "product" | "tag" | "form" | "steps" | "step" | "route" | "goal" | "too_many" | "active_limit" | "unknown" | "setup" | "plan" | "placeholder" | "stage" | "stage_taken" | "signed_taken" | "paid_request_taken" | "history_room" | "history_unconfirmed" };

/**
 * Adds a sequence, or replaces one with the same id. Checked whole every time.
 * A new one is saved paused unless the caller is an explicit "switch it on"
 * (`activate`, as "Keep sending it" is); an existing one keeps the on or off
 * the creator chose in the editor. Either way, switching on counts against
 * the plan's number of active workflows (lib/flow-limits.ts).
 */
/**
 * Whether a save changed the place of a step someone may be waiting at: a position both versions have now holds
 * another step (one added in between, removed or moved). Words, delays, conditions or steps added at the end keep
 * every place; a step taken off the end leaves no one at a place that holds another step (that run ends, as before).
 */
/**
 * The mark a save that moves places gives the workflow (Flow.layoutAt): strictly after the second it is saved in, and
 * strictly after the mark before it. A list read before this save was read in this second or earlier, so every run
 * stamped from it is below the mark and held, even in the save's own second; two saves in one second stay in order
 * (Codex N1 and X6 on #4539: whole seconds alone let a step queued in the save's second compare equal).
 */
export function nextLayoutAt(flow: Pick<Flow, "layoutAt">, nowSeconds: number): number {
  return Math.max(nowSeconds + 1, (typeof flow.layoutAt === "number" ? flow.layoutAt : 0) + 1);
}

/**
 * The stamp for a run whose step was chosen from this workflow as read: the moment read, or the workflow's own layout
 * mark when that is later, since a run chosen from a list that already holds the mark is on the new places. Somebody
 * started or sent on right after a save (the mark may be a second or more ahead) is then not held for nothing.
 * The stamp is also the run's shown time (updatedAt, and startedAt at the start), so right after several saves that
 * move places within one second it can read up to that many seconds ahead (Claude 5, LOW on #4539).
 */
export function layoutStamp(flow: Pick<Flow, "layoutAt">, seconds: number): number {
  return Math.max(seconds, typeof flow.layoutAt === "number" ? flow.layoutAt : 0);
}

export function positionsChanged(before: readonly Pick<FlowStep, "id">[], after: readonly Pick<FlowStep, "id">[]): boolean {
  const n = Math.min(before.length, after.length);
  for (let i = 0; i < n; i += 1) if (before[i].id !== after[i].id) return true;
  return false;
}

export async function saveFlow(store: Store, raw: Record<string, unknown>, opts: SaveOptions = {}): Promise<FlowResult> {
  let tries = 0;
  return changing(async () => {
    // A try again reads and writes everything again: putting a version back pays for it first (`again`).
    if (tries++ > 0 && opts.again) await opts.again();
    return saveFlowOnce(store, raw, opts);
  });
}

/**
 * `activate`: a new one is switched on. `restoring`: putting back an earlier
 * version (restoreFlowVersion): the workflow keeps the on or off it has as it
 * is written, read in the same step as the write, never one read before; and
 * the version it replaces is kept first, or nothing is put back (Codex G2 on
 * #1927), so the undo the studio promises is always there. `again`: what a
 * try again after the workflows changed under it costs is taken first
 * (restoreFlowVersion; Claude 5 on #1927).
 */
type SaveOptions = { activate?: boolean; restoring?: boolean; again?: () => Promise<void> };

async function saveFlowOnce(store: Store, raw: Record<string, unknown>, opts: SaveOptions): Promise<FlowResult> {
  if (monthlyAllowance(store) === 0) return { ok: false, reason: "plan" };
  if (!store.listId || !store.mail) return { ok: false, reason: "setup" };
  const name = typeof raw.name === "string" ? raw.name.replace(/\s+/g, " ").trim().slice(0, MAX_FLOW_NAME) : "";
  if (!name) return { ok: false, reason: "name" };
  const trigger = FLOW_TRIGGERS.find((t) => t === raw.trigger) ?? null;
  if (!trigger) return { ok: false, reason: "trigger" };
  const courses = new Set(idsOfKind(store, "course"));
  const isCourse = (id: string) => courses.has(id);
  const aboutProduct = trigger === "product" || trigger === "finished" || trigger === "started" || trigger === "abandoned";
  const productId = aboutProduct && typeof raw.productId === "string" ? raw.productId : null;
  if ((trigger === "product" || trigger === "abandoned") && !(productId && hasProduct(store, productId))) return { ok: false, reason: "product" };
  // Finishing and opening are things only a course can be done to.
  if ((trigger === "finished" || trigger === "started") && !(productId && hasProduct(store, productId) && isCourse(productId))) return { ok: false, reason: "product" };
  const tag = trigger === "tagged" ? cleanTag(raw.tag) : "";
  if (trigger === "tagged" && !tag) return { ok: false, reason: "tag" };
  // A form of the store's own that asks for an address: without one, nobody it starts could be written to.
  const formId = trigger === "form" && typeof raw.formId === "string" ? raw.formId : "";
  if (trigger === "form") {
    const form = formId ? await readForm(store.statsId, formId).catch(() => null) : null;
    if (!form || !form.fields.some((f) => f.type === "email")) return { ok: false, reason: "form" };
    // One of the quiz's own results, or everyone who sends it.
    if (typeof raw.formOutcome === "string" && raw.formOutcome && !form.outcomes.some((o) => o.id === raw.formOutcome)) return { ok: false, reason: "form" };
  }
  const formOutcome = trigger === "form" && typeof raw.formOutcome === "string" ? raw.formOutcome : "";
  // The store's fields and stages, for a step that sets one or moves a deal (lib/crm.ts).
  // Both exactly as saved: unknown ones throw CrmSchemaReadUnavailable, never "none" or the defaults (CX-123 rule 30).
  const [crmFields, stages] = await Promise.all([readFieldsWhole(store.statsId), readStages(store.statsId)]);
  // A stage of one of the store's pipelines; one workflow a stage, so a deal entering it starts one run at the most.
  const stageId = trigger === "stage" && typeof raw.stageId === "string" ? raw.stageId : "";
  if (trigger === "stage" && !stages.some((st) => st.id === stageId)) return { ok: false, reason: "stage" };
  // Every plan with workflows has proposals and agreements today; kept so a workflow that could never start is never saved if that changes.
  if (trigger === "signed" && !agreementsAllowed(store)) return { ok: false, reason: "plan" };
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  // Who may be made responsible for a deal: the owner, or a teammate who can see orders, as on the deals board.
  const assigns = rawSteps.some((s) => s && typeof s === "object" && (s as { action?: { do?: unknown } }).action?.do === "assign");
  const team = assigns ? await readTeam(store.sid) : null;
  const assignees = new Set(team ? [store.email.toLowerCase(), ...team.members.filter((m) => can(m.role, "orders")).map((m) => m.email.toLowerCase())] : []);
  const ctx: ActionContext = { field: (fid) => crmFields.find((f) => f.id === fid), isStage: (sid) => stages.some((st) => st.id === sid), isAssignee: (email) => assignees.has(email) };
  if (rawSteps.length === 0 || rawSteps.length > MAX_STEPS) return { ok: false, reason: "steps" };
  const known = (id: string) => hasProduct(store, id);
  const { flows, raw: listRaw } = await readFlowListRaw(store.listId);
  const id = typeof raw.id === "string" && FLOW_ID.test(raw.id) ? raw.id : null;
  // Another of the store's sequences, never this one: starting itself would do nothing.
  const isFlow = (flowId: string) => flowId !== id && flows.some((f) => f.id === flowId);
  const steps: FlowStep[] = [];
  for (const s of rawSteps) {
    const step = cleanStep(s, known, isFlow, isCourse, ctx);
    // A condition on the email before needs an email before it.
    const before = steps.at(-1);
    if (!step || (readsEmailBefore(step.when) && (!before || before.action)) || steps.some((s) => s.id === step.id)) return { ok: false, reason: "step" };
    steps.push(step);
  }
  // Every branch goes forward to a step of this workflow, so no run can loop (lib/flow-paths.ts).
  if (checkRoutes(steps) !== null) return { ok: false, reason: "route" };
  // A template's part left to write is a direction, never words sent in the creator's name (lib/mail-body.ts).
  if (hasPlaceholder(JSON.stringify(steps))) return { ok: false, reason: "placeholder" };
  const goal = readGoal(raw.goal, known);
  if (goal === "bad") return { ok: false, reason: "goal" };
  const startsPaid = Boolean(productId) && idsOfKind(store, "paid").includes(productId as string);
  if (goalClash(trigger, productId, goal, startsPaid, tag)) return { ok: false, reason: "goal" };
  // Reminding somebody about a checkout must stop once they buy: an abandoned checkout needs an end.
  if (trigger === "abandoned" && !(goal && ("any" in goal || "productId" in goal))) return { ok: false, reason: "goal" };
  const at = id ? flows.findIndex((f) => f.id === id) : -1;
  if (id && at < 0) return { ok: false, reason: "unknown" };
  if (trigger === "stage" && flows.some((f) => f.id !== id && f.trigger === "stage" && f.stageId === stageId)) return { ok: false, reason: "stage_taken" };
  // One workflow starts on signing, so the check a signature makes stays inside the requests it takes (lib/agreement-flow-trigger.ts); it can start others with a step.
  if (trigger === "signed" && flows.some((f) => f.id !== id && f.trigger === "signed")) return { ok: false, reason: "signed_taken" };
  // The same for a paid payment request (lib/payment-flow-trigger.ts).
  if (trigger === "paid_request" && flows.some((f) => f.id !== id && f.trigger === "paid_request")) return { ok: false, reason: "paid_request_taken" };
  if (!id && flows.length >= MAX_FLOWS) return { ok: false, reason: "too_many" };
  const active = at >= 0 ? (opts.restoring ? flows[at].active : raw.active === true) : opts.activate === true;
  if (active && !(at >= 0 && flows[at].active) && flows.filter((f) => f.active && f.id !== id).length >= activeFlowLimit(store)) return { ok: false, reason: "active_limit" };
  // Where a written-for-you sequence came from stays with it through an edit.
  const starter = starterOf(raw.starter) ?? (at >= 0 ? flows[at].starter : undefined);
  // People wait by a step's position: a save that moves places is marked, so whoever waited before it is held, not
  // sent another step than the one they were due (sendDueSteps).
  const layoutAt = at >= 0 ? (positionsChanged(flows[at].steps, steps) ? nextLayoutAt(flows[at], Math.floor(Date.now() / 1000)) : flows[at].layoutAt) : undefined;
  const flow: Flow = {
    id: id ?? newId(),
    name,
    trigger,
    productId,
    ...(tag ? { tag } : {}),
    ...(formId ? { formId } : {}),
    ...(formOutcome ? { formOutcome } : {}),
    ...(stageId ? { stageId } : {}),
    steps,
    active,
    createdAt: at >= 0 ? flows[at].createdAt : Math.floor(Date.now() / 1000),
    ...(raw.kept === true || (at >= 0 && flows[at].kept === true) ? { kept: true } : {}),
    ...(starter ? { starter } : {}),
    ...(goal ? { goal } : {}),
    ...(layoutAt !== undefined ? { layoutAt } : {}),
  };
  const next = [...flows];
  if (at >= 0) next[at] = flow;
  else next.push(flow);
  // Putting a version back keeps the one it replaces first: without room for it, nothing is put back. A version that
  // is already what the workflow does replaces nothing, and keeps nothing (Claude 5 on #1927).
  const replaces = Boolean(opts.restoring && at >= 0 && changesWhatItDoes(flows[at], flow));
  if (replaces && !(await keepFlowVersion(store, store.listId, flows[at], flow))) return { ok: false, reason: "history_room" };
  await writeFlows(store, store.listId, next, listRaw);
  // What it did before this save, kept so it can be put back (lib/flow-versions.ts), at most once a pause of edits and
  // paid for before the versions are read (Claude 5 on #1927); never stops the save.
  if (at >= 0 && !opts.restoring) await keepFlowVersionOnce(store, store.listId, flows[at], flow);
  return opts.restoring ? { ok: true, flows: next, kept: replaces } : { ok: true, flows: next };
}

export type RestoreResult = FlowResult | { ok: false; reason: "version" };

/**
 * Puts back one of a workflow's earlier versions (639 [GL7](19)), by when it
 * was kept: an ordinary save of that version's content, checked whole against
 * the store as it is now, keeping the workflow's on or off; the version it
 * replaces is kept in turn, so this can be undone the same way.
 *
 * What it moves is measured first and paid for in studio requests before any
 * of it is read (lib/flow-versions-rules.ts, restoreBytes; Claude 5 on
 * #1927), and a try again pays for itself the same way: FlowHistoryNotPaid
 * when the studio will not, with nothing read.
 */
export async function restoreFlowVersion(store: Store, id: string, at: number): Promise<RestoreResult> {
  if (!store.listId) return { ok: false, reason: "unknown" };
  const listId = store.listId;
  await payFlowHistory(store, restoreBytes(await flowHistorySize(listId, id)));
  const current = (await readFlowListStrict(listId)).find((f) => f.id === id);
  if (!current) return { ok: false, reason: "unknown" };
  const version = (await readFlowVersions(listId, id)).find((v) => v.at === at);
  if (!version) return { ok: false, reason: "version" };
  const again = async () => payFlowHistory(store, restoreTryBytes(await flowHistorySize(listId, id)));
  // On or off is read again in the same step as the write (saveFlow, restoring), never taken from the read above.
  return saveFlow(store, { ...version.flow, id } as unknown as Record<string, unknown>, { restoring: true, again });
}

export async function removeFlow(store: Store, id: string): Promise<FlowResult> {
  if (!store.listId) return { ok: false, reason: "unknown" };
  const listId = store.listId;
  // Paused first, so nobody new starts it and nothing more of it is sent while its runs are erased; then its runs,
  // their history, starts and queued steps, so nothing of the people in it is kept; and only once that is confirmed
  // is it taken off the list. An erasure that cannot be confirmed throws with the workflow still listed (paused), so a
  // removal tried again, a person's erasure request (forgetWorkflowPerson) or the store's deletion
  // (forgetStoreWorkflows), which walk the listed workflows, still reach its runs (CX-123 rule 24). Each write of the
  // list goes only over the text it was read from (writeFlows), read afresh when it changed in between (changing).
  const flow = await changing(async () => {
    const { flows, raw } = await readFlowListRaw(listId);
    const found = flows.find((f) => f.id === id);
    if (!found) return null;
    if (found.active) await writeFlows(store, listId, flows.map((f) => (f.id === id ? { ...f, active: false } : f)), raw);
    return found;
  });
  if (!flow) return { ok: false, reason: "unknown" };
  await purgeFlow(store, flow);
  const next = await changing(async () => {
    const { flows, raw } = await readFlowListRaw(listId);
    if (!flows.some((f) => f.id === id)) return null;
    const left = flows.filter((f) => f.id !== id);
    await writeFlows(store, listId, left, raw);
    return left;
  });
  if (!next) return { ok: false, reason: "unknown" };
  // Its earlier versions: a deletion that is not confirmed is said, never taken for done (Codex G on #1927); they stay in
  // the list's index, so the store's forgetting still finds and deletes them.
  const versionsGone = await dropFlowVersions(store, listId, id).then(
    () => true,
    (error: unknown) => {
      console.error("forgetting a removed workflow's versions failed", error);
      return false;
    },
  );
  return versionsGone ? { ok: true, flows: next } : { ok: false, reason: "history_unconfirmed" };
}

/**
 * Where one person's steps of one workflow can be waiting: the queue and its
 * lease, under each address the store has had and at each step. One ZREM
 * per key, however many.
 */
function queuedOf(store: Store, flow: Pick<Flow, "id">, emails: string[]): (string | number)[][] {
  if (!store.listId || !emails.length) return [];
  const handles = [...new Set([store.handle, ...(store.previousHandles ?? [])])];
  const members: string[] = [];
  for (const email of emails) for (const handle of handles) for (let i = 0; i < MAX_STEPS; i += 1) members.push(`${store.listId}|${handle}|${flow.id}|${i}|${email}`);
  const out: (string | number)[][] = [];
  for (let i = 0; i < members.length; i += 1000) out.push(["ZREM", QUEUE, ...members.slice(i, i + 1000)], ["ZREM", LEASE, ...members.slice(i, i + 1000)]);
  return out;
}

/**
 * Confirms a pipeline of deletions (DEL and ZREM only) was answered in full, read as a fresh list from the reply's own
 * data slots (repliesFor: a Proxy, a hole, an inherited slot or a getter is refused, nothing of the reply is run),
 * each reply the count its command answers, a whole number from zero up (countOf) and no more than the keys (DEL)
 * or members (ZREM) it named; anything else, a null included, is not an erasure (Codex G and Revisor 2 on #1927;
 * Codex M on #3083, CX-123 rule 24) and throws, so the workflow stays listed and its runs findable.
 */
async function erase(commands: (string | number)[][]): Promise<void> {
  for (let i = 0; i < commands.length; i += 500) {
    const chunk = commands.slice(i, i + 500);
    const replies = repliesFor(await redisPipeline(chunk), chunk.length);
    if (!replies) throw new FlowWriteUnconfirmed();
    for (let j = 0; j < chunk.length; j += 1) {
      const count = countOf(replies[j]);
      // No more than what the command named: a DEL counts at most its keys, a ZREM at most its members.
      const most = chunk[j][0] === "ZREM" ? chunk[j].length - 2 : chunk[j].length - 1;
      if (count === null || count > most) throw new FlowWriteUnconfirmed();
    }
  }
}

/**
 * Erases one person from every workflow of this store (at most MAX_FLOWS):
 * each run's record and history, its place in the run and held indexes, the
 * start that kept them from starting twice, and any step of theirs still
 * waiting in the queue. For a person who asks to be deleted, or a contact
 * the creator deletes. Throws when it cannot be confirmed.
 */
export async function forgetWorkflowPerson(store: Store, rawEmail: string): Promise<{ flows: number }> {
  const email = normaliseEmail(rawEmail);
  if (!store.listId || !email) return { flows: 0 };
  const flows = await readFlowListStrict(store.listId);
  const person = personOf(email);
  const commands: (string | number)[][] = [];
  // The claim first: a start under way queues its first step only while its claim stands (FLOW_QUEUED), so one that
  // queued before this is taken out by the ZREM below, and one after it is refused. Then the queued steps and leases,
  // before their records, including a legacy run with no stamp.
  for (const flow of flows) commands.push(["DEL", enrolledKey(flow.id, email)], ...queuedOf(store, flow, [email]), ...forgetPersonCommands(store.listId, flow.id, person));
  await erase(commands);
  return { flows: flows.length };
}

/** Erases every run of one workflow, and everything kept for the people in it. */
async function purgeFlow(store: Store, flow: Flow): Promise<void> {
  if (!store.listId) return;
  const people = await runPeople(flow.id);
  const commands: (string | number)[][] = [];
  for (const { person, email } of people) {
    // The claim first, as in forgetWorkflowPerson.
    commands.push(["DEL", `nl:mail:enr:${flow.id}:${person}`]);
    if (email) commands.push(...queuedOf(store, flow, [email]));
    commands.push(...forgetPersonCommands(store.listId, flow.id, person));
  }
  commands.push(forgetIndexCommand(flow.id), ["DEL", statsKey(flow.id)]);
  await erase(commands);
}

/**
 * Turns off every workflow of a store that is being deleted, and says which they were. A run opens only while its
 * workflow is on (FLOW_RUN_OPEN), so a start already under way writes nobody back after their runs are taken away
 * (#6031). The byte or so it adds takes no room: the store's own count goes with it.
 */
async function turnAllOff(listId: string): Promise<Flow[]> {
  return changing(async () => {
    const { flows, raw } = await readFlowListRaw(listId);
    if (!flows.some((flow) => flow.active)) return flows;
    const off = flows.map((flow) => ({ ...flow, active: false }));
    if (!(await replaceFlows(listId, JSON.stringify(off), raw))) throw new FlowsChanged();
    return off;
  });
}

/**
 * Everything workflows kept for a store that is being deleted: every run of
 * every workflow (at most MAX_FLOWS), the people in them, their queued steps,
 * the store's held runs and the workflows themselves.
 */
export async function forgetStoreWorkflows(store: Store): Promise<void> {
  if (!store.listId || !isRedisConfigured()) return;
  const flows = await turnAllOff(store.listId);
  // Their runs first, while the workflows are still listed, so a run that fails is found again on the next try.
  for (const flow of flows) await purgeFlow(store, flow);
  // Then the workflows (Codex G and Revisor 2 on #1927): a save already under way finds its workflow gone and keeps no
  // version (KEEP_FLOW_VERSION answers 2), and one that kept a version before this is in the list's index.
  await erase([forgetHeldCommand(store.listId), ["DEL", flowsKey(store.listId)]]);
  // Last, every workflow's earlier versions, found by the index (it outlives the workflows, so another try finds them
  // again): those of a workflow already removed too. A failed deletion throws, never left behind.
  const versioned = new Set([...flows.map((flow) => flow.id), ...(await versionedFlowIds(store.listId))]);
  for (const id of versioned) await dropFlowVersions(null, store.listId, id);
}

/**
 * Switches a saved workflow on or off: the one explicit step that activates
 * it. On counts against the plan's number of active workflows. Off ends the
 * runs in it at their next step, as pausing always has.
 */
export async function setFlowActive(store: Store, id: string, active: boolean): Promise<FlowResult> {
  if (monthlyAllowance(store) === 0) return { ok: false, reason: "plan" };
  if (!store.listId) return { ok: false, reason: "unknown" };
  const listId = store.listId;
  return changing(async (): Promise<FlowResult> => {
    const { flows, raw } = await readFlowListRaw(listId);
    const at = flows.findIndex((f) => f.id === id);
    if (at < 0) return { ok: false, reason: "unknown" };
    if (flows[at].active === active) return { ok: true, flows };
    if (active && !flows[at].steps.length) return { ok: false, reason: "steps" };
    if (active && flows.filter((f) => f.active).length >= activeFlowLimit(store)) return { ok: false, reason: "active_limit" };
    const next = flows.map((f, i) => (i === at ? { ...f, active } : f));
    await writeFlows(store, listId, next, raw);
    return { ok: true, flows: next };
  });
}

export type FlowCounts = {
  started: number;
  sent: number;
  /** Left it at its end: bought, or got the product it ends on. */
  reached: number;
  /** Emails not sent to somebody because a condition did not hold for them. */
  skipped: number;
  /** What steps that act changed: a label given or taken off, a start on another sequence. */
  acted: number;
};

/**
 * How many have started each sequence, how many of its emails went out, and how many ended it or skipped one.
 * Counts never written are 0 (an empty hash); a reply of any other shape throws UnknownReplyError, never zeros
 * (CX-123 rule 24).
 */
export async function flowStats(flows: Flow[]): Promise<Map<string, FlowCounts>> {
  const out = new Map<string, FlowCounts>();
  if (!flows.length || !isRedisConfigured()) return out;
  const rows = exactReply.repliesFor(await redisPipeline(flows.map((f) => ["HGETALL", statsKey(f.id)])), flows.length);
  if (!rows) throw new exactReply.UnknownReplyError("the sequences' counts");
  flows.forEach((f, i) => {
    const raw = exactReply.stringList(rows[i]);
    if (!raw || raw.length % 2 !== 0) throw new exactReply.UnknownReplyError("a sequence's counts");
    const map = new Map<string, number>();
    for (let j = 0; j < raw.length; j += 2) {
      const count = /^\d+$/.test(raw[j + 1]) ? Number(raw[j + 1]) : NaN;
      if (!Number.isSafeInteger(count)) throw new exactReply.UnknownReplyError("a sequence's counts");
      map.set(raw[j], count);
    }
    out.set(f.id, { started: map.get("started") ?? 0, sent: map.get("sent") ?? 0, reached: map.get("reached") ?? 0, skipped: map.get("skipped") ?? 0, acted: map.get("acted") ?? 0 });
  });
  return out;
}

/**
 * The sequences this address was started on, by their ids, of those the
 * store has now: one EXISTS each, at most MAX_FLOWS. For the buyer's page in
 * the studio (lib/buyer-profile.ts). A start is remembered for 400 days.
 */
export async function flowsStartedFor(flows: Flow[], email: string): Promise<string[]> {
  if (!flows.length) return [];
  const address = normaliseEmail(email);
  // Exactly 1 or 0 for each: anything else is unknown, never "not started" (CX-123 rule 24).
  const found = exactReply.repliesFor(await redisPipeline(flows.map((f) => ["EXISTS", enrolledKey(f.id, address)])), flows.length);
  const starts = found?.map(exactReply.countOf);
  if (!starts || starts.some((n) => n !== 0 && n !== 1)) throw new exactReply.UnknownReplyError("a person's sequence starts");
  return flows.filter((_, i) => starts[i] === 1).map((f) => f.id);
}

/**
 * Starts whichever sequences this event begins, for this person. Never
 * throws: the list must never cost anyone what they asked for. Answers false
 * when it failed on its way (logged), so a caller that holds a once-only mark
 * for the moment can let it go and the moment can start them again
 * (lib/course-finish.ts); each start is claimed per person and sequence
 * (startFlows), so trying again never starts anybody twice.
 */
export async function enroll(store: Store, email: string, event: { joined: boolean; signed?: boolean; paidRequest?: boolean; productId?: string; tag?: string; finished?: string; form?: string; formOutcome?: string; started?: string; abandoned?: string; stage?: string }): Promise<boolean> {
  try {
    if (!store.listId || monthlyAllowance(store) === 0 || !isRedisConfigured()) return true;
    // Whether what they just got is sold for money: the store's own index
    // knows, so "bought" costs no read.
    const paid = Boolean(event.productId) && idsOfKind(store, "paid").includes(event.productId as string);
    // Only as many active workflows as the plan has start anybody (lib/flow-limits.ts). Read exactly: a reply that is
    // not exactly nil or a list of sequences throws, and is logged below, never read as "no sequences" (rule 24).
    // The second the list is read: every run this call starts is stamped from it, never from a later clock, so a save
    // that moves the steps while the contact is read below is after the stamp and holds the run (Codex L and X6, #4539).
    const listReadAt = Math.floor(Date.now() / 1000);
    const flows = startableFlows(await readFlowListStrict(store.listId), activeFlowLimit(store)).filter(
      (f) =>
        f.active &&
        f.steps.length > 0 &&
        ((f.trigger === "joined" && event.joined) ||
          (f.trigger === "product" && event.productId && f.productId === event.productId) ||
          (f.trigger === "bought" && paid) ||
          (f.trigger === "tagged" && event.tag && f.tag && sameLabel(f.tag, event.tag)) ||
          (f.trigger === "finished" && event.finished && f.productId === event.finished) ||
          (f.trigger === "started" && event.started && f.productId === event.started) ||
          (f.trigger === "abandoned" && event.abandoned && f.productId === event.abandoned) ||
          (f.trigger === "stage" && event.stage && f.stageId === event.stage) ||
          (f.trigger === "signed" && event.signed) ||
          (f.trigger === "paid_request" && event.paidRequest) ||
          (f.trigger === "form" && event.form && f.formId === event.form && (!f.formOutcome || f.formOutcome === event.formOutcome))),
    );
    if (!flows.length) return true;
    const address = normaliseEmail(email);
    // Only someone who may be written to starts one; their one start is not
    // spent on a moment they could not have received it.
    if (!(await mailableExactly(store.listId, address))) return true;
    await startFlows(store, flows, [address], listReadAt);
    return true;
  } catch (error) {
    console.error("starting a sequence failed", error);
    return false;
  }
}

/**
 * Whether this address may be written to now, read exactly: the contact's own record or nil (nobody); any other reply
 * (a number, a list, a lost reply) throws, so enroll says it failed and a once-only moment is not spent on an unread contact (Claude 7 on #4301).
 */
async function mailableExactly(listId: string, address: string): Promise<boolean> {
  const [raw] = repliesFor(await redisPipeline([["HGET", leadsKey(listId), address]]), 1) ?? [undefined];
  if (raw !== null && typeof raw !== "string") throw new UnknownReplyError("a contact's record for a sequence's start");
  // A record read whole that is not a contact stays "not mailable", as isMailable reads it (lib/contacts.ts).
  const contact = parseContact(raw);
  return contact !== null && mailable(contact);
}

/** What the data room counts for a month's own field, beside the bytes asked for (TAKE_DATA, lib/store-data.ts). */
const ROOM_FIELD_BYTES = 64;

/**
 * Starts these sequences for these people, each person once per sequence:
 * the start is claimed before anything is lined up, so a sequence that
 * starts another, or a label given twice, never starts anybody a second time.
 * Says how many starts were new; throws UnknownReplyError, after the
 * definite starts, when a claim's reply was unknown.
 *
 * With several sequences, who is in each already is read first, in one
 * command; and once the day has refused one, or the store's data room has no
 * room for one, the others it would refuse are counted without being tried.
 * What is refused so costs the same however many sequences a label starts
 * (#3966); each run that starts has its own price (RUN_START_COMMANDS).
 */
async function startFlows(store: Store, flows: Flow[], addresses: string[], listReadAt: number): Promise<number> {
  if (!store.listId || !addresses.length) return 0;
  const now = Math.floor(Date.now() / 1000);
  let started = 0;
  let unknown = false;
  const ready = flows.filter((flow) => flow.steps.length);
  const marks = ready.length > 1 ? repliesFor(await redisPipeline([["MGET", ...ready.flatMap((flow) => addresses.map((address) => enrolledKey(flow.id, address)))]]), 1)?.[0] : null;
  const known = Array.isArray(marks) && marks.length === ready.length * addresses.length && marks.every((mark) => mark === null || typeof mark === "string") ? (marks as (string | null)[]) : null;
  // A start on its way, or failed on its way, is neither made again nor said to be there: as below, for one sequence.
  if (known?.some((mark) => mark !== null && mark !== "1")) unknown = true;
  const starts = ready.map((flow, i) => ({ flow, waiting: known ? addresses.filter((_, j) => known[i * addresses.length + j] === null) : addresses }));
  // Set once the day has refused somebody: it would refuse the next as well.
  let full = false;
  // The bytes left in the store's data room, once it has refused a start: a shorter sequence may still fit in them.
  let left: number | null = null;
  let untried = 0;
  for (const { flow, waiting } of starts) {
    if (!waiting.length) continue;
    if (full || (left !== null && waiting.length * runBytes(flow) + ROOM_FIELD_BYTES > left)) {
      untried += waiting.length;
      continue;
    }
    // Claimed only on exactly "OK", not on exactly nil (they are in it already); any other reply is unknown: that
    // person is neither restarted nor sent anything, and the whole call says so once the definite starts are done
    // (CX-123 rule 24).
    // The claim is only "pending" for an hour: it becomes the 400-day mark in the same atomic step that puts the run
    // in the queue (FLOW_QUEUED), so a failure on the way (the run's record or its place in the queue not written)
    // never leaves a 400-day claim with no run behind it (Codex G and X5 on #4301).
    const claims = repliesFor(await redisPipeline(waiting.map((address) => ["SET", enrolledKey(flow.id, address), PENDING_START, "NX", "EX", PENDING_START_SECONDS])), waiting.length);
    if (!claims) {
      unknown = true;
      continue;
    }
    const claimed = waiting.filter((_, i) => claims[i] === "OK");
    if (claims.some((claim) => claim !== "OK" && claim !== null)) unknown = true;
    // Already claimed: only a confirmed start ("1") is "in it already". A pending claim is a start that is on its way
    // or failed on its way; it is not a start, so the call says it is unknown and a caller holding a once-only mark for
    // the moment lets it go (lib/course-finish.ts). It lapses within the hour, and the moment then starts it once.
    const taken = waiting.filter((_, i) => claims[i] === null);
    if (taken.length) {
      const held = repliesFor(await redisPipeline(taken.map((address) => ["GET", enrolledKey(flow.id, address)])), taken.length);
      if (!held || held.some((value) => value !== "1")) unknown = true;
    }
    if (!claimed.length) continue;
    // The store's runs a day (lib/flow-limits.ts): past it, nobody more is
    // started today, and their start is given back so a later moment can.
    // One whose place could not be read is given back too, and the call says it is unknown, not that the day is full.
    const places = await admitRuns(store.listId, dailyRunLimit(store), claimed.length, now);
    if (places === null) unknown = true;
    const admitted = places ?? 0;
    if (places !== null && places < claimed.length) full = true;
    const fresh = claimed.slice(0, admitted);
    const refused = claimed.slice(admitted);
    if (refused.length) await redisPipeline(refused.map((address) => ["DEL", enrolledKey(flow.id, address)])).catch(() => {});
    if (!fresh.length) continue;
    // Each run takes room in the store's data room before it starts, at the
    // most it can leave (runBytes), until it is gone by itself; with no room
    // it does not start, and its start and its place in the day go back.
    const room = await takeData(store, [{ until: runGoneBy(flow, now) * 1000, bytes: fresh.length * runBytes(flow) }]);
    if (room.ok) {
      if (left !== null) left = contentRoomFor(store, now) - room.used;
    } else {
      await redisPipeline(fresh.map((address) => ["DEL", enrolledKey(flow.id, address)])).catch(() => {});
      await refuseRuns(store.listId, fresh.length, now);
      if (room.reason === "unknown") unknown = true;
      // Refused though it was said to fit: another write took the room meanwhile, and nobody more is tried.
      else if (left !== null) full = true;
      else left = contentRoomFor(store, now) - room.used;
      continue;
    }
    // The run's record first, so its first step always finds it.
    // Stamped from the workflow list as read (listReadAt, the second before it was read), which chose step 0: never
    // from this later clock, and never below a layout mark it already holds. A save that moved the steps after that
    // read is then after the stamp, and the run is held instead of sent from the new order (Codex L and X6, #4539).
    // Only while they were not deleted meanwhile: a deletion's mark is looked for as far back as a deletion may run
    // (ERASURE_SECONDS) and this start has, since its list, and then its contact, were read.
    const ran = Math.max(0, Math.ceil(Date.now() / 1000) - listReadAt);
    const answers = await openRuns(
      flow.id, store.listId, fresh.map((email) => ({ email, claimKey: enrolledKey(flow.id, email) })),
      { claim: PENDING_START, erasedWithin: ERASURE_SECONDS + ran }, layoutStamp(flow, Math.min(listReadAt, now)),
    );
    const opened = fresh.filter((_, i) => answers[i]);
    if (opened.length < fresh.length) await giveBackRuns(store.listId, fresh.length - opened.length, now);
    if (!opened.length) continue;
    // Its place in the queue and its 400-day mark in one atomic step: both or neither. A start whose claim is gone
    // (the person was erased meanwhile) is not queued. Exactly the number queued, from 0 to all, confirms it.
    const member = (address: string) => `${store.listId}|${store.handle}|${flow.id}|0|${address}`;
    const queued = await redisPipeline([[
      "EVAL", FLOW_QUEUED, 2 + opened.length, QUEUE, statsKey(flow.id), ...opened.map((address) => enrolledKey(flow.id, address)),
      now + flow.steps[0].delayHours * 3600, ENROLLED_KEEP_SECONDS, PENDING_START, ...opened.map(member),
    ]]).then((replies) => countOf(repliesFor(replies, 1)?.[0]), () => null);
    if (queued === null || queued < 0 || queued > opened.length) {
      // Not confirmed: the script may still have run, its answer lost. The start is given back, with the day's place,
      // only where it is proven that nothing was queued and the run never moved (firstStepNeverQueued), so the same
      // event starts it again at once instead of after the pending claim lapses. Anywhere else the start stays: a start
      // given back after its step went out would send that step twice (Codex X5 and Codex P on #4307).
      const never = await firstStepNeverQueued(flow.id, QUEUE, opened.map((address) => ({ email: address, member: member(address) })));
      const back = opened.filter((_, i) => never[i] === true);
      if (back.length) {
        await redisPipeline(back.map((address) => ["DEL", enrolledKey(flow.id, address)])).catch(() => {});
        await giveBackRuns(store.listId, back.length, now);
      }
      started += never.filter((answer) => answer === false).length;
      unknown = true;
      continue;
    }
    started += queued;
  }
  await countRefused(store.listId, untried, now);
  if (unknown) throw new UnknownReplyError("a sequence's once-only start");
  return started;
}

/**
 * The most one run of this workflow can leave in the database: its record,
 * every event its history may hold (two, and three a step, each at the most
 * an event weighs), its start's mark, and its places in the index and the
 * queue (lib/flow-runs.ts).
 */
export function runBytes(flow: Pick<Flow, "steps">): number {
  return (2 + 3 * flow.steps.length) * RUN_EVENT_BYTES + dataBytes(["x".repeat(RUN_RECORD_CHARS)], 4);
}

/**
 * When everything a run started now leaves is gone by itself, in seconds: its
 * history is kept RUN_KEEP_SECONDS after it ends, and it ends at the latest
 * after every wait of its steps and a month's hold at each for the monthly
 * emails; its start's mark is kept 400 days.
 */
export function runGoneBy(flow: Pick<Flow, "steps">, nowSeconds: number): number {
  const waits = flow.steps.reduce((sum, step) => sum + Math.max(0, step.delayHours) * 3_600, 0);
  return nowSeconds + waits + flow.steps.length * 32 * 86_400 + Math.max(RUN_KEEP_SECONDS, 400 * 86_400) + 86_400;
}

/** What came of an action for one person, for the run's history (lib/flow-runs.ts). */
type Acted = { email: string; state: "confirmed" | "failed" | "deferred" | "uncertain" | "superseded"; note: string; /** Confirmed, and something was actually changed (not "already had it"): what the "actions done" count counts. */ changed?: boolean; /** Why it waits, for a deferred one (lib/flow-retry.ts). */ wait?: WaitReason };
const each = (emails: string[], state: Acted["state"], note: string): Acted[] => emails.map((email) => ({ email, state, note }));

/**
 * Carries out a step that acts (lib/flow-rules.ts, FlowAction) for these
 * people, and says what came of it for each. A label is written only over
 * the contact as it still is (lib/contacts.ts, changeLabels), never over an
 * unsubscribe or a purchase noted in the same moment, and given only to
 * somebody with room for one more (a contact keeps ten). Everyone the step
 * labels, whether they had the label already or not, is started on every
 * sequence that starts with it, and nobody is started twice. A write whose
 * answer is lost is "uncertain": the run is held, never repeated by itself.
 */
async function act(store: Store, flows: Flow[], action: FlowAction, emails: string[], at: { flow: Flow; step: FlowStep; index: number; listReadAt: number; lease?: (email: string) => { member: string; score: number } }): Promise<Acted[]> {
  const listId = store.listId;
  if (!listId || !emails.length) return [];
  if (action.do === "wait") return each(emails, "confirmed", "Waited.");
  if (action.do === "webhook") {
    // One event for each person, once each (lib/webhooks.ts keeps the event's own mark): who, and where in which sequence.
    const out: Acted[] = [];
    for (const email of emails) {
      try {
        const n = await emitEvent(store, "sequence.step", `${at.flow.id}:${at.step.id}:${email}`, {
          sequence: { id: at.flow.id, name: at.flow.name },
          step: at.index + 1,
          email,
        });
        out.push(n > 0 ? { email, state: "confirmed", changed: true, note: `Queued for ${n} webhook ${n === 1 ? "endpoint" : "endpoints"}, signed, with retries.` } : { email, state: "failed", note: "Nothing was queued: no webhook endpoint listens for “Sequence step”, or this event was already queued once." });
      } catch {
        out.push({ email, state: "uncertain", note: "Whether the webhook event was queued could not be confirmed." });
      }
    }
    return out;
  }
  if (action.do === "stop") {
    // 635 [GL3]: out of another sequence where they are now. A run lives as one entry for its next step in the queue,
    // or in the lease while a step of it is being done, under any address the store has had (queuedOf); or it is held,
    // waiting for the creator's choice. Each is ended here, and they are not started on it again: each person goes
    // through a sequence once (startFlows).
    const target = flows.find((f) => f.id === action.flowId);
    if (!target) return each(emails, "failed", "The sequence to take them out of was removed.");
    const note = `Taken out by step ${at.index + 1} of “${at.flow.name}”.`;
    const out: Acted[] = [];
    const ended: string[] = [];
    for (const email of emails) {
      try {
        // Read exactly (CX-123 rule 24, as erase reads its own): every ZREM answers a whole count, the queue's and the
        // lease's in turn. A reply missing, cut short or of another shape is not a removal, nor proof that they were not
        // there: it throws, and the step is deferred and tried again, never recorded as "not waiting".
        const removal = queuedOf(store, target, [email]);
        const counts = (repliesFor(await redisPipeline(removal), removal.length) ?? []).map(countOf);
        if (counts.length !== removal.length || counts.some((count) => count === null)) throw new FlowWriteUnconfirmed();
        const fromQueue = counts.reduce<number>((sum, count, i) => (i % 2 === 0 ? sum + (count as number) : sum), 0);
        const fromLease = counts.reduce<number>((sum, count, i) => (i % 2 === 1 ? sum + (count as number) : sum), 0);
        if (fromQueue > 0) {
          ended.push(email);
          out.push({ email, state: "confirmed", changed: true, note: `Taken out of “${target.name}”.` });
          continue;
        }
        if (fromLease > 0) {
          // A step of it is being done right now. Its lease entry, now gone, is what that run reads before its attempt,
          // and what every later queueing of it needs (sendGroup, QUEUE_IF_LEASED): it ends there, so nothing after it is sent.
          ended.push(email);
          out.push({ email, state: "confirmed", changed: true, note: `Taken out of “${target.name}”. A step of it that was under way for them may still finish; nothing after it is sent.` });
          continue;
        }
        // Held, waiting for the creator's choice: ended now, so choosing later cannot put them back in it.
        const found = await readRun(target.id, personOf(email));
        if (found?.run.status === "held" && found.run.open && (await releaseHold(listId, target.id, personOf(email), found.run.open, note, "ended", -1))) {
          out.push({ email, state: "confirmed", changed: true, note: `Taken out of “${target.name}”, where it was waiting for your choice.` });
          continue;
        }
        out.push({ email, state: "confirmed", note: `They were not waiting in “${target.name}”.` });
      } catch {
        out.push({ email, state: "deferred", note: `Whether they were taken out of “${target.name}” could not be confirmed; tried again in a few minutes.`, wait: "retry" });
      }
    }
    await noteRuns(target.id, ended.map((email) => ({ email, index: -1, stepId: "", kind: "run", state: "ended" as const, note, to: -1, status: "ended" as const })), Math.floor(Date.now() / 1000)).catch((error) => console.error("writing workflow history failed", error));
    return out;
  }
  if (action.do === "start") {
    const target = startableFlows(flows, activeFlowLimit(store)).find((f) => f.id === action.flowId && f.active && f.steps.length > 0);
    if (!target) return each(emails, "failed", "The workflow to start is paused, removed, empty or over your plan's number of active workflows.");
    try {
      const started = await startFlows(store, [target], emails, at.listReadAt);
      // Which of them were new is not told apart; the count of new starts is kept on the first ones.
      return each(emails, "confirmed", `Started on “${target.name}”, unless they were in it already or today's runs were used up.`).map((o, i) => ({ ...o, changed: i < started }));
    } catch {
      return each(emails, "uncertain", `Whether they were started on “${target.name}” could not be confirmed.`);
    }
  }
  if (action.do === "field" || action.do === "deal" || action.do === "note" || action.do === "notify" || action.do === "assign" || action.do === "next" || action.do === "rotate") return actOnPeople(store, action, emails, at);
  if (action.do === "untag") {
    try {
      const { changed, same } = await changeLabels(listId, emails, (tags) =>
        tags.some((t) => sameLabel(t, action.tag)) ? tags.filter((t) => !sameLabel(t, action.tag)) : "same",
      store);
      const done = new Set([...changed, ...same]);
      return emails.map((email) =>
        changed.includes(email) ? { email, state: "confirmed", changed: true, note: `Label “${action.tag}” taken off.` } : done.has(email) ? { email, state: "confirmed", note: `They did not have the label “${action.tag}”.` } : { email, state: "failed", note: "Their record changed while the label was being written; nothing was changed." },
      );
    } catch {
      return each(emails, "uncertain", "Whether the label was taken off could not be confirmed.");
    }
  }
  let changed: string[];
  let same: string[];
  try {
    ({ changed, same } = await changeLabels(listId, emails, (tags) => {
      if (tags.some((t) => sameLabel(t, action.tag))) return "same";
      const next = readTags([...tags, action.tag]);
      // Ten labels already: this one has no room, and nothing is taken off to make it.
      return next.some((t) => sameLabel(t, action.tag)) ? next : "skip";
    }, store));
  } catch (error) {
    // Nothing was written past the store's data room (lib/store-data.ts).
    if (error instanceof DataRoomError) return each(emails, "failed", "Not given: the store's data room is full.");
    return each(emails, "uncertain", "Whether the label was given could not be confirmed.");
  }
  const labeled = [...changed, ...same];
  const starting = startableFlows(flows, activeFlowLimit(store)).filter((f) => f.active && f.steps.length > 0 && f.trigger === "tagged" && f.tag && sameLabel(f.tag, action.tag));
  // Starting what the label starts is repeat-safe (one start per person per workflow), so a failure here only means fewer starts.
  if (labeled.length && starting.length) await startFlows(store, starting, labeled, at.listReadAt).catch((error) => console.error("starting labeled workflows failed", error));
  return emails.map((email) =>
    changed.includes(email) ? { email, state: "confirmed", changed: true, note: `Label “${action.tag}” given.` } : same.includes(email) ? { email, state: "confirmed", note: `They already had the label “${action.tag}”.` } : { email, state: "failed", note: "Not given: they already have ten labels, or their record changed while it was written." },
  );
}

/**
 * The actions on the store's own people (added 13 October 2026): a field
 * set, a deal put in a stage, a note written, the owner told, and (17
 * October 2026) a teammate made responsible for the person's open deal. Kept
 * under each person's key, never their address (lib/person-key.ts), as the
 * studio keeps them.
 */
async function actOnPeople(
  store: Store,
  action: Extract<FlowAction, { do: "field" | "deal" | "note" | "notify" | "assign" | "next" | "rotate" }>,
  emails: string[],
  at: { flow: Flow; step: FlowStep; index: number; lease?: (email: string) => { member: string; score: number } },
): Promise<Acted[]> {
  const statsId = store.statsId;
  if (!statsId) return each(emails, "failed", "This store has no records for people yet.");
  if (action.do === "field") {
    let fields: Awaited<ReturnType<typeof readFieldsWhole>>;
    try {
      // Exactly as saved: a reply in an unknown shape is unknown, never "the field was removed" (CX-123 rule 24).
      fields = await readFieldsWhole(statsId);
    } catch {
      // Nothing was written: tried again later, which is safe (never "uncertain", held for the creator, for a read).
      return each(emails, "deferred", "Your fields could not be read; tried again in a few minutes.").map((o) => ({ ...o, wait: "retry" as const }));
    }
    const field = fields.find((f) => f.id === action.field);
    if (!field) return each(emails, "failed", "The field was removed from your store.");
    const out: Acted[] = [];
    // Their generations, read once as the step starts (lib/crm.ts): one deleted since is never written about, even if
    // they came back meanwhile; one deleted and not come back is refused whatever it reads.
    let generations: number[];
    try {
      generations = await readGenerations(statsId, emails.map((email) => personKey(statsId, email)));
    } catch {
      return each(emails, "failed", `“${field.name}” was not set: the people could not be read just now.`);
    }
    for (const [i, email] of emails.entries()) {
      // A generation that could not be read is never taken for a deletion (lib/crm.ts, readGenerations): nothing is
      // written, and the step says it could not read the person (independent review of #2287, LOW 2).
      if (!(generations[i] >= 0)) {
        out.push({ email, state: "failed", note: `“${field.name}” was not set: this person could not be read just now.` });
        continue;
      }
      try {
        // And only while this run still holds its lease, checked in the write itself: a deletion takes it away (Codex G, #2287).
        out.push((await setValue(statsId, personKey(statsId, email), field, action.value, store, generations[i], at.lease ? { key: LEASE, ...at.lease(email) } : undefined)) ? { email, state: "confirmed", changed: true, note: `“${field.name}” set to “${action.value}”.` } : { email, state: "failed", note: `“${field.name}” does not keep the value “${action.value}” any more.` });
      } catch (error) {
        // Nothing was written past the store's data room (lib/store-data.ts).
        if (error instanceof DataRoomError) out.push({ email, state: "failed", note: `“${field.name}” was not set: the store's data room is full.` });
        // The person was deleted from the store, and has not come back, or since this step started (lib/crm.ts, setValue).
        else if (error instanceof CrmPersonGone) out.push({ email, state: "failed", note: `“${field.name}” was not set: this person was deleted from your store.` });
        else out.push({ email, state: "uncertain", note: `Whether “${field.name}” was set could not be confirmed.` });
      }
    }
    return out;
  }
  if (action.do === "note") {
    // Read when needed: the buyer's page reads the sequences too (lib/buyer-profile.ts), so not at the top.
    const { addPersonNote, addRunNote } = await import("@/lib/buyer-profile");
    const out: Acted[] = [];
    for (const email of emails) {
      try {
        const words = `${action.text} (Sequence “${at.flow.name}”, step ${at.index + 1}.)`;
        // Under this run's own take, checked in the note's own write: a run taken over writes nothing (C3-141).
        const kept = at.lease ? await addRunNote(statsId, personKey(statsId, email), "sequence", words, store, { key: LEASE, ...at.lease(email) }) : (await addPersonNote(statsId, personKey(statsId, email), "sequence", words, store)) ? "written" : null;
        out.push(kept === "superseded" ? { email, state: "superseded", note: "Taken over by a later run." } : kept ? { email, state: "confirmed", changed: true, note: "Note written on their page." } : { email, state: "failed", note: "The note could not be written." });
      } catch (error) {
        // Nothing was written past the store's data room (lib/store-data.ts).
        if (error instanceof DataRoomError) out.push({ email, state: "failed", note: "The note was not written: the store's data room is full." });
        else out.push({ email, state: "uncertain", note: "Whether the note was written could not be confirmed." });
      }
    }
    return out;
  }
  if (action.do === "deal" || action.do === "assign" || action.do === "next" || action.do === "rotate") {
    // Sharing deals among the team is decided from one count of who holds what, so two runs at once (a cron that fires
    // twice, two batches) would each give the same deal-light teammate a deal: one run shares at a time per store.
    let held: Held | null = null;
    if (action.do === "rotate") {
      try {
        // One SET only: a busy lock is a wait like any other, priced as one (lib/flow-limits.ts), never a loop of tries.
        held = await takeLock(`nl:flow-rotate:${statsId}`, ROTATE_LOCK_SECONDS, 0);
      } catch {
        return each(emails, "deferred", "Deals are being shared on your team right now; tried again in a few minutes.").map((o) => ({ ...o, wait: "board" as const }));
      }
    }
    try {
      return await actOnDeals(store, statsId, action, emails, at, held);
    } finally {
      if (held) await releaseLock(held);
    }
  }
  // The owner, told once for everyone who reached the step together: who, and where.
  if (!isSenderConfigured()) return each(emails, "deferred", "Email is not available right now; tried again later.").map((o) => ({ ...o, wait: "email_off" as const }));
  // One of the store's monthly emails, like every other email a workflow sends (lib/flow-limits.ts).
  if ((await takeFromMonth(store, 1)) < 1) return each(emails, "failed", "Your monthly emails were used up, so you were not emailed about this step.");
  const shown = emails.slice(0, 50);
  const sent = await sendEmail({ meter: { by: "monthly" },
    from: NIMBUS_FROM,
    to: store.email,
    subject: `${emails.length === 1 ? emails[0] : `${emails.length} people`} reached step ${at.index + 1} of “${at.flow.name}”`.slice(0, 200),
    text: [
      `In your sequence “${at.flow.name}”, ${emails.length === 1 ? "this person" : "these people"} reached step ${at.index + 1}:`,
      "",
      ...shown,
      ...(emails.length > shown.length ? [`and ${emails.length - shown.length} more.`] : []),
      "",
      `Find each of them in your studio: ${SITE_URL}/studio/people`,
      "",
      "You get this because a step of that sequence tells you. Change it under Email, in your studio.",
    ].join("\n"),
    idempotencyKey: `nimbus-fl-notify:${at.flow.id}:${at.step.id}:${createHash("sha256").update([...emails].sort().join(",")).digest("hex").slice(0, 24)}`,
  }).then((ok) => (ok ? "sent" : "no"), () => "unknown");
  if (sent === "no") await giveBackToMonth(store, 1).catch(() => {});
  return sent === "sent" ? each(emails, "confirmed", "You were emailed that they reached this step.").map((o) => ({ ...o, changed: true })) : sent === "no" ? each(emails, "failed", "The email to you was not accepted.") : each(emails, "uncertain", "Whether the email to you was sent could not be confirmed.");
}

/** Said when a deal changed on the board between the batch's read and its write: left as the creator made it. */
const CHANGED_ON_BOARD = "Their deal changed on your board while this step ran, so it was left as it is.";

/** How long one run may hold the right to share deals in a store (actOnDeals): the slowest batch with room. */
export const ROTATE_LOCK_SECONDS = 120;

/**
 * The deal steps (a stage, a teammate made responsible, the next action, a
 * deal shared among the team), for actOnPeople. `held` is the store's
 * sharing lock, taken by the caller for "rotate" only.
 */
async function actOnDeals(
  store: Store,
  statsId: string,
  action: Extract<FlowAction, { do: "deal" | "assign" | "next" | "rotate" }>,
  emails: string[],
  at: { flow: Flow; step: FlowStep; index: number; lease?: (email: string) => { member: string; score: number } },
  held: Held | null,
): Promise<Acted[]> {
  let pipelines: Awaited<ReturnType<typeof readPipelines>>;
  let stages: ReturnType<typeof allStages>;
  let deals: Awaited<ReturnType<typeof readDeals>>;
  try {
    // The store's own pipelines, or nothing: unknown ones are never read as the default stages (CX-123 rule 30).
    pipelines = await readPipelines(statsId);
    stages = allStages(pipelines);
    deals = await readDeals(statsId, stages);
  } catch {
    // Nothing was written: tried again later, which is safe.
    return each(emails, "deferred", "Your deals board could not be read; tried again in a few minutes.").map((o) => ({ ...o, wait: "board" as const }));
  }
  const now = Math.floor(Date.now() / 1000);
  // Who may be responsible for a deal now, read again as for "assign": the owner, and teammates who can see orders.
  // Their open deals counted, so each deal goes to whoever has the fewest, the owner first on a tie.
  const load = new Map<string, number>();
  // The team, read once for both steps that need it; unreadable, nothing is written and the step is tried again later.
  let team: Awaited<ReturnType<typeof readTeam>> | null = null;
  if (action.do === "rotate" || action.do === "assign") {
    try {
      team = await readTeam(store.sid);
    } catch {
      return each(emails, "deferred", "Your team could not be read; tried again in a few minutes.").map((o) => ({ ...o, wait: "board" as const }));
    }
  }
  if (action.do === "rotate" && team) {
    for (const who of [store.email.toLowerCase(), ...team.members.filter((m) => can(m.role, "orders")).map((m) => m.email.toLowerCase())]) load.set(who, 0);
    const openStage = new Set(stages.filter((s) => s.kind === "open").map((s) => s.id));
    for (const d of deals) if (d.assignee && openStage.has(d.stage) && load.has(d.assignee)) load.set(d.assignee, (load.get(d.assignee) ?? 0) + 1);
  }
  if (action.do === "assign" && team) {
    // Checked again now: a teammate who left, or lost the role, is never made responsible.
    const eligible = action.assignee === store.email.toLowerCase() || team.members.some((m) => m.email.toLowerCase() === action.assignee && can(m.role, "orders"));
    if (!eligible) return each(emails, "failed", `${action.assignee} can no longer be responsible for deals in this store.`);
  }
  const stage = action.do === "deal" ? stages.find((s) => s.id === action.stage) : undefined;
  if (action.do === "deal" && !stage) return each(emails, "failed", "The deal stage was removed from your board.");
  // A deal step works in the pipeline of its stage: their open deal there moves, and another pipeline's deal is left as it is.
  const inPipeline = stage ? new Set(pipelineOf(pipelines, stage.id)?.stages.map((s) => s.id) ?? []) : null;
  const out: Acted[] = [];
  const isOpen = (d: Deal | null, email: string): d is Deal => Boolean(d && d.email === email && (!inPipeline || inPipeline.has(d.stage)) && stages.find((s) => s.id === d.stage)?.kind === "open");
  for (const email of emails) {
    // Their open deal moves; with none open, a new one is made for them.
    let open: Deal | undefined = deals.find((d) => isOpen(d, email));
    // Read again just before it is written, and written only over that exact record (writeDealOver): a deal the creator
    // moved, changed or deleted on the board while this batch ran is never overwritten with the copy read for the batch.
    let before: string | null = null;
    if (open) {
      let fresh: Awaited<ReturnType<typeof readDealExact>>;
      try {
        fresh = await readDealExact(statsId, open.id, stages);
      } catch {
        out.push({ email, state: "deferred", note: "Your deals board could not be read; tried again in a few minutes.", wait: "board" });
        continue;
      }
      if (!isOpen(fresh.deal, email) || fresh.raw === null) {
        out.push({ email, state: "failed", note: CHANGED_ON_BOARD });
        continue;
      }
      open = fresh.deal;
      before = fresh.raw;
    }
    // A share decided on a lock that ran out could be decided twice: the rest wait for the next run.
    if (held && !(await holdLock(held).catch(() => false))) {
      out.push({ email, state: "deferred", note: "Deals are being shared on your team right now; tried again in a few minutes.", wait: "board" });
      continue;
    }
    let deal: Deal;
    if (action.do === "rotate") {
      if (!open) {
        out.push({ email, state: "failed", note: "They have no open deal to give to someone on your team." });
        continue;
      }
      if (open.assignee && load.has(open.assignee)) {
        out.push({ email, state: "confirmed", note: `${open.assignee} was already responsible for their deal.` });
        continue;
      }
      const [who] = [...load.entries()].sort((a, b) => a[1] - b[1])[0];
      deal = { ...open, assignee: who, updatedAt: now };
    } else if (action.do === "next") {
      if (!open) {
        out.push({ email, state: "failed", note: "They have no open deal to set a next action on." });
        continue;
      }
      // The due date as the deals board keeps it: a day, counted in UTC from when the step runs.
      const dueDate = new Date((now + action.days * 86_400) * 1000).toISOString().slice(0, 10);
      if (open.nextAction === action.text && open.dueDate === dueDate) {
        out.push({ email, state: "confirmed", note: "Their deal already had this next action and due date." });
        continue;
      }
      deal = { ...open, nextAction: action.text, dueDate, updatedAt: now };
    } else if (action.do === "assign") {
      if (!open) {
        out.push({ email, state: "failed", note: "They have no open deal to make someone responsible for." });
        continue;
      }
      if ((open.assignee ?? "") === action.assignee) {
        out.push({ email, state: "confirmed", note: `${action.assignee} was already responsible for their deal.` });
        continue;
      }
      deal = { ...open, assignee: action.assignee, updatedAt: now };
    } else {
      if (open && open.stage === stage!.id) {
        out.push({ email, state: "confirmed", note: `Their deal was already in “${stage!.name}”.` });
        continue;
      }
      deal = open
        ? { ...open, stage: stage!.id, updatedAt: now }
        : { id: newCrmId(10), title: (action.title || at.flow.name).slice(0, 90), email, cents: 0, stage: stage!.id, note: `Made by the sequence “${at.flow.name}”.`.slice(0, 500), createdAt: now, updatedAt: now };
    }
    try {
      // Under this run's own take, checked in the deal's own write: a run taken over writes nothing (C3-141).
      const take = at.lease ? { key: LEASE, ...at.lease(email) } : undefined;
      const made = before === null ? (take ? await writeDeal(statsId, deal, store, undefined, take) : await writeDeal(statsId, deal, store)) : null;
      const outcome = before === null ? (made === "superseded" ? "superseded" : made ? "saved" : "full") : await writeDealOver(statsId, deal, before, store, take);
      if (outcome === "superseded") {
        out.push({ email, state: "superseded", note: "Taken over by a later run." });
        continue;
      }
      if (outcome === "changed") {
        out.push({ email, state: "failed", note: CHANGED_ON_BOARD });
        continue;
      }
      const written = outcome === "saved";
      // Counted only once written, so a deal not written leaves the share as it was.
      if (written && action.do === "rotate" && deal.assignee) load.set(deal.assignee, (load.get(deal.assignee) ?? 0) + 1);
      out.push(written ? { email, state: "confirmed", changed: true, note: action.do === "rotate" ? (load.size === 1 ? `${deal.assignee} is now responsible for their deal: nobody else on your team can be responsible for deals.` : `${deal.assignee} is now responsible for their deal, as the one on your team with the fewest open deals.`) : action.do === "next" ? `Next action on their deal: “${action.text}”, due ${deal.dueDate}.` : action.do === "assign" ? `${action.assignee} is now responsible for their deal.` : open ? `Deal moved to “${stage!.name}”.` : `New deal made in “${stage!.name}”.` } : { email, state: "failed", note: "Your deals board is full; nothing was added." });
    } catch (error) {
      if (error instanceof DataRoomError) {
        out.push({ email, state: "failed", note: "The deal was not written: the store's data room is full." });
        continue;
      }
      // Not known whether it was written: counted, so the share leans away from them rather than onto them.
      if (!(error instanceof CrmDealReadUnavailable) && action.do === "rotate" && deal.assignee) load.set(deal.assignee, (load.get(deal.assignee) ?? 0) + 1);
      out.push(error instanceof CrmDealReadUnavailable ? { email, state: "deferred", note: "Your deals board could not be read; tried again in a few minutes.", wait: "board" } : { email, state: "uncertain", note: "Whether the deal was saved could not be confirmed." });
    }
  }
  // A deal a step moves starts no workflow of its stage (lib/deal-stage-trigger.ts): a step that starts another workflow does that, priced as its own step.
  return out;
}

/** A step that waits for the sending service while Amazon SES is not set up or its state cannot be read (waitOrStop). */
const SENDER_UNREADY_NOTE = "Waiting: the service that sends our email is not ready right now, so this step is tried again later. If it still cannot go, the run stops here and says so.";
/** A step whose room at Amazon SES was taken before its try too many times (waitOrStop, SES_PARKS_PER_RUN). */
const SENDER_PARKS_SPENT_NOTE = "Waiting: room at the service that sends our email was taken by other email before this step could go, too many times. It is tried a few more times; if it still cannot go, the run stops here and says so.";

/** What a step waiting on a store switched off after notices says (sendDueSteps; when it is looked at again: lib/flow-retry.ts). */
const SWITCHED_OFF_WAIT = `Waiting: your store is switched off after notices about its content. This step is checked again by itself and goes on at the first check after your store is back on. If your store is still switched off ${MAX_WAIT_DAYS_PER_STEP} days after this step began to wait, the run stops here, with nothing done at this step.`;

/**
 * People at a step that has to wait: each wait is counted on their run, and
 * each is tried again when lib/flow-retry.ts says, or stops there with
 * nothing done when the run has waited as often or as long as it may. What
 * comes back is the queue's new entries and each person's outcome.
 *
 * Except a wait only for room at Amazon SES ("sender"; ALL-160, the owner's
 * rule LC: email waits in the Amazon queue and is never discarded): while SES
 * is set up and ready it is not counted against MAX_WAITS_PER_RUN. The step
 * stays in the queue, parked at SES_PARK_SCORE plus the second it was first
 * parked at this step, where no job takes it by time, and wakeSesWaits puts
 * it back when Amazon's room is confirmed. Each park is counted on the run,
 * at most SES_PARKS_PER_RUN; past it, or without SES set up and ready, the
 * step waits as any other wait does (lib/flow-limits.ts).
 */
async function waitOrStop(
  flowId: string,
  group: string,
  index: number,
  everyone: { email: string; reason: WaitReason; note: string }[],
  nowSeconds: number,
  known: { windowEnd?: number | null; pauseUntil?: number | null } = {},
  gens?: Map<string, string>,
): Promise<{ queue: (string | number)[][]; outcomes: Settled[] }> {
  const queue: (string | number)[][] = [];
  const outcomes: Settled[] = [];
  const waitingForAmazon = everyone.filter((p) => p.reason === "sender");
  // Parked without a bound only when Amazon SES is set up and its state is read: only then can room be confirmed and
  // the step woken. Otherwise the wait is counted as any other, and its words never say it goes out by itself.
  const parkable = waitingForAmazon.length > 0 && isSesConfigured() && (await sesReady().catch(() => null)) !== null;
  const countedWaits: typeof everyone = everyone.filter((p) => p.reason !== "sender");
  if (waitingForAmazon.length && !parkable) countedWaits.push(...waitingForAmazon.map((p) => ({ ...p, note: SENDER_UNREADY_NOTE })));
  if (parkable) {
    // Each park counted on the run, at most SES_PARKS_PER_RUN (lib/flow-limits.ts); a step parked again keeps the
    // second it was first parked at this step, so the longest waiting email stays first. Past the bound, or with a
    // count not read exactly, the step waits as any other wait does, and the run stops when that runs out.
    // Counted only on the run this step was taken for (its generation), as the waits below (Claude 3 local on #4234).
    const parks = await countSesParks(flowId, waitingForAmazon.map((p) => p.email), index, nowSeconds, gens);
    for (const p of waitingForAmazon) {
      const park = parks.get(p.email) ?? null;
      if (!park || park.parks > SES_PARKS_PER_RUN) {
        countedWaits.push({ ...p, note: SENDER_PARKS_SPENT_NOTE });
        continue;
      }
      queue.push(["ZADD", QUEUE, SES_PARK_SCORE + park.since + FIRST_DELAY_SECONDS, `${group}|${p.email}`]);
      outcomes.push({ email: p.email, state: "deferred", note: SENDER_WAIT_NOTE, to: index });
    }
  }
  const people = countedWaits;
  if (!people.length) return { queue, outcomes };
  // A look while the store is switched off is counted as half a wait (lib/flow-limits.ts, SWITCHED_OFF_LOOKS_PER_WAIT);
  // a batch waits for one reason, but each person is counted by their own. Counted only on the run this step was
  // taken for (its generation, Codex L's MEDIUM on #4234).
  const off = people.filter((p) => p.reason === "switched_off").map((p) => p.email);
  const whole = people.filter((p) => p.reason !== "switched_off").map((p) => p.email);
  const counted = new Map([...(await countWaits(flowId, whole, index, nowSeconds, false, gens)), ...(await countWaits(flowId, off, index, nowSeconds, true, gens))]);
  for (const p of people) {
    const count = counted.get(p.email) ?? null;
    const stop = stopWaiting(count, nowSeconds);
    if (stop || !count) {
      outcomes.push({ email: p.email, state: "failed", note: stop ?? "Stopped here.", to: -1, status: "ended" });
      continue;
    }
    queue.push(["ZADD", QUEUE, nextTry(p.reason, p.reason === "switched_off" ? looksUsed(count) : count.waits, nowSeconds, { ...known, since: count.since, offSince: count.offSince }), `${group}|${p.email}`]);
    outcomes.push({ email: p.email, state: "deferred", note: p.note, to: index });
  }
  return { queue, outcomes };
}

/** Shown on the held runs screen for a run held because the workflow's steps changed places (sendDueSteps). */
export const LAYOUT_HOLD_NOTE = (index: number) =>
  `${LAYOUT_HOLD_START} while this person was waiting, so step ${index + 1} may not be the one they were due. Choose to send step ${index + 1} as it is now, skip it, or end the run.`;

export type ResolveChoice = "continue" | "retry" | "end";
export const RESOLVE_CHOICES: readonly ResolveChoice[] = ["continue", "retry", "end"];

/**
 * The creator's answer for a run held at a step whose outcome is unknown
 * (lib/flow-runs.ts): "continue" (it went through: on to the step after),
 * "retry" (do that step again, knowing it may arrive twice) or "end". Only
 * one answer is ever taken for a hold.
 */
export async function resolveHeldRun(store: Store, flowId: string, person: string, choice: ResolveChoice): Promise<"ok" | "unknown" | "not_held" | "paused" | "retry_limit"> {
  if (!store.listId) return "unknown";
  const flows = await readFlowListStrict(store.listId);
  const flow = flows.find((f) => f.id === flowId);
  if (!flow) return "unknown";
  const found = await readRun(flowId, person);
  if (!found) return "unknown";
  const { run } = found;
  if (run.status !== "held" || !run.open || !run.email) return "not_held";
  if (choice !== "end" && !flow.active) return "paused";
  // Trying again is bounded (lib/flow-limits.ts): past it, continue or end.
  if (choice === "retry" && (run.retries >= MAX_RETRIES_BY_YOU || !(await countRetry(flowId, person, MAX_RETRIES_BY_YOU)))) return "retry_limit";
  // Where the step is now: an edit may have moved it, or taken it out.
  const at = flow.steps.findIndex((s) => s.id === run.open.split(":")[1]);
  const target = choice === "end" ? -1 : choice === "retry" ? at : at >= 0 ? afterIndex(flow.steps, at) : -1;
  const status = choice === "end" ? "ended" : target < 0 ? "done" : "running";
  const note =
    choice === "end"
      ? "Ended by you."
      : choice === "retry"
        ? target < 0 ? "You chose to try it again, but the step is no longer in the workflow, so the run ended." : "Tried again at your request. If the first attempt went through, this may happen twice."
        : target < 0 ? "Marked as done by you; it was the last step." : `Marked as done by you; going on to step ${target + 1}.`;
  const now = Math.floor(Date.now() / 1000);
  const next = target < 0 ? undefined : {
    key: QUEUE,
    due: choice === "retry" ? now : now + flow.steps[target].delayHours * 3600,
    member: `${store.listId}|${store.handle}|${flowId}|${target}|${run.email}`,
  };
  // The step it goes on to was chosen from the workflow as read here: stamped no lower than its layout mark, so a run sent
  // on right after a save is not held again for that save.
  return await releaseHold(store.listId, flowId, person, run.open, note, status, target, layoutStamp(flow, now), next) ? "ok" : "not_held";
}

/**
 * A wait for someone taken out by another workflow meanwhile (act, "stop") ends their run at this step, as "ended",
 * written over the stop's own note; never left "waiting" with nothing queued. Pure, so it is tested on its own.
 */
export function endedIfTakenOut(outcomes: Settled[], stay: ReadonlySet<string>): Settled[] {
  return outcomes.map((o) => (stay.has(o.email) ? o : { ...o, status: "ended" as const, to: -1, note: "Taken out by another workflow before this step was done, so the run ended here." }));
}

/**
 * Sends every step that is due, and lines up the next one. For the scheduled
 * job. Everyone due for the same email of the same sequence goes in one batch.
 */
export async function sendDueSteps(
  load: (handle: string) => Promise<Store | null>,
  deadline: number,
): Promise<{ sent: number; dropped: number; later: number }> {
  const counts = { sent: 0, dropped: 0, later: 0 };
  if (!isRedisConfigured()) return counts;
  const stores = new Map<string, Store | null>();
  // Each store's workflows, read once a job, with the second they were read (taken just before the read). Every run
  // this job moves on is stamped with that second, not the moment it is written: the stamp then says which list chose
  // the step they are queued for, so a save that changes places later in the same job (Flow.layoutAt) is after it, and
  // the next job holds them instead of sending the step now at that position (#4539, comment 6900339629).
  const flowsFor = new Map<string, { flows: Flow[]; readAt: number }>();
  // What an earlier run took and never finished goes back in the queue first.
  const [stuck] = await redisPipeline([["ZRANGEBYSCORE", LEASE, 0, Math.floor(Date.now() / 1000), "LIMIT", 0, 1000]]);
  const orphans = Array.isArray(stuck) ? (stuck as string[]) : [];
  if (orphans.length) await moveMembers(LEASE, QUEUE, Math.floor(Date.now() / 1000), orphans);
  // Steps parked for Amazon SES room come back only when that room is confirmed. A failure here wakes nobody and
  // stops nothing: they stay parked for the next job.
  await wakeSesWaits(Math.floor(Date.now() / 1000)).catch((error) => console.error("waking workflow steps waiting for Amazon SES failed", error));
  while (Date.now() < deadline) {
    const now = Math.floor(Date.now() / 1000);
    const [due] = await redisPipeline([["ZRANGEBYSCORE", QUEUE, 0, now, "LIMIT", 0, 300]]);
    const members = Array.isArray(due) ? (due as string[]) : [];
    if (!members.length) break;
    // Whoever removes a member from the queue is the one who sends it.
    // Off the queue and into the lease in one step, at this take's own score (leaseScore): an answer not read leaves
    // them leased, sent by nobody this run, and the orphan pass puts them back once the lease runs out.
    const score = leaseScore(now);
    const taken = await moveMembers(QUEUE, LEASE, score, members);
    const groups = new Map<string, string[]>();
    members.forEach((member, i) => {
      if (!taken[i]) return;
      // listId|handle|flowId|step|address — an address may itself hold a "|".
      const parts = member.split("|");
      const group = parts.slice(0, 4).join("|");
      groups.set(group, [...(groups.get(group) ?? []), parts.slice(4).join("|")]);
    });

    for (const [group, emails] of groups) {
      // Back in the queue for a later run, but only for whoever still holds this step's lease entry: a stop step of
      // another workflow, done earlier in this batch, removes it (act, "stop"), and that run stays ended. As with the
      // orphans above, whoever removes the lease entry is the one who puts it back.
      // Only this take's own entries: one a later run took over is that run's (Codex G2, #2287).
      const putBack = async (at: number) => {
        await moveOwnBack(score, at, emails.map((email) => `${group}|${email}`));
      };
      if (Date.now() > deadline) {
        // Out of time: back in the queue for the next run, untouched.
        await putBack(now);
        continue;
      }
      try {
        await sendGroup(group, emails, score);
        await dropOwnLeases(emails.map((email) => `${group}|${email}`), score);
      } catch (error) {
        // Put back for a later run rather than lost; the send's own key keeps
        // anybody it already reached from getting it twice.
        console.error("sending a sequence step failed", error);
        await putBack(now + 600).catch(() => {});
      }
    }
  }
  return counts;

  async function sendGroup(group: string, emails: string[], score: number): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const [listId, handle, flowId, stepRaw] = group.split("|");
    const index = Number(stepRaw);
    // A stop step of another workflow takes someone out of this one by removing this step's lease entry (act,
    // "stop"). Every attempt queued from here goes through QUEUE_IF_LEASED, so a run taken out is never queued again,
    // however late the stop lands. The commands are ZADDs of QUEUE: [ZADD, QUEUE, score, member].
    const personIn = (command: (string | number)[]) => String(command[3]).split("|").slice(4).join("|");
    const queueHeld = async (commands: (string | number)[][], extra: (string | number)[][] = []): Promise<Set<string>> => {
      const out = new Set<string>();
      if (!commands.length && !extra.length) return out;
      const sent = [...commands.map((c) => ["EVAL", QUEUE_IF_LEASED, 2, LEASE, QUEUE, `${group}|${personIn(c)}`, c[2], String(c[3]), String(score)]), ...extra];
      const reply = await redisPipeline(sent);
      if (!Array.isArray(reply) || reply.length !== sent.length) throw new FlowWriteUnconfirmed();
      commands.forEach((c, i) => {
        const answer = Number(reply[i]);
        if (answer === 0) out.add(personIn(c));
        else if (answer !== 1) throw new FlowWriteUnconfirmed();
      });
      // Who was taken out: nothing was queued for them.
      return out;
    };
    if (!stores.has(handle)) stores.set(handle, await load(handle));
    const store = stores.get(handle);
    if (!store || store.listId !== listId) {
      counts.dropped += emails.length;
      return;
    }
    if (!flowsFor.has(listId)) {
      const readAt = Math.floor(Date.now() / 1000);
      // An unreadable list throws, nothing is kept, and the batch goes back in the queue (CX-123 rule 24).
      flowsFor.set(listId, { flows: await readFlowsExact(listId), readAt });
    }
    const { flows: listed, readAt: listReadAt } = flowsFor.get(listId)!;
    const flow = listed.find((f) => f.id === flowId);
    const step = flow?.steps[index];
    // With the rows, who still holds this step's lease entry, and the generation of their run: each lease entry and
    // its run's generation are one command (lib/flow-runs.ts LEASE_AND_GEN, in place of the lease entry's ZSCORE, so a
    // step costs what it did). Read before anything is written, so every later write (a note, the claim, a wait, the
    // outcome) carries the generation and lands only on the run this step was taken for, never on the run the same
    // person started again after being erased meanwhile (Codex L's MEDIUM on #4234). Taken out by another workflow's
    // step since this batch was taken (act, "stop"): the stop wrote the run's end, so nothing is queued, noted or
    // attempted for them, whatever the step's condition says.
    // A workflow whose steps changed places (Flow.layoutAt): with them, when each run last moved, read in the same step
    // (#4539), so a run queued before the save is held for the creator instead of sent the step now at its position.
    const reshaped = flow && typeof flow.layoutAt === "number" ? flow.layoutAt : null;
    const reply: unknown = await redisPipeline([
      ["HMGET", leadsKey(listId), ...emails],
      ...emails.map((email) => leaseAndGenCommand(LEASE, `${group}|${email}`, flowId, email)),
      ...(reshaped === null ? [] : emails.map((email) => runStampCommand(flowId, email))),
    ]);
    // Only an exact reply decides: a row that is exactly nil is "no longer on your list", a score that is exactly nil is
    // "taken out", a generation is exactly 32 hex characters or nil (a run with none). Any other shape is unknown:
    // neither of those, and no go-ahead to send either. The batch goes back in the queue (sendDueSteps puts it back on a
    // throw) and is done on a later run (CX-123 rule 24). The outer reply, the rows and each pair are read from their
    // own slots (repliesFor): a hole, a getter or a Proxy is not a reply, so neither a missing row nor a missing score
    // is ever read as nil or as held (Codex U on #3124).
    const replies = repliesFor(reply, emails.length * (reshaped === null ? 1 : 2) + 1);
    const rows = replies ? repliesFor(replies[0], emails.length) : null;
    const pairs = replies ? replies.slice(1, emails.length + 1).map((r) => repliesFor(r, 2)) : [];
    const scores: unknown[] = pairs.map((pair) => (pair ? pair[0] : undefined));
    // Named apart from `score`, this take's own lease score, which the held filter below compares against (#2287).
    const scoreShape = (s: unknown) => s === null || ((typeof s === "number" || (typeof s === "string" && s.trim() !== "")) && Number.isFinite(Number(s)));
    // Each run's last move: a number, or exactly nil (no run): anything else is unknown (rule 24), never "after".
    const stamps: unknown[] = replies && reshaped !== null ? replies.slice(emails.length + 1) : [];
    const stamp = (s: unknown) => s === null || (typeof s === "string" && /^\d{1,12}$/.test(s)) || (typeof s === "number" && Number.isSafeInteger(s));
    if (!rows || rows.some((r) => r !== null && typeof r !== "string") || pairs.some((pair) => !pair || genOf(pair[1]) === null) || !scores.every(scoreShape) || !stamps.every(stamp)) {
      throw new Error("A due workflow step's rows or lease entries could not be read");
    }
    const gens = new Map(emails.map((email, i) => [email, genOf(pairs[i]![1]) ?? ANY_GEN]));
    const ofRun = <T extends { email: string }>(xs: T[]): (T & { gen: string })[] => xs.map((x) => ({ ...x, gen: gens.get(x.email) ?? ANY_GEN }));
    if (!flow || !flow.active || !step || monthlyAllowance(store) === 0) {
      counts.dropped += emails.length;
      // Written in the run's history, so a run that ends this way says why.
      if (flow) {
        const note = !flow.active ? "The workflow was paused, so this run ended here." : !step ? "This step was removed from the workflow, so this run ended here." : "Email is not part of this store's plan now, so this run ended here.";
        await noteRuns(flow.id, ofRun(emails.map((email) => ({ email, index, stepId: step?.id ?? "", kind: "run", state: "ended" as const, note, to: -1, status: "ended" as const }))), now).catch(() => {});
      }
      return;
    }
    // Switched off after notices about its content (lib/takedown.ts; any value but nothing or "" reads as off, rule
    // 24): no step is done, an email or an action. Each waits as every other wait does (waitOrStop: counted on the
    // run, its looks spread over MAX_WAIT_DAYS_PER_STEP (lib/flow-retry.ts), each half a wait of MAX_WAITS_PER_RUN, then
    // the run stops, saying why), queued only
    // while its lease entry is still there. Nothing is claimed, so an attempt an earlier try left open stays open.
    if (store.suspended) {
      const waiting = await waitOrStop(flow.id, group, index, emails.map((email) => ({ email, reason: "switched_off" as const, note: SWITCHED_OFF_WAIT })), now, {}, gens);
      const out = await queueHeld(waiting.queue);
      const later = waiting.queue.filter((c) => !out.has(personIn(c))).length;
      counts.later += later;
      counts.dropped += emails.length - later;
      const ended = waiting.outcomes.filter((o) => o.state === "failed");
      await noteRuns(flow.id, ofRun(ended.map((o) => ({ email: o.email, index, stepId: step.id, kind: step.action ? step.action.do : "email", state: "ended" as const, note: o.note, to: -1, status: "ended" as const }))), now).catch((error) => console.error("writing workflow history failed", error));
      return;
    }
    // Every run this batch moves is stamped from the list as read: its read second, or the layout mark that list
    // already holds when that is later (layoutStamp), so a save after this read is always after the stamp.
    const chosenAt = layoutStamp(flow, listReadAt);
    const found: unknown[] = rows;
    // Held at this take's own score: an entry a later run took over is not this run's (Codex G2, #2287).
    const held = new Set(emails.filter((_, i) => scores[i] !== null && Number(scores[i]) === score));
    counts.dropped += emails.length - held.size;
    // Who is still on the list, and of them, who has reached the sequence's
    // end and who this step is not for (lib/flow-rules.ts) — read from the
    // same rows, so a condition costs no read of its own.
    const paid = flow.goal || step.when ? new Set(idsOfKind(store, "paid")) : new Set<string>();
    // Who used a link in the email before, for a condition on it: only ever
    // somebody who allowed it to be seen (lib/mail-clicks.ts).
    const before = flow.steps[index - 1];
    const used = readsEmailBefore(step.when) && before ? await usedLinkIn(listId, stepCampaign(flow.id, before.id), emails) : new Set<string>();
    // Where each is in a course, for a condition on one: two reads for the
    // whole batch, whatever its size (lib/learn.ts).
    const progress = step.when && isCourseIf(step.when.if) && "productId" in step.when ? await courseProgress(store, step.when.productId, emails) : null;
    const kind = step.action ? step.action.do : "email";
    const still: string[] = [];
    const onward: { email: string; to: number }[] = [];
    const notes: Parameters<typeof noteRuns>[1] = [];
    let done = 0;
    let left = 0;
    // Queued before the steps changed places: the place they hold may now be another step. Held for the creator.
    // A save marks the workflow strictly after the second it is saved in (nextLayoutAt), and a run is stamped from the
    // list that chose its step (chosenAt, layoutStamp): a run chosen before the save is below the mark, even in the
    // save's own second, and one chosen from a list that holds the mark is not. A save later in this same job, while
    // this list is still the one in use, is after the stamp: it is held next time.
    const stale: Parameters<typeof holdRuns>[4] = [];
    emails.forEach((email, i) => {
      if (!held.has(email)) return;
      if (reshaped !== null && (stamps[i] === null || Number(stamps[i]) < reshaped)) {
        stale.push({ email, score: Number(scores[i]), stamp: String(stamps[i] ?? "") });
        return;
      }
      const contact = parseContact(found[i]);
      if (!contact || !mailable(contact)) {
        counts.dropped += 1;
        notes.push({ email, index, stepId: step.id, kind: "run", state: "ended", note: "No longer on your list: they unsubscribed, an email to them bounced, or they were removed.", to: -1, status: "left" });
        return;
      }
      if (flow.goal && reached(flow.goal, contact, paid)) {
        done += 1;
        notes.push({ email, index, stepId: step.id, kind: "run", state: "goal", note: "Reached the workflow's goal before this step, so the run ended.", to: -1, status: "goal" });
        return;
      }
      if (step.when && !holds(step.when, { ...contact, used: used.has(email), course: progress?.get(email), half: halfOf(flow.id, email) }, paid)) {
        const to = elseIndex(flow.steps, index);
        if (to < 0) {
          left += 1;
          notes.push({ email, index, stepId: step.id, kind, state: "skipped", note: step.otherwise === "skip" ? "The condition did not hold, and this was the last step." : "The condition did not hold, so the run ended here.", to: -1, status: step.otherwise === "skip" ? "done" : "ended" });
        } else {
          onward.push({ email, to });
          notes.push({ email, index, stepId: step.id, kind, state: "skipped", note: `The condition did not hold; went on to step ${to + 1}.`, to, status: "running" });
        }
        return;
      }
      still.push(email);
    });
    // Skipped: on to where the condition sends them, its wait counted from
    // now, as if this step had been done.
    const moved: (string | number)[][] = onward.map(({ email, to }) => ["ZADD", QUEUE, now + flow.steps[to].delayHours * 3600, `${listId}|${handle}|${flowId}|${to}|${email}`]);
    const tallies: (string | number)[][] = [];
    if (done) tallies.push(["HINCRBY", statsKey(flow.id), "reached", done]);
    if (left + onward.length) tallies.push(["HINCRBY", statsKey(flow.id), "skipped", left + onward.length]);
    const skippedOut = await queueHeld(moved, tallies);
    counts.dropped += skippedOut.size;
    await noteRuns(flow.id, ofRun(notes.filter((n) => !skippedOut.has(n.email))), chosenAt).catch((error) => console.error("writing workflow history failed", error));
    if (stale.length) {
      counts.dropped += stale.length;
      await holdRuns(listId, flow.id, index, step.id, stale, LAYOUT_HOLD_NOTE(index), { key: LEASE, group }, chosenAt);
    }
    if (!still.length) return;
    const mine = still;

    // The attempt is written down before anything is done (lib/flow-runs.ts).
    // Whoever already has an attempt open here is held, never tried again.
    // It is written only while this take still holds the person's lease at its own score, their run holds its address
    // and is the run this step was taken for (its generation), in the same Redis step (CLAIM_IF_RUN): someone erased,
    // taken out, taken over or started again after their row was read is `gone`, and nothing of theirs is written
    // back (Codex L and G2 on #2287; Codex L's MEDIUM on #4234).
    let claim: { claimed: string[]; open: string[]; gone: string[]; opens: Map<string, string> };
    try {
      claim = await claimAttempts(flow.id, mine, index, step.id, kind, chosenAt, gens, { key: LEASE, member: (email) => `${group}|${email}`, score });
    } catch {
      // Nothing was attempted: back in the queue, as before history existed, unless taken out meanwhile.
      const out = await queueHeld(mine.map((email) => ["ZADD", QUEUE, now + 600, `${group}|${email}`]));
      counts.later += mine.length - out.size;
      counts.dropped += out.size;
      return;
    }
    // Erased since they were taken from the queue: nothing is done for them, and nothing of theirs is written again.
    counts.dropped += claim.gone.length;
    if (claim.open.length) {
      // Not this step's own attempt, so any open one of this run (its generation still checked).
      await settleAttempts(listId, flow.id, index, step.id, kind, ofRun(claim.open.map((email) => ({ email, state: "uncertain" as const, note: "An earlier attempt at this step has no confirmed outcome, so it was not tried again.", to: index }))), chosenAt).catch(() => {});
    }
    // Read again right before the step does anything: someone this run's take no longer holds (taken out, or taken
    // over by a later run that took the same entry) is that run's, and this one does nothing for them, not even a
    // note in the run's history (Codex G2 on #2287, C3-141). Someone erased after the claim lost their run, its history
    // and their lease in that erasure, so nothing of theirs is left to clear here.
    const going = await stillHeld(group, claim.claimed, score);
    counts.dropped += claim.claimed.length - going.length;
    // Each outcome below is for this step's own attempt of this run: its generation and the attempt claimAttempts wrote.
    const claimedBy = claim.opens;
    const own = (xs: Settled[]): Settled[] => xs.map((x) => ({ ...x, gen: gens.get(x.email) ?? ANY_GEN, open: claimedBy.get(x.email) ?? "*" }));
    if (!going.length) return;
    const to = afterIndex(flow.steps, index);
    const queueNext = (people: string[]): (string | number)[][] =>
      to < 0 ? [] : people.map((email) => ["ZADD", QUEUE, now + flow.steps[to].delayHours * 3600, `${listId}|${handle}|${flowId}|${to}|${email}`]);
    // Never someone a later run took over (C3-141): they are left out before this, and never settled here.
    const settled = (people: Acted[], stay: Set<string>): Settled[] =>
      people.flatMap((p) => (p.state === "superseded" ? [] : [{ ...p, state: p.state }])).map((p) => (stay.has(p.email) || p.state === "deferred" ? { ...p, to: p.state === "deferred" ? index : to } : { ...p, to: -1, status: "ended" as const, note: `${p.note} Taken out by another workflow, so nothing after this step is sent.` }));
    // The next step is queued before the attempt is cleared. If clearing then
    // fails, the attempt stays open and the next step holds the run rather
    // than letting anything happen twice; if queueing fails, the run is held here.
    let queued = false;
    try {
      // A step that acts instead of writing: done for everyone it is for, then
      // on to where it leads, its wait counted from now.
      if (step.action) {
        const acted = await act(store, listed, step.action, going, { flow, step, index, listReadAt, lease: (email) => ({ member: `${group}|${email}`, score }) }).catch((): Acted[] => each(going, "uncertain", "The outcome of this action could not be confirmed."));
        // Someone a later run took over is that run's: nothing is noted, queued or settled for them here (C3-141).
        const superseded = new Set(acted.filter((o) => o.state === "superseded").map((o) => o.email));
        const outcomes = acted.filter((o) => o.state !== "superseded");
        // Anybody act did not answer for has no known outcome.
        const answered = new Set(acted.map((o) => o.email));
        const all = [...outcomes, ...each(going.filter((e) => !answered.has(e) && !superseded.has(e)), "uncertain", "The outcome of this action could not be confirmed.")];
        const confirmed = all.filter((o) => o.state === "confirmed" && o.changed).map((o) => o.email);
        // A failed action is written down and the run goes on: one missing deal does not stop the emails after it.
        const onwards = all.filter((o) => o.state === "confirmed" || o.state === "failed").map((o) => o.email);
        const waiting = await waitOrStop(flow.id, group, index, all.filter((o) => o.state === "deferred").map((o) => ({ email: o.email, reason: o.wait ?? "retry", note: o.note })), now, {}, gens);
        const out = await queueHeld([...queueNext(onwards), ...waiting.queue], confirmed.length ? [["HINCRBY", statsKey(flow.id), "acted", confirmed.length]] : []);
        const stay = new Set(going.filter((email) => !out.has(email)));
        queued = true;
        await settleAttempts(listId, flow.id, index, step.id, kind, own([...settled(all.filter((o) => o.state !== "deferred"), stay), ...endedIfTakenOut(waiting.outcomes, stay)]), chosenAt);
        return;
      }

      const key = `fl:${flow.id}:${step.id}:${createHash("sha256").update([...going].sort().join(",")).digest("hex").slice(0, 32)}`;
      const result = await sendTo(store, going, step.subject, step.body, key, { medium: "sequence", campaign: stepCampaign(flow.id, step.id) }).catch(() => null);
      if (!result) {
        queued = true;
        await settleAttempts(listId, flow.id, index, step.id, kind, own(going.map((email) => ({ email, state: "uncertain", note: "Sending was interrupted; whether this email went out could not be confirmed.", to: index }))), chosenAt);
        return;
      }
      const uncertain = new Set(result.uncertain ?? []);
      const rest = result.rest.filter((email) => !uncertain.has(email));
      const refused: Settled[] = [];
      // Refused for good, address by address (lib/mail.ts sendTo, `refused`): known not sent, never uncertain;
      // the run ends there, saying why. The others in the batch went and go on to the next step.
      if (result.refused?.length) {
        counts.dropped += result.refused.length;
        refused.push(...result.refused.map((r) => ({
          email: r.email,
          state: "failed" as const,
          note: r.removed
            ? "The email service refused this address, so it was taken off your list and the run ended."
            : "The email service did not accept this email for this address, so the run ended.",
          to: -1,
          status: "failed" as const,
        })));
      }
      let waiting: { queue: (string | number)[][]; outcomes: Settled[] } | null = null;
      const onQueue: (string | number)[][] = [];
      const tallies: (string | number)[][] = [];
      // Whoever sendTo skipped (in none of done, rest, uncertain and refused) was never handed to the sender: tokensFor
      // no longer found them mailable, or their link's write lost its compare-and-set three times. Their attempt must
      // not stay open. Their row is read again exactly: exactly gone, or exactly not mailable, ends the run as "left"
      // (below, settleLeftIfRun, main's #4307: written only where the run still exists, and a refused address is
      // accounted, never "left"); anyone else (still mailable after lost writes, or an unknown answer) waits to be tried
      // again, which cannot send twice because nothing went out to them.
      const answered = new Set([...result.done, ...result.rest, ...(result.refused ?? []).map((r) => r.email)]);
      const skipped = going.filter((email) => !answered.has(email) && !uncertain.has(email));
      const left: string[] = [];
      const again: string[] = [];
      if (skipped.length) {
        const rows = await redisPipeline([["HMGET", leadsKey(listId), ...skipped]])
          .then((reply) => repliesFor(repliesFor(reply, 1)?.[0], skipped.length))
          .catch(() => null);
        skipped.forEach((email, i) => {
          const row = rows?.[i];
          const contact = typeof row === "string" ? parseContact(row) : null;
          if (rows && (row === null || (contact && !mailable(contact)))) left.push(email);
          else again.push(email);
        });
      }
      const waits: { email: string; reason: WaitReason; note: string }[] = again.map((email) => ({ email, reason: "retry", note: "Waiting to be tried again later; it was not sent." }));
      if (rest.length) {
        if (result.stopped === "refused") {
          counts.dropped += rest.length;
          refused.push(...rest.map((email) => ({ email, state: "failed" as const, note: "The sender refused this email as it is, so the run ended.", to: -1, status: "failed" as const })));
        } else {
          // Tried again later rather than lost: when the month turns, at the next day, at the pause's end, or after
          // a growing delay; and at most MAX_WAITS_PER_RUN times a run (lib/flow-retry.ts). A wait only for Amazon SES room
          // ("sender") is not counted and never stops the run: it stays parked in the queue until room is confirmed (waitOrStop).
          const reason: WaitReason = result.stopped === "allowance" || result.stopped === "day" || result.stopped === "sender" || result.stopped === "paused" || result.stopped === "portion" ? result.stopped : "retry";
          const why =
            result.stopped === "allowance" ? "Waiting: this month's emails ran out. It goes out when the month turns." : result.stopped === "day" || result.stopped === "portion" || result.stopped === "sender" ? "Waiting for room to send; it goes out by itself." : result.stopped === "paused" ? "Waiting: email to your list is paused for now." : "Waiting to be tried again later; it was not sent.";
          waits.unshift(...rest.map((email) => ({ email, reason, note: why })));
        }
      }
      if (waits.length) {
        const window = allowanceWindow(store, now * 1000);
        // With each run's generation, as every late write of this step (main's #4234): a wait never lands on a run started
        // again after an erasure.
        waiting = await waitOrStop(flow.id, group, index, waits, now, { windowEnd: window ? Math.floor(window.end / 1000) : null, pauseUntil: result.pause?.until ?? null }, gens);
        onQueue.push(...waiting.queue);
      }
      if (result.done.length) {
        counts.sent += result.done.length;
        tallies.push(["HINCRBY", statsKey(flow.id), "sent", result.done.length]);
        onQueue.push(...queueNext(result.done));
      }
      // Queued only for whoever is still in this run: a stop that landed meanwhile took them out.
      const out = await queueHeld(onQueue, tallies);
      const stay = new Set(going.filter((email) => !out.has(email)));
      const outcomes: Settled[] = [
        ...result.done.map((email) =>
          stay.has(email)
            ? { email, state: "confirmed" as const, note: "Handed to the sender.", to }
            : { email, state: "confirmed" as const, note: "Handed to the sender. Taken out by another workflow, so nothing after this step is sent.", to: -1, status: "ended" as const },
        ),
        ...[...uncertain].map((email) => ({ email, state: "uncertain" as const, note: "The sender's answer was lost: this email may or may not have gone out, so it is not sent again by itself.", to: index })),
        ...refused,
      ];
      // Whoever the sender left out because they left the list after sendGroup read them (sendTo reads each row again:
      // unsubscribed, bounced, removed) is in none of its lists: nothing went to them, and their run ends as left, so
      // no attempt stays open for good (Claude 2 (nuvem D) bug hunt).
      // Each is written only where their run still exists: one erased meanwhile leaves nothing behind (Claude 7 on #4307).
      // Refused address by address (sendTo's fourth list, #3489) is accounted for: settled failed above, never also
      // "left" (Claude 1 on #4307).
      // Of them, only those whose row was read again as gone or not mailable (above); the rest wait to be tried again.
      const gone = left;
      if (gone.length) counts.dropped += gone.length;
      if (waiting) {
        const later = waiting.queue.filter((c) => !out.has(personIn(c))).length;
        outcomes.push(...endedIfTakenOut(waiting.outcomes, stay));
        counts.later += later;
        counts.dropped += waiting.outcomes.length - later;
      }
      queued = true;
      await settleAttempts(listId, flow.id, index, step.id, kind, own(outcomes), chosenAt);
      // Each with the generation of the run this step was taken from, as every late write here (own): one erased and
      // started again meanwhile is not ended as left.
      await settleLeftIfRun(flow.id, index, step.id, kind, gone, "No longer on your list: they unsubscribed, an email to them bounced, or they were removed.", now, gens);
    } catch (error) {
      // Something after the attempt could not be confirmed. The attempts stay
      // open, so nothing is repeated by itself; when nothing was queued after
      // them either, the runs are held here for the creator to see.
      console.error("finishing a workflow step failed", error);
      if (!queued) await settleAttempts(listId, flow.id, index, step.id, kind, own(going.map((email) => ({ email, state: "uncertain", note: "What happened at this step could not be confirmed.", to: index }))), chosenAt).catch(() => {});
    }
  }
}

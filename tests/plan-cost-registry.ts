import { CHAT_ADDRESS_FENCE_EXTRA_COMMANDS, CHAT_ADDRESS_FENCE_EXTRA_BYTES } from "@/lib/chat-summary";
import { CONTACT_LIVE_COMMANDS, INBOX_LIVE_BYTES, INBOX_OPEN_FENCE_COMMANDS } from "@/lib/inbox";
import { INDEXNOW_BATCH, sitemapUrls } from "@/lib/indexnow";
import { RELEASE } from "@/lib/redis-lock";
import { MAX_PER_DAY as CONTACTS_PER_DAY } from "@/lib/store-contact";
import { HELD_RECHECKS_PER_DAY, HELD_RETRY_COUNTER_SECONDS, HELD_MONTH_COUNT_SECONDS, heldRecheckMemoryUsd } from "@/lib/held-store-rules";
import { CURRENT_MAIL_REPORT_ADMISSION } from "@/lib/mail-report";
/**
 * Every metered feature's per-store worst month, in one registry (added 17
 * October 2026). tests/plan-cost-model.ts sums COST_LINES into worstCost,
 * which tests/spend-floor.test.ts holds to the owner's 60% after the 27.5%
 * stress tax, and tests/plan-cost-registry.test.ts fails when:
 *
 *   - a line's sources do not hold the constants it names (moved or renamed);
 *   - a counter in the code (withinLimit, withinMonth, withinStore,
 *     withinService, countUse) has a scope that no entry of SCOPES classifies,
 *     a store figure (takeAllowance) has a kind no line prices, or a file
 *     sends email with a meter EMAIL_SITES does not allow it;
 *   - an exported limit or cost constant in lib/ (a name with _PER_DAY,
 *     _MONTHLY, _INCLUDED, WORST_, _LIMITS, _BY_TIER, ALLOWANCE...) is cited by
 *     no line, no open item and no entry of NOT_A_COST.
 *
 * So a feature cannot add a per-use cost without saying where it is counted.
 *
 * Each line is the most one store on a plan can cost in one window at every
 * enforced cap at once, in dollars, from the rates in
 * lib/spend-cost-table.ts and tests/traffic-cost.ts. A request is costed by
 * the call, its CPU, 2 GB of memory for its wall time, its database commands
 * and the bytes it moves through the database; the shapes below are review
 * ceilings stated as such, like the visit's own (tests/traffic-cost.ts).
 * Daily windows that start with their first use can touch 32 windows of a
 * 31-day month; UTC-day and calendar-month counters touch 31 and 1.
 *
 * The window (since 17 October 2026, lib/allowance-window.ts) is the store's
 * billing month: one payment, one window, a monthly plan's period or a yearly
 * plan's month on the day it began, at most 31 days. So each allowance is
 * counted once per payment, as the floor test prices it. A billing month
 * touches 32 UTC days (part of its first and last), so a counter by the UTC
 * day is priced at DAY_WINDOWS, and one by the calendar month at two.
 *
 * OPEN lists the per-use costs that no monthly figure bounds yet. They are
 * not in worstCost, so the floor test does not certify them: the owner's rule
 * counts them as failing until each has a figure here.
 *
 * PER_PAYMENT_LINES (since 18 October 2026) are what one payment can leave
 * behind after its plan ends: what the store keeps until its closing day
 * (lib/plan-closing.ts), and its closing itself (closure). They happen once
 * a payment at the most, not once a window, and tests/spend-floor.test.ts
 * adds them once to each payment's worst case: so a store that paid once, a
 * single month, and closed carries all of it in that payment's own margin.
 */
import { paidStorageBytes } from "@/lib/storage-rules";
import { EXIT_NOTICE_DAYS, EXIT_RELEASED_MAX_BYTES } from "@/lib/exit-redirect-rules";
import { MAX_ADDRESSES } from "@/lib/store-field-rules";
import { LANDINGS_FENCE_COMMANDS } from "@/lib/campaign-landing-store";
import { CARD_FENCE_COMMANDS } from "@/lib/creator-card";
import { STORE_ALLOWANCES, NON_PAYING_ALLOWANCES, type AllowanceKind } from "@/lib/store-allowance-rules";
import { ESSENTIAL_PER_DAY, STUDIO_PAGE_UNITS } from "@/lib/studio-allowance-rules";
import { MARK_BY_MAX, MAX_BENEFITS_KEPT, MAX_BENEFIT_TEXT } from "@/lib/tier-benefit-rules";
import { EXTRA_REQUESTS, REQUESTS_PER_VISIT, SHARE_COMMANDS_PER_REQUEST, TRIAL_EXTRA_REQUESTS, TRIAL_VISITS, publicVisitLimit } from "@/lib/traffic-rules";
import { READ_SAMPLE } from "@/lib/page-read-sample";
import { TRIAL_ORDERS } from "@/lib/order-rules";
import { TRIAL_MONTHLY_EMAILS } from "@/lib/plan";
import { TRIAL_VIDEO_HOURS } from "@/lib/video-admission-rules";
import { TRIAL_DAILY_RUNS } from "@/lib/flow-limits";
import { PAID_STORES_PER_FREE_STORE } from "@/lib/free-pool-rules";
import { CERTIFICATE_PDF_MAX_BYTES } from "@/lib/certificate-pdf";
import { CERTIFICATE_PASS_EVERY_SECONDS, CERTIFICATE_REFUND_CHECKS_PER_MONTH, CERTIFICATE_REFUND_PAGES_PER_STORE, CERTIFICATE_REFUND_RETRY_CHECKS_PER_MONTH } from "@/lib/certificate-refunds";
import { LOST_DISPUTE_PAGES } from "@/lib/refunds";
import { REVIEW_REFUND_BUSY_WAIT_SECONDS, REVIEW_REFUND_FAILED_MARKS_PER_MONTH, REVIEW_REFUND_PAGES, REVIEW_REFUND_PASS_EVERY_SECONDS, REVIEW_REFUND_PAYMENTS_PER_MONTH, REVIEW_REFUND_ROWS_PER_MONTH } from "@/lib/review-proof";
import { REVIEW_REFUND_LOCK_WAIT_MS } from "@/lib/reviews";
import { RECEIPT_BATCH_SHAPE } from "@/lib/receipt-batch";
import { monthlyEmails, type Tier } from "@/lib/plan";
import { MAIL_CLICK_KEY_COMMANDS } from "@/lib/mail-clicks";
import { MAIL_GAP_COMMANDS_PER_CHECK, MAIL_GAP_TRIAL_CHECKS, mailGapCheckLimit } from "@/lib/mail-frequency";
/** A gap mark moved: its key (the gate's, the longest, is 92 characters with a 32-character store id: nl:mgap:gate:{32}:{32}:{13}) with a time or a claim value (23), rounded up (tests/store-data-registry.ts, MARK). */
const MAIL_GAP_MARK_BYTES = 160;
import { BESIDE_SAVE_COMMANDS } from "@/lib/store-data";
import { STORE_KEEP_LIVE_COMMANDS } from "@/lib/live-fence";
import { WINBACK_OFFER_COMMANDS } from "@/lib/winback";
import { MAX_DOOR_BYTES } from "@/lib/upload-door";
import { FREE_PAUSE_ABOVE_BYTES } from "@/lib/delivery";
import { PAID_VIDEO_HOURS } from "@/lib/video-admission-rules";
import { TOP_HEIGHT, viewingBytes } from "@/lib/stream-rules";
import { VISITS_INCLUDED } from "@/lib/traffic-rules";
import { DELIVERY_WRITE_MAX_BYTES } from "@/lib/webhook-limits";
import { ORDERS_INCLUDED } from "@/lib/order-rules";
import { CONTACT_COMMANDS_MOST, CONTACT_READ_BYTES } from "@/lib/contacts";
import { MAX_CART } from "@/lib/cart-rules";
import { AUTOMATIC_AI_STORE_MICRO_USD } from "@/lib/ai-spend-policy";
import { AI_MONTHLY } from "@/lib/ai-rules";
import { AI_STEP_EXTRA_BYTES, AI_STOP_COMMANDS } from "@/lib/ai-steps";
import { AI_FILE_REDIS_BYTES, AI_FILE_REDIS_COMMANDS, AI_FILE_RENDER_SECONDS, AI_FILE_REPLY_BYTES, AI_FILE_SAVE_BYTES } from "@/lib/ai-file-rules";
import { protocolInfrastructureMicroUsd } from "@/lib/spend-cost-table";
import { PAID_UPLOAD_OPENS, uploadWorstCostMicroUsd } from "@/lib/upload-budget-policy";
import { BLOB_MEASURES_PER_DAY } from "@/lib/blob-tally";
import { DAILY_RUNS_BY_TIER, SES_WAKE_JOB_COMMANDS, SES_WAKE_JOBS_PER_DAY, WORST_COMMANDS_PER_RUN } from "@/lib/flow-limits";
import { IMPORT_ALLOWANCES, IMPORT_MIN_ROWS_PER_UPLOAD, IMPORT_WORST_BYTES_PER_ROW, IMPORT_WORST_COMMANDS_PER_ROW } from "@/lib/import-limits";
import { BATCH_BYTES, HELD_UPLOAD_SWEEP_COMMANDS, IMPORT_END_EXTRA_COMMANDS, JOB_WRITE_IF_EXTRA_COMMANDS, MAX_REPORT_ROWS, MOVED_EMAIL_EXTRA_COMMANDS, MOVE_HELD_PASSES, MOVE_HELD_PASS_COMMANDS, PAUSED_IMPORT_CHECKS, PAUSED_IMPORT_CHECKS_MONTH, PAUSED_IMPORT_PASSES, PAUSED_IMPORT_PASSES_MONTH, PAUSED_IMPORT_PASS_BYTES, PAUSED_IMPORT_PASS_COMMANDS, PAUSED_IMPORT_SKIP_BYTES, PAUSED_IMPORT_SKIP_COMMANDS } from "@/lib/imports";
import { INVITE_GONE_READ_COMMANDS } from "@/lib/move-members";
import { GIVE_BACK_FLOOR_EXTRA_COMMANDS, MAX_MAIL_BODY, MAX_SUBJECT } from "@/lib/mail";
import { MAX_POLL_OPTION, MAX_POLL_OPTIONS, MAX_POLL_QUESTION, POLL_VOTE_COMMANDS } from "@/lib/email-poll-rules";
import { MAX_TRIMMED_PAGE_CHARS } from "@/lib/clickfunnels-page";
import { IMPORTS_PER_SHARE_MONTH, MAX_APPLY_PAGES, PREVIEWS_PER_SHARE_MONTH, SHARE_LIMITS } from "@/lib/funnel-share-rules";
import { SHARE_FENCE_EXTRA_BYTES, SHARE_FENCE_EXTRA_COMMANDS } from "@/lib/funnel-share-store";
import { MAX_SECTION_BYTES } from "@/lib/saved-blocks";
import { MAX_PAGE_BYTES, MAX_PAGE_PICTURES } from "@/lib/sales-page";
import { PICTURE_DOOR_MAX } from "@/lib/picture-door";
import { QUIZ_MONTHLY_SUBMISSIONS } from "@/lib/quiz-usage-rules";
import { TEAM_LIMITS } from "@/lib/team-scheduling-rules";
import { HOST_LOCK_OWNER_COMMANDS, HOST_READING_FENCE_BYTES, HOST_READING_FENCE_COMMANDS, SYNC_SECONDS } from "@/lib/host-calendar";
import { MAX_TEAM, MEMBER_STORES_READ, TEAM_LOG_FENCE_COMMANDS } from "@/lib/team";
import { MAX_ANSWER_TEXT, MAX_FEEDBACK, MAX_TASK_FILE_BYTES, TASK_ROOM_BYTES, TRIAL_TASK_ROOM_BYTES } from "@/lib/assignment-rules";
import { COMMUNITY_PICTURES, PICTURE_BYTES, TRIAL_COMMUNITY_PICTURES } from "@/lib/community-picture-rules";
import { MAX_IMAGE_BYTES } from "@/lib/product-image";
import { MAX_STORE_LINKS } from "@/lib/store-link";
import { CLAIM_PAGES, CLOSING_DAYS, DEL_BATCH, ENDED_LIST_DOWNLOADS, ENDED_STORE_EXPORTS, ERASE_WITHIN_DAYS, FOLLOW_BATCH, RENEWALS_AT_ONCE, WARN_WEEK_DAYS } from "@/lib/plan-closing-rules";
import { MAX_CRM_FIELDS } from "@/lib/crm-rules";
import { PERSON_ARG_BYTES } from "@/lib/crm";
import { BUYER_NOTICE_DAYS, BUYER_SEND_DAYS, EMAILS_PER_BUYER_PER_ENDING, STRIPE_CALLS_PER_MEMBER, buyerNoticeCap } from "@/lib/closing-buyers-rules";
import { PAYPAL_PAGE, buyerPagesCap } from "@/lib/closing-buyers";
import { MAX_NAME_LENGTH as STORE_NAME_MOST, MAX_STORES_PER_ACCOUNT, MAX_STORE_BYTES, MOVE_BESIDE_BATCH, MOVE_BESIDE_BATCHES, MOVE_BESIDE_BATCH_COMMANDS, MOVE_BESIDE_SWEEP_COMMANDS } from "@/lib/store";
import { DELETED_STORE_DELETE_BATCH, DELETED_STORE_LIST_PAGES } from "@/lib/deleted-store-files";
import { FORGET_LATE_PASSES, FORGET_TRIES } from "@/lib/store-forget-retry";
import { NOTE_RUN_BYTES, NOTE_RUN_COMMANDS } from "@/lib/podcast-access";
import { BODIES_PER_READ } from "@/lib/course";
import { COURSE_BYTES, REFUND_MARK_BYTES, REFUND_MARKS_PER_READ, STUDENT_ROW_BYTES, bookWork } from "@/lib/api-read-rules";
import { BOOK_STRIPE_PAGES } from "@/lib/affiliates";
import { MAX_LEADS } from "@/lib/contact-rules";
import { BESIDE_POOL_BYTES, DATA_ROOM_BYTES, ENTRY_BYTES, NON_PAYING_DATA_ROOM_BYTES } from "@/lib/store-data-rules";
import { ORDER_KEY_BYTES } from "@/lib/order-data";
import { PERSON_RECORD_MONTHS } from "@/lib/joined-stores";
import { FOLLOWED_FAMILIES } from "@/lib/data-families";
import { MAX_PRODUCTS } from "@/lib/catalog-rules";
import { SALE_TEXT_LIMITS, SALES_ID_LENGTH, SALES_PAGE, SALES_SAFE_ID_LENGTH, SALES_TITLE_IDS } from "@/lib/api-sales";
import { BUMP_KEYS, MAX_BUNDLE_ITEMS, MAX_DELIVERED } from "@/lib/bundle-rules";
import { MAX_TITLE_LENGTH as SALES_LISTING_TITLE } from "@/lib/catalog-rules";
import { RESEND_TIMEOUT_MS, STRIPE_TIMEOUT_MS } from "@/lib/fetch-timeout";
import { MAX_LESSONS } from "@/lib/course";
import { MAX_POSTS, POSTS_PER_PAGE } from "@/lib/store-blog";
import { MAX_BUMPS } from "@/lib/product-extras";
import { ABOUT_FENCE_EXTRA_COMMANDS } from "@/lib/product-about-live";
import { AFFILIATE_ROW_CAP, PRODUCT_CARD_CPU_SECONDS, PRODUCT_CARD_HELD_SECONDS, PRODUCT_CARD_MAX_BYTES, type AffiliateLoadSize, type AffiliatePageSize, type SitemapSize } from "@/lib/public-read-rules";
import { BOOK_STRIPE_READS } from "@/lib/book-page-rules";
import { FEED_READING_CONFIG_BYTES, FEED_READING_FENCE_COMMANDS, FEED_TIMEOUT_MS, MAX_FEEDS, NEW_FEED_READING_FENCE_COMMANDS } from "@/lib/calendar-sync";
import { CALENDAR_CALLS, LISTING_READ_BYTES } from "@/lib/read-ceilings";
import { BOOK_SNAPSHOT_MAX_BYTES } from "@/lib/affiliate-book-snapshot";
import { SEARCH_PAGE } from "@/lib/community-search";
import { REFUND_CHECK_WAITS, TICKET_CUSTOMERS, TICKET_PAYMENT_PAGES, TICKET_PAYMENT_PAGE_BYTES, TICKET_REFUND_CHECKS, TICKET_REFUND_READ_BYTES, TICKET_SESSION_PAGES, TICKET_SESSION_PAGE_BYTES, TICKET_STRIPE_WAITS } from "@/lib/community-read-rules";
import { DEVICE_SENT_BYTES, MAX_MEMBER_DEVICES } from "@/lib/community-push";
import { MAX_MENTIONS } from "@/lib/community-mentions";
import { MAX_CHAT_KEPT } from "@/lib/community-chat-rules";
import { MAX_QUESTIONS, MAX_SPACES, MAX_WELCOME } from "@/lib/community-text";
import { SEARCH_MESSAGES } from "@/lib/community-dm";
import { MAX_FORMS } from "@/lib/forms";
import { EXPORT_COMMANDS, EXPORT_PAGE_SECONDS, EXPORT_STRIPE_PAGES } from "@/lib/store-export";
import { PATH_REFUND_PAGES, PATH_SALE_PAGES } from "@/lib/path-facts";
import { SNS_RECEIPT_COMMANDS_MOST, SNS_RECEIPT_VALUE_BYTES_MOST } from "@/lib/sns-receipt-rules";
import { ALL_TIME_PAGES } from "@/lib/stats";
import { BOOK_KEPT_SLICE, MAX_PAID_BYTES, PAYPAL_REFUNDS_READ, REFUND_TELL_TRIES_AT_MOST } from "@/lib/paypal-sales";
import { MAX_ENDPOINTS } from "@/lib/webhook-limits";
import { AGENDA_MAX_ROWS, AGENDA_ROW_SENT_BYTES, AGENDA_TASKS_BYTES } from "@/lib/person-agenda";
import { CRM_VALUE_SAVE_BYTES, CRM_VALUE_SAVE_COMMANDS, CRM_VALUE_SAVE_TRIPS } from "@/lib/crm";
import { LIFE_WRITE_MAX } from "@/lib/stats";
import { EMAIL_KEY_HOLDS_MS, SUMMARY_TRIES, SUMMARY_TRY_COMMANDS_MOST, SUMMARY_TRY_EXTRA_BYTES } from "@/lib/stats-report";
import { MARK, cappedByteMonths, closingBytes, followedBytes, reserveBytes, reservePeakBytes } from "./store-data-registry";
import {
  PROVIDER_CHARGES_BPS, R2_CLASS_A_MICRO_USD_PER_MILLION, R2_CLASS_B_MICRO_USD_PER_MILLION, UPSTASH_MICRO_USD_PER_GB_MONTH, UPSTASH_MICRO_USD_PER_GB_TRANSFER, UPSTASH_MICRO_USD_PER_MILLION_COMMANDS, VERCEL_CALL_MICRO_USD_PER_MILLION,
  VERCEL_CPU_MICRO_USD_PER_HOUR, VERCEL_FUNCTION_GB, VERCEL_MEMORY_MICRO_USD_PER_GB_HOUR, vaultRefusedPassMicroUsd,
} from "@/lib/spend-cost-table";
import { CDN_PER_REQUEST, PAGES_PER_VISIT, laterPageCost, readBeaconCost, readCeilingMarksCost, visitCost } from "./traffic-cost";
import { SHORT_LINK_COUNT_COMMANDS, SHORT_LINK_KNOWN_UNPAID_PER_HOUR, SHORT_LINK_MISSES_PER_ADDRESS, SHORT_LINK_MISS_WINDOW_MS, SHORT_LINK_OFF_AFTER_MS, SHORT_LINK_READ_COMMANDS, SHORT_LINK_REFUND_COMMANDS, SHORT_LINK_REST_COMMANDS, SHORT_LINK_REST_UNPAID_PER_HOUR, SHORT_LINK_RESTING_OWNER_MS, SHORT_LINK_PAID_BURST_COMMANDS, SHORT_LINK_PAID_FLIGHT_PER_STORE, SHORT_LINK_PAID_REFUSALS_PER_HOUR, SHORT_LINK_STORE_COUNT_COMMANDS, SHORT_LINK_STORE_READS_PER_HOUR, SHORT_LINK_STORE_REFUND_COMMANDS, SHORT_LINK_TIRED_MAX_MS, SHORT_LINK_TIRED_MS, SHORT_LINK_UNKNOWN_PAUSE_MS, SHORT_LINK_UNPAID_PER_HOUR, SHORT_LINK_UNPAID_READ_UNITS, SHORT_LINK_USED_UP_PAUSE_MS } from "@/lib/short-link-open-rules";
import { MAX_LINKS } from "@/lib/short-link-rules";
import { FLY_HOLD_SECONDS, FLY_SHARE_COMMANDS, MEASURE_LIST_PAGES } from "@/lib/stamp-cost-rules";
import { ASSISTANT_IN_PROGRESS_WAIT_MS, ASSISTANT_START_CUTOFF_MS, ASSISTANT_START_LIST_PAGES, ASSISTANT_START_STRIPE_CALLS, assistantMonthWorst } from "@/lib/store-assistant-rules";
import { ASSISTANT_ON_SALE } from "@/lib/opening";
import { NEXT_OFFER_CHOICES, NEXT_OFFER_COMMANDS, NEXT_OFFER_PRODUCTS } from "@/lib/next-offer-rules";
import { DRIP_MONTH_UNITS_PER_STORE_EMAIL, DRIP_START_COMMANDS } from "@/lib/drip-start-rules";
import { WINBACK_OPEN_STRIPE_CALLS } from "@/lib/winback";
import { MAX_SHELF } from "@/lib/course-shelf-rules";
import { ASSIST_REMIND_COMMANDS, ASSIST_REMIND_PRODUCTS } from "@/lib/assistant-reminder-rules";
import { BOOK_INVOICES_KEPT_BYTES, BOOK_INVOICES_KEPT_LINES, BOOK_KEPT_REFUND_BYTES, DONE_SET_BYTES, LISTING_BYTES, TASK_BYTES, type ReadWork } from "@/lib/api-read-rules";
import { DOWNLOAD_LOOKUP_COMMANDS, DOWNLOAD_LOOKUP_MS, ORDERS_BUNDLE_BYTES, ORDERS_OLDER_BYTES, ORDERS_OLDER_COMMANDS, ORDERS_OPEN_COMMANDS, ORDERS_OPEN_SECONDS, ORDERS_PAGE_BYTES } from "@/lib/buyer-orders-rules";
import { MOVES_PER_MGET, MOVE_BYTES, MOVE_KEY_BYTES } from "@/lib/call-moves-read";
import { MAX_PER_PERSON as AGREEMENTS_PER_PERSON, MAX_BODY as AGREEMENT_BODY, MAX_LINES as AGREEMENT_LINES, MAX_LINE_TEXT as AGREEMENT_LINE_TEXT, MAX_NAME as AGREEMENT_NAME, MAX_TITLE as AGREEMENT_TITLE } from "@/lib/agreement-rules";
import { MAX_EMAIL_LENGTH, MAX_OPEN_BROKEN_MOVES, MOVES_PER_MONTH } from "@/lib/auth";
import { MAX_PER_PERSON as REQUESTS_PER_PERSON } from "@/lib/payment-request-rules";
import { WAITING_SHOWN } from "@/lib/buyer-waiting";
import { MAX_PRODUCT_BYTES } from "@/lib/catalog";
import { MAX_COMPANIES_BYTES, MAX_COMPANY_PEOPLE, MAX_COMPANY_RECORD_BYTES, STUDIO_UNIT_SENT_BYTES } from "@/lib/crm-companies-rules";
import { type ReadShape, CALENDAR_BUILD_SHAPE, CALENDAR_FILE_BYTES, CALENDAR_POLL_SHAPE, CALENDAR_REFUSED_PRICED_PER_HOUR, CALENDAR_REFUSED_SHAPE, KEPT_READINGS_SHAPE, LIFE_FILL_SHAPE, LIST_MADE_SHAPE, MEMBERS_READ_SHAPE, SALES_READ_SHAPE, STATS_READ_SHAPE, STORE_LOCK_TRIES } from "@/lib/read-ceilings";
import { CALENDAR_BUILDS_PER_DAY, CALENDAR_COPY_SECONDS, CALENDAR_CREDITS_PER_DAY, CALENDAR_POLLS_PER_HOUR } from "@/lib/calendar-sync";
import { PATH_LEAD_COMMANDS } from "@/lib/path-lead";
import { HEAVY_READINGS_PER_DAY, READING_COPY_MAX_BYTES, READING_KEEP_SECONDS, READING_KINDS, STORE_READINGS_PER_DAY } from "@/lib/store-readings";
import { SUPPORT_ANNOUNCED_DAILY, SUPPORT_DAILY, SUPPORT_FILE_BYTES_DAILY, SUPPORT_HELD_NOTICES_DAILY } from "@/lib/inbound-mail";
import { UNWRITTEN_LINKS_PER_RUN, UNWRITTEN_LINK_COMMANDS } from "@/lib/winback-send";

export const GB = 1024 * 1024 * 1024;
/** Keeping a file, at the dearest of the three stores one may be in. */
export const STORAGE_PER_GB = 0.023;
/** Sending a file that is sold: nothing, from the store they are kept in. */
export const FILE_DELIVERY_PER_GB = 0;
export const STREAM_STORAGE_PER_GB = 0.02;
export const STREAM_DELIVERY_PER_GB = 0.005;
export const FETCHED_AHEAD = 1.25;
export const PER_EMAIL = 0.0009;
/** DR1 unit 1 components. A priced successful delivery is not evidence of
 * the live retry policy, total provider publications or admission funding.
 * Lua includes EVAL and every internal command. These are disconnected
 * sizing components, not an active plan coefficient: CX-112 keeps report
 * reads/writes without admission and without Redis IO. Future activation
 * must fund the entire callback lifecycle and add its retained bytes. */
export const MAIL_REPORT_COST_COMPONENTS = {
  firstOutcomeCommands: 8,
  duplicateOutcomeCommands: 4,
  reportReadCommands: 1,
  reportReadFields: 4,
  outcomeKindsPerSentEmail: 4,
  bytesPerSentEmail: 2048,
  retentionDays: 10,
  callbackAttemptsPerEmailCeiling: null,
  snsAndHostingMonthlyUsd: null,
  completeMonthlyUsd: null,
  reviewedAdmission: CURRENT_MAIL_REPORT_ADMISSION,
} as const;
/** Redis commands one callback attempt is billed at its most: the rate guard's two, the SNS receipt's and the report's first outcome. */
export const MAIL_CALLBACK_COMMANDS_PER_ATTEMPT = 2 + SNS_RECEIPT_COMMANDS_MOST + MAIL_REPORT_COST_COMPONENTS.firstOutcomeCommands;
/** The SNS receipt's key and value fit in one of the 256-byte transport records counted in mailReportCallbackCost (key prefix, an 80-character id, the value). */
export const SNS_RECEIPT_RECORD_BYTES_MOST = "nl:sns:seen:".length + 80 + SNS_RECEIPT_VALUE_BYTES_MOST;
/** One published delivery notice, without supplier free-tier credit:
 * SNS $0.50/million publishes + $0.60/million HTTPS deliveries, each 64 KiB
 * chunk charged. Read 2026-11-04: aws.amazon.com/sns/faqs/ and /sns/pricing/.
 * The caller MUST supply its regional data-out ceiling; null is unknown.
 * This is an explicit sizing calculation, never a current account review.
 * A retry is charged the full route envelope even when deduplication wins.
 * Thirty CPU seconds and 2 GB held for all 30 seconds use maxDuration, not
 * an observed fast callback. Redis commands = SET/INCR rate guard, the SNS
 * receipt at its most (lib/sns-receipt.ts, SNS_RECEIPT_COMMANDS_MOST: claim,
 * read-back, owner-bound take-over and done or let-go scripts with their inner
 * commands, eight since #2612; one before), and the report's EVAL plus its
 * seven internal commands: MAIL_CALLBACK_COMMANDS_PER_ATTEMPT. Storage
 * includes two report fields kept ten days and two 256-byte transport/guard
 * records per attempt kept a full day (above the actual minute-long guard).
 * Report fields are also in the data-family model: deliberately overlapping
 * reserves, never a discount to another feature's existing storage budget.
 */
export function mailReportCallbackCost(deliveries: number, attempts: number, snsTransferPerGb: number | null) {
  if (!Number.isSafeInteger(deliveries) || deliveries < 0 ||
      !Number.isSafeInteger(attempts) || attempts < 1 || attempts > 101 ||
      typeof snsTransferPerGb !== "number" || !Number.isFinite(snsTransferPerGb) || snsTransferPerGb <= 0 ||
      !Number.isSafeInteger(deliveries * attempts)) return null;
  const invocations = deliveries * attempts;
  const redisCommands = invocations * MAIL_CALLBACK_COMMANDS_PER_ATTEMPT;
  if (!Number.isSafeInteger(redisCommands)) return null;
  // Five chunks for an accepted 300,000-byte envelope, plus transport
  // headers. An oversized/rejected publication is outside this delivery
  // scenario; it does not become a free event or funded company expense.
  // Count a cold certificate fetch's 20,000 bytes on every attempt as well.
  const snsPerNotice = 5 * 0.5 / 1_000_000;
  const snsPerAttempt = 5 * 0.6 / 1_000_000 + 320_000 * snsTransferPerGb / 1e9;
  // Include CDN request and BOTH incoming and outgoing Fast Origin/Data
  // Transfer; model 32 KiB of headers plus 300,000 request/128 response bytes.
  // Regional account coverage still needs an independent review.
  const networkBytes = 300_000 + 128 + 32_768;
  const hostingPerAttempt = CALL + 30 * CPU_SECOND + 30 * MEMORY_SECOND + 2 / 1_000_000
    + networkBytes * (ORIGIN_PER_BYTE + 0.15 / 1e9);
  const redisPerAttempt = MAIL_CALLBACK_COMMANDS_PER_ATTEMPT * COMMAND + 4096 * DB_BYTE + 512 / 30 * DB_BYTE_MONTH;
  const retainedPerNotice = 512 * 10 / 30 * DB_BYTE_MONTH;
  const snsUsd = deliveries * (snsPerNotice + attempts * snsPerAttempt);
  const hostingUsd = invocations * hostingPerAttempt;
  const redisUsd = deliveries * (attempts * redisPerAttempt + retainedPerNotice);
  const totalUsd = deliveries * ((snsPerNotice + attempts * (snsPerAttempt + hostingPerAttempt + redisPerAttempt) + retainedPerNotice) * (1 + PROVIDER_CHARGES_BPS / 10_000));
  if (!Number.isFinite(totalUsd)) return null;
  return { notices: deliveries, invocations, redisCommands, snsUsd, hostingUsd, redisUsd, providerAllowanceUsd: totalUsd - snsUsd - hostingUsd - redisUsd, totalUsd };
}
/** An order's pages and jobs, set well over a visit's whole page (tests/traffic-cost.ts). */
export const ORDER_COMPUTE = 0.0003;
/**
 * A cart's stock work at its worst (lib/stock.ts, withCartStockHolds; 513 [PF1], the independent review of 5 November 2026):
 * every limited product of a cart of MAX_CART, its lock taken at its most tries, its count, its provisional hold, the admission
 * and the hand-over scripts with the commands they run inside, the hand-over's failure path, and the previous checkout's units
 * handed back first (releaseCartStockHolds, with its one hand-back taken by a SET NX in the same round trip as the HDELs since
 * Codex X5's and Codex L's MÉDIO on #4409, one command more). Measured in tests/cart-stock.test.ts and held to a declared share of ORDER_COMPUTE,
 * so the rest of it is left for the order's pages and jobs. Stripe is never asked while a lock is held; the holds that ran out
 * are asked about after the locks are let go, every product at once, at most MAX_CHECKS times each at CHECK_MS (lib/stock.ts),
 * so the waiting is at most CART_STOCK_STRIPE_WAIT_MS besides the locks' own short waits.
 */
export const CART_STOCK_COMMANDS_MOST = 71;
export const CART_STOCK_SHARE_OF_ORDER_COMPUTE = 0.5;
export const CART_STOCK_STRIPE_WAIT_MS = 5 * 2_000;
/**
 * A limited product's units counted as sold (lib/stock.ts, STOCK_SELL; Claude 3's performance audit, 13 November 2026, and
 * Claude 7's MÉDIO on #4472, 14 and 15 November 2026): one script that lets go of the checkouts' own fields (1 to
 * MAX_CHECKS of them, one HDEL; Claude 5's MÉDIO on #4472, 16 November 2026) and raises the product's sold count by the
 * number let go, billed as the EVAL and its two calls (HDEL, HINCRBY) whatever the number of checkouts.
 */
export const STOCK_SELL_COMMANDS = 3;
/**
 * What a page's count of one limited product writes at the most when it settles holds that ran out (lib/stock.ts,
 * countStock; Claude 5's MÉDIO on #4472, 16 November 2026): one HDEL of every hold let go (Stripe says expired, or a
 * cart's provisional hold that lapsed) and one STOCK_SELL of every hold Stripe says is paid, at most MAX_CHECKS asked,
 * whatever their number. Pages that read the record at the same time see the same lapsed holds and each pays its own
 * settling, besides its one read, inside its own public request; the one that comes second lets go of nothing and counts
 * nothing. Measured alone and with pages at the same time in tests/stock-settle-pages.test.ts.
 */
export const STOCK_PAGE_SETTLE_COMMANDS_MOST = 1 + STOCK_SELL_COMMANDS;
/**
 * A paid order's stock confirmation at its worst (the thanks page: confirmStock for its product, confirmCartStock for the
 * rest of a cart of MAX_CART limited products): one HEXISTS a product, and STOCK_SELL only for a product the checkout still
 * holds, so each order's unit is counted once in its life (by the thanks page, or by a page that finds its hold lapsed
 * and Stripe says paid; whichever comes second finds no field and counts nothing, and a page's settling is priced in
 * STOCK_PAGE_SETTLE_COMMANDS_MOST, not here). A thanks page opened again sends the HEXISTS only, as main's confirmation
 * did. Measured in tests/stock-sell-cost.test.ts, held inside its own share of ORDER_COMPUTE, which with the cart's stock
 * share stays inside one order's compute (the contact write is priced in its own line, order-contact-write).
 */
export const STOCK_CONFIRM_COMMANDS_MOST = 16;
export const STOCK_CONFIRM_SHARE_OF_ORDER_COMPUTE = 0.12;
/**
 * Every look the five-minute job takes at one offer after paying still waiting on Stripe (lib/upsell.ts,
 * settlePendingOffers), from its first minute to the day it is let go: a payment the bank asked the buyer to confirm,
 * one whose answer was lost on the way back, or one still processing. At most OFFER_WATCH_LOOKS_MOST looks an offer,
 * each at most OFFER_WATCH_LOOK_COMMANDS_MOST database commands (its record read twice, its next look written, the
 * store's record and the run's share of reading the list), and Stripe reads of the creator's account, which bill no API
 * call. Measured in tests/upsell-settle-late.test.ts and held to a declared share of ORDER_COMPUTE, an offer being its
 * own order (line orders); what is left of ORDER_COMPUTE is more than the offer's own answer takes, measured there too.
 */
export const OFFER_WATCH_LOOKS_MOST = 11;
export const OFFER_WATCH_LOOK_COMMANDS_MOST = 7;
export const OFFER_WATCH_SHARE_OF_ORDER_COMPUTE = 0.6;
/**
 * The access emails a plan's window holds (lib/store-allowance-rules.ts):
 * since 17 October 2026 counted and refused past the figure, before sending
 * (lib/email.ts, EmailMeter); until then a figure set high that no counter held.
 */
export const TRANSACTIONAL: Record<Tier, number> = {
  creator: STORE_ALLOWANCES.creator.transactional,
  pro: STORE_ALLOWANCES.pro.transactional,
  scale: STORE_ALLOWANCES.scale.transactional,
};

const micro = (n: number) => n / 1_000_000;
/** One database command, a byte moved through the database, a byte kept there a month. */
export const COMMAND = micro(UPSTASH_MICRO_USD_PER_MILLION_COMMANDS) / 1_000_000;
/** The plans cron's runs in the longest month: one a day (vercel.json, /api/cron/plans at 09:00 UTC). */
export const COME_BACK_RUNS_PER_MONTH = 31;
export const DB_BYTE = micro(UPSTASH_MICRO_USD_PER_GB_TRANSFER) / 1e9;
export const DB_BYTE_MONTH = micro(UPSTASH_MICRO_USD_PER_GB_MONTH) / 1e9;
const CALL = micro(VERCEL_CALL_MICRO_USD_PER_MILLION) / 1_000_000;
const CPU_SECOND = micro(VERCEL_CPU_MICRO_USD_PER_HOUR) / 3600;
const MEMORY_SECOND = (micro(VERCEL_MEMORY_MICRO_USD_PER_GB_HOUR) * VERCEL_FUNCTION_GB) / 3600;


/**
 * A paid order's note for the drip job that its buyer bought a course again (lib/learn.ts, noteBoughtAgain; #3369,
 * priced on the Claude 4 AA finding of 21 November 2026): one HGET of the buyer's student row for each course the order
 * hands over, MAX_DELIVERED at the most since every product handed over may be a course, then one SADD for each course
 * whose row holds an earlier day and one DEL of the buyer's kept answer. Each row read back is STUDENT_ROW_BYTES at the
 * most; the SADD and DEL replies are integers. It runs once an order (Claude 1's MEDIUM on #5034): under the
 * confirmation's "sending" claim, after one GET of the order's note mark, and the mark is then written (one SET) and
 * kept ORDER_BOUGHT_AGAIN_MARK_SECONDS at ORDER_BOUGHT_AGAIN_MARK_BYTES (lib/purchase-email.ts, noteMarkKey), so a pass
 * after a refused email reads the mark instead of noting again. Its own line (order-bought-again), outside ORDER_COST:
 * orders past a plan are not sold (lib/commercial-margin.ts, overage "not-sold"), so it is paid on the plan's orders and
 * the trial's. Held over the commands the real code sends at that worst in tests/note-bought-again-cost.test.ts.
 */
export const ORDER_BOUGHT_AGAIN_COMMANDS = 2 * MAX_DELIVERED + 1 + 2;
export const ORDER_BOUGHT_AGAIN_BYTES = MAX_DELIVERED * STUDENT_ROW_BYTES;
/** The note mark: its key ("nl:confirm:" with a checkout id and ":noted", under 100 characters) and its value, with
 * what Redis keeps beside a key; kept as long as a sent mark (NOTE_MARK_SECONDS, held in the cost test). */
export const ORDER_BOUGHT_AGAIN_MARK_BYTES = 256;
export const ORDER_BOUGHT_AGAIN_MARK_SECONDS = 40 * 24 * 60 * 60;
export const ORDER_BOUGHT_AGAIN = ORDER_BOUGHT_AGAIN_COMMANDS * COMMAND + ORDER_BOUGHT_AGAIN_BYTES * DB_BYTE
  + ORDER_BOUGHT_AGAIN_MARK_BYTES * DB_BYTE_MONTH * (ORDER_BOUGHT_AGAIN_MARK_SECONDS / (30 * 86_400));
/**
 * What an order leaves that outlives its store, for its whole life (18
 * October 2026): the buyers' library entries it writes, the buyer's and a
 * gift's recipient's, two at the most, each in a quarter's set kept
 * PERSON_RECORD_MONTHS at the most (lib/joined-stores.ts), since a closing
 * store does not take itself out of them buyer by buyer.
 */
export const ORDER_LIBRARY = 2 * ENTRY_BYTES * PERSON_RECORD_MONTHS * DB_BYTE_MONTH;
/** How long one round of renewals stopped at Stripe, and one page of a store's memberships found there, is waited on at the most, held at 2 GB. */
export const STRIPE_WAIT_SECONDS = 2;
/**
 * The membership or payment plan an order may start, stopped at Stripe when
 * its store closes (lib/closed-store-data.ts, stopRenewals): its share of a
 * round of RENEWALS_AT_ONCE and of a page of a hundred found.
 */
export const ORDER_RENEWAL_STOP = (STRIPE_WAIT_SECONDS / RENEWALS_AT_ONCE + STRIPE_WAIT_SECONDS / 100) * MEMORY_SECOND;
/**
 * A purchase for several's settlement (lib/group-buy.ts settleGroup; Claude 7's cost MEDIUM on #4494): before any place
 * is handed out, its payment is read on the creator's account with its charge expanded, and givenBack may then read the
 * payment's dispute: GROUP_SETTLE_STRIPE_CALLS waits at the most, each STRIPE_WAIT_SECONDS held at 2 GB, once per group
 * order. Held inside ORDER_COMPUTE beside the cart's stock share (tests/group-refunded-before-settle.test.ts).
 */
export const GROUP_SETTLE_STRIPE_CALLS = 2;
export const GROUP_SETTLE_STRIPE_WAIT = GROUP_SETTLE_STRIPE_CALLS * STRIPE_WAIT_SECONDS * MEMORY_SECOND;
/**
 * Queue item 307 [EC1]: not a line of any plan. What telling a closing
 * store's buyers and settling its members costs at the most, for each buyer
 * its cap allows (queue item 307 [EC1],
 * lib/closing-buyers.ts, lib/closing-holds.ts, lib/closing-refunds.ts): its
 * EMAILS_PER_BUYER_PER_ENDING emails at PER_EMAIL; its address and a
 * member's last payment kept until the store closes or stays, a few
 * kilobytes for the closing days, the day its notice may come early and the
 * week a late last notice adds; its share of a page of a hundred of the
 * store's own payments read to find it (lib/closing-buyers.ts, buyerPagesCap); the
 * closing's PayPal pages (CLOSING_PAYPAL_PAGE, below), priced per page; and, as if every one were a member, the calls to Stripe a
 * membership's closing makes at the most, STRIPE_CALLS_PER_MEMBER, taken
 * from the closing's call budget before each is made (lib/closing-holds.ts,
 * takeCalls; its end is its order's, ORDER_RENEWAL_STOP), each waited on
 * STRIPE_WAIT_SECONDS at 2 GB, and a few commands.
 * One closing's whole cost is closingBuyersCost (below): a post-cancellation
 * funded exposure of docs/funded-exposure-review.md, the company's, bounded
 * per closing by its cap before any of it is spent (lib/closing-credit.ts).
 * At the price list of 18 October 2026 no plan has the room to carry it at
 * every payment (tests/limits-proposal.test.ts would cut Store's figures for
 * a few cents), so whether it moves into the closure line is the owner's.
 */
export const CLOSING_STRIPE_CALLS = STRIPE_CALLS_PER_MEMBER;
export const CLOSING_BUYER_COST = EMAILS_PER_BUYER_PER_ENDING * PER_EMAIL
  + 2 * 1024 * ((CLOSING_DAYS + WARN_WEEK_DAYS + BUYER_SEND_DAYS) / 30) * DB_BYTE_MONTH
  + (CLOSING_STRIPE_CALLS + 1 / 100) * STRIPE_WAIT_SECONDS * MEMORY_SECOND + 6 * COMMAND;
/**
 * One page of a closing store's PayPal buyers (lib/closing-buyers.ts, PAYPAL_PAGE; #4258): its range and one MGET of
 * PAYPAL_PAGE records at MAX_PAID_BYTES each through the database, the probe past the cap, the told list's read and
 * write for the page and, at the most, two commands a sale to count one not told (HSETNX and its read-back), and its
 * wait at 2 GB as a page of Stripe payments is waited on. At most buyerPagesCap pages a closing, PayPal's and
 * Stripe's together, so a closing reads no more than buyerPagesCap of them, whatever its buyers' count.
 */
export const CLOSING_PAYPAL_PAGE = PAYPAL_PAGE * MAX_PAID_BYTES * DB_BYTE + (5 + 2 * PAYPAL_PAGE) * COMMAND + STRIPE_WAIT_SECONDS * MEMORY_SECOND;
/** One closing's buyers and members at its cap, in dollars: a store of this plan that paid, or one that never did. */
export function closingBuyersCost(tier: Tier, paid = true): number {
  const cap = buyerNoticeCap(tier, paid);
  return cap * CLOSING_BUYER_COST + buyerPagesCap(cap) * CLOSING_PAYPAL_PAGE;
}

/** The existing two-email order envelope: confirmation, shipment email,
 * compute and its share of closure. It does NOT price the new durable
 * shipment outbox's indefinite pending/source/fence storage, copies,
 * reservation pools, provider retries or repeated reconciliation. Those
 * remain unpriced, not zero: CURRENT_SHIPMENT_MAIL_POLICY is null. The
 * CURRENT_SHIPMENT_MAIL_LIFECYCLE is never_activated: status returns
 * not_recorded and cleanup returns0 without Redis, and the UI does no GET.
 * New storage/dispatch require active AND a valid independent policy. A finite
 * active-month/closing-days room is not funding for an unknown pending tail.
 * In active/retired, status and erasure remain available even with policy
 * null; retirement permits no new enqueue or dispatch. Cleanup may write
 * fences for an empty index, with an indefinite failure tail. Funding for
 * cleanup/failures/retention must precede first activation; lifecycle is not
 * financial evidence. Never restore never_activated after any use while
 * payloads or uncertain reserves remain. Future tails are unknown/rejected.
 * CX-121 physical-refusal construction adds two individually expiring
 * HASH fields (state/date/checkout only;400days) in the existing company
 * pools. Before enqueue, HLEN+pending reserves finite summary cardinality
 * (technical10000), separately from pending globalItems/storeItems. No new
 * key family or public limit. Strict Lua snapshots precede value transfer;
 * personal copy/erasure and full-pool fulfillment add bounded operations.
 * Redis7.4.12 isolated EVAL+internal observed maxima: enqueue27, claim16,
 * dispatch16, refusal32, explicit no-POST16; these are component measurements,
 * not full lifetime
 * costs, supplier invoices, reviewed funding or an amendment to ORDER.
 * Refusal-field copies, failure tails and erasure/trigger costs remain
 * UNKNOWN/rejected until a complete independent admission precedes IO.
 * The new account-wide Resend budget is also NOT funded by this order
 * coefficient or by a paid provider quota alone. Its permanent schema1
 * ledger, schema2 claims, pending/unknown holds without TTL, exact35-day
 * terminal receipts and partial-error reconciliation need their full own
 * retention/copies/command/cleanup envelope. Measured EVAL+internal paths:
 * 4 initialize,11 reserve,11 dispatch,14 accepted,10 receipt read,13 cancel.
 * These are command observations, not an invoice or financial approval;
 * CURRENT_RESEND_FALLBACK_REVIEW remains null, never an automatic bootstrap.
 * The restricted physical-item createCheckout caller now reserves a complete
 * confirmation origin BEFORE its payment POST/URL, but remains never_activated
 * with policy null. This is a constructed pre-URL slice, not completed durable
 * confirmation: no payment/accounting/email worker or origin erasure exists.
 * Its five own families and five shared pool/index/fence references are in
 * store-data-registry, not a second allocation of the shipment pool. A full
 * future row reservation is not evidence of lifetime storage/copy/cleanup
 * funding. No TTL bounds pending/unknown origins;23h limits creation replay
 * only. Original-account read-only recovery persists its pagination cursor.
 * Observed EVAL+internal commands:27 shared enqueue,17 create,18 bind,
 * 15 already-bound replay,17 cursor; TS read adds3 and reserve adds1 TIME.
 * Open/recovery repeats Redis/provider reads, so these are NOT a full call or
 * lifetime envelope. Activation remains blocked on missing lifecycle work
 * and unknown/rejected full retention/failure/cleanup costs.
 * Its accounting hooks remain unconnected to a payment worker. Their68-byte
 * OCI/OC1 receipt horizon is ORIGINAL window end+400
 * days (at most767 from capture), first apply23 commands; the200-byte MEMORY
 * fixture is not universal storage coverage. The legacy45-day '1' marker's
 * priced part excludes this new path. Other effects can lose TTL after a
 * partial Lua failure; the whole tail is unknown, not bounded by the receipt.
 * No PER_EMAIL/ORDER_COST coefficient, real review, quota protection, paid
 * financial envelope or retention approval is changed/certified here.
 */
export const ORDER_COST = 2 * PER_EMAIL + ORDER_COMPUTE + ORDER_LIBRARY + ORDER_RENEWAL_STOP;
/**
 * The contacts a paid order puts on the creator's list (lib/buyer-list.ts putOnList), priced in a line of its own
 * (order-contact-write), not inside ORDER_COMPUTE (Claude 5's decision of 21 November 2026, 14:11 UTC, on the Claude 4
 * coordinator's cost finding: until then a quarter of ORDER_COMPUTE was declared for it and never held, and its worst is
 * more than half). Its worst is one checkout handing over MAX_DELIVERED products (lib/bundle-rules.ts: the product, each
 * bump, a bundle's items for the product and for each bump, and the affiliate's extras; Claude 6's review of #5026, which
 * found the cart's MAX_CART too small): with the box ticked, one upsertContact and a noteProduct for
 * every other product; without it, a noteProduct for every product, each at CONTACT_COMMANDS_MOST (lib/contacts.ts,
 * held in tests/contacts-write-cost.test.ts). Each of those commands moves at most one contact row
 * (CONTACT_READ_BYTES), counted as that many bytes; held in tests/order-compute-shares.test.ts.
 */
export const ORDER_CONTACT_WRITE_COMMANDS = Math.max(
  CONTACT_COMMANDS_MOST.upsert + (MAX_DELIVERED - 1) * CONTACT_COMMANDS_MOST.noteProduct,
  MAX_DELIVERED * CONTACT_COMMANDS_MOST.noteProduct,
);
export const ORDER_CONTACT_WRITE = ORDER_CONTACT_WRITE_COMMANDS * (COMMAND + CONTACT_READ_BYTES * DB_BYTE);

/** The shapes requests are costed at: wall seconds held at 2 GB, and CPU seconds. Review ceilings, not measurements. */
export const SHAPES = {
  /** A studio read or a small write: the visit model's page (tests/traffic-cost.ts). */
  light: { seconds: 1.3, cpu: 0.1 },
  /** A request that reads a body of up to a megabyte and works through it. */
  heavy: { seconds: 2, cpu: 0.5 },
  /** A request that writes many records: an import's step, a funnel made. */
  write: { seconds: 5, cpu: 1 },
  /** An import's step, which works for up to eight seconds (app/api/store/import, STEP_MS). */
  step: { seconds: 10, cpu: 2 },
  /** A studio request: the session, the store and its role read, and what the route does. */
  studio: { seconds: 1.5, cpu: 0.2 },
  /** A call to another service, waited on: a meeting made, a calendar or a site read. */
  wait: { seconds: 10, cpu: 0.2 },
} as const;

/** How often a day the page that says the studio is paused is drawn at the most (app/studio/paused/page.tsx, SHOWN_PER_DAY). */
export const PAUSED_PER_DAY = 20;

/** Commands a store figure costs to take (lib/store-allowance.ts): its count kept, and a store that pays nothing's place. */
export const TAKE_COMMANDS = 4;
/**
 * The note of the carts an address was reminded of (lib/checkout-recovery.ts, cartsKey): a cart reminder writes its
 * SADD and EXPIRE before it takes the cart's mark, so deleting the person finds that mark. Priced in every store email
 * (UNIT_COST.email), as if each were a cart reminder (review of #3929; tests/cart-reminder.test.ts counts them).
 */
export const CART_NOTE_COMMANDS = 2;
/**
 * What a reminder's admission (lib/checkout-recovery.ts RECOVERY_ADMIT, Codex N1 on #3929) adds to its note and its
 * two claims: the script's EVAL and its print HEXISTS, two EXISTS and the note's TYPE, as Upstash bills a script.
 * Priced on every store email with the note's own (UNIT_COST.email).
 */
export const RECOVERY_ADMIT_EXTRA_COMMANDS = 5;
/**
 * What three API writes send beyond the one unit they take (UNIT_COST.api, 20 commands and TAKE_COMMANDS), at the
 * most, as Upstash bills them (#5010 row 150, sweep 2f36; coordinator cca1): POST /api/v1/hooks (the webhook
 * settings' compare-and-set script, the endpoint read back), DELETE /api/v1/hooks (the endpoints read, then removed)
 * and DELETE /api/v1/access (the gift read, taken back). They keep taking one unit, as the terms, the pricing page and
 * the developers' page say; this extra is priced on every API request of each plan ("api-hook-access-writes"),
 * measured through the real routes in tests/api-hook-access-writes-cost.test.ts. The webhook settings' write tries
 * again, up to CONFIG_WRITE_TRIES (lib/webhooks.ts) times, while another write changes them meanwhile, each lost try
 * billed in full (Claude 4 3Kc's MEDIUM on #5249): the dearest is a hook removed from a full list after
 * CONFIG_WRITE_TRIES - 1 lost tries, 65 commands, 41 past the unit (8 at the first try).
 */
export const API_HOOK_ACCESS_EXTRA_COMMANDS = 41;
/**
 * What reading back one delivery line adds at the most (lib/webhooks.ts, writeLines and countNotKept; Claude 7 on
 * #3446, 6889869993): a SET answered in a shape it cannot read, or a call that failed, is followed by one GET of the
 * line, at most DELIVERY_WRITE_MAX_BYTES, and a message not kept whose line is not there gives its day's count back
 * with one DECR. An emit writes one line for each endpoint it delivers to, up to MAX_ENDPOINTS, so it reads back at
 * most that many lines and gives back at most one count: one GET and one DECR a delivery at the most, which each try
 * of the line webhooks carries (UNIT_COST.webhook). Measured in tests/webhooks-read-back-cost.test.ts.
 */
export const DELIVERY_READ_BACK = { commands: 2, bytes: DELIVERY_WRITE_MAX_BYTES } as const;
/** What a function sends on to the browser, by the byte ("Fast Origin Transfer", tests/traffic-cost.ts). */
export const ORIGIN_PER_BYTE = 0.06 / 1e9;
/**
 * What the file store charges to hand a private file to a function that
 * reads it, by the byte: a review ceiling, twice Vercel Blob's published
 * data transfer rate, for the community pictures that pass through us
 * (app/api/store/community/image).
 */
export const BLOB_TRANSFER_PER_BYTE = 0.1 / 1e9;
/**
 * Vercel Blob operations, from the official page read on 6 November 2026 (Claude 4, C4-20261106-0830-C5-39;
 * https://vercel.com/docs/vercel-blob/usage-and-pricing, "Managed Infrastructure pricing", on-demand rates): an
 * upload (put) is an Advanced Operation and a head or a read is a Simple Operation. That page prices them as
 * "Regional"; its $5.00 / $0.40 per million is the iad1 example. The regional table
 * (https://vercel.com/docs/pricing/regional-pricing, last updated 14 September 2026) gives $4.50-7.00 and $0.35-0.56,
 * the dearest at gru1 (https://vercel.com/docs/pricing/regional-pricing/gru1: $7.00 and $0.56), as read by Claude 1 on
 * 7 November 2026 (#2848, comment 6708241908). The store's Blob region is not reviewed
 * (docs/plan-capacity-provider-review.md), so the dearest region is counted until a verified region and its dated
 * official page say otherwise. The operations a plan includes are never counted as zero (rule MR).
 */
export const BLOB_ADVANCED_OP = 7 / 1e6;
export const BLOB_SIMPLE_OP = 0.56 / 1e6;
/**
 * The puts one upload request may send: @vercel/blob tries a failed put again up to VERCEL_BLOB_RETRIES times (10 unless
 * set; dist getRetries), and no official page says a put tried again, or refused, is not billed. Unknown is never zero:
 * 1 + 10 (Revisor 1 on #2803; tests/picture-upload-costs.test.ts reads the installed SDK's default).
 */
export const BLOB_PUT_TRIES = 11;
/**
 * A head goes through the same request as a put (requestApi) and is tried again as often; a read through get() is one
 * plain fetch, sent once (Codex S on #2801; tests/picture-upload-costs.test.ts reads the installed SDK).
 */
export const BLOB_HEAD_TRIES = BLOB_PUT_TRIES;
/**
 * A signed token for a door (issueSignedToken, a request to /signed-token through the same retrying requestApi). The
 * pricing page names no such operation: unknown is never zero, so it is counted as an Advanced Operation with every
 * try (MR audit item 9, Claude 4 C4-20261106-2790-C56-167), until an official source says otherwise.
 */
export const BLOB_TOKEN_TRIES = BLOB_PUT_TRIES;
/** blobHeld (lib/file-store.ts) lists at most this many pages of 1000, each an Advanced Operation tried as a put is; a vault open measures once. */
// Merge with main (#3502): the code now reads its cap from lib/storage-rules.ts BLOB_LIST_PAGES, held equal below.
export const BLOB_LIST_PAGES = 20;
export const BLOB_LIST_MEASURES_PER_OPEN = 1;
/**
 * Listings of a store's Blob folder a month: at most one a UTC day (lib/blob-tally.ts, BLOB_MEASURES_PER_DAY; the owner's
 * decision of 16 November 2026, "Medir só 1x por dia"), in a 31-day month, and never more than the opens that ask.
 */
export const BLOB_LIST_MEASURES_A_MONTH = 31 * BLOB_MEASURES_PER_DAY;
/**
 * Store commands a vault open's measure sends for the daily total (lib/blob-tally.ts, blobHeldToday) at the most: the
 * kept total read, the day's mark taken (SET NX), the total written or read again, and one MGET of the hourly tally.
 */
export const BLOB_TALLY_OPEN_COMMANDS = 4;
/** Store commands a write into a store's Blob folder sends first (lib/blob-tally.ts, tallyBlobWrite): INCRBY and EXPIRE. */
export const BLOB_TALLY_WRITE_COMMANDS = 2;
/** One studio picture door (app/api/store/image/upload): its put and its token, every try, and the head that checks the name is free. */
export const STUDIO_DOOR_BLOB = (BLOB_PUT_TRIES + BLOB_TOKEN_TRIES) * BLOB_ADVANCED_OP + BLOB_HEAD_TRIES * BLOB_SIMPLE_OP;
/**
 * One check of a stored picture (lib/uploaded-image.ts, lib/picture-check.ts, app/api/store/image): a head with every
 * try, and one read, a private-blob fetch, so its whole bytes cross at Blob transfer and at Fast Origin Transfer on a
 * miss and the fetch is one CDN request, as PICTURE_READ counts a private picture read (Claude 1 on #2803 and #2801,
 * Claude 4 on #2848, 6711058709). A request whose picture fails then asks the Blob once more about each file it took
 * (dropTakenPictures, a head with every try): counted with the check, since a file is checked at most once.
 */
export function pictureCheckBlob(bytes: number): number {
  return BLOB_HEAD_TRIES * BLOB_SIMPLE_OP + BLOB_SIMPLE_OP + bytes * (BLOB_TRANSFER_PER_BYTE + ORIGIN_PER_BYTE) + CDN_PER_REQUEST + BLOB_HEAD_TRIES * BLOB_SIMPLE_OP;
}
/**
 * The dearest a month of studio requests can make Vercel Blob work, for a plan's studio figure (MR audit gap 1, the
 * single studio-blob line, C4-20261106-2790-C56-167; C1-20261107-1550-TODOS-10). A request reads only a file it took
 * from the picture door (lib/picture-door.ts takePictureDoor), each once: a name a product's or a link's record already
 * shows, sent again and not fresh, is answered from the record (lib/product-image.ts checkedSizes), and a name that is
 * neither is refused before any read. So every read spends a note a door wrote, and:
 *   - a door: STUDIO_DOOR_BLOB, one note;
 *   - a page saved (product page, store page) checks at most MAX_PAGE_PICTURES notes: 24 doors and the save are 25
 *     requests for 24 doors and 24 checks, the dearest kind a request; an attach (at most three doors and itself) and a
 *     link (one door and itself) are cheaper a request;
 *   - a note lives a day (PICTURE_DOOR_SECONDS), so a month may also read the notes alive when it began, never more
 *     than PICTURE_DOOR_MAX a store (the door keeps only the newest): counted on top, at the dearest check each.
 * Every check is counted at MAX_IMAGE_BYTES, the most the door lets any file be (a thumbnail's is smaller).
 */
/**
 * All the studio pictures' Blob work a paying store carries in a month: its own studio-blob line, and its share of a
 * trial store's (nonPayingWorst, 1/PAID_STORES_PER_FREE_STORE of it; Claude 7 on #2852). What the owner's dollar over
 * US$ 65 is room for (DONO-156, BROADCAST-262), so the sizing checks that leave the studio pictures out leave both out.
 */
export function studioPictureWork(tier: Tier): number {
  const line = COST_LINES.find((l) => l.id === "studio-blob")?.monthlyUsd(tier) ?? Number.NaN;
  return line + studioBlobMonthly(NON_PAYING_ALLOWANCES.trial.studio) / PAID_STORES_PER_FREE_STORE;
}

export function studioBlobMonthly(studio: number): number {
  const check = pictureCheckBlob(MAX_IMAGE_BYTES);
  const page = (MAX_PAGE_PICTURES * (STUDIO_DOOR_BLOB + check)) / (MAX_PAGE_PICTURES + 1);
  return studio * Math.max(STUDIO_DOOR_BLOB, page) + Math.min(studio, PICTURE_DOOR_MAX) * check;
}
/**
 * One "Simple Operation" of Vercel Blob (a head: a file's details read without its bytes): US$ 0.400 per million on
 * demand in iad1, from the official page "Vercel Blob usage and pricing" (vercel.com/docs/vercel-blob/usage-and-pricing,
 * read by Claude on 2 November 2026, docs/codex-queue.md item PP2), which also says every interaction counts: never a
 * free quota. Priced at the dearest regional rate, BLOB_SIMPLE_OP (gru1, US$ 0.56 a million), because the store's Blob
 * region is not reviewed, as the listing line does (Codex N1's LOW on #2848).
 */
export const BLOB_SIMPLE_OPERATION = BLOB_SIMPLE_OP;
/**
 * One "Advanced Operation" of Vercel Blob (a put, a copy, a list; a delete is taken as one too), as a review
 * ceiling: twice the US$ 5.00 per million on demand of Vercel's published price, the same doubling as
 * BLOB_TRANSFER_PER_BYTE. Not read from an official page in this session (vercel.com could not be reached on
 * 9 November 2026): not certified, never zero; a dated official read replaces it. A review ceiling not read: the
 * official pricing page was refused through this session's proxy (403, 9 November 2026), so the figure is the one
 * remembered, doubled, and stays a ceiling to be read and dated before any margin is certified.
 */
export const BLOB_ADVANCED_OPERATION = 10 / 1e6;
/**
 * The daily sweep's commands for one community picture door never used (lib/community-files.ts,
 * sweepCommunityUploads): its share of the list read, the ZREM, the GET of its note, the DECR that gives its place
 * back and the SET when the count went below zero, and the ZADD when it is listed again.
 */
export const COMMUNITY_SWEEP_COMMANDS = 6;
/**
 * The most one community picture door costs (app/api/store/community/upload, 9 November 2026): held as a call waited
 * on for ten seconds at 2 GB, forty commands (the member, the store, its pace, the buyer action, the place, the note,
 * its listing read back, and a place given back), twenty kilobytes through the database, one head of the file store
 * to refuse a name it already has, the browser's upload through the door and the sweep's delete of it when it is never
 * used (two Advanced Operations), and the sweep's commands for it. One buyer action is taken before the head;
 * tests/community-door-cost.test.ts holds this at or under UNIT_COST.buyer, so the line buyer-actions already pays for it.
 */
export const COMMUNITY_DOOR_COST =
  request("wait", 40 + TAKE_COMMANDS, 20_000) + BLOB_SIMPLE_OPERATION + 2 * BLOB_ADVANCED_OPERATION + COMMUNITY_SWEEP_COMMANDS * COMMAND;
/** How long a door's file may be kept before it is used or swept away, in months: a day, and the day the job may take to reach it. */
export const DOOR_KEPT_MONTHS = 2 / 31;
/**
 * The picture door's second call (app/api/store/image/upload, #3171): every studio picture upload asks the door itself
 * (lib/upload-through-door.ts askForDoor, the studio request the window counts), then the file store's client asks the
 * route again with that door in x-upload-door, and the route hands it back before anything is read, counted or signed.
 * That call runs no command and asks the file store nothing, but it is a call: priced at the lightest request's shape,
 * receiving the door's header at its most (MAX_DOOR_BYTES) and a first ask's body at its most (16_000, the limit the
 * route reads a first ask with), and sending the door back with its envelope, every byte through Fast Origin Transfer.
 * Taken once for every studio request, as if each were a picture upload (line picture-door-echo).
 */
export const PICTURE_DOOR_ECHO = request("light", 0, 0) + (MAX_DOOR_BYTES + 16_000 + MAX_DOOR_BYTES + 64) * ORIGIN_PER_BYTE;
/** What one community picture costs to send: the request, the reads, a second held at 2 GB, and its megabyte from the file store and on to the browser. */
export const PICTURE_READ = request("light", 16) + PICTURE_BYTES * (ORIGIN_PER_BYTE + BLOB_TRANSFER_PER_BYTE);
/**
 * One short link that opens (app/l/[code]/route.ts, lib/short-link-open.ts): its CDN request and the proxy's call, a
 * heavy request's wait and CPU, its count in the hour, the link and the store's whole record read, the store's resting
 * mark read and its DECR and EXPIRE off the hour, and its place in its store's own count of the hour taken and given back
 * (SHORT_LINK_STORE_COUNT_COMMANDS and SHORT_LINK_STORE_REFUND_COMMANDS, since the owner's decision 14 on #3330, 9 November
 * 2026), and for a paying store past its opens in flight its read reserved in the resting hour and given back
 * (SHORT_LINK_PAID_BURST_COMMANDS, Claude 2's focal re-review); the store's own count is REQUEST_COMMANDS of the line. Taken as SHORT_LINK_OPEN_UNITS public requests,
 * held above it in tests/plan-cost-registry.test.ts.
 */
export const SHORT_LINK_OPEN_READ = CDN_PER_REQUEST + CALL + request("heavy", SHORT_LINK_COUNT_COMMANDS + SHORT_LINK_READ_COMMANDS + SHORT_LINK_REST_COMMANDS + SHORT_LINK_REFUND_COMMANDS + SHORT_LINK_STORE_COUNT_COMMANDS + SHORT_LINK_STORE_REFUND_COMMANDS + SHORT_LINK_PAID_BURST_COMMANDS, MAX_STORE_BYTES + 4_096) + 1_000 * ORIGIN_PER_BYTE;
/**
 * Short links opened that no store pays for (lib/short-link-open.ts): a company cost under MR item 2, in three parts.
 * (1) At most SHORT_LINK_UNPAID_PER_HOUR an hour in the one count every server instance shares (a code nobody has,
 * a store gone, a count that could not be made, a connection over its share, the first open of a store found
 * resting once the resting hour is used), and at most SHORT_LINK_KNOWN_UNPAID_PER_HOUR more in the same count, only
 * for links paid on that instance a moment ago while the hour is used (knownPerHour). (2) At most
 * SHORT_LINK_REST_UNPAID_PER_HOUR an hour in a second count every instance shares, the resting hour (restPerHour):
 * opens of stores over their own requests, the first open of a link whose store is found resting (moved there out of
 * the shared count) or a store asked again whether it still rests (counted there before it is read), each one read
 * and at most one SET of the store's resting mark (nl:slink:rest:<sid>, kept SHORT_LINK_TIRED_MS); every other open
 * of that store is refused from the instance's memory with nothing sent. (3) On each instance, beyond those counts:
 * one count a minute while the shared hour or the resting hour is used (SHORT_LINK_USED_UP_PAUSE_MS) or a count is
 * unreadable (SHORT_LINK_UNKNOWN_PAUSE_MS). How many instances run is not known (instances: null), never zero, so (3)
 * has no site-wide figure. Since 9 November 2026 (Claude 2's first cost review of #3330): (1) is kept in units
 * (readUnits): an unpaid open that read a store takes SHORT_LINK_UNPAID_READ_UNITS, a code nobody has one, so the hour
 * holds perHour store reads or readUnits times as many codes nobody has, each unit priced at the dearer of the two in
 * tests/short-link-open-cap.test.ts, and one address looks up at most SHORT_LINK_MISSES_PER_ADDRESS codes nobody has on
 * one instance in SHORT_LINK_MISS_WINDOW_MS. (2) no longer spills into (1): past the resting hour a resting store's open
 * is refused, and what resting stores still read is (4), per resting store, their number unknown (restingStores: null):
 * its record at most once a resting mark's time (storeReadsPerHour, counted at the shorter mark though it is kept
 * SHORT_LINK_TIRED_MAX_MS once the resting hour is used), and on each instance each of its links looked up at most
 * once while remembered (lookupsPerInstancePerHour, MAX_LINKS a SHORT_LINK_OWNER_MS). Since Claude 2's focal return
 * (9 November 2026) the mark holds the moment the store rests until and lives SHORT_LINK_UNPAID_KEY_SECONDS, and once
 * that moment is past only the open that takes nl:slink:rest:<sid>:check (SET NX, SHORT_LINK_TIRED_MS) reads the record,
 * so storeReadsPerHour is a bound in code, site-wide; the opens in flight read it only while the store has no mark at
 * all (its first resting burst, or its mark lapsed after SHORT_LINK_UNPAID_KEY_SECONDS without one open), at most every
 * open each hour can hold at once (coldReadsPerLapse: the shared hour's units with the known figure, and the resting
 * hour), once a mark's life (lapseEveryMs). Each open of (1) and (2) is priced at heaviestUnpaid's waits and commands (the heaviest
 * one measured, with room, held there), every Redis wait at its timeout, in tests/short-link-open-cap.test.ts. The
 * reviewed monthly ceiling is unknown (null), never zero, and the owner has not approved it. Kept here, not in
 * lib/llc-fixed-costs.ts: a line there enters CURRENT_COMMERCIAL_TERMS, which only the owner changes.
 *
 * The owner's decision 14 on #3330 (9 November 2026) did not approve the US$81.49 a month (4) came to for one resting
 * store (its record read once a mark's time, 60 an hour, and by every open in flight, 360, once a mark's life). Since
 * then (4) is: its record read at most SHORT_LINK_STORE_READS_PER_HOUR times an hour (storeReadsPerHour) without the store
 * paying, held by two counts of the store's own taken before each read, the first day and in a cold burst alike: its
 * hour's unpaid reads, kept, and its opens in flight, each place lapsing SHORT_LINK_FLIGHT_MS after it was taken (a
 * paying store with room is let past their sum, since it pays each read; past it any other store is refused from the
 * instance's memory, Claude 2's focal on #3330); and on each instance each of its links looked up at most once a
 * SHORT_LINK_RESTING_OWNER_MS (lookupsPerInstancePerHour), each at most restingLookup's waits and commands (an open
 * refused on its mark, or answered as turned off with the one SISMEMBER that tells a store that pays again, measured
 * with room). A store without a paid plan that has rested SHORT_LINK_OFF_AFTER_MS (offAfterDays) without a gap (its
 * record read at least once a SHORT_LINK_OFF_KEEP_SECONDS, saying so each time) has its links turned off: answered
 * with a static page the CDN keeps, its record read once a day at most, so from then on (4) is its lookups and that. Its
 * worst month is its first: monthCeilingUsdCents for its record, site-wide, and instanceMonthCeilingUsdCents for its
 * lookups on each instance, both priced in tests/short-link-open-cap.test.ts and held under these figures, which wait
 * for the owner's approval (approvedByOwner: false).
 */
export const SHORT_LINK_UNPAID_COMPANY_COST = {
  perHour: SHORT_LINK_UNPAID_PER_HOUR,
  knownPerHour: SHORT_LINK_KNOWN_UNPAID_PER_HOUR,
  readUnits: SHORT_LINK_UNPAID_READ_UNITS, missesPerAddress: SHORT_LINK_MISSES_PER_ADDRESS, missWindowMs: SHORT_LINK_MISS_WINDOW_MS,
  restPerHour: SHORT_LINK_REST_UNPAID_PER_HOUR, restRefusalReads: 1, restMarkSets: 1, restMarkMs: SHORT_LINK_TIRED_MS, restUsedMarkMs: SHORT_LINK_TIRED_MAX_MS,
  // Rule 23 (9 November 2026, the owner's decision 14): was storeReadsPerHour 3_600_000 / SHORT_LINK_TIRED_MS (60) with
  // coldReadsPerLapse (360) every lapseEveryMs (two hours), US$81.49 a month, and lookupsPerInstancePerHour
  // MAX_LINKS * (3_600_000 / SHORT_LINK_OWNER_MS) (100), US$17.09 a month an instance; not approved.
  perRestingStore: {
    storeReadsPerHour: SHORT_LINK_STORE_READS_PER_HOUR,
    lookupsPerInstancePerHour: MAX_LINKS * (3_600_000 / SHORT_LINK_RESTING_OWNER_MS),
    // Rule 23 (Claude 2's focal): was 17 commands; the open refused on its mark now sends 15 (its store's counts in the
    // pipeline that reads its id, its place given back), the one answered off 16 (and one SISMEMBER): priced with room.
    restingLookup: { waits: 6, commands: 19 },
    offAfterDays: SHORT_LINK_OFF_AFTER_MS / 86_400_000,
    monthCeilingUsdCents: 700,
    instanceMonthCeilingUsdCents: 100,
    // Added with Claude 2's focal re-review on #3330 @125a390e49: a store in the paying list, out of its own requests, may
    // also read its record past its opens in flight, in a count of its own (SHORT_LINK_PAID_FLIGHT_PER_STORE at once,
    // admitted only while its hour's unpaid reads are fewer than storeReadsPerHour), so it reads at most this many an
    // hour without paying, priced under paidMonthCeilingUsdCents; never in a count another store fills.
    paidStoreReadsPerHour: SHORT_LINK_STORE_READS_PER_HOUR + SHORT_LINK_PAID_FLIGHT_PER_STORE,
    paidMonthCeilingUsdCents: 2100,
    // Added with Claude 2's focal on #3330 @39da7f44db (LEVE 2): a paying store's open refused past its paid reads in
    // flight was counted in no hour. Each is now counted in a count of the store's own; at most this many an hour are
    // refused one by one (paidRefusal's waits and commands, measured in tests/short-link-open-rest-cap5.test.ts with
    // room), priced under paidRefusalMonthCeilingUsdCents. Changed with Claude 2's focal on #3330 @f6b792b9c3 (MEDIUM):
    // past it the store pauses on its own (paidPauseMark), SHORT_LINK_TIRED_MS, never doubled, counted in no shared hour.
    // The figure bounds refusals one by one only: within one burst at once, every open past the paid flight on an
    // instance takes the refusal path before any mark exists (Claude 2's LEVE 2 on f6b792b9c3), as the resting paths do.
    paidRefusalsPerHour: SHORT_LINK_PAID_REFUSALS_PER_HOUR,
    paidRefusal: { waits: 8, commands: 25 },
    paidRefusalMonthCeilingUsdCents: 500,
    // An open of a paying store paused on its own, refused with nothing of its record read and counted in the store's
    // own count of refusals (measured in tests/short-link-open-rest-cap6.test.ts, with room). Their number an hour is
    // bounded on each instance by the minute's pause (each link once, then refused from memory) and one round trip's
    // opens at once, not by a figure of its own across instances: the number of instances is unknown, never zero, so no
    // month figure is claimed for it; awaiting the owner's approval with the rest.
    paidPause: { waits: 6, commands: 19 },
    approvedByOwner: false,
  },
  restingStores: null,
  // Rule 23 (9 November 2026, the owner's decision 14): was 23 commands; the store's own count adds its INCR and EXPIRE to the
  // pipeline that reads the store's id, and an open that does not read the record unpaid gives it back (DECR and EXPIRE).
  // Rule 23 (Claude 2's focal on #3330 @99ac6f3858): was 24; the store's own counts are now five commands in that pipeline
  // (its opens in flight, ZREMRANGEBYSCORE, ZADD, ZCARD, EXPIRE, and its hour's unpaid reads, GET), its place given back
  // with a ZREM, and a read it could not pay for added to its hour (INCR, EXPIRE): 26 measured, priced with four more.
  heaviestUnpaid: { waits: 12, commands: 30 },
  perInstance: {
    usedHourCountEveryMs: SHORT_LINK_USED_UP_PAUSE_MS, usedRestHourCountEveryMs: SHORT_LINK_USED_UP_PAUSE_MS, unknownCountEveryMs: SHORT_LINK_UNKNOWN_PAUSE_MS,
  },
  instances: null, reviewedMonthlyUsdCents: null, approvedCeiling: false,
  model: "lib/short-link-open.ts", priced: "tests/short-link-open-cap.test.ts", checked: "2026-11-09",
} as const;
/**
 * The daily sweep's commands for one assignment door's file, on both its lists (lib/assignment.ts, sweepTaskUploads):
 * on each, its share of the list read, its ZREM, the doors' ZSCORE for a held name, the student's work read to keep a
 * handed-in file, and the ZADD when it is put back; and the hand-in's hold written, taken back or let go
 * (takeTaskUpload, releaseTaskHold).
 */
export const TASK_SWEEP_COMMANDS = 14;
/**
 * The most one student's work on an assignment reads as (lib/assignment.ts, submissionOf), which the sweep reads to
 * keep a handed-in file: the answer and the creator's reply at their longest, each character escaped in JSON at six
 * bytes, and four kilobytes for the rest of the record.
 */
export const TASK_WORK_BYTES = (MAX_ANSWER_TEXT + MAX_FEEDBACK) * 6 + 4_096;
/** Heads of the file store one assignment door's file takes: the door's own, and the hand-in's (app/api/store/course/task). */
export const TASK_DOOR_SIMPLE_OPERATIONS = 2;
/**
 * Advanced Operations one assignment door's file takes at the most: the browser's PUT, a delete by the hand-in (refused,
 * or the file replaced later) and one by the sweep (a held name no work keeps), counted in tests/task-upload-path.test.ts.
 */
export const TASK_DOOR_ADVANCED_OPERATIONS = 3;
/**
 * The most one assignment upload door costs (app/api/store/course/task/upload, 9 November 2026): held as a call waited
 * on for ten seconds at 2 GB, forty commands (the student, the store, the course, its listing, the gate, the task,
 * the pace, the room, the buyer action, the listing and the one taken back), the store's record, the course's and
 * its listing's, the task and the lessons done read at their largest, the heads of the file store (the door's and
 * the hand-in's), the browser's upload through the door and every delete of its file (TASK_DOOR_ADVANCED_OPERATIONS),
 * and the sweep's commands and its two reads of the student's work for it. One buyer action is taken before the head;
 * tests/task-upload-path.test.ts holds this at or under UNIT_COST.buyer, so the line buyer-actions already pays for it.
 * (The two Blob prices are declared as in #3414, same name and value: whichever lands second keeps one copy.)
 */
export const TASK_DOOR_COST =
  request("wait", 40 + TAKE_COMMANDS, MAX_STORE_BYTES + COURSE_BYTES + LISTING_BYTES + TASK_BYTES + DONE_SET_BYTES)
  + TASK_DOOR_SIMPLE_OPERATIONS * BLOB_SIMPLE_OPERATION + TASK_DOOR_ADVANCED_OPERATIONS * BLOB_ADVANCED_OPERATION
  + TASK_SWEEP_COMMANDS * COMMAND + 2 * TASK_WORK_BYTES * DB_BYTE
  // The put token is tallied before it is made (lib/blob.ts, lib/blob-tally.ts): two commands, 16 November 2026.
  + BLOB_TALLY_WRITE_COMMANDS * COMMAND;
/**
 * One certificate of completion drawn as a PDF file (app/[handle]/certificate/[id]/pdf/route.ts): the store and the
 * certificate (or the sample's course and listing) read, its two counts (REQUEST_COMMANDS each), the fonts embedded and the page drawn at a
 * second of CPU (measured at 81 ms, 0.56 s cold) held four seconds at 2 GB, and the heaviest file sent
 * (CERTIFICATE_PDF_MAX_BYTES; 146 KB measured with the longest words in every look). Taken as CERTIFICATE_PDF_UNITS
 * public requests before it is drawn, held above it in tests/plan-cost-registry.test.ts.
 */
export const CERTIFICATE_PDF_READ = CALL + 1 * CPU_SECOND + 4 * MEMORY_SECOND + (16 + 2 * (1 + SHARE_COMMANDS_PER_REQUEST)) * COMMAND + 64_000 * DB_BYTE + CERTIFICATE_PDF_MAX_BYTES * ORIGIN_PER_BYTE;
/**
 * One reading of a booking page's open times, besides the page's own request (app/[handle]/book/[product]/page.tsx:
 * slotsForProduct, and a booking's move, slotsForMove; both read lib/calls.ts readBusy), at the most, for a store of
 * `listings` call products (traffic audit, 9 November 2026). Taken as bookTimesUnits(listings) of the store's
 * requests before anything of it is read (lib/book-page-rules.ts), held above this in tests/plan-cost-registry.test.ts:
 *   - the creator's Stripe account, BOOK_STRIPE_READS reads (five pages of a hundred completed checkouts with their
 *     payments and charges, and five disputes asked about), each waited on EXPORT_PAGE_SECONDS at 2 GB as the export
 *     and the calendar feed price them, its body worked through at a tenth of a second (STRIPE_LIST_PAGE);
 *   - the creator's own calendars (lib/calendar-sync.ts, calendarBusy): MAX_FEEDS read side by side when their
 *     reading is old, waited on FEED_TIMEOUT_MS beside Stripe (readBusy starts them first and waits on both, so only
 *     what runs past Stripe's wait is added), each of FEED_MAX_BYTES parsed at BOOK_FEED_PARSE_CPU (a review
 *     ceiling), each reading read twice and sent once for both writes at BOOK_FEED_READING_BYTES (2,000 times as
 *     JSON pairs), and one config argument at FEED_READING_CONFIG_BYTES (writer format plus the script/keys, including
 *     URL encoding). The existing four-copy transfer ceiling stays reserved; the new batch fits below it, so this
 *     correction changes no request units. Math.max still catches a future config budget that no longer fits;
 *   - every call listing, one GET each (lib/catalog.ts, readListings) at LISTING_READ_BYTES;
 *   - the diary of holds and bookings (one HGETALL of up to twice CALENDAR_CALLS entries at BOOK_DIARY_ENTRY_BYTES)
 *     and its refunded entries let go, the bookings' moves (lib/call-records.ts, readMoves: a hundred at an MGET),
 *     and the twenty bookings caught up after the page is sent (catchUpBookings: EXISTS each and its listing; a
 *     booking it confirms is its order's own work, priced in the orders line);
 *   - BOOK_TIMES_COMMANDS commands besides the listings (counted below), and the times sent on with the page
 *     (BOOK_TIMES_SENT_BYTES: a horizon's every start).
 * A team's hosts and their calendars are priced in the team-scheduling line.
 */
export const BOOK_FEED_PARSE_CPU = 0.5;
export const BOOK_FEED_READING_BYTES = 65_536;
export const BOOK_DIARY_ENTRY_BYTES = 512;
export const BOOK_TIMES_SENT_BYTES = 100_000;
/**
 * The commands of a reading besides its listings, counted from the code: coming soon (1); a package's token and what
 * is left of it (4); a draft's owner (2); the diary (HGETALL and the holds that ran out let go: 2); the creator's
 * calendars (their settings and home zone, 2; all feeds' cached state in one MGET, 1; each admitted feed:
 * at most SET + GET for its claim, three reading writes and GET + DEL for its own release. One EVAL + config GET
 * wraps all commits and releases: 1 + MAX_FEEDS x 7 + FEED_READING_FENCE_COMMANDS); the bookings' moves (CALENDAR_CALLS / 100
 * MGET); the refunded entries let go (1); the catch-up (20 EXISTS and 20 listings); the team asked whether it is one (2).
 */
export const BOOK_TIMES_COMMANDS = 1 + 4 + 2 + 2 + 2 + 1 + MAX_FEEDS * 7 + FEED_READING_FENCE_COMMANDS + CALENDAR_CALLS / 100 + 1 + 20 + 20 + 2;
export function bookTimesRead(listings: number): number {
  return readShapeCost({
    // The calendars are read beside Stripe (readBusy starts them before readCallSessions and waits on both): only what
    // their wait runs past Stripe's own (stripePages, below) is added.
    seconds: Math.max(0, FEED_TIMEOUT_MS / 1000 - BOOK_STRIPE_READS * EXPORT_PAGE_SECONDS),
    cpu: 0.5 + MAX_FEEDS * BOOK_FEED_PARSE_CPU + BOOK_STRIPE_READS * 0.1,
    commands: BOOK_TIMES_COMMANDS + listings,
    dbBytes: listings * LISTING_READ_BYTES + 2 * CALENDAR_CALLS * BOOK_DIARY_ENTRY_BYTES + Math.max(MAX_FEEDS * 4 * BOOK_FEED_READING_BYTES, MAX_FEEDS * 3 * BOOK_FEED_READING_BYTES + FEED_READING_CONFIG_BYTES)
      + CALENDAR_CALLS * 128 + 20 * LISTING_READ_BYTES,
    outBytes: BOOK_TIMES_SENT_BYTES,
    stripePages: BOOK_STRIPE_READS,
  });
}
/**
 * What booking a time costs besides its times and its checkout (app/api/store/book; review of #3478): the request
 * itself, which no page counted (a later page's wait and work, a store's record and the call's listing read, its
 * limits and counts), and its calls to the creator's Stripe account before the time is held, each waited on
 * EXPORT_PAGE_SECONDS, at the dearer of its two paths (Claude 7's MEDIUM 1 on #3478):
 *   - with a discount code: the code read and the browser's earlier hold let go, two calls;
 *   - from a package: the earlier hold let go (releaseOwnHold: its diary read and one /expire), prepareSession (the
 *     package's checkout read, its charge's disputes read, the session's coupon made: three calls), and, when another
 *     tab took the package's last session, this hold let go again (its diary read and one more /expire): five calls,
 *     BOOK_POST_STRIPE_CALLS, and the booking diary read twice, each up to twice CALENDAR_CALLS entries.
 * The checkout opened for the hold is the order's own work (ORDER_COMPUTE, admitted as CALL_ORDER_UNITS orders).
 * Taken as BOOK_POST_EXTRA_UNITS with the times.
 */
export const BOOK_POST_STRIPE_CALLS = 1 + 3 + 1;
export const BOOK_POST_READ = readShapeCost({ seconds: 1.3, cpu: 0.2, commands: 30, dbBytes: 2 * LISTING_READ_BYTES + 2 * (2 * CALENDAR_CALLS * BOOK_DIARY_ENTRY_BYTES), outBytes: 2_048, stripePages: BOOK_POST_STRIPE_CALLS });
/**
 * One product's shared card (app/[handle]/p/[product]/opengraph-image.tsx), at its worst (reviews of #4211): the call,
 * PRODUCT_CARD_CPU_SECONDS of CPU held PRODUCT_CARD_HELD_SECONDS at 2 GB (a stated bound: a picture decoded at the pixels
 * an upload keeps and the card drawn), the store, the listing and the review summary read with the two takes, the
 * picture read from the file store (at most MAX_IMAGE_BYTES, the route's own cap) and the largest PNG sent
 * (PRODUCT_CARD_MAX_BYTES). Taken as PRODUCT_CARD_UNITS public requests before it is drawn, held above it in
 * tests/plan-cost-registry.test.ts.
 */
export const PRODUCT_CARD_READ =
  CALL + PRODUCT_CARD_CPU_SECONDS * CPU_SECOND + PRODUCT_CARD_HELD_SECONDS * MEMORY_SECOND + (16 + 2 * (1 + SHARE_COMMANDS_PER_REQUEST)) * COMMAND + 64_000 * DB_BYTE
  + MAX_IMAGE_BYTES * BLOB_TRANSFER_PER_BYTE + PRODUCT_CARD_MAX_BYTES * ORIGIN_PER_BYTE;
/**
 * What one next product after a purchase costs besides the model (lib/next-offer.ts),
 * at the most: its commands and its counting, the listings it reads (a product's
 * heavy record among them), and up to five calls to the creator's Stripe account
 * waited on at 2 GB.
 */
export const NEXT_OFFER_READ = request("wait", NEXT_OFFER_COMMANDS + TAKE_COMMANDS, (NEXT_OFFER_PRODUCTS + NEXT_OFFER_CHOICES) * 16_384 + MAX_PRODUCT_BYTES + 4_096);
/**
 * One reading of a course's "More from" shelf for a student (lib/course-shelf.ts, 628 [HN4](b)), at the most: what the
 * buyer owns read as the next product after a purchase reads it (ownedHere: the same commands and up to five Stripe
 * calls waited on at 2 GB), at most MAX_SHELF listings (fewer than that one's NEXT_OFFER_PRODUCTS + NEXT_OFFER_CHOICES)
 * and one pipeline of MAX_SHELF PayPal counts on top. Taken as SHELF_REQUEST_UNITS public requests before it reads.
 */
export const SHELF_READ = request("wait", NEXT_OFFER_COMMANDS + TAKE_COMMANDS + MAX_SHELF, (NEXT_OFFER_PRODUCTS + NEXT_OFFER_CHOICES) * 16_384 + MAX_PRODUCT_BYTES + 4_096);
/**
 * The commands each email to somebody brought over is priced at beside what it did before: its guards and stop link
 * (MOVED_EMAIL_EXTRA_COMMANDS) and, for the invitation it makes, its reminder's passes held for a missing postal
 * address (MOVE_HELD_PASSES at MOVE_HELD_PASS_COMMANDS each; review of #3476, Claude 7's cost MEDIUM 1).
 */
export const MOVED_EMAIL_COMMANDS_PRICED = MOVED_EMAIL_EXTRA_COMMANDS + MOVE_HELD_PASSES * MOVE_HELD_PASS_COMMANDS;

/**
 * What one Store assistant checkout reminder costs besides the model and its
 * email (lib/assistant-reminder.ts), at the most: its commands and its
 * counting, the store record read by the job (1 MB at the most), a cart's
 * listings and the consent, and two calls to the creator's Stripe account
 * waited on at 2 GB.
 */
export const ASSIST_REMIND_READ = request("wait", ASSIST_REMIND_COMMANDS + TAKE_COMMANDS, 1_000_000 + ASSIST_REMIND_PRODUCTS * 16_384 + 4_096);
/**
 * What one confirmed answer to a poll in a broadcast costs (lib/email-poll-vote.ts),
 * at the most: its commands and its counting, the store's record (1 MB at the
 * most) and the broadcast's record (its subject twice, for a second subject
 * tried, and its body, every character escaped at six bytes, and the poll),
 * and the vote kept.
 */
export const POLL_VOTE_READ = request("light", POLL_VOTE_COMMANDS + TAKE_COMMANDS, MAX_STORE_BYTES + (2 * MAX_SUBJECT + MAX_MAIL_BODY + MAX_POLL_QUESTION + MAX_POLL_OPTIONS * MAX_POLL_OPTION) * 6 + 4_096);
/**
 * Review ceilings for the two public reads paid for since 4 November 2026
 * (lib/public-read-rules.ts): a field of an affiliate program's records (an
 * affiliate, with their note, address and shares, is the largest), a record
 * read on its own (a PayPal payment, a moved booking), a product's listing,
 * a page of the creator's Stripe account as it arrives (a hundred invoices
 * with their payments, refunds or disputes, or the codes), a post's summary,
 * and a line of the map or of an affiliate's page as it leaves.
 */
export const AFFILIATE_FIELD_BYTES = 4_096;
export const AFFILIATE_ROW_BYTES = 2_048;
export const PUBLIC_LISTING_BYTES = 16_384;
export const STRIPE_PAGE_BYTES = 1_000_000;
export const POST_META_BYTES = 2_048;
export const SITEMAP_LINE_BYTES = 300;
/**
 * Working out an affiliate program's book, besides what scales: the book
 * counted (eight), the seven hashes, the PayPal refunds' set, two reads of
 * listings, the lock taken, read and let go, the kept book's state read
 * again under it and its previous marks, and the parts written to a draft
 * that is renamed into place.
 */
export const AFFILIATE_PAGE_COMMANDS = 50;
/** And what it reads whatever the size: the store record's share. */
export const AFFILIATE_PAGE_BYTES = 64_000;
/** What one line of the kept book takes, written as it is kept (lib/affiliate-book-snapshot.ts): two per field (a sale and a second tier's line of it), one per record read and per invoice, at the most. */
export const BOOK_LINE_BYTES = 1_024;
/** And each affiliate's whole part around their lines: its row with their record (address, PayPal address and note left out) and its wrapping. */
export const BOOK_PART_BYTES = 2_048;
/** One load of an affiliate's page, besides a later page's own commands: the kept book's time and length, the codes counted, its part read. */
export const AFFILIATE_LOAD_COMMANDS = 4;
/** Working through a body past what a request's shape holds: a heavy request's CPU and wait for each megabyte. */
export const perMegabyte = (bytes: number) => (bytes / 1e6) * (SHAPES.heavy.cpu * CPU_SECOND + SHAPES.heavy.seconds * MEMORY_SECOND);
/** One call to the creator's Stripe account, waited on at 2 GB, its body worked through. */
const stripePage = (bytes = STRIPE_PAGE_BYTES) => EXPORT_PAGE_SECONDS * MEMORY_SECOND + perMegabyte(bytes);
/**
 * What working out a program's book costs at the most, for a book of that
 * size (lib/affiliate-page-admission.ts, refreshBook): its reads, every
 * page of Stripe it may read, and the book kept written (at most
 * BOOK_SNAPSHOT_MAX_BYTES, past which it is not kept). Holding it is store
 * data, priced all month at that cap in the store's data line
 * (tests/store-data-registry.ts, nl:aff:@lib/affiliate-book-snapshot.ts),
 * so not again here.
 */
export function affiliatePageRead(size: AffiliatePageSize): number {
  const rows = Math.min(size.rows, AFFILIATE_ROW_CAP);
  // And the book's two questions about its PayPal payments (lib/affiliates.ts, readBook: an HMGET of the refunds kept
  // for good and a ZMSCORE of the set, in slices of BOOK_KEPT_SLICE), each field a ceiling of the payments: their
  // names sent and their answers, BOOK_KEPT_REFUND_BYTES a field, and two commands a slice (pre-review C).
  const asks = 2 * Math.ceil(size.fields / BOOK_KEPT_SLICE);
  // Up to REFUND_MARKS_PER_READ fields could be a sale, share or lead whose refund is kept on it (lib/affiliates.ts,
  // AFFILIATE_REFUND_MARK): its whole new text sent, one script for each of the three hashes.
  const marks = 3;
  const bytes = AFFILIATE_PAGE_BYTES + size.fields * (AFFILIATE_FIELD_BYTES + BOOK_KEPT_REFUND_BYTES) + Math.min(size.fields, REFUND_MARKS_PER_READ) * REFUND_MARK_BYTES + rows * AFFILIATE_ROW_BYTES + size.listings * PUBLIC_LISTING_BYTES;
  // The paid invoices kept between readings (audit A1, lib/affiliates.ts): read whole and written back whole, two commands,
  // while it reads Stripe at all; their lines, BOOK_INVOICES_KEPT_LINES at the most, join the kept book's.
  const invoices = size.stripePages > 0 ? 2 * BOOK_INVOICES_KEPT_BYTES : 0;
  const invoiceLines = size.stripePages > 0 ? BOOK_INVOICES_KEPT_LINES : 0;
  // Every field could be an affiliate with a part of their own; every part its lines.
  const kept = Math.min(BOOK_SNAPSHOT_MAX_BYTES, (2 * size.fields + rows + size.stripePages * 100 + invoiceLines) * BOOK_LINE_BYTES + size.fields * BOOK_PART_BYTES);
  const writes = Math.ceil(kept / 512_000) + 1;
  return request("heavy", AFFILIATE_PAGE_COMMANDS + TAKE_COMMANDS + rows + asks + 2 * writes + (invoices ? 2 : 0) + marks, bytes + kept + invoices) + perMegabyte(bytes + kept + invoices)
    + size.stripePages * stripePage();
}
/** What one load of an approved affiliate's page costs at the most: the page, its own part of the kept book, its listings, and its codes when it reads them. */
export function affiliateLoadRead(size: AffiliateLoadSize): number {
  const bytes = size.sliceBytes + size.listings * PUBLIC_LISTING_BYTES + (size.codes ?? 0) * 256;
  // Only its own part leaves with the page (the listings give titles, the codes a few lines).
  return laterPageCost() + AFFILIATE_LOAD_COMMANDS * COMMAND + bytes * DB_BYTE + size.sliceBytes * ORIGIN_PER_BYTE + perMegabyte(bytes)
    + (size.codes === null ? 0 : stripePage(64_000));
}
/** What the listings a visitor's affiliate page reads add to the page itself (a later page, counted by isResting). */
export function publicListingsRead(listings: number): number {
  return listings * PUBLIC_LISTING_BYTES * DB_BYTE + perMegabyte(listings * PUBLIC_LISTING_BYTES);
}
/**
 * What one student's start costs a drip run at the most (lib/learn.ts, sendDripEmails), for a store of `courses`
 * course products: the course page's own read (courseLedger), as a call waited on at 2 GB with its commands and
 * counting (DRIP_START_COMMANDS, and for each course its listing read twice, whether the student was taken off it,
 * and its entries in what is kept and written down, half a kilobyte each), every listing at the most a public
 * listing weighs, and two calls to the creator's Stripe account, each with a whole page worked through. Taken
 * as dripStartUnits(courses) units of the store's monthly figure for these reads before it is made, never from the
 * store's public requests (lib/drip-start.ts, lib/drip-start-rules.ts; COST_LINES "drip-start-read"), each unit at
 * most a later page's cost, held in tests/plan-cost-registry.test.ts.
 */
export function dripStartRead(courses: number): number {
  return request("wait", DRIP_START_COMMANDS + 3 * courses + TAKE_COMMANDS, 16_384 + courses * 512) + publicListingsRead(2 * courses) + 2 * stripePage();
}

/**
 * The most a community's settings weigh as the map reads them to know whether
 * its About page is on (lib/community-about.ts, aboutListed; 233 [SK1]): every
 * space with its words and the 50 products it may be kept for, the 200
 * products that open it, its questions and welcome, and 8 KB for its name,
 * description and switches; every id at 48 bytes as JSON writes it.
 */
export const SITEMAP_SETTINGS_BYTES = MAX_SPACES * (1_024 + 50 * 48) + 200 * 48 + MAX_QUESTIONS * 1_024 + MAX_WELCOME * 3 + 8 * 1_024;
/**
 * What reading whether a come-back link's person already has a membership that has not ended costs at the most
 * (lib/winback-send.ts, openWinBack), besides the press itself (a public request, "come-back"): the units taken, and
 * WINBACK_OPEN_STRIPE_CALLS calls to the creator's Stripe account, each waited on at 2 GB with a whole page's body.
 * Taken as WINBACK_OPEN_REQUEST_UNITS public requests before it reads (tests/plan-cost-registry.test.ts).
 */
export const WINBACK_OPEN_READ = TAKE_COMMANDS * COMMAND + WINBACK_OPEN_STRIPE_CALLS * stripePage();
/**
 * What one drawing of a store's map costs at the most (lib/store-sitemap.ts):
 * the request, the store's counts and the listings it reads, every page of
 * posts paid for (three commands each), the community's settings (one
 * command, SITEMAP_SETTINGS_BYTES), working through all of it, and the answer
 * as it leaves, a line for each product, post, collection and page and the
 * community's About page.
 */
export function sitemapRead(size: SitemapSize): number {
  const posts = size.postPages * POSTS_PER_PAGE;
  const bytes = size.listings * PUBLIC_LISTING_BYTES + posts * POST_META_BYTES + SITEMAP_SETTINGS_BYTES;
  const lines = size.listings + size.carried + posts + 2 + 12 + 10 + 1;
  return request("heavy", 4 + TAKE_COMMANDS + 3 * size.postPages + 1, bytes) + perMegabyte(bytes) + lines * SITEMAP_LINE_BYTES * ORIGIN_PER_BYTE;
}
/**
 * The most one agreement's version may be as it is kept (lib/agreement-store.ts,
 * readVersion reads it whole): its title, text and lines twice, once as typed
 * and once inside the text a signature covers (agreementText), with the store's
 * name, the person's name and address, and 2,000 characters for the text's own
 * words, its amounts and the record's keys and numbers; every character at six
 * bytes, what JSON makes of a lone surrogate or a control character (\uXXXX).
 */
export const AGREEMENT_VERSION_MOST =
  6 * (2 * (AGREEMENT_TITLE + AGREEMENT_BODY + AGREEMENT_LINES * AGREEMENT_LINE_TEXT) + STORE_NAME_MOST + AGREEMENT_NAME + MAX_EMAIL_LENGTH + 2_000);
/**
 * What a store's card in the buyer's library reads of what waits on them
 * there, at the most (app/library, lib/buyer-waiting.ts waitingFor; Codex J
 * on #1969), paid with LIBRARY_WAITING_UNITS of that store's buyer requests
 * before it is read: the requests taken, the person's two sets and their
 * records (MAX_PER_PERSON of each kind, twice as many ids read at the most, at
 * 16 KB a record), and each agreement listed checked or read whole
 * (AGREEMENT_VERSION_MOST). The card's own wait on Redis (its take and about
 * four round trips) is not a separate line: the room LIBRARY_WAITING_UNITS
 * leaves above these commands and bytes (about US$0.000019 a card) pays some
 * 3 s at 2 GB, well over it (Claude 5 on #1969); the units must keep that room.
 */
/** How long a library card waits on Redis at the most (its take and about four round trips), paid by LIBRARY_WAITING_UNITS' room. */
export const LIBRARY_CARD_WAIT_SECONDS = 3;
/** What that wait costs: the page's memory for those seconds (Claude 5 on #1969). */
export const libraryCardWait = (): number => LIBRARY_CARD_WAIT_SECONDS * MEMORY_SECOND;
export const libraryWaitingRead = (): number => {
  const bytes = 2 * (AGREEMENTS_PER_PERSON + REQUESTS_PER_PERSON) * 16_384 + WAITING_SHOWN * AGREEMENT_VERSION_MOST;
  return (TAKE_COMMANDS + 4 + WAITING_SHOWN) * COMMAND + bytes * DB_BYTE + perMegabyte(bytes);
};
/** Commands the orders page reads the store with (lib/store.ts, storeForPage): its handle and its record, MAX_STORE_BYTES at the most. */
export const ORDERS_STORE_COMMANDS = 2;
/**
 * What one opening of a buyer's orders page costs besides its metered reads
 * (app/[handle]/orders/page.tsx, lib/buyer-orders.ts openOrders), at the most:
 * the call; the page held at 2 GB for ORDERS_OPEN_SECONDS, its maxDuration,
 * which bounds every call to the creator's Stripe account it waits on however
 * many (the buyer's checkouts under both spellings of the address, the
 * payments after them, a payment plan's invoice, the store's bookings), and a
 * quarter of it in CPU, the heavy shape's share (SHAPES); the store read
 * (ORDERS_STORE_COMMANDS, its record at MAX_STORE_BYTES), the units' own
 * taking (TAKE_COMMANDS) and its ORDERS_OPEN_COMMANDS; what waits on the buyer
 * through the database (every agreement and payment request kept for the
 * address at 16 KB, and each agreement shown read whole, as one kept before
 * its mark held its title is, at AGREEMENT_VERSION_MOST); and the page sent on
 * at ORDERS_PAGE_BYTES, the most a page drawn at every limit of the store
 * sends now that a bundle's products are read only when asked for, its HTML,
 * its RSC payload and its shell (tests/orders-page-bounds.test.ts; 2 MB until
 * C3-80, when forty purchases of four full bundles drew 14.19 MB; 2.65 MB, the
 * HTML alone, until C3-83).
 * Counted as ORDERS_OPEN_UNITS public requests taken before anything is read;
 * every read past it is a command of the meter, priced at
 * ORDERS_METERED_COMMAND (tests/plan-cost-registry.test.ts holds both).
 */
export const ORDERS_OPEN_READ =
  CALL
  + ORDERS_OPEN_SECONDS * MEMORY_SECOND
  + (ORDERS_OPEN_SECONDS / 4) * CPU_SECOND
  + (ORDERS_STORE_COMMANDS + TAKE_COMMANDS + ORDERS_OPEN_COMMANDS) * COMMAND
  + (MAX_STORE_BYTES + (AGREEMENTS_PER_PERSON + REQUESTS_PER_PERSON) * 16_384 + WAITING_SHOWN * AGREEMENT_VERSION_MOST) * DB_BYTE
  + ORDERS_PAGE_BYTES * ORIGIN_PER_BYTE;
/**
 * What one download's lookup of its purchase costs besides its metered reads
 * and the download's own request, which pays its call (lib/buyer-orders.ts,
 * findPurchase), at the most: the download held at 2 GB for
 * DOWNLOAD_LOOKUP_MS, which bounds every call to the creator's Stripe account
 * it waits on (a checkout, or a payment taken in one click and its checkout),
 * with the wait shape's share of CPU (SHAPES); its DOWNLOAD_LOOKUP_COMMANDS;
 * and the one entry brought over, under 2 KB. Counted as
 * DOWNLOAD_LOOKUP_UNITS public requests taken after the grant (one read, paid by the request's own call) and before anything else is read
 * (tests/plan-cost-registry.test.ts holds them above it).
 */
export const DOWNLOAD_LOOKUP_READ =
  (DOWNLOAD_LOOKUP_MS / 1000) * MEMORY_SECOND
  + (DOWNLOAD_LOOKUP_MS / 1000) * (SHAPES.wait.cpu / SHAPES.wait.seconds) * CPU_SECOND
  + DOWNLOAD_LOOKUP_COMMANDS * COMMAND
  + 2_048 * DB_BYTE;
/**
 * What showing a bundle's products on the list of purchases costs besides its
 * metered reads and the request's own call (lib/buyer-orders.ts, bundleFor;
 * app/api/store/orders/bundle/route.ts; C3-80), at the most: a download's
 * lookup of one purchase, and its answer sent on, ORDERS_BUNDLE_BYTES (the
 * page drawn without JavaScript, the larger of the two).
 * Counted as ORDERS_BUNDLE_UNITS public requests taken after the grant (one read, paid by the request's own call) and before anything else is read
 * (tests/plan-cost-registry.test.ts holds them above it).
 */
export const ORDERS_BUNDLE_READ = DOWNLOAD_LOOKUP_READ + ORDERS_BUNDLE_BYTES * ORIGIN_PER_BYTE;
/**
 * One page of Vercel Blob's list(), an "Advanced Operation": a review ceiling, twice the on-demand rate Vercel
 * publishes for Advanced Operations ($5.00 per million, https://vercel.com/docs/vercel-blob/usage-and-pricing). That
 * page could not be read again from the session that wrote this (12 November 2026: the host is outside its network),
 * so the rate behind it is still to be confirmed on the page before a money review passes it; the same page's Simple
 * Operation rate ($0.40 per million) was read on 2 November 2026 (docs/codex-queue.md, PP2). Never a free quota.
 */
export const BLOB_LIST_PAGE = 10 / 1e6;
/** One page of R2's ListObjectsV2, a Class A operation (lib/spend-cost-table.ts). */
export const R2_LIST_PAGE = micro(R2_CLASS_A_MICRO_USD_PER_MILLION) / 1e6;
/**
 * The storage reservation a measurement takes and lets go (lib/storage-reservations.ts): two leases, each asked for
 * at most 23 times in its five seconds (lib/redis-lock.ts takeLock, 20 ms doubling to 250 ms), a read, a fenced write
 * and a release each; and the record of up to 64 reservations read and written twice, at 256 bytes a row.
 */
export const MEASURE_COMMANDS = 2 * (23 + 3);
export const MEASURE_DB_BYTES = 4 * 64 * 256;
/**
 * What one measurement of a store's storage costs at the most, before a stamped copy or a preview is kept
 * (lib/pdf-stamp.ts writeWithinStorage, lib/storage-quota.ts storageUsed): MEASURE_LIST_PAGES pages of each file
 * store's listing (lib/file-store.ts filesHeld, lib/vault.ts vaultHeld, both held to it below), the function held at
 * 2 GB for the whole of FLY_HOLD_SECONDS (the routes' time limit, which bounds every page and the video service's one
 * answer about the store's size, lib/stream.ts streamHeld) with the wait shape's share of CPU, the reservation's
 * commands and bytes, and the copy's own path asked about once (lib/file-store.ts headFile: the dearer of an R2
 * Class B read and twice Blob's $0.40-per-million Simple Operation), so a copy already in place is written over
 * without being charged again as new storage. Counted as STORAGE_MEASURE_UNITS public requests before it lists (lib/stamp-cost-rules.ts;
 * tests/plan-cost-registry.test.ts holds them above it). A preview's final record additionally uses a live-store
 * EVAL in place of SET: three more billed commands and at most 2 KiB more framing, included conservatively here.
 */
export const STORAGE_MEASURE_READ =
  MEASURE_LIST_PAGES * (BLOB_LIST_PAGE + R2_LIST_PAGE)
  + FLY_HOLD_SECONDS * MEMORY_SECOND
  + FLY_HOLD_SECONDS * (SHAPES.wait.cpu / SHAPES.wait.seconds) * CPU_SECOND
  + (MEASURE_COMMANDS + 3) * COMMAND
  + (MEASURE_DB_BYTES + 2_048) * DB_BYTE
  + Math.max(micro(R2_CLASS_B_MICRO_USD_PER_MILLION) / 1e6, 0.8 / 1e6);
/**
 * A copy stamped on the fly and sent without being kept (lib/pdf-stamp.ts stampedDelivery, "fly";
 * lib/stamp-cost-rules.ts flyUnits), in its three parts: the function held FLY_HOLD_SECONDS at 2 GB while it is
 * worked on and sent, its notes read (two commands), its connection's share of copies held, settled and given back
 * (FLY_SHARE_COMMANDS, lib/traffic.ts) and the original asked for once (the dearer of an R2 Class B read and twice
 * Blob's $0.40-per-million Simple Operation); a millisecond of CPU; and a byte read from the dearer file
 * store (BLOB_TRANSFER_PER_BYTE, itself a review ceiling) or sent on to the buyer (ORIGIN_PER_BYTE). Held under
 * FLY_BASE_UNITS, FLY_CPU_MS_PER_UNIT and FLY_BYTES_PER_UNIT in tests/plan-cost-registry.test.ts.
 */
export const FLY_BASE = FLY_HOLD_SECONDS * MEMORY_SECOND + (2 + FLY_SHARE_COMMANDS) * COMMAND + Math.max(micro(R2_CLASS_B_MICRO_USD_PER_MILLION) / 1e6, 0.8 / 1e6);
export const FLY_CPU_MS = CPU_SECOND / 1000;
export const FLY_BYTE = Math.max(BLOB_TRANSFER_PER_BYTE, ORIGIN_PER_BYTE);
/**
 * What checking a batch of older purchases costs besides its metered reads and
 * the request's own call (lib/buyer-orders.ts, olderFor;
 * app/api/store/orders/older/route.ts; C3-80), at the most: the request held
 * at 2 GB as long as an opening (ORDERS_OPEN_SECONDS, which bounds every call
 * to the creator's Stripe account it waits on, inside ORDERS_STRIPE_CALLS),
 * a quarter of it in CPU, its ORDERS_OLDER_COMMANDS and its answer sent on,
 * ORDERS_OLDER_BYTES. Counted as ORDERS_OLDER_UNITS public requests taken
 * after the grant (one read, paid by the request's own call) and before anything else is read (tests/plan-cost-registry.test.ts holds them above it).
 */
export const ORDERS_OLDER_READ =
  ORDERS_OPEN_SECONDS * MEMORY_SECOND + (ORDERS_OPEN_SECONDS / 4) * CPU_SECOND + ORDERS_OLDER_COMMANDS * COMMAND + ORDERS_OLDER_BYTES * ORIGIN_PER_BYTE;
/** One command the orders page's meter takes (lib/buyer-orders.ts, OrdersMeter), at the most: the command and a kilobyte through the database. */
export const ORDERS_METERED_COMMAND = COMMAND + 1_024 * DB_BYTE;
/** One listing it reads, at the most: the command and a product's whole record (lib/catalog.ts, MAX_PRODUCT_BYTES). */
export const ORDERS_METERED_LISTING = COMMAND + MAX_PRODUCT_BYTES * DB_BYTE;
/**
 * One course's progress on the list, at the most (lib/purchase-cards.ts, progressOf; 560 [AS1]): its outline read whole
 * at COURSE_BYTES, as a command of its own, and one SMISMEMBER with its key and MAX_LESSONS lesson ids of 12 letters
 * sent, a 0 or 1 back for each (lib/learn.ts, lessonsDoneIn), taken as 4 KB.
 */
export const ORDERS_METERED_PROGRESS = 2 * COMMAND + (COURSE_BYTES + Math.max(4_096, 128 + MAX_LESSONS * 16)) * DB_BYTE;
/**
 * One read of a hundred bookings' moves, at the most (lib/call-records.ts, readMoves): one MGET, its keys sent and its
 * moves read back through the database (lib/call-moves-read.ts).
 */
export const ORDERS_METERED_MOVES = COMMAND + MOVES_PER_MGET * (MOVE_BYTES + MOVE_KEY_BYTES) * DB_BYTE;
/**
 * lib/two-step.ts lockedUntil, which every studio load and the locked-aware auth and store routes call: one command
 * (MGET) a call. Only in the "*" state (more than KEPT_ANY_MAX accounts whose locked sessions could not be read, until
 * SESSION_TTL_SECONDS and a day after the last such read; said in the server's log and counted for the owner's report,
 * keptStarMonth) does a session with no lock of its own send three commands more: this, a call, held in
 * tests/sg2-unknown-replies.test.ts. Counted in the studio unit below (UNIT_COST.studio) as if every load paid it.
 */
export const LOCKED_UNTIL_STAR_COMMANDS = 3;
/** What those commands add to a studio request, as UNIT_COST.studio takes them (the same sum, so no rounding is lost). */
export const LOCKED_UNTIL_STAR_EXTRA = request("studio", 20 + TAKE_COMMANDS + LOCKED_UNTIL_STAR_COMMANDS, 50_000) - request("studio", 20 + TAKE_COMMANDS, 50_000);
/**
 * lib/webhooks.ts erasedSincePaid (R38): before an event read from a payment provider names its buyer (Stripe's
 * refund.issued, sale.completed, membership.started, an offer's sale.completed and membership.canceled; PayPal's
 * refund.issued), one HGET of that address's print in the store's deletion hash (lib/suppression.ts), so a person
 * deleted at or after the payment is sent with no address. Read inside emitEvent only for an event about to be kept
 * for a live endpoint: new (its SET NX taken), heard, and inside the month's deliveries, so each read goes with at least
 * one try (this unit), and an event no endpoint hears, one already sent and read again, or one the month cannot take
 * makes none (reviews of #3491; held in tests/webhook-stripe-erased.test.ts and tests/paypal-refund-erased.test.ts);
 * only a message too large to keep, which writes its line instead of a try, reads it with none. A read with no answer
 * takes the event's mark back: a Stripe event is read again next run, as the watcher's other lookups are (one event
 * waits a store a run, inside the five-minute job's own schedule, STRIPE_WAIT_RUNS in lib/webhooks.ts); PayPal's
 * refund is owed: what the payment gave is taken back at once, and its order stays on the refund watch, told again when
 * it is looked at an hour later (REFUND_TELL_AGAIN_SECONDS in lib/paypal-sales.ts; review of #3491, MEDIUM), at most
 * REFUND_TELL_TRIES_AT_MOST times (PAYPAL_REFUND_TELL_RETRY, #3499), each look priced by PAYPAL_REFUND_WATCH and
 * PAYPAL_REFUND_TOLD, so each try reads this print once more.
 */
export const WEBHOOK_ERASED_READ_COMMANDS = 1;
/**
 * What one comment's push reads of the members' devices, at the most (lib/community-push.ts devicesOf): the twelve
 * people it can tell (the post's author, the comment it answers, MAX_MENTIONS named), each with MAX_MEMBER_DEVICES
 * devices, each sending at most DEVICE_SENT_BYTES (an endpoint over MAX_ENDPOINT_BYTES is refused when it is turned
 * on, and a row over it is left out inside Redis). Its reply bytes fit inside UNIT_COST.buyer's 60,000 bytes with the
 * rest of the action (tests/community-device-bytes.test.ts); request and reply bytes together are still an open question
 * with the coordinator (#3400 review thread), not settled here.
 */
export const COMMUNITY_DEVICES_READ = {
  people: 2 + MAX_MENTIONS,
  devices: MAX_MEMBER_DEVICES,
  deviceBytes: DEVICE_SENT_BYTES,
  bytes: (2 + MAX_MENTIONS) * MAX_MEMBER_DEVICES * DEVICE_SENT_BYTES,
} as const;
/**
 * PayPal's refund.issued told again when telling it failed (lib/paypal-sales.ts watchPayPal, REFUND_TELL_RETRY_SECONDS;
 * Claude 5's L4 on #3491), in Redis commands, each held to what the real sweep sends by
 * tests/paypal-refund-told-retry.test.ts:
 * - triesAtMost: one telling an hour, the first included, for REFUND_TELL_RETRY_SECONDS (REFUND_TELL_TRIES_AT_MOST);
 * - ownCommandsPerFailedTry: a failed try's own commands: the SET NX and GET of the first failure's time
 *   (nl:ppsell:tell:; after the try at the first look, before it at every later one, which tells only once that time
 *   reads back known, not ahead of the clock and inside the bound: Codex C2's M1 on #3499) and the write that keeps
 *   the order watched an hour, put back only while the store is live (PAYPAL_WATCH_IF_LIVE, #4892: the EVAL and its
 *   EXISTS, HEXISTS and ZADD, putBackCommandsPerTry; none at the last try, which goes on). A later look whose time
 *   is not known tells nothing and sends these same commands, plus unknownNoticeDateReadCommands below. The
 *   independent durable refund date ends this retry once its existing window elapsed (N1 on #3499), without
 *   authorizing a telling while the notice mark is unknown. If both dates are unreadable, the look remains unknown like the paid record or capture,
 *   inside the job's 25 orders a store a run; that storage-failure reconciliation is not certified as a bounded retry;
 * - lookCommandsPerFailedTry: each try after the first looks at the order again: the GET of its paid record and the
 *   ZADD and EXPIRE of its refund mark, besides one read of the capture from PayPal, which bills no API call; and
 *   emitEvent up to the read that failed, inside the webhook unit's own commands (UNIT_COST.webhook);
 * - notSentCommandsAtMost: once, at the last try, the "Not sent" lines (lib/webhooks.ts notSentLines): the SET NX of
 *   the event's mark and, when its answer is lost, the GET that reads it back (lib/claim-mark.ts; Codex L and Codex U
 *   on #3499), one SET of a line a live endpoint (MAX_ENDPOINTS at most), the log's LRANGE when a line was already
 *   there, one LPUSH a line and the LTRIM, and the EVAL that lets go of the mark when the lines could not be written,
 *   besides the configuration read emitEvent makes too.
 * A telling that works writes none of them. The work is the five-minute job's sweep, bounded by the tries a refunded
 * order: a company fixed cost like NOT_A_COST.HAND_OVER_BATCH, not a plan's allowance; like the job's other per-store
 * work, its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.
 */
export const PAYPAL_REFUND_TELL_RETRY = {
  triesAtMost: REFUND_TELL_TRIES_AT_MOST,
  ownCommandsPerFailedTry: 6,
  /** Of those, the fenced put-back on the watch (PAYPAL_WATCH_IF_LIVE): the EVAL and its three calls. */
  putBackCommandsPerTry: 4,
  /** One HGET of the immutable backKey observation, only when the notice's date cannot be read. */
  unknownNoticeDateReadCommands: 1,
  lookCommandsPerFailedTry: 3,
  notSentCommandsAtMost: 2 + 2 * MAX_ENDPOINTS + 2 + 1,
} as const;
/**
 * One sweep of a store's beside pool at its most (lib/store.ts, moveBesideToPool; C1-20261117-1500-c6c4-1, PR 2):
 * MOVE_BESIDE_BATCHES batches, each a heavy request's time with MOVE_BESIDE_BATCH_COMMANDS commands, the store's
 * record read at MAX_STORE_BYTES and each of its MOVE_BESIDE_BATCH products' pool field, room slot and two changes at
 * 256 bytes, plus the sweep's own commands (MOVE_BESIDE_SWEEP_COMMANDS: the store read that opens it, the mark read and
 * the mark written) and that opening read's bytes, the record at MAX_STORE_BYTES (Claude 3's LOW on #4847). A store
 * sweeps once; priced whole in every month.
 */
export const BESIDE_SWEEP_USD =
  MOVE_BESIDE_BATCHES * request("heavy", MOVE_BESIDE_BATCH_COMMANDS, MAX_STORE_BYTES + MOVE_BESIDE_BATCH * 256) + MOVE_BESIDE_SWEEP_COMMANDS * COMMAND + MAX_STORE_BYTES * DB_BYTE;

/**
 * The beside pool's commands on product saves (lib/store-data.ts, BESIDE_SAVE_COMMANDS), at Upstash's count of a
 * script's inner commands, priced on every studio request of the month as if each were a product save that the room
 * refused (C1-20261117-1500-c6c4-1; Claude 4 on #4847).
 */
export function besideSaveUsd(tier: Tier): number {
  return STORE_ALLOWANCES[tier].studio * BESIDE_SAVE_COMMANDS * COMMAND;
}

/**
 * A product's long description written fenced by the store's erasure (lib/product-about-live.ts writeStoreAbout and
 * writeStoreAboutIf, Codex L-20261120-1755): ABOUT_FENCE_EXTRA_COMMANDS more than the unfenced write, as Upstash bills a
 * script's inner commands. Priced on every studio and API request of the month as if each wrote two (an agent's
 * proposal confirmed, then put back), the most one request writes. An import's rows carry theirs in
 * IMPORT_WORST_COMMANDS_PER_ROW and a store copy's products in COPY_COMMANDS.product.
 */
export function aboutFenceUsd(tier: Tier): number {
  return (STORE_ALLOWANCES[tier].studio + STORE_ALLOWANCES[tier].api) * 2 * ABOUT_FENCE_EXTRA_COMMANDS * COMMAND;
}

/**
 * A new store calendar's first reading, written only while the settings still list it (lib/calendar-sync.ts addFeed,
 * KEEP_NEW_FEED_READING; Claude 5 on #4983): NEW_FEED_READING_FENCE_COMMANDS more than its two plain SETs. A calendar
 * can be removed and added again, so adds are bounded only by the studio figure: priced on every studio request.
 */
export function newFeedFenceUsd(tier: Tier): number {
  return STORE_ALLOWANCES[tier].studio * NEW_FEED_READING_FENCE_COMMANDS * COMMAND;
}

/**
 * The activity log's fence (lib/team.ts KEEP_LOG_IF_LIVE; Codex X5, 20/11): a line is written only while its store's
 * id still names the store and its erasure has not begun, TEAM_LOG_FENCE_COMMANDS more than the plain LPUSH and LTRIM
 * (which stay inside the studio unit's twenty commands). TEAM_LOG_LINES_PER_STUDIO_REQUEST lines are priced on every
 * studio request of the month, and on every essential request (ESSENTIAL_PER_DAY a day, counted apart from the
 * studio figure): studioAccess writes at most one for a request it counts, and a route adds at most one
 * of its own (a person's deletion, lib/person-erasure.ts; the team route's action and its paused keys, which
 * studioAccess leaves to it); a Meet, Meta or Discord connection's callback writes one, after its counted start.
 * A move of the sign-in address (lib/team.ts moveMemberships, dropMemberships) is the company's, under move-done.
 */
export const TEAM_LOG_LINES_PER_STUDIO_REQUEST = 2;
export function teamLogFenceUsd(tier: Tier): number {
  // And on every essential request of the month (Claude 6 i51q on #4988), counted apart from the studio figure: a
  // teammate's export goes through studioAccess, a teammate leaving through the team route.
  return (STORE_ALLOWANCES[tier].studio + ESSENTIAL_PER_DAY * DAY_WINDOWS) * TEAM_LOG_LINES_PER_STUDIO_REQUEST * TEAM_LOG_FENCE_COMMANDS * COMMAND;
}

/**
 * An after-payment thanks note written fenced by the store's erasure (lib/thanks-note-store.ts writeThanksNote,
 * lib/live-fence.ts keepIfStoreLive; Codex X4-20261119-1743, #5010 row 134): STORE_KEEP_LIVE_COMMANDS in place of the
 * plain SET's one, so STORE_KEEP_LIVE_COMMANDS - 1 more, which take a note save past the studio request's priced
 * commands (28 against 27, Claude 7 fdy on #5164; tests/thanks-note-fence-cost.test.ts holds the count and this line). A note can be saved again and again,
 * so saves are bounded only by the studio figure: priced on every studio request of the month (coordinator 00:53 on
 * #5164). A store in its trial can save notes too (the route is open to it): nonPayingWorst prices its saves with the
 * same helper at the trial's own studio figure (Claude 4 3Kc on #5164 @587c97e836).
 */
export function thanksNoteFenceCost(allowances: Record<AllowanceKind, number>): number {
  return allowances.studio * (STORE_KEEP_LIVE_COMMANDS - 1) * COMMAND;
}
export function thanksNoteFenceUsd(tier: Tier): number {
  return thanksNoteFenceCost(STORE_ALLOWANCES[tier]);
}

/** One unit of each store figure, at the most it costs (lib/store-allowance-rules.ts). */
export const UNIT_COST: Record<AllowanceKind, number> = {
  // A studio request at its shape, its twenty commands and fifty kilobytes through the database, and lockedUntil's
  // three commands more in the "*" state, taken as if every load paid them (review of #2556 at 0e308316).
  studio: request("studio", 20 + TAKE_COMMANDS + LOCKED_UNTIL_STAR_COMMANDS, 50_000),
  // An API request: the key, the store and the answer.
  api: request("light", 20 + TAKE_COMMANDS, 20_000),
  // A message written to the inbox, and its index.
  inbox: request("light", 12 + TAKE_COMMANDS + INBOX_OPEN_FENCE_COMMANDS, 4_000 + INBOX_LIVE_BYTES),
  // An email sent from inside a request or a job already counted, and its count.
  email: PER_EMAIL + (TAKE_COMMANDS + CART_NOTE_COMMANDS + RECOVERY_ADMIT_EXTRA_COMMANDS) * COMMAND,
  // An access email; and since 9 November 2026 (13 [D10], review 6748073377 of #3431, M2) the Path lead its link may
  // count when the address uses it (lib/path-lead.ts): a sign-up's and a waitlist's confirmation routes take no
  // public request, so their PATH_LEAD_COMMANDS are priced here, with the email that carried the link.
  transactional: PER_EMAIL + (6 + PATH_LEAD_COMMANDS + TAKE_COMMANDS) * COMMAND,
  // A call out, waited on at 2 GB for ten seconds.
  integration: request("wait", 10 + TAKE_COMMANDS, 21_024), // +1 KiB for the exact ref/legacy cap in paypal-link-live:v2; the owner record stays inside Redis.
  // What a buyer does inside what they bought (lib/buyer-actions.ts): the
  // heaviest is a post or comment that tells up to eleven people, their
  // devices pushed at once and waited on (their read at most
  // COMMUNITY_DEVICES_READ.bytes), its notices filed, its words
  // indexed, and its deletion later. A hundred commands, 60 KB through the
  // database and on to the browser, and a door's file of up to 10 MB kept
  // for as long as an unused door may be.
  buyer: request("wait", 100 + TAKE_COMMANDS, 60_000) + 60_000 * ORIGIN_PER_BYTE + (MAX_TASK_FILE_BYTES / GB) * STORAGE_PER_GB * DOOR_KEPT_MONTHS,
  // A webhook settings change (lib/webhooks.ts, changeConfig) is inside a studio or API request above: a GET and the
  // compare-and-set a try, CONFIG_WRITE_TRIES tries at the most, and only on a reply it cannot read one GET more, the
  // settings read back once (CX-123 rule 24); when they are as they were read, that read starts the next try.
  // A webhook's try (lib/webhooks.ts): the delivery and the store read and written, the endpoint waited on for up to eight seconds,
  // and the deletion print read before a Stripe-read event names its buyer (WEBHOOK_ERASED_READ_COMMANDS).
  // Since 14 November 2026 a try also reads the store's deletion marks for the addresses in its message, one HMGET
  // (namesErased), before the endpoint is called: 11 commands a try in tests/webhook-erased-person.test.ts, inside the 20.
  // And, since #3446, the read back of its delivery's line when the emit's write answered in a shape it cannot read
  // (DELIVERY_READ_BACK, held in tests/webhooks-read-back-cost.test.ts): every line an emit writes is one delivery, so
  // each try carries at most its own line's read back.
  webhook: request("wait", 20 + TAKE_COMMANDS + WEBHOOK_ERASED_READ_COMMANDS + DELIVERY_READ_BACK.commands, 40_000 + DELIVERY_READ_BACK.bytes),
};

/**
 * The most times takeLock (lib/redis-lock.ts) tries a lock's SET NX while it waits `waitMs` for another holder: it
 * sleeps 20 ms, doubled each try up to 250 ms, and tries again only while the next sleep still ends inside the wait;
 * held to that loop's text in tests/paypal-press-cost.test.ts.
 */
export function lockTriesAtMost(waitMs: number): number {
  let tries = 1;
  let slept = 0;
  for (let wait = 20; slept + wait <= waitMs; wait = Math.min(wait * 2, 250)) {
    slept += wait;
    tries += 1;
  }
  return tries;
}
/** The tries of the PayPal pay lock, waited on 5 s (lib/paypal-payouts.ts, payWithPayPal). */
export const PAYPAL_PRESS_LOCK_TRIES = lockTriesAtMost(5_000);
/**
 * The Redis commands one press of "Pay with PayPal" sends besides its book read (lib/paypal-payouts.ts,
 * payWithPayPal; Claude 7 on #4488): the link read, the lock's tries, who is on their way, the link read again for the
 * token, who is on their way again, the lock held again (EVAL), the batch written down as on its way with its store
 * (one EVAL, only while the store is live: billed 1 + GET + HGET + HSET + SADD = 5, three more than the HSET and
 * SADD it replaced; lib/paypal-payouts.ts KEEP_OPEN_IF_LIVE, Codex L-20261120-0448; since v3 the GET reads the store's
 * id key and compares it with the exact owner ref that began the work, in place of an EXISTS, Codex L-20261121-0634), its settling at the most (held under PayPal's id and the "?" entry taken off, or the month's two
 * counts when the answer is not known), and the lock let go (EVAL). Counted through the Redis stand-in on each path in
 * tests/paypal-press-cost.test.ts.
 */
export const PAYPAL_PRESS_COMMANDS = 1 + PAYPAL_PRESS_LOCK_TRIES + 1 + 1 + 1 + 1 + 5 + 2 + 1;
/**
 * And its book read (lib/affiliates.ts, readBook, no deadline, `titles: false`) at the caps: the seven records, the
 * PayPal refunds (BOOK_PAYPAL_REFUNDS), the moves and the refund marks, as bookWork counts them, with the eight counts it
 * counts first kept as room (the press does not count them). No product is read for its title: a batch names none.
 */
export const PAYPAL_PRESS_BOOK_COMMANDS = bookWork({ kept: true, entries: 1, people: 1, leads: Number.MAX_SAFE_INTEGER, paypalRefunds: Number.MAX_SAFE_INTEGER, stripe: true, products: 0 }, BOOK_STRIPE_PAGES).commands;
/** How long one press runs at the most: the studio route's maxDuration and payday's (app/api/cron/affiliates/route.ts). */
export const PAYPAL_PRESS_SECONDS = 60;
/**
 * One press, in dollars, whose book read sends `bookCommands` (bookWork at its size, titles not read): a call held at
 * 2 GB for all its seconds, every command of its own above, the book's and the store figure's take. What the book read
 * moves through the database by the byte (its records grow with the program) is not in it: the same open question for
 * every reader of the whole book (the studio's affiliates page, the payout file, payday's email), not settled here
 * and never read as zero. The same open question holds the bytes of the settling's own write-backs (settlePayPal, a
 * known batch's lines and an unknown entry's try, each through KEEP_OPEN_IF_LIVE v3): each carries the owner ref as one
 * more argument and reads it back once, at most 2 × MAX_EMAIL_LENGTH bytes more a write-back (Claude 4's LEVE 2 on
 * #5025); their commands are unchanged, GET in place of EXISTS.
 */
export function paypalPressCost(bookCommands: number): number {
  return CALL + SHAPES.wait.cpu * CPU_SECOND + PAYPAL_PRESS_SECONDS * MEMORY_SECOND
    + (PAYPAL_PRESS_COMMANDS + bookCommands + TAKE_COMMANDS) * COMMAND + 21_024 * DB_BYTE; // +1 KiB for the exact owner ref passed/read by paypal-open-live:v3 (Codex L).
}
/** One press at the most: its book read at the caps. */
export const PAYPAL_PRESS = paypalPressCost(PAYPAL_PRESS_BOOK_COMMANDS);

/**
 * One reading of PayPal asked for by a view of the studio's affiliates page or a press of "Check with PayPal"
 * (lib/paypal-payouts.ts, settlePayPal; C5-20261121-1459-PAYPAL-READING), in dollars: a call held at 2 GB for all of its
 * function's 60 s (the page's and the route's maxDuration; its PayPal calls end inside PAYPAL_READING_MS), `commands` of
 * its own and `bytes` through the database. It takes paypalReadingUnits studio requests first, which cover it at every
 * size (tests/paypal-reading-cost.test.ts).
 */
export const PAYPAL_READING_SECONDS = 60;
export function paypalReadingCost(commands: number, bytes: number): number {
  return CALL + SHAPES.wait.cpu * CPU_SECOND + PAYPAL_READING_SECONDS * MEMORY_SECOND + commands * COMMAND + bytes * DB_BYTE;
}
/**
 * Presses a store makes a month that take no integration unit: payday's auto-pay, once (lib/affiliate-payday.ts,
 * claimMonth, then keepMonth confirmed BEFORE payWithPayPal, so a refused payday email, a press whose outcome is not
 * known or a run stopped mid-press never brings a second press that month; Claude 6 on #4488). A press from the studio
 * takes its units first (lib/paypal-payouts.ts, paypalPressUnits), so it is inside the figure; this one is added to
 * the integrations line at PAYPAL_PRESS.
 */
export const PAYPAL_PRESSES_UNTAKEN = 1;
/**
 * A vault open refused for storage spends no monthly upload budget since #4019 (lib/vault-storage.ts, admit), so its
 * listings, the expired session it retired and its ledger commands are paid by the integration unit it took
 * ("vault-open"): every unit of the figure is priced as if it were one, on top of its call (lib/spend-cost-table.ts,
 * vaultRefusedPassMicroUsd; tests/vault-refused-pass-cost.test.ts). Its measure also sends the daily total's store
 * commands (BLOB_TALLY_OPEN_COMMANDS, lib/blob-tally.ts, since #2848), which the blob-list line prices per paid open
 * only, so the pass carries them too.
 */
export const VAULT_REFUSED_PASS = micro(vaultRefusedPassMicroUsd()) + BLOB_TALLY_OPEN_COMMANDS * COMMAND;

/** Checkout-refusal panel, inside the existing studio unit (not added again):
 * one HMGET for seven UTC days plus last, with the writer's 60/300-character
 * code/message ceilings and safe integer counts. JSON control-character
 * escapes are escaped again by the REST response (2,770 bytes measured at
 * the writer's maximum); 4,096 includes framing and the fixed read command.
 * Historical fields never cross
 * this read boundary. This is not a storage-retention or whole-page proof.
 */
export const CHECKOUT_TROUBLE_READ = { commands: 1, fields: 8, bytes: 4_096 } as const;
/**
 * An API reading that reads more than its request pays for (lib/api-read-rules.ts:
 * a course's students, the affiliates, the bookings) takes further API requests
 * for its work before it reads. What that work costs: each command; each byte
 * read from the database and each byte sent on; each page of a Stripe list
 * waited on EXPORT_PAGE_SECONDS at 2 GB with its hundred rows parsed; and each
 * trip to the database waited on one after another, at ROUND_TRIP_SECONDS (a
 * review ceiling far above a trip inside one region). Held under the units it
 * takes, at every size, in tests/plan-cost-registry.test.ts.
 */
export const ROUND_TRIP_SECONDS = 0.25;
export const STRIPE_LIST_PAGE = EXPORT_PAGE_SECONDS * MEMORY_SECOND + 0.1 * CPU_SECOND;
/**
 * One field saved from the studio (app/api/store/crm/route.ts, "value";
 * lib/crm.ts, setValue), the whole request at the most: every trip to the
 * database one after another (CRM_VALUE_SAVE_TRIPS: the session, the store
 * and its team, the studio's counts, a teammate's line in the log, the
 * fields, the room taken, the write, the room given back) at
 * ROUND_TRIP_SECONDS, held at 2 GB with the studio shape's share of CPU; its
 * call; its CRM_VALUE_SAVE_COMMANDS (sent, and what its scripts run inside,
 * which Upstash bills one by one); and its CRM_VALUE_SAVE_BYTES through the
 * database. Its trips do not fit in one studio request's SHAPES.studio
 * seconds, so it is counted as CRM_VALUE_SAVE_UNITS studio requests, the
 * two taken in the same step, before anything else is read (C3-125). tests/plan-cost-registry.test.ts
 * holds the line under them; tests/crm-contact-writes.test.ts measures the
 * whole route, for the owner and for a teammate, under these bounds.
 */
export const CRM_VALUE_SAVE_SECONDS = CRM_VALUE_SAVE_TRIPS * ROUND_TRIP_SECONDS;
export const CRM_VALUE_SAVE =
  CALL
  + CRM_VALUE_SAVE_SECONDS * MEMORY_SECOND
  + CRM_VALUE_SAVE_SECONDS * (SHAPES.studio.cpu / SHAPES.studio.seconds) * CPU_SECOND
  + CRM_VALUE_SAVE_COMMANDS * COMMAND
  + CRM_VALUE_SAVE_BYTES * DB_BYTE;
export function apiReadCost(w: ReadWork): number {
  return w.commands * COMMAND + w.bytes * DB_BYTE + w.sent * ORIGIN_PER_BYTE + w.stripePages * STRIPE_LIST_PAGE + w.roundTrips * ROUND_TRIP_SECONDS * MEMORY_SECOND;
}
/** A store figure in full, in dollars, for a plan or for a store that pays nothing. */
export function figureCost(allowances: Record<AllowanceKind, number>, kind: AllowanceKind): number {
  return allowances[kind] * UNIT_COST[kind];
}
/** Every studio unit may be a campaign mutation: two fence commands on each of three attempts, with wire headroom. */
export function campaignLandingFenceCost(allowances: Record<AllowanceKind, number>): number {
  return allowances.studio * (LANDINGS_FENCE_COMMANDS * COMMAND + 4_096 * DB_BYTE);
}
/** Every studio unit may be a business-card save or removal: its fence's two inner commands, with wire headroom. */
export function creatorCardFenceCost(allowances: Record<AllowanceKind, number>): number {
  return allowances.studio * (CARD_FENCE_COMMANDS * COMMAND + 2_048 * DB_BYTE);
}
/**
 * Commands each counted public request adds for a paying store: its count
 * (lib/traffic.ts, countRequest). A route's own burst limit is part of the
 * route, inside the later page it is costed at; a store that pays nothing
 * reads its place as well (nonPayingWorst). Since 18 October 2026 also its
 * connection's share of the day, written a batch of requests at a time
 * (lib/traffic-rules.ts, SHARE_COMMANDS_PER_REQUEST; docs/security-audit-2026-10-18.md,
 * MM-SA-01), priced on every request of the window.
 */
export const REQUEST_COMMANDS = 1 + SHARE_COMMANDS_PER_REQUEST;

/** What one request costs: its call, CPU, memory, database commands and the bytes it moves through the database. */
export function request(shape: keyof typeof SHAPES, commands: number, bytes = 0): number {
  const { seconds, cpu } = SHAPES[shape];
  return CALL + cpu * CPU_SECOND + seconds * MEMORY_SECOND + commands * COMMAND + bytes * DB_BYTE;
}

/**
 * One of lib/read-ceilings.ts's worst reads, in dollars (C4-4, 4 November 2026):
 * its call, CPU, memory for its wall time and for each Stripe page waited on
 * (EXPORT_PAGE_SECONDS, as the export prices them), its commands, the bytes it
 * moves through the database and those it sends on.
 */
export function readShapeCost(shape: ReadShape): number {
  return CALL + shape.cpu * CPU_SECOND + (shape.seconds + shape.stripePages * EXPORT_PAGE_SECONDS) * MEMORY_SECOND
    + shape.commands * COMMAND + shape.dbBytes * DB_BYTE + shape.outBytes * ORIGIN_PER_BYTE;
}

/**
 * A month's receipts in one ZIP at its worst (601 [KB22] U3, lib/receipt-batch.ts): the whole run at 2 GB and on the CPU,
 * every receipt numbered, the fullest ZIP sent, every Stripe page waited on. Paid by RECEIPT_BATCH_UNITS studio requests,
 * taken before Stripe is read (tests/kb22-receipt-batch.test.ts holds the units above this), so the "studio" line holds.
 */
export const RECEIPT_BATCH_COST = readShapeCost(RECEIPT_BATCH_SHAPE);

/**
 * One reading of Marktmorgen Path's money and counts (lib/path.ts, visitPath):
 * the numbers' all-time record at LIFE_WRITE_MAX fields of up to 96 bytes
 * each with the path's own record, the links counted, the record written,
 * and every page of the creator's Stripe account it reads waited on one
 * after another. Counted as PATH_READ_UNITS studio requests, taken before it
 * runs (tests/plan-cost-registry.test.ts holds the units above it).
 */
/** Path page's own bounded reads, including one actual studio-usage count. Money refreshes are separately reserved as PATH_READ_UNITS. */
/** Owner-only Path push: up to ten devices in parallel, eight-second timeout, no full-config rewrite for expired devices. Reserved before dispatch. */
export const PATH_REMINDER_PUSH = request("wait", 45, 500_000);
export const PATH_STUDIO_PAGE = request("heavy", 81, 404_096);
export const PATH_PAGE = request("heavy", 54, 120_000);
export const PATH_BOARD_JOIN = request("heavy",70,30_000);
/**
 * One companies request at the most (app/api/store/companies, lib/crm-companies.ts;
 * 639 [GL7](4)): every company read (MAX_COMPANIES_BYTES, about a megabyte), the
 * two records a link moves written back, the lock taken and let go, the room
 * taken and given back, its studio requests counted, and every company sent on
 * to the browser; and the deletion marks of the people it puts on a company
 * (Codex G2's MEDIUM 3 on #2574), read once (one MGET) and checked again in
 * the write (one EXISTS inside it), up to MAX_COMPANY_PEOPLE keys of about
 * 80 bytes each way. Counted as COMPANIES_REQUEST_UNITS studio requests, taken
 * before it reads (tests/plan-cost-registry.test.ts).
 */
export const COMPANIES_REQUEST = request("heavy", 14 + 2 * TAKE_COMMANDS, MAX_COMPANIES_BYTES + 2 * MAX_COMPANY_RECORD_BYTES + 4_096 + 2 * MAX_COMPANY_PEOPLE * 80) + MAX_COMPANIES_BYTES * ORIGIN_PER_BYTE;
/**
 * A page's reading of every company at the most (the companies page, a person's page; 639 [GL7](4)): about a
 * megabyte from the database and its studio requests counted. Counted as COMPANIES_READ_UNITS studio requests
 * before it reads. What the page sends on is counted apart by its size (companiesSentUnits, STUDIO_UNIT_SENT_BYTES),
 * and its reading of the buyers from Stripe as BUYER_LEDGER.
 */
export const COMPANIES_PAGE_READ = request("heavy", 4 + 2 * TAKE_COMMANDS, MAX_COMPANIES_BYTES);
/** What sending STUDIO_UNIT_SENT_BYTES on to the browser costs: within one studio request. */
export const STUDIO_UNIT_SENT = STUDIO_UNIT_SENT_BYTES * ORIGIN_PER_BYTE;
/**
 * One reading of who is owed a membership benefit (lib/tier-benefits.ts, benefitsDue; Claude 7's cost MEDIUM on
 * #3014), on every page load that lists them and every give or undo press, when it reads `pages` pages of running
 * memberships (at most BENEFIT_STRIPE_PAGES): each page, customers expanded, waited on one after another at 2 GB
 * (STRIPE_LIST_PAGE) after its studio take; the benefits (MAX_BENEFITS_KEPT, each at BENEFIT_ROW_BYTES) and the
 * store's list made if it had none (BENEFITS_LIST_COMMANDS), once; for each of the page's hundred members, their
 * deleted-person look-up (a print sent and a reply) and the marks of every row owed (readOwedMarks: one HMGET, of at
 * most MAX_BENEFITS_KEPT fields of BENEFIT_MARK_FIELD_BYTES, each answered with at most BENEFIT_MARK_VALUE_BYTES), one
 * trip to the database a page at the most. Counted as BENEFIT_PAGE_UNITS studio requests before each page;
 * tests/plan-cost-registry.test.ts holds them above it at every number of pages, and no higher than needed.
 */
export const BENEFIT_PAGE_MEMBERS = 100;
/** A benefit's record: its id, and its JSON with MAX_BENEFIT_TEXT characters escaped at six bytes each at the most. */
export const BENEFIT_ROW_BYTES = 13 + 6 * MAX_BENEFIT_TEXT + 200;
/** A mark's field, `<benefit>:<sub>:<period>`: 13 + 1 + 68 + 1 + 11 bytes at the most. */
export const BENEFIT_MARK_FIELD_BYTES = 94;
/**
 * A mark, `{"at":<seconds>,"by":"<address>"}`, as readOwedMarks gets it back. The marks are read in base64
 * (redisPipelineBase64, "Upstash-Encoding: base64"; audit cd8d, coordinator 6800), so the wire carries 4 bytes for every
 * 3 kept, whatever escaping the reply's text could otherwise get, plus its quotes and comma. What is kept is at most
 * 26 bytes of keys and 11-digit seconds and an address that giveBenefit lets onto a mark (markableBy,
 * lib/tier-benefit-rules.ts): at most MARK_BY_MAX UTF-16 units, 3 bytes each in UTF-8 at the most (an astral pair is 4
 * for 2), its "@" and one "." at a byte each, so 784 bytes; on the wire 1,051. Before audit cd8d a control character
 * crossed as 7 bytes, and the worst mark measured 2274 bytes against the 672 declared. Each reply's own wrapper and
 * the key it names are inside BENEFIT_PERSON_BYTES. Measured by tests/benefit-mark-wire-bytes.test.ts.
 */
export const BENEFIT_MARK_VALUE_BYTES = 4 * Math.ceil((26 + 3 * (MARK_BY_MAX - 2) + 2) / 3) + 3;
/** A person's marks key, and a store's deleted-person print, at the most. */
export const BENEFIT_PERSON_BYTES = 96;
export const BENEFITS_LIST_COMMANDS = 4;
export function benefitsRead(pages: number): number {
  const members = pages * BENEFIT_PAGE_MEMBERS;
  return request(
    "heavy",
    1 + BENEFITS_LIST_COMMANDS + 1 + pages * TAKE_COMMANDS + members,
    MAX_BENEFITS_KEPT * BENEFIT_ROW_BYTES
      + 2 * members * BENEFIT_PERSON_BYTES
      + members * (BENEFIT_PERSON_BYTES + MAX_BENEFITS_KEPT * (BENEFIT_MARK_FIELD_BYTES + BENEFIT_MARK_VALUE_BYTES)),
  ) + pages * (STRIPE_LIST_PAGE + ROUND_TRIP_SECONDS * MEMORY_SECOND);
}
/**
 * One reading of a store's buyers from the creator's Stripe account at the
 * most (lib/segments.ts, buyerLedger), when its one-hour copy ran out: its
 * pages of sales, renewals, refunds, disputes and invoice payments read side
 * by side, the longest ALL_TIME_PAGES pages one after another, each waited
 * on at 2 GB (EXPORT_PAGE_SECONDS); and the copy of up to two rows a sale
 * and a renewal read (320 bytes each) written and read back. Counted as
 * BUYER_LEDGER_UNITS studio requests by a page that reads it, just before.
 */
export const BUYER_LEDGER_BYTES = 2 * ALL_TIME_PAGES * 100 * 320;
/**
 * A store's PayPal sales and refunds read for its buyers at the most
 * (lib/paypal-sales.ts, readPayPalSales and readPayPalRefundsWithCoverage;
 * round 5, H1): ALL_TIME_PAGES pages of a hundred sales and PAYPAL_REFUNDS_READ
 * refunds, each record at MAX_PAID_BYTES, in two MGETs and their ranges,
 * besides BUYER_LEDGER. Counted by lib/segments.ts from how many are kept
 * (ledgerReadBytes), a studio request a megabyte.
 */
export const PAYPAL_LEDGER_BYTES = (ALL_TIME_PAGES * 100 + PAYPAL_REFUNDS_READ) * MAX_PAID_BYTES;
export const PAYPAL_LEDGER = request("heavy", 6, PAYPAL_LEDGER_BYTES);
/**
 * The PayPal hand-over list (lib/paypal-sales.ts, handOverKey; lib/paypal-delivery.ts, handOverPayPal and
 * handOverAgain; #2909, Claude 5's LEVE 2), in Redis commands, each held to what the real return route and the real
 * sweep send by tests/paypal-handover-cost.test.ts:
 * - listCommandsPerSale: each PayPal sale adds the list's ZADD in settle's pipeline and its ZREM once handed over,
 *   inside that order's own work (line orders, ORDER_COMPUTE);
 * - listReadsPerStoreRun: each sweep of a store with PayPal reads the list once (ZRANGEBYSCORE), due orders or not;
 * - ordersPerStoreRun: that read asks for at most HAND_OVER_BATCH orders (lib/paypal-delivery.ts), so one sweep tries
 *   no more;
 * - ownCommandsPerOrderTried: the retry's own commands for an order it tries, at the most: the paid record's GET, the
 *   refund mark's ZSCORE (refundSeen) and at most two writes to the list (ZREM when handed over, its product gone,
 *   its paid record gone or refunded; ZADD when kept, twice when its product does not read). What a hand-over itself
 *   reads and writes is the order's (line orders); one that fails is tried again at the next sweep, at most once a run.
 * - receiptTriesPerOrder: a receipt the sender did not accept is tried again (#3387) at receiptDue, the first try
 *   included at most RECEIPT_TRIES_AT_MOST times (lib/paypal-delivery.ts), never past RECEIPT_RETRY_SECONDS after its
 *   first try, each time through the one sender kept for its key (sendEmailPinned): at most one request a sender
 *   attempt, and none again once an answer was not known;
 * - commandsPerReceiptTry: every Redis command one such try sends, from the paid record's GET to the list's ZADD, the
 *   note of the person's own deletion read before the hand-over (one HGET, erasedSincePaid with `own`; a person deleted
 *   at their own request at or after the payment ends the try there, after the take-back's read below, the affiliate's
 *   and partners' credit and the order's count; parts L and M), the hand-over's rerun (its writes already there), the
 *   first-try mark, the link's grant, the receipt kept as first made (two GETs each try; on the try that keeps it, one
 *   EVAL, KEEP_RECEIPT, whose six calls are the person's deletion mark read, its three erasure notes, SET NX and GET),
 *   the affiliate's credit, the same note read once more after every write that names the person (one HGET; it runs on
 *   the return route's first hand-over too, which is the order's own work, line orders, inside ORDER_COMPUTE) and the
 *   kept sender included, at the most measured with either sender refusing (tests/paypal-handover-cost.test.ts for
 *   Resend, tests/paypal-receipt-once.test.ts for Amazon): 35 sent, with the receipt kept, Amazon refusing for the
 *   account (the owner told), the key moved to Resend and Resend asking to slow down (429) on each of viaResend's three
 *   attempts, all in one try (a refusal Amazon gave goes on to Resend in the same try; part E2). 54 counts each of
 *   KEEP_RECEIPT's six calls besides its EVAL (41), and a store from before lists given its list in that try, before
 *   the deletion mark's read, once in its life (ensureListId: 7 sent, measured in part K, the three lock and write
 *   scripts' two calls each counted too, 13). A try whose second read finds the person's own deletion completed during
 *   it takes back what it wrote of them (takeBack; parts M and N), at most takeBackCommands more for a product that is
 *   not a course: the purchase's HGET and HLEN, then one EVAL (TAKE_BACK_OWN, lib/paypal-delivery.ts; Codex C2 on #3449)
 *   whose calls are counted too: the purchase's HGET and HLEN again, the store's SREM from each of the 14 keys of the
 *   stores they bought from (lib/buyer-library.ts forgetBoughtCommands), the affiliate bond's HGET and HDEL and the
 *   purchase's HDEL (22); a course of the order adds four (dropEnrollment with its start: the EVAL and its two calls,
 *   and the DEL), where its hand-over's recordEnrollment adds two (line orders). The purchase already taken by the
 *   deletion sends fewer (the bond's HDEL_IF_EQUAL EVAL and its two calls, no SREM, no HDEL; part N). 76 is the longest
 *   try with a take-back on top. Once a take-back succeeds the order leaves the list; one that finds the purchase
 *   changed since its read takes nothing back and the order stays owed (part O).
 *   The kept receipt is at most RECEIPT_MAIL_BYTES (lib/paypal-delivery.ts), written once and read back by each try; its key is priced as the
 *   order's in tests/store-data-registry.ts (nl:ppsell:mail:). The guarded Resend ledger's own EVALs are lib/resend-fallback-budget's.
 *   PAYPAL_RECEIPT_RETRY_COMMANDS is their product: the most one order's receipt retries send.
 * Why the retry is the five-minute job's, not a plan's: NOT_A_COST.HAND_OVER_BATCH.
 */
export const PAYPAL_HAND_OVER_RETRY = { listCommandsPerSale: 2, listReadsPerStoreRun: 1, ordersPerStoreRun: 25, ownCommandsPerOrderTried: 4, receiptTriesPerOrder: 12, commandsPerReceiptTry: 76, takeBackCommands: 22 } as const;
export const PAYPAL_RECEIPT_RETRY_COMMANDS = PAYPAL_HAND_OVER_RETRY.receiptTriesPerOrder * PAYPAL_HAND_OVER_RETRY.commandsPerReceiptTry;
/**
 * The weekly and monthly numbers summary tried again (app/api/cron/weekly and monthly; lib/stats-report.ts sendPart,
 * firstTried, tryPeriodAgain, firstTryOf; #3297, Claude 7's MEDIUM at 9c48904a3d). A summary that did not go in full
 * (a post or the owner's email refused) lets its period go for a later run, at most SUMMARY_TRIES runs a store a
 * period (a week or a month), and each try sends, for that store:
 * - routeCommandsPerTry: the route's own Redis commands on its longest try, measured with a post and the owner's
 *   email both refused (every part's mark taken, its first try's time kept with SET NX EX and GET, the mark let go,
 *   the tries counted with INCR and EXPIRE, the claim let go with DEL, and on the week the GET of firstTryOf), on both
 *   routes (tests/numbers-summary-retry-cost.test.ts), counting the store-fenced EVALs and their inner calls: SUMMARY_TRY_COMMANDS_MOST;
 * - extraWireBytesPerTry: SUMMARY_TRY_EXTRA_BYTES covers the five bounded store-fenced admissions and uncertain-claim reads. A legacy store is read only within Redis, with GETRANGE capped before JSON decode; its JSON is not returned on the wire. The period claim, each part with its first timestamp, AI first-try read and retry increment/release check identity and erasing atomically (lib/summary-live.ts). A gone store is decided without new tries or notices;
 * - emailsPerTry: at most one owner's email, through sendEmailPinned under `numbers-summary:<claim key>` (lib/email.ts),
 *   a company email (EMAIL_SITES, meter company), let go for another try only while its first try is younger than
 *   EMAIL_KEY_HOLDS_MS (23 h); the pinned sender's own commands (keepSender, moveToResend) and its one request a sender
 *   attempt are the email's, measured for the same function in tests/paypal-receipt-once.test.ts (part H);
 * - aiJobsPerPeriod: the weekly AI lead, one of the creator's own monthly AI writing jobs (lib/ai.ts, the plan's
 *   priced AI line), is written only on a period's first try (firstTryOf), so a period tried again takes no more.
 * NUMBERS_SUMMARY_RETRY_COMMANDS is the most one store's period sends in the route's own commands across its tries.
 * A scheduled job, bounded by its schedule and SUMMARY_TRIES, a company cost like the other per-store cron work, not a
 * plan's allowance; its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.
 */
export const NUMBERS_SUMMARY_RETRY = { triesPerPeriod: SUMMARY_TRIES, routeCommandsPerTry: SUMMARY_TRY_COMMANDS_MOST, extraWireBytesPerTry: SUMMARY_TRY_EXTRA_BYTES, emailsPerTry: 1, aiJobsPerPeriod: 1, emailKeyHoldsMs: EMAIL_KEY_HOLDS_MS } as const;
export const NUMBERS_SUMMARY_RETRY_COMMANDS = NUMBERS_SUMMARY_RETRY.triesPerPeriod * NUMBERS_SUMMARY_RETRY.routeCommandsPerTry;
/**
 * What a PayPal return sends before PayPal is asked to take the payment (lib/paypal-sales.ts, watchFirst; #3404), in
 * Redis commands, held to what the real return route sends by tests/paypal-pending-before-capture.test.ts. First the
 * try is counted, in a step of its own: the INCR and EXPIREAT of the order's count of tries (countCommandsPerTry;
 * Claude 7's cost MEDIUM on #3411). Only a try that count admits then sends the ZADD that puts the order in pending
 * and the EXPIREAT that renews its record until thirty days from its opening (watchCommandsPerCaptureAsked; Codex X2's
 * MEDIUM 2 and Claude 5's MEDIUM on #3411: they used to go in the count's step, so returns that all read the count
 * before any of them counted each wrote all four). PayPal is asked at most capturesAskedPerOrderAtMost times an order
 * (CAPTURE_TRIES_PER_ORDER, lib/paypal-sales.ts), so the admitted tries send at most capturesAskedPerOrderAtMost x
 * commandsPerCaptureAsked commands an order, none past those thirty days; together they are inside a tenth of that
 * order's own work (line orders, ORDER_COMPUTE), besides settle's script. A refused return writes neither pending nor
 * the record and sends at most commandsPerRefusedReturnAtMost commands: the count's two when it read a count under the
 * bound and found it spent by returns at the same moment, or, when it read the count already spent, a ZSCORE of
 * pending and a GET of the paid record in one round trip, to tell a capture under watch from tries that were all
 * refused (Codex X2's MEDIUM 1, Claude 5's LEVE). That is a cost per return, not per order, like the reads every
 * return already sends (the paid record's GET, then the order's record and its count in one round trip), under the
 * route's own limit per connection and store ("paypal-return", line orders). What the record and the count keep for
 * those thirty days is in tests/store-data-registry.ts (nl:ppsell:o:, nl:ppsell:try:).
 */
export const PAYPAL_CAPTURE_WATCH = { countCommandsPerTry: 2, watchCommandsPerCaptureAsked: 2, commandsPerCaptureAsked: 4, capturesAskedPerOrderAtMost: 3, commandsPerRefusedReturnAtMost: 2 } as const;
/**
 * The daily plans job (lib/plans.ts, settlePlans, from app/api/cron/plans/route.ts), per run, at the most:
 * - readCommandsPerRun: one pipeline reads both lines (SRANDMEMBER of the new plans, ZRANGEBYSCORE ... LIMIT of
 *   the plans tried and due), each bounded by plansPerRun;
 * - plansPerRun: PLANS_PER_RUN plans tried, none started after the run's deadline;
 * - ownCommandsPerPlanTried: settled or gone, SREM and ZREM; kept, ZADD and then SREM; moved to another time or
 *   mark (watched for an earlier end, a failure not its account's, its creator told), ZADD, SREM and ZREM;
 * - stripeCallsPerPlanTried: the checkout, the subscription and at most one update (or the end at once, DELETE), and,
 *   for a plan past its own end, its late payments given back (lib/plan-late-refunds.ts, LATE_REFUND_CALLS): the
 *   subscription's paid invoices from its end on (one list, its charges expanded), the account's balance, and for at
 *   most lateRefundsPerTry payments the refunds already made on it and the refund itself; no Redis command of its own
 *   (each refund's mark and idempotency key live at Stripe), and a plan with more to give back is kept for the next
 *   day (ZADD, SREM, ZREM, inside ownCommandsPerPlanTried);
 * - runMs: the share of the run the route gives the plans (PLANS_MS), every request given up by then;
 * - tellCommandsPerPlan: per try of the telling (sent once a plan; while it stays unsent, tried again at each of the
 *   plan's tries, weekly for a stuck plan and daily for an owed one, each try these commands again and, on the Amazon
 *   SES path, one of the store's emails taken before sending and not given back when both providers fail; each
 *   notice goes under an idempotency key of its own plan, lib/plan-stuck-notice.ts, noticeKey), when its account has
 *   refused us for PLAN_GIVE_UP_DAYS, telling its creator
 *   (lib/plan-stuck-notice.ts): the store read by its id (two GETs and the free-account check storeForEmail makes,
 *   five, as measured in tests/payment-plan-stuck.test.ts), the product's listing (at most one read), the email's
 *   meter and send on the Resend path measured there (four; on Amazon SES that path's own commands, priced with
 *   every store email in lib/email.ts), and, when it could not be sent, the mark given back (ZADD, SREM, ZREM).
 *   The email itself is the store's own, taken from its email figure before it is sent (EMAIL_SITES). The same
 *   figure bounds the once-a-plan email to the creator about a payment after the plan's end still owed back for
 *   PLAN_OWED_TELL_DAYS (lib/plan-stuck-notice.ts, tellPlanOwed: the same reads, meter and send, and the mark given
 *   back when it could not be sent);
 * - lateTellsPerTry and lateTellCommandsPerPlan: a plan past its end whose late payments are given back tells each
 *   buyer once (lib/plan-late-notice.ts): one read of every late payment's claim (HEXISTS, at most the 100 the list
 *   holds), the store read by its id (five) and the product's listing (one), and for at most lateTellsPerTry payments
 *   the claim (HSETNX, HINCRBY, EXPIRE), the email's meter and send on the Resend path (four, as measured in
 *   tests/payment-plan-late-notice.test.ts) and, when it could not be sent, the claim given back (HDEL): at most
 *   100 + 6 + 3 x 8 = 130. Each email is the store's own, taken from its transactional figure before it is sent
 *   (EMAIL_SITES), so it is inside the plan's worst month; a payment's email is tried at most LATE_TELL_TRIES (7)
 *   times, and a plan with a buyer still to tell is tried again the next day, inside plansPerRun.
 * A plan its account refuses is tried at growing intervals for PLAN_GIVE_UP_DAYS (about ten tries), then once
 * every PLAN_STUCK_RETRY_DAYS until the account answers; a failure not its account's (Stripe down, our key) is
 * tried at the next run. Every try is inside plansPerRun. Why this is the company's, not a plan's:
 * NOT_A_COST.PLANS_PER_RUN.
 */
// ownCommandsPerPlanTried 4 -> 8 (Codex L-20261120-2008): a plan naming its store is put back only while that store is
// live, a GET of its id key and MOVE_IF_LIVE (the EVAL and its GET, HGET and ZADD) in place of the plain ZADD.
export const PLAN_SETTLE_RUN = { readCommandsPerRun: 2, plansPerRun: 200, ownCommandsPerPlanTried: 8, stripeCallsPerPlanTried: 3 + 2 + 2 * 3, lateRefundsPerTry: 3, runMs: 25_000, tellCommandsPerPlan: 15, lateTellsPerTry: 3, lateTellCommandsPerPlan: 130 } as const;
/**
 * The PayPal refund watch (lib/paypal-sales.ts, watchPayPal; C4-13 and its pre-review), run by the five-minute job's
 * sweep of a store with PayPal, which until now had no line here:
 * - listReadsPerStoreRun: one ZRANGEBYSCORE of the store's watch list a run;
 * - ordersPerStoreRun: at most REFUND_WATCH_BATCH due orders read from it a run;
 * - payPalReadsPerOrderLook: one GET of the order's capture at PayPal each time it is looked at (inside the job's run
 *   deadline; no dated source here gives PayPal's price per API call, so it is an open gap, never zero);
 * - ownCommandsPerOrderLook: the paid record's GET and one write of the list: ZREM, or, for the next look, the order put
 *   back only while the store is live (PAYPAL_WATCH_IF_LIVE, Codex G-1144: the EVAL and its EXISTS, HEXISTS and ZADD), 5;
 * - looksPerOrderPerDayAtMost: nextLook asks hourly the first week (24 a day), every six hours until day 30 (4 a day)
 *   and daily until PayPal's 180 days (looksPerOrderPerDayAfter30Days); a capture in a status not known here is asked
 *   daily until its paid record ends (daysWatchedAtMost, PAID_KEPT_SECONDS).
 * The take-back marks (ZADD and EXPIRE of the refund set, and of the reversed set for a capture reversed, failed or
 * declined) are counted on every refund look, retries included, in PAYPAL_REFUND_KEPT.markCommandsPerRefundLookAtMost
 * (Claude 6 on #3464). The rest of taking a payment back (the buyer's record, a course start) happens once an order
 * and is not priced apart here: an open gap, never zero. A scheduled job bounded by its schedule and the batch, a
 * company fixed cost like HAND_OVER_BATCH (NOT_A_COST.REFUND_WATCH_BATCH), held by tests/paypal-reversed-access.test.ts.
 */
export const PAYPAL_REFUND_WATCH = {
  listReadsPerStoreRun: 1,
  ordersPerStoreRun: 25,
  payPalReadsPerOrderLook: 1,
  ownCommandsPerOrderLook: 5,
  looksPerOrderPerDayAtMost: 24,
  looksPerOrderPerDayAfter30Days: 1,
  daysWatchedAtMost: 400,
} as const;
/**
 * The refund kept for good by the same watch (lib/paypal-sales.ts, watchPayPal, backKey; #3464, Claude 7's MÉDIO):
 * each look at an order PayPal says is refunded in full writes it to nl:ppsell:back:<stats> with one ORDER_WRITE
 * script (lib/order-data.ts, orderWrite) carrying one HSETNX, charged to the store's room:
 * - scriptsPerRefundLook / writesPerScript: one script, one write;
 * - commandsPerScriptAtMost: the EVAL and the script's own calls for one HSETNX field at its dearest (EXISTS, TYPE,
 *   HEXISTS and HSTRLEN before, the HSETNX, HEXISTS and HSTRLEN after, the room's two HGETs and its HSET): 11;
 * - markCommandsPerRefundLookAtMost: each look that reaches the write first runs the take-back marks again, the refund
 *   set's ZADD and EXPIRE and, for a capture reversed, failed or declined, the reversed set's ZADD and EXPIRE: at most 4
 *   a look, on the first look and on every retry (Claude 6 on #3464, MEDIUM);
 * - retryWritesPerFailedLook: a write not known landed puts the order back on the watch an hour on, only while the
 *   store is live (PAYPAL_WATCH_IF_LIVE: the EVAL and its EXISTS, HEXISTS and ZADD, 4 commands; Codex G-1144) and
 *   tells nothing, so its worst is the marks, one script and that fenced write an hour (looksPerDayAtMost, the watch's own hourly look),
 *   for as long as the watch keeps the order (daysAtMost, the paid record's 400 days): no count of tries, bounded by
 *   the watch itself and by its REFUND_WATCH_BATCH orders a run.
 * A company fixed cost of the five-minute job like PAYPAL_REFUND_WATCH (NOT_A_COST.REFUND_WATCH_BATCH), held by
 * tests/affiliate-refund-lifetime.test.ts.
 */
export const PAYPAL_REFUND_KEPT = {
  scriptsPerRefundLook: 1,
  writesPerScript: 1,
  commandsPerScriptAtMost: 11,
  markCommandsPerRefundLookAtMost: 4,
  retryWritesPerFailedLook: 4,
  looksPerDayAtMost: 24,
  daysAtMost: 400,
} as const;
/**
 * The other half of the same function, the sweep of the store's pending PayPal orders (lib/paypal-sales.ts, watchPayPal,
 * pendingKey; Claude 6's second money review of #3392, LEVE 6), run by the same five-minute job:
 * - listReadsPerStoreRun: one ZRANGEBYSCORE of the store's pending list a run;
 * - ordersPerStoreRun: at most PENDING_SWEEP_BATCH orders read from it a run;
 * - ownReadsPerOrder: the opened order's GET and the paid record's GET;
 * - payPalReadsPerOrder: one GET of the order at PayPal (no dated source here gives PayPal's price per API call: an open
 *   gap, never zero);
 * - ownWritesPerOrderAtMost: one write of the list, ZREM when the order is settled elsewhere, voided, declined or past
 *   its record, or ZADD XX to the back of the list when it is still waited on (LEVE 1).
 * Writing a paid order down and handing it over is the order's own work (line orders, settle). Each order stays at
 * most 30 days, its opened record's life. A scheduled job bounded by its schedule and the batch, a company fixed cost
 * like REFUND_WATCH_BATCH (NOT_A_COST.PENDING_SWEEP_BATCH), held by tests/paypal-reversed-access.test.ts.
 */
export const PAYPAL_PENDING_SWEEP = {
  listReadsPerStoreRun: 1,
  ordersPerStoreRun: 25,
  ownReadsPerOrder: 2,
  payPalReadsPerOrder: 1,
  ownWritesPerOrderAtMost: 1,
} as const;
/**
 * The store's webhooks told of a PayPal payment refunded in full ("refund.issued", lib/paypal-delivery.ts, from the
 * five-minute job's watch of PayPal refunds, watchPayPal in lib/paypal-sales.ts): before the event, the person's
 * own-deletion note is read once (ownNoteReadsPerRefund: one HGET, erasedSincePaid with `own`), so an address deleted
 * at the person's request is left out (review of #3449, LEVE 2). Held by tests/paypal-receipt-once.test.ts (part M).
 * The watch's other per-order commands are the lines of PAYPAL_REFUND_WATCH and PAYPAL_REFUND_KEPT above.
 * A telling that failed (a deletion print or the event's once-only mark that did not read; review of #3491, MEDIUM) is
 * owed, never lost: what the payment gave is still taken back, and the order stays on the watch, looked at again
 * tellAgainAfterSeconds later (REFUND_TELL_AGAIN_SECONDS, lib/paypal-sales.ts), the watch's hourly pace, so no more
 * looks a day than PAYPAL_REFUND_WATCH.looksPerOrderPerDayAtMost and none past its daysWatchedAtMost. Each such look
 * makes, besides PAYPAL_REFUND_WATCH's commands of a look, the refund mark's ZADD and EXPIRE again
 * (markCommandsPerOwedLook), the paid purchase's HGET again (recordReadsPerOwedLook), at most one write of what is
 * already taken back (writesPerOwedLookAtMost: an SREM or an HSET a second time, harmless twice) and the telling again
 * (ownNoteReadsPerRefund and emitEvent's own reads, the webhook unit's WEBHOOK_ERASED_READ_COMMANDS among them; its
 * event id is the capture's, so it is sent once). A scheduled job's work, bounded by its schedule and the batch, a
 * company fixed cost (NOT_A_COST.REFUND_WATCH_BATCH), not a plan's allowance; its dollar figure is not yet a line of
 * lib/llc-fixed-costs.ts, so it is not certified, never zero. Held by tests/paypal-refund-erased.test.ts.
 */
export const PAYPAL_REFUND_TOLD = { ownNoteReadsPerRefund: 1, tellAgainAfterSeconds: 3_600, markCommandsPerOwedLook: 2, recordReadsPerOwedLook: 1, writesPerOwedLookAtMost: 1 } as const;
/**
 * The copy a reading of the buyers leaves, stored for its whole life (lib/segments.ts, LEDGER_SECONDS: an hour since
 * the owner's C3-80 (b); Codex R1 on #3226): BUYER_LEDGER_BYTES at Upstash's GB-month rate for that hour. Only a
 * reading writes it and one copy lives at most that long after it, so a store read back to back pays each hour of its
 * copy with the reading that made it. tests/ledger-copy-retention-cost.test.ts holds the hour to LEDGER_SECONDS.
 */
export const BUYER_LEDGER_COPY_SECONDS = 3_600;
export const BUYER_LEDGER_COPY_KEPT = BUYER_LEDGER_BYTES * DB_BYTE_MONTH * (BUYER_LEDGER_COPY_SECONDS / (30 * 86_400));
export const BUYER_LEDGER = request("heavy", 8 + TAKE_COMMANDS, 2 * BUYER_LEDGER_BYTES) + ALL_TIME_PAGES * EXPORT_PAGE_SECONDS * MEMORY_SECOND + BUYER_LEDGER_COPY_KEPT;
/**
 * A narrowed email's reading of the store's buyers made by the scheduled job
 * (lib/broadcasts.ts, readNarrowing; the "scheduled-reads" line): one
 * BUYER_LEDGER at the most, at most READS_HELD of them an email, each paid in
 * studio requests before it is read, exactly as buyerLedger counts them: from
 * what the email held in the month it goes out when it was accepted
 * (createBroadcast, lib/store-allowance.ts holdAllowanceAt; all held for one
 * month never passes that month's studio figure), and beyond that from the
 * month it is read in; with none left there it waits, never read unpaid. A
 * plan not paid and running when it is due, or a store that reads no buyers
 * any more, reads nothing. A hold made under a larger plan draws no more than
 * the month's own figure leaves. A reading that fails at Stripe or PayPal keeps
 * spent what it drew, READ_MISSES_ALLOWED times in a row at most. A subject
 * test decided by sales (countTest) pays a reading of every sale before it
 * reads its TEST_SALES_PAGES pages.
 */
export const SCHEDULED_READS = { id: "scheduled-reads", each: BUYER_LEDGER, units: "studio" } as const;
/**
 * The tasks agenda on the buyers page at the most (app/studio/people/page.tsx,
 * TasksAgenda; 639 [GL7](6)): every task of the store read and its rows sent
 * on. Counted as AGENDA_UNITS studio requests besides the page's own, taken
 * before it reads; its reading of the buyers is BUYER_LEDGER, counted apart.
 */
export const AGENDA_READ = request("heavy", 6 + TAKE_COMMANDS, AGENDA_TASKS_BYTES) + AGENDA_MAX_ROWS * AGENDA_ROW_SENT_BYTES * ORIGIN_PER_BYTE;
export const PATH_BOARD_PRIVACY = request("heavy",30,120_000);

export const PATH_READ = request("heavy", 26, LIFE_WRITE_MAX * 96 + 20_480) + (PATH_SALE_PAGES + PATH_REFUND_PAGES) * EXPORT_PAGE_SECONDS * MEMORY_SECOND;

/**
 * Review ceilings for a collection page's reads, paid for since 4 November 2026
 * (lib/page-read-rules.ts). What working through a body costs past what a
 * request's shape holds, a heavy request's CPU and wait for each megabyte.
 */
const bodyWork = (bytes: number) => bytes * DB_BYTE + (bytes / 1e6) * (SHAPES.heavy.cpu * CPU_SECOND + SHAPES.heavy.seconds * MEMORY_SECOND);
/** A product's listing. */
export const READ_LISTING_BYTES = 16_384;
/** One product on a collection page past its drawing: its stock, its keys and the bundles holding it (four commands), and its listing, those its checkout boxes offer and a bundle's. */
export function collectionRead(products: number): number {
  return products * (4 * COMMAND + bodyWork((2 + MAX_BUMPS) * READ_LISTING_BYTES));
}

/** The items the bundles on a collection page hold, read to show them (lib/bundles.ts, offeredItems): each one's listing, one command each. */
export function bundleItemRead(items: number): number {
  return items * (COMMAND + bodyWork(READ_LISTING_BYTES));
}

/**
 * Review ceilings for a community search and the walk of its archive, paid
 * for since 4 November 2026 (lib/community-read-rules.ts). What working
 * through a body costs past what a request's shape holds, a heavy request's
 * CPU and wait for each megabyte.
 */
const searchBodyWork = (bytes: number) => bytes * DB_BYTE + (bytes / 1e6) * (SHAPES.heavy.cpu * CPU_SECOND + SHAPES.heavy.seconds * MEMORY_SECOND);
/** The most a product's listing, and one of a community's messages, posts, events or members, takes in any script. */
export const SEARCH_LISTING_BYTES = 16_384;
export const READ_ROOM_MESSAGE_BYTES = 3_200;
export const READ_DM_MESSAGE_BYTES = 6_500;
export const READ_POST_BYTES = 16_000;
/**
 * One search of a community past its page: the four indexes and their next
 * page, a page of results and what is drawn beside it (a hundred commands at
 * the most, with the posts, the products and the people of a page), the
 * room's last MAX_CHAT_KEPT messages where it is on, and SEARCH_MESSAGES of
 * each conversation read.
 */
export function searchRead(size: { room: boolean; conversations: number }): number {
  const page = SEARCH_PAGE * (READ_POST_BYTES + SEARCH_LISTING_BYTES + 2_048);
  return request("heavy", 100, page) + searchBodyWork(page)
    + (size.room ? COMMAND + searchBodyWork(MAX_CHAT_KEPT * READ_ROOM_MESSAGE_BYTES) : 0)
    + size.conversations * (COMMAND + searchBodyWork(SEARCH_MESSAGES * READ_DM_MESSAGE_BYTES));
}
/**
 * One reading of what a member holds (lib/community-access.ts, holdingsOf; paidHoldings): its kept reading looked for
 * and written, and every call to Stripe it may wait on one after another (TICKET_STRIPE_WAITS,
 * lib/community-read-rules.ts) at 2 GB, with every body it may read: both ways of the address, each
 * TICKET_SESSION_PAGES pages of checkouts of at most TICKET_SESSION_PAGE_BYTES each (a heavier page is refused as it
 * streams in, lib/stripe-account.ts); the pages of payments of TICKET_CUSTOMERS customers (only those of a checkout
 * that carried the offers after paying), TICKET_CUSTOMERS_SIDE_BY_SIDE at a time, each group waited on in turn, of at
 * most TICKET_PAYMENT_PAGE_BYTES each; TICKET_REFUND_CHECKS refund questions of REFUND_CHECK_WAITS calls of at most TICKET_REFUND_READ_BYTES each, both enforced
 * (lib/refunds.ts refundReader; a payment plan's question read about twenty-two with no ceiling before Claude 2's review
 * of #3395). One reading
 * answers the door, the spaces, the events and the lessons of a page (the pre-review of 9 November 2026, P1). It was
 * priced at three calls of 64 KB while it read up to twelve pages; then at 24 KB a checkout with nothing holding a page
 * to it; then for ten customers of 300 KB each, all side by side (round 2 of that pre-review: forty of 60 KB, four
 * groups, cost the same within a hundredth of a request). A door whose products that reading ran out of refund questions
 * for (lib/community-access.ts, doorAnswer) reads them on its own, at most one more such reading a set of products in a
 * view (every door kept for the same products waits on it, as main's events page asked once a set: Claude 6's review of
 * #3395 measured 150 calls for fifty events before), kept under the first such door's own key, and a "more than is read"
 * from it kept a minute: paid as one more check (checkUnits(1)) on the search, and on the community's own page as each
 * set's reading was before the shared one (Claude 1 cloud's review of #3395).
 */
export const ACCESS_CHECK_READ = 4 * COMMAND + TICKET_STRIPE_WAITS * EXPORT_PAGE_SECONDS * MEMORY_SECOND
  + searchBodyWork(2 * TICKET_SESSION_PAGES * TICKET_SESSION_PAGE_BYTES)
  + searchBodyWork(TICKET_CUSTOMERS * TICKET_PAYMENT_PAGES * TICKET_PAYMENT_PAGE_BYTES)
  + searchBodyWork(TICKET_REFUND_CHECKS * REFUND_CHECK_WAITS * TICKET_REFUND_READ_BYTES);
/** One step of the walk of a community's archive: its commands, the bytes it reads, and its round trip waited on. */
export function walkRead(commands: number, bytes: number): number {
  return commands * COMMAND + searchBodyWork(bytes) + 0.05 * MEMORY_SECOND;
}

/** One host's calendar read: its commands, and the wait for the calendar, held at 2 GB inside the page that asked. */
// The fence before a reading is kept (HOST_READING_FENCE_COMMANDS, and HOST_READING_FENCE_BYTES for the config it
// re-sends) and its lock under a value of its own, let go by compare-and-delete (HOST_LOCK_OWNER_COMMANDS):
// 7 + 2 + 2 = 11 commands (lib/host-calendar.ts).
export const TEAM_READING = (7 + HOST_READING_FENCE_COMMANDS + HOST_LOCK_OWNER_COMMANDS) * COMMAND + HOST_READING_FENCE_BYTES * DB_BYTE + 1 * MEMORY_SECOND + 0.05 * CPU_SECOND;
/** Commands a view of a team call's page costs: each host's claims, and one MGET of every host's calendar state and connection plus the round-robin counts (lib/team-booking.ts). */
export const TEAM_COMMANDS_PER_HOST_VIEW = 1;
export const TEAM_COMMANDS_PER_VIEW = 2;

/** Windows of a counter that a 31-day month can touch. */
export const DAY_WINDOWS = 32;
/** The read-only contact admission is after the existing rolling-day store cap, before mail or an inbox unit.
 * Price every possible admission (sent, failed or gone), at 32 daily windows, including its own light compute.
 * Two possible store-limit identities are covered: handle before statsId, then the immutable statsId.
 * The inbox writer's two additional calls and bounded bytes are in UNIT_COST.inbox above. */
export const CONTACT_LIVE_MONTH = 2 * CONTACTS_PER_DAY * DAY_WINDOWS * request("light", CONTACT_LIVE_COMMANDS, INBOX_LIVE_BYTES);


/**
 * The certificates' refund pass (lib/certificate-refunds.ts; second review of #3409, Claude 5, ALTO 1; focal review,
 * ALTO 2), for one store: at most one pass every CERTIFICATE_PASS_EVERY_SECONDS (the store's turn, SET NX EX), so at
 * most this many in DAY_WINDOWS days, the one at the window's edge included.
 */
export const CERTIFICATE_PASS_RUNS = Math.ceil((DAY_WINDOWS * 86_400) / CERTIFICATE_PASS_EVERY_SECONDS) + 1;
/** Runs of the five-minute checkout sweep (vercel.json, /api/cron/mail) in DAY_WINDOWS days, each reading the batch's turns. */
export const CERTIFICATE_TURN_READS = DAY_WINDOWS * 288;
/**
 * A store's share of the bytes of the sweep's one MGET a batch of its turns, at the most: its key (about 52 bytes) and
 * its value, with the reply's framing. The MGET itself is one command a batch of up to 200 stores whatever their
 * number, a company fixed cost of the sweep as its SCAN is.
 */
export const CERTIFICATE_TURN_BYTES = 128;
/**
 * Commands of one pass, no row looked up, at the most: the store's turn (SET NX EX), the place's GET, the lost
 * disputes' place (GET, and its SET or DEL as one EVAL with the store's fence, its two reads first: Claude 1 coord's LEVE 33b7), one ZMSCORE of the rows handled for the lost disputes, one a page of
 * refunds and one to keep the disputes' place, the place's SET and ZREMRANGEBYSCORE, and the INCRBY and EXPIRE of
 * the month's checks a pass sends once when they are spent (focal review, L2)
 * (tests/certificate-refund-pass-cost.test.ts measures a pass under it).
 */
export const CERTIFICATE_PASS_RUN_COMMANDS = 1 + 1 + 2 + 1 + CERTIFICATE_REFUND_PAGES_PER_STORE + 1 + 2 + 2;
/**
 * The ZMSCORE requests and replies of a pass, at the most: two entries a row (its id and its wait), each at most 64
 * bytes asked and answered, for the lost disputes read (100 a page, LOST_DISPUTE_PAGES pages) twice and the refunds'
 * pages once.
 */
export const CERTIFICATE_PASS_RUN_BYTES = 2 * (2 * 100 * LOST_DISPUTE_PAGES + 100 * CERTIFICATE_REFUND_PAGES_PER_STORE) * 64;
/**
 * Commands of one of the month's checks, at the most (a row marked handled, or a course its checkout gave): the INCRBY and
 * EXPIRE that take it, the listing's GET and SCARD, the buyer's courses (DEL of the kept answer, courseLedger's
 * pipeline of three and its SET, and a community's earned courses), the withdrawal (the slot's HGET and GET, the
 * record's GET, SET XX, HGET and HDEL, the slot read again, then one step of the walk of the student's list) and the
 * row's ZADD and EXPIRE, or, for a row left unknown, the ZADD and EXPIRE of its wait in their place
 * (tests/certificate-refund-pass-cost.test.ts measures one under it). The walk's step, at its worst (lib/certificate.ts
 * withdrawForRefund; Codex N1, U and X6 on #3409: the list was read whole with SMEMBERS, with no ceiling): its place's
 * GET and its kept ids' LRANGE, a SSCAN page and its SET, RPUSH and EXPIRE, the MGET of REFUND_WALK_IDS records, the
 * withdrawal of one still standing (its GET, SET XX, HGET and HDEL), the LTRIM and LLEN, and the end's SET and DEL:
 * 15 where the whole read took 3 (SMEMBERS, MGET and a mark), whatever the list holds
 * (tests/certificate-refund-walk-bound.test.ts).
 */
export const CERTIFICATE_PASS_CHECK_COMMANDS = 32 - 3 + 15;

/**
 * Commands of one take of the part of the month's checks kept for rows tried again (second focal review of #3409,
 * MEDIUM): its INCRBY and EXPIRE, once a row tried again in a pass. A take goes through only while that part is not
 * spent before it and adds at least one to it, so a month has at most CERTIFICATE_REFUND_RETRY_CHECKS_PER_MONTH that go
 * through; the one past it ends the rows tried again, which a pass runs after every other row, so it is the pass's one
 * take past a ceiling, already in CERTIFICATE_PASS_RUN_COMMANDS. The checks themselves are the month's checks.
 */
export const CERTIFICATE_RETRY_TAKE_COMMANDS = 2;

/**
 * The most the pass costs one store on a plan in a month, in dollars: the turns read, its passes, its checks (rows
 * tried again included, inside the same month's checks) and the takes of the part kept for rows tried again.
 */
export function certificatePassMonthUsd(tier: Tier): number {
  const turns = CERTIFICATE_TURN_READS * CERTIFICATE_TURN_BYTES * DB_BYTE;
  const runs = CERTIFICATE_PASS_RUNS * (CERTIFICATE_PASS_RUN_COMMANDS * COMMAND + CERTIFICATE_PASS_RUN_BYTES * DB_BYTE);
  const checks = CERTIFICATE_REFUND_CHECKS_PER_MONTH[tier] * (CERTIFICATE_PASS_CHECK_COMMANDS * COMMAND + (MAX_PRODUCT_BYTES + 16_384) * DB_BYTE);
  const retries = CERTIFICATE_REFUND_RETRY_CHECKS_PER_MONTH[tier] * CERTIFICATE_RETRY_TAKE_COMMANDS * COMMAND;
  return turns + runs + checks + retries;
}


/**
 * The reviews' refund pass (lib/review-proof.ts markRefundedReviews, in the five-minute checkout sweep for every store
 * paid through Stripe with a review): reads the refunds made on the creator's account since its last complete pass and
 * marks every review a fully refunded payment paid for. Priced since 22/11/2026 (Claude 1 c1-revcusto on #5092: a
 * spend with no line, MR). Until then it ran on every run of the sweep, 288 a day a store, re-reading the last thirty
 * days' refunds and the lost disputes each time with one SISMEMBER a row.
 *
 * Runs a month at the most, on the store's turn (REVIEW_REFUND_PASS_EVERY_SECONDS): the days a billing month touches,
 * and one more for a turn that lapses at its edge.
 */
export const REVIEW_REFUND_PASS_RUNS = Math.ceil((DAY_WINDOWS * 86_400) / REVIEW_REFUND_PASS_EVERY_SECONDS) + 1;
/**
 * The sweep reads every store's turn each run (one MGET a batch, a slot a store) and asks whether the store has a review
 * (one SISMEMBER a store, as before the pace), 288 runs a day for the month's days; the store's own sweep (its
 * revocations, reminders and confirmations) keeps its five-minute run whatever the turn says.
 */
export const REVIEW_REFUND_TURN_READS = DAY_WINDOWS * 288;
/**
 * Commands one store's turn read costs a run, at the most: its SISMEMBER and, in a batch of one store, the whole MGET
 * (auditor 2's LEVE (b), 20261122T203956Z-claude-1-coord-a42f: priced at one before).
 */
export const REVIEW_REFUND_TURN_COMMANDS = 2;
/** One store's slot in that MGET: its key asked and its turn answered. */
export const REVIEW_REFUND_TURN_BYTES = 128;
/**
 * Commands one run of the pass sends outside its refunds, at the most: the turn's SET NX EX (one EVAL with the store's
 * fence, its two reads first, and a GET reading a lost answer back: auditor 2's LEVE (c), a42f), the store's SISMEMBER
 * (whether it has a review), the anchor's GET, the seen rows' trim below the window (ZREMRANGEBYSCORE), the lost
 * disputes' place (GET, and its SET or DEL), one ZMSCORE a page of refunds (the rows already read and the payments
 * marked, one command a page whatever the page holds), the month's rows a page as one EVAL with the store's fence
 * (its two reads, INCRBY and EXPIRE) and the DECRBY that gives back what the page did not handle (one EVAL with the
 * fence, three calls), one ZMSCORE of the lost disputes handled, the try of a payment past one of the month's ceilings
 * (REVIEW_REFUND_CAPPED_TRY_COMMANDS), and the anchor's SET with the read refunds' EXPIRE as one EVAL with the store's
 * fence, its two reads first (tests/review-refund-sweep-cost.test.ts measures a pass under it).
 */
/**
 * Commands the try of a payment past one of the month's ceilings sends, made at every run while the ceiling is spent
 * (11th triple audit on #5100, LEVE): its reviews' list read (HGET), the payment's take (one EVAL with the store's
 * fence: its two reads, INCRBY and EXPIRE) and, past the failed marks' ceiling, the failure's take (the same), and the
 * DECRBYs that give both back (each one EVAL with the fence, three calls). Measured by
 * tests/review-refund-sweep-cost.test.ts (13th triple audit on #5100, LEVE 3).
 */
export const REVIEW_REFUND_CAPPED_TRY_COMMANDS = 1 + 5 + 5 + 4 + 4;
export const REVIEW_REFUND_RUN_COMMANDS = (4 + 1) + 1 + 1 + 1 + (1 + 4) + REVIEW_REFUND_PAGES + 10 * REVIEW_REFUND_PAGES + 1 + REVIEW_REFUND_CAPPED_TRY_COMMANDS + 5;
/** Stripe pages one run waits on, at the most: the refunds' and the lost disputes', each EXPORT_PAGE_SECONDS at 2 GB. */
export const REVIEW_REFUND_RUN_PAGES = REVIEW_REFUND_PAGES + LOST_DISPUTE_PAGES;
/** The ids asked and the flags answered for every row of those pages, at most 64 bytes each way. */
export const REVIEW_REFUND_RUN_BYTES = 2 * 100 * REVIEW_REFUND_RUN_PAGES * 64;
/**
 * Billed commands one refunded payment costs outside its reviews: one of the month's payments taken and one of its
 * failed marks taken (each INCRBY and EXPIRE as one EVAL with the store's fence, its two reads first:
 * lib/live-fence.ts COUNT_IF_STORE_LIVE), the failure given back once the mark succeeded (DECRBY as one EVAL with the
 * fence, three calls), its reviews' list (HGET) and the refund taken as seen with it (ZADD and EXPIRE as one EVAL with
 * the fence, Codex L-20261120-0838).
 */
export const REVIEW_REFUND_PAYMENT_COMMANDS = 5 + 5 + 4 + 1 + 5;
/**
 * Commands one refund row of the month costs when it marks nothing, at the most (9th triple audit on #5100, point 2): a
 * row of a payment with no review of ours (its reviews' list read, HGET, then ZADD and EXPIRE as one EVAL with the
 * store's fence, its two reads first), a row of another charge on the creator's account, or the second part of a
 * payment already marked. Every row not handled yet takes one of the store's REVIEW_REFUND_ROWS_PER_MONTH before it
 * is handled; past them the pass stops where it is until next month.
 */
export const REVIEW_REFUND_ROW_COMMANDS = 1 + 5;
/** Bytes one such row moves through the database: its id asked and flagged, and the reviews' list read (none). */
export const REVIEW_REFUND_ROW_BYTES = 256;
/**
 * The tries of the product's lock one mark may send (lib/reviews.ts, locked: takeLock waited on 1.6 s, a SET NX a
 * try; 11th triple audit on #5100, ALTO (b): the lock was priced as one SET), as the other lines price theirs
 * (PAYPAL_PRESS_LOCK_TRIES, STORE_LOCK_TRIES).
 */
export const REVIEW_REFUND_LOCK_TRIES = lockTriesAtMost(REVIEW_REFUND_LOCK_WAIT_MS);
/**
 * Billed commands one review's mark costs, at the most (lib/reviews.ts markRefunded, creatorChange with "uncount"):
 * the product's lock (SET NX, REVIEW_REFUND_LOCK_TRIES times when it is busy), the review's HGET, its write (HSET,
 * ZREM, ZADD) with the AI summary's going (SET, ZREMRANGEBYSCORE) when it was counted, the product's numbers read
 * (HGET) and kept (HSET) with the review taken off them (uncountRefunded: never the product's whole reviews, 9th
 * triple audit on #5100, point 5), and the lock's release (an EVAL of three calls, billed four). Since the sweep's
 * marks go through the store's fence (lib/live-fence.ts WRITE_IF_STORE_LIVE, Codex L-20261120-0838): the write and
 * the numbers' HSET together as one EVAL with the fence's two reads (HGET, GET), three more (Claude 1 coord's cut B,
 * 5636); the test counts the script's calls one by one (9th audit, point 3). The lock's tries are those of the sweep's
 * shorter wait, REVIEW_REFUND_LOCK_WAIT_MS (cut A). The same test measures one mark under it, and counts the tries of
 * a busy lock.
 */
export const REVIEW_REFUND_MARK_COMMANDS = REVIEW_REFUND_LOCK_TRIES + 1 + 5 + 2 + 4 + 3;
/**
 * Bytes one mark moves through the database, at the most: the review read and written again (a review at its largest,
 * MAX_REVIEW_TEXT and a reply of MAX_REPLY_TEXT in four-byte characters, its name, MAX_REVIEW_PHOTOS paths and its
 * ids, 9,104 bytes: tests/review-refund-sweep-cost.test.ts measures one) and the product's numbers read and written.
 */
export const REVIEW_REFUND_MARK_BYTES = 21 * 1_024;
/**
 * Billed commands one failed mark costs, at the most (a review busy at every try, or any other error after the
 * payment's takes; lib/review-proof.ts REVIEW_REFUND_FAILED_MARKS_PER_MONTH, taken before each try): the payment's
 * reviews listed (HGET), the payment's take and the failure's (each one EVAL with the store's fence: its two reads,
 * INCRBY and EXPIRE), every one of its reviews at a whole mark (those before the one that failed are written in the
 * try, and the payment's take is given back, so the marks term does not cover them; Claude 2 upbeat's LEVE on #5100
 * @cf01736e7e), the payment's give-back (DECRBY as one EVAL with the fence, three calls) and the turn put off (SET EX
 * as one EVAL with the fence, three calls). The same test measures a busy try with two reviews under it.
 */
export const REVIEW_REFUND_FAILED_MARK_COMMANDS = 1 + 5 + 5 + MAX_DELIVERED * REVIEW_REFUND_MARK_COMMANDS + 4 + 4;
/**
 * Commands the store page's "What buyers say" refresh costs once a pass that marked something (lib/store-quotes.ts
 * refreshStoreQuotes): the newest reviews read (three commands and one HMGET a product among them), each product's
 * listing, and the quotes kept under the store's lock. Measured by the same test.
 */
export const REVIEW_REFUND_QUOTES_COMMANDS = 60;
/**
 * The most the pass costs one store on a plan in a month, in dollars: its turns read (the slot's bytes and the store's
 * SISMEMBER each run), its runs (commands, the Stripe
 * pages waited on, the rows' bytes, and the quotes' refresh once a run), every payment of the month refunded (MR:
 * all of its orders, each with the most products an order hands over and a review of each), its reviews marked, and
 * the tries a busy review may cost. The two ceilings are counted in the store's billing month (lib/review-proof.ts
 * monthOf: lib/allowance-window.ts windowId, as every other allowance of the plan), so each is priced once, as the
 * header above says (11th triple audit on #5100, ALTO (a): counted by the calendar month, each touched two in one
 * billing month and was priced at one).
 */
export function reviewRefundSweepMonthUsd(tier: Tier): number {
  const turns = REVIEW_REFUND_TURN_READS * (REVIEW_REFUND_TURN_COMMANDS * COMMAND + REVIEW_REFUND_TURN_BYTES * DB_BYTE);
  const runs = REVIEW_REFUND_PASS_RUNS * ((REVIEW_REFUND_RUN_COMMANDS + REVIEW_REFUND_QUOTES_COMMANDS) * COMMAND + REVIEW_REFUND_RUN_PAGES * EXPORT_PAGE_SECONDS * MEMORY_SECOND + REVIEW_REFUND_RUN_BYTES * DB_BYTE);
  // The month's payments marked at a mark's full cost: REVIEW_REFUND_PAYMENTS_PER_MONTH is the plan's orders, and a
  // ceiling the pass counts before each mark (10th triple audit on #5100), not only what the plan's orders suggest.
  const marks = REVIEW_REFUND_PAYMENTS_PER_MONTH[tier] * ((REVIEW_REFUND_PAYMENT_COMMANDS + MAX_DELIVERED * REVIEW_REFUND_MARK_COMMANDS) * COMMAND + MAX_DELIVERED * REVIEW_REFUND_MARK_BYTES * DB_BYTE);
  // Every row of the month's ceiling, beside the payments marked: repeated parts, rows with no review, other charges.
  const rows = REVIEW_REFUND_ROWS_PER_MONTH[tier] * (REVIEW_REFUND_ROW_COMMANDS * COMMAND + REVIEW_REFUND_ROW_BYTES * DB_BYTE);
  // The month's failed marks, each a whole failed try: counted before the try, so a deferral that did not land costs
  // no more (13th triple audit on #5100).
  const busy = REVIEW_REFUND_FAILED_MARKS_PER_MONTH * (REVIEW_REFUND_FAILED_MARK_COMMANDS * COMMAND + MAX_DELIVERED * REVIEW_REFUND_MARK_BYTES * DB_BYTE);
  return turns + runs + marks + rows + busy;
}

/** CX-61: two bounded provider reads, independent of released-name history.
 * Vercel's official regional table read 2026-11-04 has a highest memory rate
 * of $0.0183/GB-hour. Use it for this row while deployment region is unknown.
 * The Stripe endpoint tariff stays explicitly unknown, never certified zero.
 */
export const PLATFORM_SUBSCRIPTION_SEARCH = {
  maxGets: 2,
  waitSeconds: STRIPE_TIMEOUT_MS / 1000,
  memoryGb: 2,
  memoryUsdPerGbHour: 0.0183,
  memoryUsdPerGet: STRIPE_TIMEOUT_MS / 1000 * 2 * 0.0183 / 3600,
  essentialEventsPerWindow: ESSENTIAL_PER_DAY * DAY_WINDOWS,
  closingEventsPerWindow: DAY_WINDOWS,
  stripeGetFeeUsd: null,
  deploymentRegionVerified: false,
} as const;
export const PLATFORM_SUBSCRIPTION_SEARCH_EVENT_USD = PLATFORM_SUBSCRIPTION_SEARCH.maxGets * PLATFORM_SUBSCRIPTION_SEARCH.memoryUsdPerGet;
/**
 * #3334: the seconds one start of the Store assistant add-on can hold the function past the two GETs the line above
 * already prices for the same essential event: the smaller of its most calls each waited on for STRIPE_TIMEOUT_MS (plus
 * the in-progress wait) and its hard end ASSISTANT_START_CUTOFF_MS (lib/store-assistant-rules.ts). With the cutoff at
 * those two GETs' 40 s it is 0: priced, and inside what is already paid for.
 */
export const ASSISTANT_START_EXTRA_SECONDS = Math.max(0,
  Math.min(ASSISTANT_START_STRIPE_CALLS * PLATFORM_SUBSCRIPTION_SEARCH.waitSeconds + ASSISTANT_IN_PROGRESS_WAIT_MS / 1000, ASSISTANT_START_CUTOFF_MS / 1000) -
    PLATFORM_SUBSCRIPTION_SEARCH.maxGets * PLATFORM_SUBSCRIPTION_SEARCH.waitSeconds);
export const UTC_DAYS = 31;

/** CX-67 company exposure, deliberately outside paid-unit COST_LINES. These
 * modeled components are not a complete tariff/tax/retention certification. */
export const HELD_EXPOSURE = {
  dailyAttempts: HELD_RECHECKS_PER_DAY,
  monthlyAttempts: HELD_RECHECKS_PER_DAY * 31,
  retryCounterSeconds: HELD_RETRY_COUNTER_SECONDS,
  monthlyAggregateSeconds: HELD_MONTH_COUNT_SECONDS,
  retryCommands: 128,
  retryReplyBytes: MAX_STORE_BYTES + 128 * 1024,
  indexBytesPerStore: 4096,
  globalCounterBytes: 3 * (HELD_RECHECKS_PER_DAY * 256 + 1024) + 15 * 1024 + 1024,
  stripeEndpointTariffUsd: null,
  completeMonthlyCostUsd: null,
  reviewedGlobalCaseCeiling: null,
} as const;
/**
 * DONO-3 company work for a closing store at or past its day (fourth pre-review, LEVE 3), outside paid-unit
 * COST_LINES like HELD_EXPOSURE, at most per store per daily run of the closing job:
 *   - kept past the published time: GET of its record, its reason when it changes (overdueWhy) written only over the
 *     state just read (CLOSING_STATE_SAVE's EVAL with its TYPE, GET and SET; Claude 4's LOW on #3501), and the
 *     monthly count's EVAL (HELD_ONCE);
 *   - its creator account refusing us: SET of its record (refusedFrom, refusedLast), HSET+EXPIRE of the day's
 *     account note, and four HLEN of the two days' notes; an account that answers: HSET+EXPIRE and, after a
 *     refusal, one SET;
 *   - after STRIPE_SILENT_DAYS of refusals: one more platform GET of the store's own subscription, once a run, with
 *     the activation readSubscription does for a funded plan (the same as observeStoreSubscriptions');
 *   - its creator account giving no answer (Claude 3's H1 on #3463), the same shape: SET of its record (silentFrom,
 *     silentLast), HSET+EXPIRE of the day's account note and, past the deadline with a streak, four HLEN of the two
 *     days' notes and the same one platform GET of the store's own subscription (shared with a refusal's, once a run);
 *   - a lapse before its members' renewals were stopped: one notice per member with a known subscription, out of the
 *     closing's own email credit (lib/closing-credit.ts), and one SET of its record, once; a member owed a refund is
 *     told both in its refund letter, one letter an address, and a member already told of the closing gets one
 *     follow-up only, the one its notice paid for: any letter past it takes one credit first, all or nothing, or the
 *     store is held (Claude 1 cloud's review of #3463, tests/closing-told-follow-ups.test.ts); the refund letter
 *     reads the paid periods once more (HGETALL) for who was already sent a follow-up;
 *   - a lapse: SET of its record and the monthly count's EVAL, once.
 * The notes are hashed identities (about 80 bytes a field) for ACCOUNT_NOTE_SECONDS. Stripe's endpoint tariff and the
 * number of stores in this state are unknown, never zero: no monthly total is certified here.
 */
export const CLOSING_DEADLINE_WORK = {
  overdueCommandsPerRun: 1 + (1 + 3) + 1,
  refusalCommandsPerRun: 1 + 2 + 4,
  silenceCommandsPerRun: 1 + 2 + 4,
  renewalNoticeCommandsOnce: 1,
  lapseLetterReadsOnce: 1,
  answerCommandsPerRun: 2 + 1,
  platformGetsPerRefusedRun: 1,
  fundedActivationsPerRefusedRun: 1,
  lapseCommandsOnce: 2,
  accountNoteBytesPerField: 80,
  accountNoteSeconds: 3 * 86400,
  stripeEndpointTariffUsd: null,
  storesInThisState: null,
  completeMonthlyCostUsd: null,
} as const;
/** A full held store, not its smaller ended-store allowance, for31days. All
 * still-retained outside-room keys are charged at peak for the whole month. */
export function heldStoreMonthlyExposure(tier: Tier) {
  const fileBytes = paidStorageBytes(tier) + TASK_ROOM_BYTES[tier] + COMMUNITY_PICTURES[tier] * PICTURE_BYTES;
  // The room, the beside pool a held store keeps outside it (C1-20261117; Claude 4 Z on #4846), the peak outside-room keys.
  const databaseBytes = DATA_ROOM_BYTES[tier] + BESIDE_POOL_BYTES + reservePeakBytes(tier) + HELD_EXPOSURE.indexBytesPerStore;
  const retentionUsd = fileBytes / GB * STORAGE_PER_GB * 31 / 30 + databaseBytes * DB_BYTE_MONTH * 31 / 30;
  const retryUsd = heldRecheckMemoryUsd() + HELD_EXPOSURE.retryCommands * COMMAND + HELD_EXPOSURE.retryReplyBytes * DB_BYTE;
  return { fileBytes, databaseBytes, retentionUsd, retryUsd, modeledMonthlyUsd: retentionUsd + 31 * retryUsd, completeMonthlyUsd: null };
}
/** Explicit reviewed finite case cap, never inferred from missing data. Existing
 * over-cap obligations stay counted and invalidate a financed company total. */
export function heldCompanyMonthlyExposure(caseCap: number | null, observed: number | null): { modeledUsd: number | null; completeUsd: null } {
  if (caseCap === null || observed === null || !Number.isSafeInteger(caseCap) || !Number.isSafeInteger(observed) || caseCap < 0 || observed < 0 || observed > caseCap) return { modeledUsd: null, completeUsd: null };
  const retention = Math.max(...(["creator", "pro", "scale"] as const).map(tier => heldStoreMonthlyExposure(tier).retentionUsd));
  const retry = heldStoreMonthlyExposure("scale").retryUsd;
  return { modeledUsd: caseCap * retention + HELD_EXPOSURE.monthlyAttempts * retry + HELD_EXPOSURE.globalCounterBytes * DB_BYTE_MONTH, completeUsd: null };
}


/**
 * ALTO 1 of Claude 5's email audit (9 November 2026) and its pre-review: mail
 * written to our own support addresses is sent on through SES as a company
 * email (lib/inbound-mail.ts, forwardInbound), a company fixed cost under MR
 * item 2, never a plan's. Every UTC day of a 31-day month, at the most:
 * SUPPORT_ANNOUNCED_DAILY announcements read at Resend, each at
 * SUPPORT_HELD_READ_COMMANDS commands and a call waited on for the read's
 * RESEND_TIMEOUT_MS and a second more; of them SUPPORT_DAILY forwards plus
 * SUPPORT_HELD_NOTICES_DAILY notice, each at PER_EMAIL (Resend's overage,
 * dearer than SES's $0.10 a thousand), the route's whole maxDuration (60 s)
 * of CPU and memory and SUPPORT_FORWARD_COMMANDS commands (the route's 3, the
 * announcement's SUPPORT_ANNOUNCEMENT_COMMANDS, the counts and their marks 18, four for each of up to 100
 * files, the sender's own 64); files SUPPORT_FILE_BYTES_DAILY bytes (before
 * base64, sent as base64). Both command figures are held by
 * tests/support-forward-ceiling.test.ts against what the code sends.
 * Attachments at SES's $0.12 a GB, read 18 October 2026
 * (docs/pack-cost-decomposition-2026-10-18.md), not read again on
 * 9 November 2026 (aws.amazon.com blocked in that session). Not in the
 * figure, so the complete one stays unknown, never zero: announcements past
 * SUPPORT_ANNOUNCED_DAILY (a call and the route's 3 commands each, no counter
 * after the first on an instance, one EXISTS more with a From and one MGET of
 * store names more beside a creators'-domain address, no read at Resend;
 * bounded only by the webhook's per-connection
 * limit and Resend's receiving quota), transfer
 * out of the function to SES, and Resend's count of received mail.
 */
/**
 * The announcement's worst path, a paying store owner's (cloud J's review of #3481, MEDIUM): the MGET of the store
 * names it shows beside support@ (anyStoreNamed, Codex P's review of #3481, HIGH), the EXISTS of ownsAStore, the
 * owner's own share of the reserve (SET and INCR), the reserve and then the public share (SET and INCR each):
 * 1 + 1 + 2 + 2 + 2.
 */
export const SUPPORT_ANNOUNCEMENT_COMMANDS = 8;
export const SUPPORT_FORWARD_COMMANDS = 3 + SUPPORT_ANNOUNCEMENT_COMMANDS + 18 + 100 * 4 + 64;
/**
 * A message held after its read, at its worst: a paying store owner's, the reserve spent, held by the company's day
 * with the day's notice, measured at 32 by tests/support-forward-ceiling.test.ts (the route's 3 included; 24 before
 * cloud J's review of #3481 counted only a sender with no store).
 */
export const SUPPORT_HELD_READ_COMMANDS = 32;
export const SES_ATTACHMENT_PER_GB = 0.12;
export function supportForwardMonthlyUsd(): { perForwardUsd: number; perReadUsd: number; modeledUsd: number; completeUsd: null } {
  const perForwardUsd = PER_EMAIL + SUPPORT_FORWARD_COMMANDS * COMMAND + CALL + 60 * (CPU_SECOND + MEMORY_SECOND);
  const perReadUsd = SUPPORT_HELD_READ_COMMANDS * COMMAND + CALL + (RESEND_TIMEOUT_MS / 1000 + 1) * (CPU_SECOND + MEMORY_SECOND);
  const forwards = UTC_DAYS * (SUPPORT_DAILY + SUPPORT_HELD_NOTICES_DAILY);
  const reads = UTC_DAYS * SUPPORT_ANNOUNCED_DAILY;
  const fileGb = (UTC_DAYS * SUPPORT_FILE_BYTES_DAILY * 4) / 3 / GB;
  // Each announcement read also reads the sender's store record to tell a paid plan (one GET), at the record's
  // largest size, whatever the answer (2nd pre-review of 9 November 2026).
  const storeReadsUsd = reads * MAX_STORE_BYTES * DB_BYTE;
  return { perForwardUsd, perReadUsd, modeledUsd: forwards * perForwardUsd + reads * perReadUsd + storeReadsUsd + fileGb * SES_ATTACHMENT_PER_GB, completeUsd: null };
}

/** Historical operating model only: encoded-size assumptions and fetched-ahead factor.
 * This is not a verified bound on provider bytes, replay, invoice rates or taxes. */
export function hourCost(): number {
  const gigabytes = (viewingBytes(3600, TOP_HEIGHT, Number.POSITIVE_INFINITY) / GB) * FETCHED_AHEAD;
  return gigabytes * STREAM_DELIVERY_PER_GB;
}

export type Source = { file: string; names: string[] };
export type CostLine = {
  id: string;
  /** The feature, and the change that added it where it is new. */
  feature: string;
  /** The most one store on this plan costs in a calendar month, in dollars. */
  monthlyUsd: (tier: Tier) => number;
  /** Where the caps and figures it uses are enforced. */
  sources: Source[];
  /** How the figure is worked out. */
  basis: string;
};

const ALL_TIERS_SAME = (usd: number) => () => usd;

/** What a writing job told in steps adds at the most to the AI line: its database commands and the bytes its answer adds (lib/ai-steps.ts). */
export const AI_STEP_JOB_USD = AI_STOP_COMMANDS * COMMAND + AI_STEP_EXTRA_BYTES * ORIGIN_PER_BYTE;

/**
 * What the file written with AI (758 [STN5] unit 3, lib/ai-file.ts) adds at the most to the AI line for each writing job
 * of the month, though a file takes at least two (its plan and one part) and its PDF is made at most once for each run of
 * parts: the function that makes and keeps the PDF, held at 2 GB with a CPU busy for AI_FILE_RENDER_SECONDS, its
 * AI_FILE_REDIS_COMMANDS database commands and AI_FILE_REDIS_BYTES moved, with the provider allowance; the bytes of a part
 * sent to the browser and of a save sent back. The PDF itself is kept in the plan's storage (line storage) and written as
 * one of the plan's uploads (line uploads).
 */
const AI_FILE_RENDER = protocolInfrastructureMicroUsd({
  functionCalls: 1,
  memoryGbMilliseconds: 2 * AI_FILE_RENDER_SECONDS * 1_000,
  cpuMilliseconds: AI_FILE_RENDER_SECONDS * 1_000,
  redisCommands: AI_FILE_REDIS_COMMANDS,
  transferBytes: AI_FILE_REDIS_BYTES,
  retainedBytes: 0,
  retentionMonths: 0,
  storageCopies: 1,
});
if (!AI_FILE_RENDER) throw new Error("the AI file's work could not be priced");
export const AI_FILE_JOB_USD = micro(AI_FILE_RENDER.totalMicroUsd) + (AI_FILE_REPLY_BYTES + AI_FILE_SAVE_BYTES) * ORIGIN_PER_BYTE;

export const COST_LINES: CostLine[] = [
  {
    id: "certificate-refund-pass",
    feature: "Certificates withdrawn when their course's payment is given back: the checkout sweep's pass (audit R41, DONO-18; second review of #3409, Claude 5, ALTO 1)",
    monthlyUsd: (tier) => certificatePassMonthUsd(tier),
    sources: [
      { file: "lib/certificate-refunds.ts", names: ["CERTIFICATE_REFUND_PAGES_PER_STORE", "CERTIFICATE_REFUND_LOOKUPS_PER_STORE", "CERTIFICATE_REFUND_CHECKS_PER_MONTH", "CERTIFICATE_REFUND_RETRY_CHECKS_PER_MONTH", "CERTIFICATE_PASS_EVERY_SECONDS", "CERTIFICATE_REFUND_RETRY_SECONDS", "CERTIFICATE_REFUND_RETRY_MAX_SECONDS", "takeChecks", "takeRetries", "seenAmong", "certificatePassesDue", "takeCertificatePass"] },
      { file: "lib/certificate.ts", names: ["withdrawForRefund"] },
      { file: "lib/checkout-sweep.ts", names: ["certificatePassesDue(stores.slice(skip))", "takeCertificatePass(store)", "withdrawRefundedCertificates(store, deadline)"] },
      { file: "lib/refunds.ts", names: ["LOST_DISPUTE_PAGES"] },
      { file: "lib/catalog.ts", names: ["MAX_PRODUCT_BYTES"] },
      { file: "app/api/cron/mail/route.ts", names: ["sweepCheckouts"] },
      { file: "vercel.json", names: ["/api/cron/mail", "*/5 * * * *"] },
    ],
    basis: "One store on a plan, a calendar month of DAY_WINDOWS days (the pass runs for any store paid through Stripe with a course, whatever its plan). Every run of the five-minute sweep reads the turns of its batch of stores in one MGET (a company fixed cost of the sweep, one command a batch whatever the number of stores), of which a store's share is CERTIFICATE_TURN_BYTES; a store whose pass is not due costs no command of its own. At most CERTIFICATE_PASS_RUNS passes, one each CERTIFICATE_PASS_EVERY_SECONDS (the store's turn, SET NX EX), at CERTIFICATE_PASS_RUN_COMMANDS and CERTIFICATE_PASS_RUN_BYTES each (CERTIFICATE_REFUND_PAGES_PER_STORE GET /refunds and LOST_DISPUTE_PAGES GET /events, Stripe bills no API call). No look at the store's courses: only the courses a refunded checkout gave are read. Every row looked up (at most CERTIFICATE_REFUND_LOOKUPS_PER_STORE a pass: 2 GET /refunds?charge and 1 GET /checkout/sessions, and the buyer's checkouts as courseStandingFor reads them) asks Stripe only until a course its checkout gave is read: each such course takes one of the plan's CERTIFICATE_REFUND_CHECKS_PER_MONTH before anything is read for it, and each row one before it is marked handled, each at CERTIFICATE_PASS_CHECK_COMMANDS and a listing and 16 KB of records; past them the pass waits for the next month at that row. A row that took its checks and was left unknown waits its age, between CERTIFICATE_REFUND_RETRY_SECONDS and CERTIFICATE_REFUND_RETRY_MAX_SECONDS, before it takes any again; it is tried again after every row read for the first time in the pass, and takes its checks from the month's checks, its first take in the pass also counted in the part of them kept for rows tried again (CERTIFICATE_REFUND_RETRY_CHECKS_PER_MONTH, let through only while it is not spent before it), each such take at CERTIFICATE_RETRY_TAKE_COMMANDS; past that part it waits for the next month. The pass's time is inside CERTIFICATE_REFUND_PASS_MS of the sweep's run, whose schedule bounds it (a company fixed cost). Each reply read in its exact shape.",
  },
  {
    id: "review-refund-sweep",
    feature: "Reviews marked as refunded when their payment is given back: the checkout sweep's pass on the creator's refunds and lost disputes (Claude 1 c1-revcusto on #5092, 22/11/2026)",
    monthlyUsd: (tier) => reviewRefundSweepMonthUsd(tier),
    sources: [
      { file: "lib/review-proof.ts", names: ["REVIEW_REFUND_PASS_EVERY_SECONDS", "REVIEW_REFUND_BUSY_WAIT_SECONDS", "REVIEW_REFUND_PAGES", "REVIEW_REFUND_ROWS_PER_MONTH", "REVIEW_REFUND_PAYMENTS_PER_MONTH", "reviewPassesDue", "takeReviewPass", "deferWhileLive", "REVIEW_REFUND_FAILED_MARKS_PER_MONTH", "markRefundedReviews", "windowId(store)", "ZMSCORE", "ZREMRANGEBYSCORE", "countWhileLive", "giveBackWhileLive", "refreshStoreQuotes(store)"] },
      { file: "lib/reviews.ts", names: ["markRefunded", "creatorChange", "uncountRefunded", "payMembers"] },
      { file: "lib/checkout-sweep.ts", names: ["reviewPassesDue(stores.slice(skip))", "takeReviewPass(store)", "markRefundedReviews(store, deadline)"] },
      { file: "lib/refunds.ts", names: ["LOST_DISPUTE_PAGES", "confirmLostRead", "ZMSCORE"] },
      { file: "lib/bundle-rules.ts", names: ["MAX_DELIVERED"] },
      { file: "lib/order-rules.ts", names: ["ORDERS_INCLUDED"] },
      { file: "app/api/cron/mail/route.ts", names: ["sweepCheckouts"] },
      { file: "vercel.json", names: ["/api/cron/mail", "*/5 * * * *"] },
    ],
    basis: "One store on a plan, a billing month of DAY_WINDOWS days (the pass runs for any store paid through Stripe with a review, whatever its plan). Every run of the five-minute sweep reads the turns of its batch of stores in one MGET (a slot a store, REVIEW_REFUND_TURN_BYTES). A store's pass runs on its turn, held REVIEW_REFUND_PASS_EVERY_SECONDS, so REVIEW_REFUND_PASS_RUNS times a month at the most; each run sends REVIEW_REFUND_RUN_COMMANDS commands outside its refunds, waits on REVIEW_REFUND_RUN_PAGES Stripe pages at EXPORT_PAGE_SECONDS each, moves REVIEW_REFUND_RUN_BYTES through the database, and refreshes the store page's quotes once when it marked something (REVIEW_REFUND_QUOTES_COMMANDS, counted on every run). The worst month (MR) marks every payment the month's ceiling allows (REVIEW_REFUND_PAYMENTS_PER_MONTH, the plan's orders, ORDERS_INCLUDED, counted before each mark), each paid for the most products an order hands over (MAX_DELIVERED) with a review of each, and handles every row of the month's ceiling besides (REVIEW_REFUND_ROWS_PER_MONTH, each REVIEW_REFUND_ROW_COMMANDS and REVIEW_REFUND_ROW_BYTES: the parts of a payment after the first, rows of payments with no review, other charges on the account), past which the pass stops until next month (9th triple audit on #5100): a payment costs REVIEW_REFUND_PAYMENT_COMMANDS and each of its reviews REVIEW_REFUND_MARK_COMMANDS (the product's lock at REVIEW_REFUND_LOCK_TRIES tries) and REVIEW_REFUND_MARK_BYTES. Both ceilings count in the store's billing month (windowId), so each is spent and priced once a month. A mark that fails after its payment was taken (a review busy at every try, or any other error) takes one of the month's REVIEW_REFUND_FAILED_MARKS_PER_MONTH before the try, keeps it, and puts the pass off REVIEW_REFUND_BUSY_WAIT_SECONDS; each is priced at REVIEW_REFUND_FAILED_MARK_COMMANDS, every review of the payment at a whole mark (11th and 13th triple audits on #5100). No Stripe fee for a read is charged today; the Stripe endpoint tariff stays unknown (not certified zero), as for every other Stripe read in this registry.",
  },
  {
    id: "platform-subscription-search",
    feature: "Platform subscription recovery during checkout, store deletion and scheduled closing (CX-61)",
    monthlyUsd: () => PLATFORM_SUBSCRIPTION_SEARCH_EVENT_USD * (PLATFORM_SUBSCRIPTION_SEARCH.essentialEventsPerWindow + PLATFORM_SUBSCRIPTION_SEARCH.closingEventsPerWindow),
    sources: [
      { file: "lib/store-field-rules.ts", names: ["MAX_ADDRESSES"] },
      { file: "lib/fetch-timeout.ts", names: ["STRIPE_TIMEOUT_MS"] },
      { file: "lib/billing.ts", names: ["findStoreSubscriptions", "completeSubscriptionPage"] },
      { file: "lib/studio-allowance-rules.ts", names: ["ESSENTIAL_NEEDS", "ESSENTIAL_PER_DAY"] },
      { file: "app/api/billing/checkout/route.ts", names: ["creatorFrom(request, \"billing\")", "findStoreSubscriptions(store)"] },
      { file: "app/api/store/stores/route.ts", names: ["creatorFrom(request, \"delete\")", "findStoreSubscriptions(store)"] },
      // 601 [KB22] U5: the plan's invoices are one invoice List inside one billing request of the day (PLAN_INVOICES_READ).
      { file: "lib/plan-invoices.ts", names: ["takeInvoicesRead", "onPlatformAt(STRIPE_LIST_VERSION, \"GET\", `/invoices?${query}`)"] },
      { file: "lib/plan-closing.ts", names: ["observeStoreSubscriptions(store)", "refuseLatePlans"] },
      { file: "vercel.json", names: ["/api/cron/closing", "30 9 * * *"] },
    ],
    basis: "CX-61, sources read 2026-11-04: at most two GETs (one Search over at most MAX_ADDRESSES current names, one captured-customer List), each waited on for STRIPE_TIMEOUT_MS at 2 GB and the highest regional memory rate $0.0183/GB-hour (https://vercel.com/docs/functions/usage-and-pricing). Billing and deletion share ESSENTIAL_PER_DAY, not that many each; scheduled closing is counted at DAY_WINDOWS. Never multiplied by visits. This is a function-memory ceiling; existing CPU, invocation and other costs remain. Stripe GET tariff stays null (https://stripe.com/pricing does not establish an endpoint-specific zero); deployment region and financed post-cancellation exposure remain unverified. No sale, price, quota or gate is activated.",
  },
  {
    id: "assistant-start-reads",
    feature: "Starting the Store assistant add-on: its Stripe reads and writes before a checkout opens (#3334)",
    monthlyUsd: () => ASSISTANT_START_EXTRA_SECONDS * PLATFORM_SUBSCRIPTION_SEARCH.memoryGb * PLATFORM_SUBSCRIPTION_SEARCH.memoryUsdPerGbHour / 3600 *
      PLATFORM_SUBSCRIPTION_SEARCH.essentialEventsPerWindow,
    sources: [
      { file: "lib/store-assistant-rules.ts", names: ["ASSISTANT_START_LIST_PAGES", "ASSISTANT_START_STRIPE_CALLS", "ASSISTANT_IN_PROGRESS_WAIT_MS", "ASSISTANT_START_CUTOFF_MS"] },
      { file: "lib/assistant-billing.ts", names: ["startAssistant", "withCutoff(Date.now() + ASSISTANT_START_CUTOFF_MS", "timeLeft() <= ASSISTANT_IN_PROGRESS_WAIT_MS", "START_LIST_PAGES", "readCustomerList", "ensureAssistantPrice", "createAssistantCheckout", "error.status !== 409"] },
      { file: "app/api/billing/assistant/route.ts", names: ["creatorFrom(request, \"billing\")", "startAssistant(store, origin)"] },
      { file: "lib/studio-allowance-rules.ts", names: ["ESSENTIAL_PER_DAY"] },
      { file: "lib/fetch-timeout.ts", names: ["STRIPE_TIMEOUT_MS"] },
    ],
    basis: `A start of the add-on is a billing request (creatorFrom "billing"), inside ESSENTIAL_PER_DAY with the plan's checkout and deletion, so every essential event of the month (${PLATFORM_SUBSCRIPTION_SEARCH.essentialEventsPerWindow}) is taken as a start held for its longest: the smaller of its most calls, ${ASSISTANT_START_STRIPE_CALLS} (${ASSISTANT_START_LIST_PAGES} pages of subscriptions, ${ASSISTANT_START_LIST_PAGES} of open pages and ${ASSISTANT_START_LIST_PAGES} more after a 409, the price read, the product read and write, the price write, the checkout POST) each waited on for STRIPE_TIMEOUT_MS plus the ASSISTANT_IN_PROGRESS_WAIT_MS wait, and its hard end ASSISTANT_START_CUTOFF_MS (${ASSISTANT_START_CUTOFF_MS / 1000} s, withCutoff), at the platform-subscription-search memory rate, less the ${PLATFORM_SUBSCRIPTION_SEARCH.maxGets} GETs of ${PLATFORM_SUBSCRIPTION_SEARCH.waitSeconds} s that line already prices for the same event: ${ASSISTANT_START_EXTRA_SECONDS} s more. The cutoff is set to those ${PLATFORM_SUBSCRIPTION_SEARCH.maxGets * PLATFORM_SUBSCRIPTION_SEARCH.waitSeconds} s, so this line is $0 because the start's longest hold fits inside what the event is already priced at, not because a cost is unknown. Adopting a live add-on makes fewer calls, inside the same cutoff. A function-memory ceiling, not CPU or invocations; the Stripe tariff per call stays unknown (null), never zero, as in platform-subscription-search. Not on sale while ASSISTANT_ON_SALE is false; the line is counted now so the start is priced before it can be.`,
  },
  {
    id: "storage",
    feature: "Files and lesson files kept",
    monthlyUsd: (tier) => (paidStorageBytes(tier) / GB) * STORAGE_PER_GB,
    sources: [{ file: "lib/storage-rules.ts", names: ["PAID_STORAGE_BYTES", "paidStorageBytes"] }],
    basis: "The plan's storage, all used, at the dearest store a file may be in.",
  },
  {
    id: "studio-blob",
    feature: "Vercel Blob for studio pictures (a product's, a link's and a page's): doors, their signed tokens, and the checks of each picture, every try counted (6 November 2026; one line for the whole studio figure since MR audit gap 1)",
    monthlyUsd: (tier) => studioBlobMonthly(STORE_ALLOWANCES[tier].studio),
    sources: [
      { file: "app/api/store/image/upload/route.ts", names: ["studioAccess", "notePictureDoor", "issueSignedToken"] },
      { file: "lib/studio-route.ts", names: ["countStudio"] },
      { file: "lib/product-image.ts", names: ["MAX_IMAGE_BYTES", "MAX_THUMB_BYTES"] },
      { file: "lib/uploaded-image.ts", names: ["firstBytes", "reader.cancel()"] },
      { file: "app/api/store/image/route.ts", names: ["head(thumbPath)", "firstBytes(thumbPath)"] },
      { file: "lib/picture-check.ts", names: ["pictureChecker", "pictureVerdict", "isStoredPicture"] },
      { file: "app/api/store/page/route.ts", names: ["countStudio(store, \"products\", units)"] },
      { file: "app/api/store/site-page/route.ts", names: ["countStudio(store, \"page\", units)"] },
      { file: "lib/sales-page.ts", names: ["MAX_PAGE_PICTURES"] },
      { file: "lib/picture-door.ts", names: ["PICTURE_DOOR_SECONDS", "PICTURE_DOOR_MAX", "takePictureDoor", "dropTakenPictures"] },
      { file: "app/api/store/link-image/route.ts", names: ["checkedSizes", "checkUploadedImage"] },
      // A refused page save puts what it took back on the door, a checked one as put back once (Codex N1 on #2843).
      { file: "lib/sales-page-store.ts", names: ["await returnToDoor(tookNow.map((path) => [path, taken.get(path) as number]));", "Math.floor(taken.get(path) as number) + 0.5", "await backChecked(fresh);", "[\"EVAL\", HDEL_IF_EQUAL, 1, picsKey(statsId), path, pageId]"] },
    ],
    basis: "Every studio picture operation goes through a studio request (studioAccess, countStudio), at most the plan's studio figure a month, a hard ceiling; the doors, attaches and page saves share it, so they are one line (studioBlobMonthly). A door is its put, its signed token counted as an Advanced Operation since no official page prices it, and the head that checks the name is free, every try. A request reads only a file it took from the picture door, each once: a name a product's or a link's record already shows, sent again and not fresh, is answered from the record, written only after that file passed the checks (checkedSizes; a size the record cannot vouch for is read again), and any other name is refused before a read (C1-20261107-1550-TODOS-10). So every check spends a note a door wrote: the dearest kind a request is a page save of MAX_PAGE_PICTURES pictures with their 24 doors, 25 requests for 24 doors and 24 checks; and a month may also read the notes alive when it began, at most PICTURE_DOOR_MAX a store, counted on top. A check is a head with every try and a plain read at the most the door lets a file be (MAX_IMAGE_BYTES), its bytes counted whole (firstBytes cancels a stream after sixteen bytes and no official page says the Blob honors a byte range with 206), crossing at Blob transfer and Fast Origin Transfer, with one CDN request, as PICTURE_READ counts a private picture read (Claude 4 on #2848, 6711058709), and the clean-up head a failed request sends (dropTakenPictures). A check that did not finish (a passing Blob error, never read as not a picture) puts its note back on the door once (returnToDoor, putBackOnce), and the check made again is paid for first as one more studio request each (pictureChecker), so it sits inside the same studio figure and costs less than a request at its dearest (Claude 2 on #2843, 6750890970). Prices: vercel.com/docs/vercel-blob/usage-and-pricing, read on 6 November 2026 (delete operations free), at the dearest regional rate, gru1, US$ 7.00 and US$ 0.56 a million (vercel.com/docs/pricing/regional-pricing, read on 7 November 2026), because the store's Blob region is not reviewed. No new store call: the record read is the one the route already makes. Not in this line: a buyer's review photo (lib/review-photo.ts), an email's picture (lib/mail-pictures.ts), community pictures and students' files, the public picture route and the link preview (MR audit items 2, 4, 7, 8), the storage of images/ (item 3), and the pictures' own bucket copy (lib/picture-r2-copy.ts, off). A page save that is refused writes none of its pictures down as the page's (Codex N1 on #2843): those it took from the door go back on it, unchecked as they were noted when a name the door did not give it refuses it before any read, and checked as put back once otherwise (returnToDoor, putBackOnce), so a later save checks one again only paid for as a studio request, the same bound as a check that did not finish; a claim not written whole lets go of only its own fields (HDEL_IF_EQUAL) before they go back; the door's ZADD and EXPIRE and those EVALs are commands inside the refused save's own studio request.",
  },
  {
    id: "blob-list",
    feature: "Vercel Blob listing for the storage measurement of a vault open: every page, every try (MR audit item 5, 6 November 2026)",
    monthlyUsd: (tier) => Math.min(PAID_UPLOAD_OPENS[tier] * BLOB_LIST_MEASURES_PER_OPEN, BLOB_LIST_MEASURES_A_MONTH) * BLOB_LIST_PAGES * BLOB_PUT_TRIES * BLOB_ADVANCED_OP
      + PAID_UPLOAD_OPENS[tier] * BLOB_TALLY_OPEN_COMMANDS * COMMAND,
    sources: [
      { file: "lib/file-store.ts", names: ["filesHeldToday", "blobHeld", "page < BLOB_LIST_PAGES", "blob.list"] },
      { file: "lib/blob-tally.ts", names: ["blobHeldToday", "BLOB_MEASURES_PER_DAY", "\"NX\"", "MGET", "tallyBlobWrite"] },
      { file: "lib/blob.ts", names: ["tallyBlobWrite(pathname, bodyBytes(body))", "tallyBlobWrite(pathname, maximumSizeInBytes)"] },
      { file: "lib/storage-quota.ts", names: ["storageUsedToday", "filesHeldToday"] },
      { file: "lib/vault-storage.ts", names: ["openReservedVault", "storageUsedToday(input.folder, limit)"] },
      { file: "lib/storage-reservations.ts", names: ["reserveStorage", "await measure()"] },
      { file: "app/api/store/vault/route.ts", names: ["reserveStoreUpload(store, bytes, \"r2\")", "openReservedVault"] },
      { file: "lib/upload-budget.ts", names: ["!uploadBackendOpen(backend)"] },
      { file: "lib/upload-budget-policy.ts", names: ["PAID_UPLOAD_OPENS", "{ r2: true, blob: false, stream: false }"] },
    ],
    basis: "Since the owner's decision of 16 November 2026 (\"Medir só 1x por dia\", #2848), the store's Blob folder is listed at most once a UTC day (lib/blob-tally.ts, blobHeldToday: the day's mark taken with SET NX, under the storage lease), so at most BLOB_LIST_MEASURES_A_MONTH listings a 31-day month and never more than the opens; every other open reads the day's kept total and the hourly tally of writes into the folder since (BLOB_TALLY_OPEN_COMMANDS store commands an open), each write tallied before it is sent (lib/blob.ts: a put by its bytes, a put token at its maximum size; BLOB_TALLY_WRITE_COMMANDS each, counted with the assignment door in TASK_DOOR_COST), and a write of unknown size into the folder refused, so the total is never less than what is held. A list is an Advanced Operation and goes through the same retrying request as a put (@vercel/blob list() calls requestApi), so BLOB_PUT_TRIES each; vercel.com/docs/vercel-blob/usage-and-pricing, read on 6 November 2026, prices it as Regional, and it is counted at the dearest regional rate, gru1, US$ 7.00 a million (vercel.com/docs/pricing/regional-pricing, read on 7 November 2026), because the store's Blob region is not reviewed. filesHeld lists the store's prefix up to 20 pages of 1000, a page one Advanced Operation. A paying plan reaches it through one door, a vault open (openReservedVault, one measure per reserveStorage, so at most one listing per open and one a day), and each open first spends one of the plan's PAID_UPLOAD_OPENS (reserveStoreUpload), so a retry by the browser is another counted open. The product-file door (app/api/store/file/route.ts) and the stream door (app/api/store/stream/route.ts) are closed: reserveStoreUpload answers false for any backend but r2 before their measure. Not in this line, and said so: the studio page's measure for a store whose plan has ended (app/studio/page.tsx, once per render, STUDIO_PAGE_UNITS) and the daily closing job's measures and lists of ended stores (lib/plan-closing.ts), which a store that pays nothing causes and which belong to the closing exposure; and dropStamped (lib/pdf-stamp.ts), whose listFiles has no page cap and lists one product file's stamped copies, one per sale, on a legacy Blob path only (a vault path lists R2): unbounded until a cap or an official count of copies exists, never counted as zero; and the tally's two commands for a stamped copy or a PDF preview written on a legacy Blob path (lib/pdf-stamp.ts, lib/pdf-preview.ts), which ride with those writes, not priced by this line.",
  },
  {
    id: "free-delivery",
    feature: "Downloads (sold and free)",
    monthlyUsd: () => (FREE_PAUSE_ABOVE_BYTES / GB) * FILE_DELIVERY_PER_GB,
    sources: [{ file: "lib/delivery.ts", names: ["FREE_PAUSE_ABOVE_BYTES", "DELIVERY_ALLOWANCE_BYTES"] }],
    basis: "Files are sent from a store that charges nothing to send them; the download's request is OPEN item public-requests.",
  },
  {
    id: "video",
    feature: "Lesson video watched",
    monthlyUsd: (tier) => PAID_VIDEO_HOURS[tier] * hourCost(),
    sources: [
      { file: "lib/video-admission-rules.ts", names: ["PAID_VIDEO_HOURS"] },
      { file: "lib/watch-rules.ts", names: ["VIDEO_HOURS_INCLUDED", "VIDEO_SECONDS_INCLUDED", "VIDEO_CENTS_PER_HOUR_OVER"] },
    ],
    basis: "Every admitted hour watched. The legacy invoice line past 400 hours is never reached: admission stops at the plan's hours (tests/plan-cost-registry.test.ts holds it below).",
  },
  {
    id: "visits",
    feature: "Visits, public pages and buyers' pages together (collections #508 and checkout-script cards #518 are visits)",
    monthlyUsd: (tier) => VISITS_INCLUDED[tier] * visitCost(),
    sources: [
      { file: "lib/traffic-rules.ts", names: ["VISITS_INCLUDED", "publicVisitLimit", "BUYER_RESERVE_BPS", "VISIT_CENTS_PER_THOUSAND_OVER"] },
      { file: "lib/traffic.ts", names: ["isResting"] },
    ],
    basis: "The month's figure, every visit made by the heavy visitor a visit is costed as. Nothing is sold past it: public pages rest at 95% and buyers' pages at 100%.",
  },
  {
    id: "order-bought-again",
    feature: "A paid order's note that its buyer bought a course again, for the drip job (lib/learn.ts, noteBoughtAgain; #3369)",
    monthlyUsd: (tier) => ORDERS_INCLUDED[tier] * ORDER_BOUGHT_AGAIN,
    sources: [
      { file: "lib/learn.ts", names: ["noteBoughtAgain", "againKey"] },
      { file: "lib/purchase-email.ts", names: ["noteBoughtAgain", "noteMarkKey", "NOTE_MARK_SECONDS"] },
      { file: "lib/bundle-rules.ts", names: ["MAX_DELIVERED"] },
      { file: "lib/api-read-rules.ts", names: ["STUDENT_ROW_BYTES"] },
    ],
    basis: "Every order of the plan's figure at its worst: every product it hands over a course whose student row for the buyer holds an earlier day, so MAX_DELIVERED HGETs each reading a row of STUDENT_ROW_BYTES, as many SADDs and one DEL, with the GET and SET of the order's note mark and the mark kept 40 days (ORDER_BOUGHT_AGAIN_COMMANDS, held over the real code in tests/note-bought-again-cost.test.ts). Once an order: under the confirmation's claim, and a later pass reads the mark instead (tests/course-repurchase-confirm-note.test.ts). Orders past the plan are not sold, so none is paid past it; the trial's orders pay it in nonPayingWorst. The drip job's SMEMBERS and SREM of the set are its run's, and the person's erasure's SREM is the erasure's.",
  },
  {
    id: "order-contact-write",
    feature: "The contacts a paid order puts on the creator's list (lib/buyer-list.ts putOnList): the buyer signed up with every product, or the products noted on someone already on the list",
    monthlyUsd: (tier) => ORDERS_INCLUDED[tier] * ORDER_CONTACT_WRITE,
    sources: [
      { file: "lib/buyer-list.ts", names: ["putOnList", "upsertContact(", "noteProduct("] },
      { file: "lib/contacts.ts", names: ["CONTACT_COMMANDS_MOST", "CONTACT_READ_BYTES"] },
      { file: "lib/bundle-rules.ts", names: ["export const MAX_DELIVERED", "deliveredIds"] },
      { file: "lib/order-rules.ts", names: ["ORDERS_INCLUDED"] },
    ],
    basis: "Every order of the plan's figure at its worst contact write: one checkout's MAX_DELIVERED products (the product, each bump, a bundle's items for each, the affiliate's extras) put on the list, one upsertContact and a noteProduct for every other product, or a noteProduct for every product, whichever is more (ORDER_CONTACT_WRITE_COMMANDS), each command moving at most one contact row (CONTACT_READ_BYTES). Priced in its own line since 21 November 2026 (Claude 5's decision), not inside ORDER_COMPUTE, where a quarter was declared for it and never held; held in tests/order-compute-shares.test.ts and tests/contacts-write-cost.test.ts.",
  },
  {
    id: "orders",
    feature: "Orders (checkouts, carts, offers after paying, PayPal orders, places, free copies; since 17 October 2026 call packages, and each booked call as CALL_ORDER_UNITS; since 18 October 2026 each paid payment request)",
    monthlyUsd: (tier) => ORDERS_INCLUDED[tier] * ORDER_COST,
    sources: [
      { file: "lib/order-rules.ts", names: ["ORDERS_INCLUDED", "paidOrdersLimitFor", "freeCopiesLimitFor", "ORDER_CENTS_PER_THOUSAND_OVER"] },
      { file: "lib/order-admission.ts", names: ["ADMIT_ORDERS", "admitOrders"] },
      // A person handed to the creator's email platform is read against the store's deletions twice, one HGET before it is marked and one inside the atomic job publication (#3908): HAND_OVER_ERASED_READS commands, held in tests/email-sync-erased-replay.test.ts.
      { file: "lib/email-sync.ts", names: ["HAND_OVER_ERASED_READS"] },
      { file: "lib/order-rules.ts", names: ["CALL_ORDER_UNITS", "TRIAL_ORDERS"] },
      { file: "lib/calls.ts", names: ["admitOrders(store, CALL_ORDER_UNITS)", "countOrder"] },
      { file: "lib/call-packages.ts", names: ["admitOrders(store, 1)"] },
      { file: "lib/group-buy.ts", names: ["placesHeld", "admitOrders(store, 1)", "settleAdmitted(store, hour)"] },
      // A gift's and a purchase for several's exact reads and "OK"-checked writes, a place's compare-and-set scripts and a
      // checkout's room given back once (#2872; Claude 7's LEVE 1): a few commands an order, inside ORDER_COMPUTE.
      { file: "lib/gifts.ts", names: ["readGiftExactly"] },
      { file: "lib/group-buy.ts", names: ["readGroupExactly", "PLACE_CLAIM", "PLACE_DROP"] },
      { file: "lib/purchase-email.ts", names: ["firstToGiveRoomBack"] },
      // A payment request's checkout is one order, admitted before Stripe's page opens and counted at its receipt (18 October 2026).
      { file: "lib/payment-requests.ts", names: ["admitOrders(store, 1, now, 1)"] },
      // A checkout that holds a place is recorded as ours right after Stripe opens it, one SET with its expiry (holdCheckout, #3970),
      // so only it can give the place back when it closes unpaid: inside that order's own work, which ORDER_COMPUTE prices.
      { file: "lib/order-admission.ts", names: ["holdCheckout", "GETDEL"] },
      { file: "lib/store-checkout.ts", names: ["holdCheckout(store, session.id, admitted)"] },
      { file: "lib/cart-checkout.ts", names: ["holdCheckout(store, session.id, admitted)"] },
      { file: "lib/payment-requests.ts", names: ["holdCheckout(store, session.id, admitted)"] },
      // A paid Stripe recovery copy gives its original's place back only by taking that record, one GETDEL once, so a
      // place given back at expiry is never given back twice (review of #4232, Claude 4 cloud X): inside that order's work.
      { file: "lib/order-admission.ts", names: ["settlePaidCheckout", "recovered_from"] },
      { file: "lib/purchase-email.ts", names: ["settlePaidCheckout(store, read.session, read.items ?? 1)"] },
      { file: "lib/purchase-email.ts", names: ["confirmRequest", "countOrder"] },
      // An affiliate's lead for a free product or a booked call is written inside that order (18 October 2026).
      { file: "lib/calls.ts", names: ["recordLead"] },
      // A booked call's once-only mark and its time kept for good, in one step, and the mark moved on as the rest is
      // done, each email under its own key (Claude 5, 9 November 2026): inside the order's own work, priced below.
      { file: "lib/calls.ts", names: ["orderWriteOnce", "markConfirmed", "confirmEmailKey", "confirmationOwed"] },
      // The mark moved on only from the stage its writer read, and a move leaving a confirmation not yet done owed
      // ("moved") without its two emails (Claude 5, 9 November 2026): inside the order's own work, priced below.
      { file: "lib/calls.ts", names: ["CONFIRM_STEP", "stepMark", '"moved", "NX"'] },
      { file: "lib/order-data.ts", names: ["ORDER_WRITE_ONCE", "orderWriteOnce"] },
      // A cart's checkout reads the offers of each of its products, and what each bundle in it hands over, at most MAX_CART of each, to know whose offers follow it (556 [CT1], 1 and 2 November 2026): reads only, inside that order.
      { file: "lib/cart-offers.ts", names: ["cartOfferOwner", "liveFunnel"] },
      { file: "lib/cart-rules.ts", names: ["MAX_CART = 4"] },
      // A cart's checkout holds a unit of each limited product in it (513 [PF1], unit 3, 2 November 2026): a lock, a count, a provisional hold and its own for each, at most MAX_CART.
      // Since Codex G2's review (5 November 2026) the admission and the hand-over are one script each (STOCK_ADMIT, which also lets the locks go,
      // and STOCK_BIND: 1 + 3 commands a product each); Stripe is never asked under a lock and a lock waits LOCK_WAIT_MS at most. The whole of it,
      // at its worst for MAX_CART limited products, is measured in tests/cart-stock.test.ts (68 commands on 5 November 2026) and held under
      // CART_STOCK_COMMANDS_MOST, half of ORDER_COMPUTE at most. An opening whose answer is unknown asks nothing more: its holds lapse.
      { file: "lib/stock.ts", names: ["withCartStockHolds", "PENDING_MS", "releaseCartStockHolds", "STOCK_ADMIT", "STOCK_BIND", "stripeRefusedOpening", "LOCK_WAIT_MS = 500", "countStock(store, product, now, false)"] },
      // Its units counted as sold when the buyer is back (Claude 7's MÉDIO on #4472, 15 November 2026): one HEXISTS a product, and
      // STOCK_SELL (the EVAL and its HDEL and HINCRBY) only where the checkout still holds its field, once in each order's life; at most
      // STOCK_CONFIRM_COMMANDS_MOST for MAX_CART limited products, inside STOCK_CONFIRM_SHARE_OF_ORDER_COMPUTE (tests/stock-sell-cost.test.ts).
      { file: "lib/stock.ts", names: ["STOCK_SELL", "confirmCartStock", "heldBy"] },
      { file: "app/api/store/free/download/route.ts", names: ["recordAffiliateLead", "countConfirmedLead"] },
      // A course's checkout sent from a page that said its end date reads the course once, exactly (24 [E7], 9 November 2026).
      { file: "app/api/store/checkout/route.ts", names: ["readCourseForSale(product.course.id)"] },
      { file: "lib/course-access-end.ts", names: ["readCourseExact(id)"] },
      // An offer still waiting on Stripe is looked at by the five-minute job less often the longer it waits (WATCH_AFTER_MS),
      // and a bank payment still processing past its second day once a day until its seventh: OFFER_WATCH_LOOKS_MOST x
      // OFFER_WATCH_LOOK_COMMANDS_MOST commands at most, inside OFFER_WATCH_SHARE_OF_ORDER_COMPUTE.
      { file: "lib/upsell.ts", names: ["settlePendingOffers", "WATCH_AFTER_MS", "nextLook", "PROCESSING_WATCH_MS = 7 * 24", "PROCESSING_RECHECK_MS = 24 * 60"] },
      // A contact an order writes is written only over the row it was decided from (consent audit of 9 November 2026; review of #3448): its worst case, a script counted as 1 plus the calls inside it, held in tests/contacts-write-cost.test.ts.
      { file: "lib/contacts.ts", names: ["CONTACT_COMMANDS_MOST", "CONTACT_FENCED_WRITE_CALLS", "CONTACT_WRITE_CALLS"] },
    ],
    basis: "The plan's figure, each order at the most one costs. An affiliate's lead for a free product claimed or a booked call (lib/affiliate-leads.ts, 18 October 2026) is three or four commands inside that order's own work, which ORDER_COMPUTE prices at well over a whole page, and no email; what it keeps is in the data room, taken before it is written. A free copy's Path lead (lib/path-lead.ts, 13 [D10]) is PATH_LEAD_COMMANDS more inside the same order, once the link's use first records that address as having got that product, and a one-way mark kept at most PATH_LEAD_DAYS (tests/store-data-registry.ts). Nothing is sold past it: new orders are admitted only while the month's orders and the checkouts held from the last day are under the figure. A place in a purchase for several people is an order of the month it is taken in: inside its checkout's hold for a day, admitted when taken after (since 18 October 2026), its emails access emails. A payment request's record is changed under its own lock (since 18 October 2026, docs/security-audit-2026-10-18.md, MM-SA-02): four commands more a change, at most a dozen changes a request (made, sent, reminded twice, opened, paid, refunded), inside the same ORDER_COMPUTE. Since 8 November 2026 the record is written only while that lock is still the writer's (lib/payment-request-store.ts, SAVE): a change's three writes become one script that runs five inside it, three commands more a change with Lua's own counted, and the request is made under its lock too, seven more (the lock, the script's three over the plain write, the release's three); at most 43 commands more a request, $0.000086 at Upstash's $2 a million, no other command and nothing more kept. Since 15 November 2026 the creator's delete of a request that is no longer open (issue #4775) takes the same lock and reads the request again under it, once a request (its record is gone after): at most 24 SET NX tries in its five-second wait (20 ms doubling to 250 ms), the GET again and the release's three, 28 commands more; the atomic observed-generation deletion adds seven billed commands over the five removals (EVAL + two GET + four TYPE + five removals = 12); 78 a request in all, $0.000156, within the same ORDER_COMPUTE ceiling, nothing more kept. A press on a request that is gone or still open reads it once without the lock, as before. A booked call's confirmation (lib/calls.ts, confirmBooking; Claude 5, 9 November 2026) writes its once-only mark and the time kept for good in one ORDER_WRITE_ONCE (lib/order-data.ts: ORDER_WRITE behind a GET of the mark, and a DEL of it only when a command was refused), in place of the two ORDER_WRITEs it took before, so one script and one charge of the room fewer; then it moves the mark on, at most three SETs (booked, buyer, done), and with Amazon each of its two emails takes lib/email.ts's own once-only claim (a SET NX each, as an order's confirmation does): a handful of commands more a booked call, which is CALL_ORDER_UNITS orders, inside the same ORDER_COMPUTE. A try that failed after the mark is finished by the next one (the thanks page, the studio's catch-up, the mail job, which read the mark with a GET in place of the EXISTS), which reads the diary's entry (one HGET) and does only what is still owed: the orders by their own seen marks, the lead by its HSETNX, the webhook and the phone alert by their own once-only marks, each email at most once; a page refreshed writes and charges nothing more Each move of the mark is one CONFIRM_STEP script (a GET and at most one SET of the same mark, in place of the SET it was), from the stage its writer read. A move before the confirmation was done writes the mark \"moved\" (five bytes, charged in the move's own ORDER_WRITE, in place of the \"1\" it wrote) and, when a confirmation was already begun, one CONFIRM_STEP more, which only shortens it; the next try then does what a booking does besides its two emails, which the move's emails stand in for (the same commands as a first confirmation, fewer emails), and moves \"moved\" on only to \"done\": no value outgrows what the room was charged for. A contact an order puts on the creator's list is written only over the row it was decided from (consent audit of 9 November 2026): at the most CONTACT_COMMANDS_MOST.upsert commands, a script counted as one plus every call inside it (CONTACT_WRITE_CALLS); since 21 November 2026 the whole contact write of an order is priced in its own line, order-contact-write, not inside ORDER_COMPUTE, with the order's checks two reads more inside ORDER_WRITE_IF_SAME; held in tests/contacts-write-cost.test.ts. A course's checkout sent from a page that said the course's end date (24 [E7], 9 November 2026) reads the course record once more, exactly: one GET of at most the course record, inside the same ORDER_COMPUTE, nothing kept and nothing sent; the end shown rides on the Stripe session as one more metadata field.",
  },
  {
    id: "list-email",
    feature: "The monthly emails: list email, sequences and workflows (#507), their notices to the owner, and emails to people brought over on Studio and Scale",
    monthlyUsd: (tier) => monthlyEmails(tier) * PER_EMAIL,
    sources: [
      { file: "lib/plan.ts", names: ["PRO_MONTHLY_EMAILS", "SCALE_MONTHLY_EMAILS", "TRIAL_MONTHLY_EMAILS"] },
      { file: "lib/mail.ts", names: ["reserve", "takeFromMonth", "stopWriting(store.listId as string, r.to, \"refused\")"] },
      { file: "lib/email.ts", names: ["notYetTaken(batchKey, [...result.taken, ...result.refused.map((r) => r.message)])", "REFUSED_ADDRESS", "notMaybeTaken(batchKey, pending)"] },
      { file: "lib/ses.ts", names: ["markMaybe", "unmarkMaybe", "notMaybeTaken"] },
      // A community announcement batch reads its members' list rows once (one HMGET of at most CHECKED_BATCH_SIZE fields), far
      // inside what the batch's emails cost at PER_EMAIL (14 November 2026).
      { file: "lib/community-mail.ts", names: ["keptOnList"] },
      // A review ask whose claim's stretch was not confirmed reads the claim again before letting it go (#4360).
      { file: "lib/review-requests.ts", names: ["stretchLanded"] },
    ],
    basis: "Every monthly email sent, at the most an email costs. A review ask whose claim's stretch to SENT_MARK_SECONDS was not confirmed reads the claim again before letting it go (lib/review-requests.ts stretchLanded, 17 November 2026): a GET, a TTL and a GET in one pipeline, three commands for each such claim, about $0.000006 at Upstash's $2 a million, inside what an email is priced at. A plain batch's email that goes by Amazon (sendBatch: product updates, community announcements, review asks, imports; never a list batch) takes at most three commands more for its possibly-taken mark (lib/ses.ts, 13 November 2026): a SET NX before Amazon is asked, a GET when the batch is tried again, a DEL when Amazon says for certain it did not take it, kept two days at most; about $0.000006 at Upstash's $2 a million, inside what an email is priced at. One the email service refuses for good in a list batch (lib/email.ts ListBatchOutcome, 9 November 2026) is taken from the month before it is tried like any other and stays taken: it pays for asking Amazon (nothing for a refusal), for its own did mark read back with the batch (one GET; each accepted one reads its own inside its own email) and, refused as an address, for taking it off the list (lib/contacts.ts stopWriting: at most three rounds of an HGET and the CAS_HSET script with its read-back, then an INCR, about sixteen commands), about $0.00004 at Upstash's $2 a million, inside what an email is priced at. The address is then off the list for good, so it is never paid for twice; nothing more is kept.",
  },
  {
    id: "mail-click-keys",
    feature: "The key a sequence email's links carry for a reader who allowed their link use to be seen (lib/mail-clicks.ts), written only while they still allow it (Codex G-20261121-0033)",
    // Every monthly email of the plan as a sequence email to a reader who allowed it (the dearest way).
    monthlyUsd: (tier) => monthlyEmails(tier) * MAIL_CLICK_KEY_COMMANDS * COMMAND,
    sources: [
      { file: "lib/mail-clicks.ts", names: ["MAIL_CLICK_KEY_COMMANDS", "MAIL_CLICK_KEY_LIVE", "rememberLinkKeys"] },
      { file: "lib/mail.ts", names: ["rememberLinkKeys(store.listId as string"] },
    ],
    basis: "Before 23 November 2026 a reader's key was one plain SET a sequence email, priced nowhere of its own. It is now one script that writes the key only while the address is not deleted from the store and the reader's row still holds the token, the permission and a yes: the EVAL, two HGETs and the SET, MAIL_CLICK_KEY_COMMANDS as Upstash bills a script, held to what the real write sends by tests/mail-click-key-consent-race.test.ts. Only a sequence's emails carry a key, and only to readers who allowed it, so pricing every monthly email of the plan (monthlyEmails: none on Store) is the most it can cost. The key's 400 days of room are the nl:mail:mk: family (tests/store-data-registry.ts), unchanged.",
  },
  {
    id: "mail-gap",
    feature: "Nobody gets too many emails (374 [SU7], 11 November 2026): each person checked against the store's gap before a list email or automation",
    monthlyUsd: (tier) => 2 * mailGapCheckLimit(tier, false) * (MAIL_GAP_COMMANDS_PER_CHECK * COMMAND + 2 * MAIL_GAP_MARK_BYTES * DB_BYTE),
    sources: [
      { file: "lib/mail-frequency.ts", names: ["MAIL_GAP_CHECKS_PER_EMAIL", "MAIL_GAP_COMMANDS_PER_CHECK", "takeChecks", "mailGapCheckLimit", "MAIL_GAP_TRIAL_CHECKS", "if (count > limit) return false"] },
    ],
    basis: "Checks are taken from the store's calendar month before any read, at most MAIL_GAP_CHECKS_PER_EMAIL for each monthly email of the plan (none on Store); a billing month touches two calendar months. Each check costs at most MAIL_GAP_COMMANDS_PER_CHECK commands (the count, its give-back, the read, the claim, its read-back and the record) and moves two marks; what the marks keep for seven days is in the data room's families nl:mgap:*. A send past the checks reads nothing; a send refused there still costs its count's three commands (INCRBY, EXPIRE NX, DECRBY), bounded and counted by its caller's own attempts (the runs and studio requests that send) when the gap is wired into a send. A store in its free trial checks at MAIL_GAP_TRIAL_CHECKS, priced in the trial's own exposure (nonPayingWorst), not here.",
    },
    {
    id: "winback-commands",
    feature: "A come-back offer's sending, in Redis commands: the membership's mark, taken only while the address was not erased and noted for erasure (C5-20261119-1050-wb), the list token, the once-mark taken only while the address was not erased, then the offer's link and its erasure notes, the print read again before the email (#4807), the count (15 November 2026)",
    // Every store email of the plan sent as a come-back offer from a run of its own (the dearest way).
    monthlyUsd: (tier) => STORE_ALLOWANCES[tier].email * WINBACK_OFFER_COMMANDS * COMMAND,
    sources: [
      { file: "lib/winback.ts", names: ["WINBACK_OFFER_COMMANDS"] },
      { file: "lib/winback-send.ts", names: ["WINBACK_CLAIM", "WINBACK_MARK", "claimOffer", "markMembership", "stillFree"] },
      { file: "lib/store-allowance-rules.ts", names: ["STORE_ALLOWANCES", "email"] },
    ],
    basis: "Each offer takes one of the store's emails before it goes (lib/email.ts EmailMeter), so the plan's store emails bound them; each is priced at WINBACK_OFFER_COMMANDS, a store's run that sends one at its dearest (the list token's contact write lost twice and read back, both claims read back), every script's own command counted (tests/i4807-winback-erased.test.ts). Offers that send nothing (came back, no consent, heard one lately, erased, or a token not handed out after three lost writes) take no email: their reads are a store's daily run, bounded by its ended memberships of the window and OFFERS_PER_RUN, each membership marked once, an EXISTS read first so a membership already marked is skipped before its customer is read. The mark is taken only while the address has no deletion print and noted for erasure in the same script (WINBACK_MARK, C5-20261119-1050-wb), so an erased person never gets one and the erasure deletes one made before it: nothing is released for an erasure (Codex X7 and L on #4877).",
  },
  {
    id: "transactional-email",
    feature: "Buyers' access emails: links to their purchases, a course, a private podcast, a community, a membership to manage, a member's sign-in, an affiliate's link (17 October 2026)",
    monthlyUsd: (tier) => figureCost(STORE_ALLOWANCES[tier], "transactional"),
    sources: [
      { file: "lib/store-allowance-rules.ts", names: ["STORE_ALLOWANCES", "transactional"] },
      { file: "lib/email.ts", names: ["EmailMeter", "metered"] },
      { file: "lib/path-lead.ts", names: ["PATH_LEAD_COMMANDS", "countConfirmedLead"] },
      { file: "app/api/store/join/confirm/route.ts", names: ["countConfirmedLead"] },
      { file: "app/api/store/waitlist/confirm/route.ts", names: ["countConfirmedLead"] },
    ],
    basis: "The plan's access emails, each at the most an email costs and its count; taken from the store's window before sending, refused past it. Since 9 November 2026 each also carries the Path lead its sign-up or waitlist link may count when it is used (lib/path-lead.ts, 13 [D10]): PATH_LEAD_COMMANDS (one script's EVAL and the eight it runs, as Upstash bills them: the deletion check, two TYPEs, the erasure note's three, the mark and the count, taken together so an address already deleted writes nothing and a mark never stands without its note or its count), held in tests/path-lead-confirmed.test.ts; the confirmation routes take no public request. The join link is deleted on use and the waitlist's later presses do not ask (`first`); two presses at the same instant can each send the script, eight commands that write nothing more.",
  },
  {
    id: "store-email",
    feature: "The store's own emails outside the monthly ones: inbox notices and replies, a purchase sent again, contact-form and inbound-mail notices, checkout reminders, come-back, welcome and yearly offers, payment and pause notices to members, community events, affiliates, team invites (17 October 2026)",
    monthlyUsd: (tier) => figureCost(STORE_ALLOWANCES[tier], "email"),
    sources: [
      { file: "lib/store-allowance-rules.ts", names: ["STORE_ALLOWANCES", "email"] },
      { file: "lib/email.ts", names: ["EmailMeter", "metered"] },
      { file: "lib/store-contact.ts", names: ["MAX_PER_DAY"] },
      { file: "lib/ses.ts", names: ["markMaybe", "unmarkMaybe", "notMaybeTaken"] },
      { file: "lib/checkout-ask.ts", names: ["ASKS_PER_STORE_DAY"] },
      { file: "lib/assistant-reminder-rules.ts", names: ["ASSIST_REMINDERS_PER_STORE_DAY"] },
      { file: "lib/winback.ts", names: ["ONCE_PER_DAYS"] },
      { file: "lib/checkout-recovery.ts", names: ["RECOVERY_ADMIT", "redis.call('SADD', KEYS[4], ARGV[2])", "redis.call('EXPIRE', KEYS[4], ARGV[3])", "CARTS_NOTE_SECONDS"] },
      // The creator told once about an order whose affiliate link was never confirmed (owner's decision 6, 9 November 2026).
      { file: "lib/affiliates.ts", names: ["tellPending", "pendingNotice"] },
      { file: "lib/refused-tries.ts", names: ["REFUSED_TRIES", "REFUSED_TRY_COMMANDS", "REFUSED_MAX_SECONDS"] },
      // A card notice to a member (lib/payment-recovery.ts, noticeCards) whose link's SET Redis did not answer with exactly "OK" sends
      // nothing and removes the link, in case it landed, with one DEL (lib/card-update.ts, cardLink; Claude 7's MÉDIO on #2985): one
      // command per failed notice, $0.000002 at Upstash's $2 a million, and the notice's mark let go for the next run. No email is
      // sent, so no store email is taken for it; each card is tried at most once a run of the daily job (CARD_PAGES pages of running
      // memberships a store), so it is a scheduled job's command, bounded by its schedule, a company cost not yet a line of
      // lib/llc-fixed-costs.ts: not certified, never zero.
      { file: "lib/card-update.ts", names: ['redisPipeline([["DEL", key]])', "CARD_LINK_SECONDS"] },
      { file: "lib/payment-recovery.ts", names: ["const CARD_PAGES = 5", "releaseMark(key, value)"] },
    ],
    basis: "The plan's store emails, each at the most an email costs and its count, with a cart reminder's two note commands (CART_NOTE_COMMANDS) and its admission's five more (RECOVERY_ADMIT_EXTRA_COMMANDS: the script that reads the deletion print again before the note and claims, Codex N1 on #3929) on every one; the daily and per-person limits only spread them. An email a sender refused for certain may already have been taken (a stop after the figure, a 4xx after the request): a caller that asks again counts the refusal first (lib/refused-tries.ts, REFUSED_TRY_COMMANDS commands, the count kept as tests/store-data-registry.ts says) and stops at REFUSED_TRIES, so one email takes the figure at most that many times; a refusal never sends, so the provider share of the email taken is not spent, and one that took nothing (the figure spent) is the job's or the request's own work. One sent in a plain batch by Amazon (community event notices, waitlist launches) takes at most three commands more for its possibly-taken mark (lib/ses.ts: a SET NX, a GET on a retry, a DEL when Amazon did not take it), inside what an email is priced at.",
  },
  {
    id: "come-back-unwritten-links",
    feature: "A come-back offer whose link was not written as asked: the whole offer, from its first mark to the link taken back and the run's two marks let go, with nothing sent (Claude 7 and Claude 5 on #3889, 16 November 2026)",
    monthlyUsd: () => COME_BACK_RUNS_PER_MONTH * UNWRITTEN_LINKS_PER_RUN * UNWRITTEN_LINK_COMMANDS * COMMAND,
    sources: [
      { file: "lib/winback-send.ts", names: ["UNWRITTEN_LINK_COMMANDS", "UNWRITTEN_LINKS_PER_RUN", "ERASED_LINK_COMMANDS", "if (unwritten >= UNWRITTEN_LINKS_PER_RUN) break;", "releaseMark(onceKey(statsId, email, product.id), onceValue)", "releaseMark(sentKey(account, subId), claim)"] },
      { file: "lib/claim-mark.ts", names: ["claimMark", "[\"GET\", key]"] },
      { file: "lib/contacts.ts", names: ["round < 3", "CAS_HSET", "a contact write's read-back"] },
      { file: "lib/erasure-index.ts", names: ["noteForErasure"] },
      { file: "lib/redis-lock.ts", names: ["RELEASE"] },
      { file: "vercel.json", names: ["/api/cron/plans", "0 9 * * *"] },
    ],
    basis: "At its worst a run's offer fails its link write after every step at its worst: UNWRITTEN_LINK_COMMANDS commands from its first mark to the end (both marks read back, the unsubscribe token lost twice and read back the third time, the link and its three erasure notes, the link's DEL and two RELEASE scripts at one plus their two calls). The first such failure stops the store's run (UNWRITTEN_LINKS_PER_RUN), and the offer is looked at again on the next run, one run a day (the plans cron at 09:00 UTC), COME_BACK_RUNS_PER_MONTH runs a month. A failure that sends nothing takes nothing from the store's email figure, so it is priced here, not in store-email. Held, measured at every step's worst, in tests/winback-link-write-exact.test.ts. An offer whose address was erased after its link was written (#4807) sends nothing either: its link is taken back and its once-mark let go, ERASED_LINK_COMMANDS, no more than UNWRITTEN_LINK_COMMANDS (tests/i4807-winback-erased.test.ts), and it counts toward the same UNWRITTEN_LINKS_PER_RUN, so this line holds it.",
    },
    {
    id: "drip-start-read",
    feature: "The daily course job's read of a drip student's start before a \"now open\" email: the course page's own read (courseLedger), so the email goes on the day the page opens the module (PR #3369; Claude 2's MEDIUM on it, 10 November 2026)",
    monthlyUsd: (tier) => STORE_ALLOWANCES[tier].email * DRIP_MONTH_UNITS_PER_STORE_EMAIL * laterPageCost(),
    sources: [
      { file: "lib/drip-start-rules.ts", names: ["DRIP_MONTH_UNITS_PER_STORE_EMAIL", "dripMonthUnits", "DRIP_START_UNITS", "DRIP_START_COURSES_PER_UNIT", "DRIP_START_COMMANDS"] },
      { file: "lib/drip-start.ts", names: ["takeDripStartUnits", "poolPlace"] },
      { file: "lib/learn.ts", names: ["takeDripStartUnits(store, units"] },
    ],
    basis: "The store's monthly figure for these reads (its email figure times DRIP_MONTH_UNITS_PER_STORE_EMAIL units), counted in its allowance window before each read and refused past it, each unit at most a later page's cost (dripStartRead, held in tests/plan-cost-registry.test.ts); it does not come back with each daily run.",
  },
  {
    id: "ai",
    feature: "AI: writing jobs and visitor answers, AI funnel drafts (#517) and every other AI route",
    monthlyUsd: (tier) => micro(AUTOMATIC_AI_STORE_MICRO_USD[tier]) + AI_MONTHLY[tier] * (AI_STEP_JOB_USD + AI_FILE_JOB_USD),
    sources: [
      { file: "lib/ai-spend-policy.ts", names: ["AUTOMATIC_AI_STORE_MICRO_USD"] },
      { file: "lib/ai-steps.ts", names: ["AI_STOP_COMMANDS", "AI_STEP_EXTRA_BYTES"] },
      { file: "lib/ai-file-rules.ts", names: ["AI_FILE_RENDER_SECONDS", "AI_FILE_REDIS_COMMANDS", "AI_FILE_REDIS_BYTES", "AI_FILE_REPLY_BYTES", "AI_FILE_SAVE_BYTES", "MAX_AI_FILE_BYTES", "FILE_SECTION_OUTPUT_TOKENS"] },
      { file: "lib/ai-file.ts", names: ["askModel", "grantFileSave", "takeFileSave"] },
      { file: "lib/ai-rules.ts", names: ["AI_MONTHLY", "AI_PER_MINUTE"] },
      { file: "lib/answers-rules.ts", names: ["ANSWERS_MONTHLY", "ASKS_PER_DAY"] },
      { file: "lib/ai-request-rules.ts", names: ["AI_REQUEST_LIMITS"] },
      { file: "lib/funnel-ai.ts", names: ["askModel"] },
      { file: "lib/product-ideas.ts", names: ["askModel", "IDEAS_OUTPUT_TOKENS"] },
      { file: "lib/product-pdf-assist.ts", names: ["readPdfThenWrite", "PDF_ASSIST_OUTPUT_TOKENS"] },
      // An AI explanation of one funnel check (26 [E9]): one writing job (FUNNEL_EXPLAIN_JOBS), taken before its one bounded request (tests/funnel-explain.test.ts).
      { file: "lib/funnel-explain.ts", names: ["askModel", "counted", "FUNNEL_EXPLAIN_JOBS", "FUNNEL_EXPLAIN_CALL"] },
    ],
    basis: "The automatic monthly AI ceiling, reserved before every call; a funnel draft takes writing jobs from it like any other. A page drafted step by step (758 [STN5], lib/ai-steps.ts) adds, at the most and counted for every writing job of the month though a stepped page takes at least two: AI_STOP_COMMANDS database commands (the stop's mark read between the steps, written by a stop, the jobs of the step not run given back) and AI_STEP_EXTRA_BYTES sent to the browser (the kilobyte of padding some browsers wait for, the step lines and the result's own fields). No model call is added; a stop only leaves one out. Product ideas (758 [STN5] unit 2, lib/product-ideas.ts) take one writing job each, one request on the cheapest model at IDEAS_SYSTEM_BYTES + IDEAS_PROMPT_BYTES in and IDEAS_OUTPUT_TOKENS out, whose most expensive reservation on every model a deployment may pick is at most the priced writing job (tests/product-ideas.test.ts), so the line does not move. A file written with AI (758 [STN5] unit 3, lib/ai-file.ts) takes one writing job for its plan and one for each part, each one request whose most expensive reservation on every model a deployment may pick is at most the priced writing job (tests/ai-file-rules.test.ts), so the ceiling does not move; its PDF is made at most once for each run of parts and adds AI_FILE_JOB_USD, counted for every writing job of the month. The PDF is kept under the plan's storage limit (line storage) and written as one of the plan's uploads (line uploads). A title and benefits from a product's PDF (758 [STN5] unit 4, lib/product-pdf-assist.ts) is a stepped job of READ_PDF_JOBS + 1 writing jobs: the PDF read at its priced reservation, then one request on the cheapest model at PDF_ASSIST_SYSTEM_BYTES + PDF_ASSIST_PROMPT_BYTES in and PDF_ASSIST_OUTPUT_TOKENS out, whose most expensive reservation on every model a deployment may pick is at most the priced writing job (tests/product-pdf-assist.test.ts); its step lines and result fit AI_STEP_EXTRA_BYTES, so the line does not move.",
  },
  {
    id: "uploads",
    feature: "Upload operations",
    monthlyUsd: (tier) => micro(uploadWorstCostMicroUsd(tier)),
    sources: [
      { file: "lib/upload-budget-policy.ts", names: ["uploadWorstCostMicroUsd", "PAID_UPLOAD_OPENS"] },
      { file: "lib/live-fence.ts", names: ["SET_IF_STORE_LIVE"] },
      { file: "lib/spend-cost-table.ts", names: ["UPLOAD_OPEN_CLASS_A_OPS", "UPLOAD_OPEN_CLASS_B_OPS", "UPLOAD_OPEN_BLOB_ADVANCED_OPS", "BLOB_ADVANCED_MICRO_USD_PER_MILLION", "UPLOAD_REQUESTS_PER_OPEN", "VAULT_LIST_PAGES", "VAULT_MEASURE_REQUESTS", "BLOB_LIST_PAGES", "VAULT_CONTROL_CALLS_PER_UPLOAD", "UPLOAD_OPEN_STREAM_API_READS", "STREAM_API_ALLOWANCE_MICRO_USD_PER_MILLION", "UPLOAD_OPEN_FENCE_EXTRA_COMMANDS"] },
      { file: "lib/storage-reservations.ts", names: ["WRITE_LIVE", "STORAGE_FENCE_EXTRA_COMMANDS"] },
      { file: "lib/stream-rules.ts", names: ["STREAM_HELD_REQUESTS"] },
    ],
    basis: "Every upload operation the automatic upload allowance can start, each start priced at the most operations its own path makes: on R2, every page of the vault listing admission reads, the multipart create and complete, and three file measurements; on Vercel Blob, every page of the host file store's listing admission reads, as Advanced Operations at the top regional rate; on Bunny Stream, the read of the store's collection admission makes, at a stated allowance, since no rate for it is cited (tests/vault-open-class-a.test.ts). Two finish or cancel requests per upload: a finish and a confirmed cancel are written down and a repeat answered from that record, an unconfirmed cancel may be asked again inside the two, a finish refused for its piece list asks R2 nothing, and a request past them is refused before R2 is asked (tests/vault-control-once.test.ts). Since 20 November 2026 (Codex L-20261120-0141) every write of an upload's open is fenced on the store, so a provider answering after the store's erasure writes nothing back: each start is priced with UPLOAD_OPEN_FENCE_EXTRA_COMMANDS (12) more database commands at its worst path, held by tests/vault-erasure-fence.test.ts.",
  },
  {
    id: "picture-door-echo",
    feature: "The picture door's second call: the file store's client asking the picture route again with the door it was given, handed back with nothing read, counted or signed (#3171)",
    monthlyUsd: (tier) => STORE_ALLOWANCES[tier].studio * PICTURE_DOOR_ECHO,
    sources: [
      { file: "app/api/store/image/upload/route.ts", names: ["DOOR_ECHO_HEADER", "doorFromHeader(echoed)", "limited(request, 16_000)"] },
      { file: "lib/upload-through-door.ts", names: ["askForDoor", "uploadThroughDoor"] },
      { file: "lib/upload-door.ts", names: ["MAX_DOOR_BYTES"] },
    ],
    basis: "Every studio picture upload asks the picture door itself (askForDoor), the studio request the window counts and the line picture-uploads prices; the file store's client then asks the route again with that door in x-upload-door, and the route hands it back before anything is read, counted or signed. That second call is one more per picture upload request, at most the plan's studio figure a month: a call at the lightest request's shape, with no command and no file store operation, receiving the door's header at its most (MAX_DOOR_BYTES) and a first ask's body at its most (16_000, the limit the route reads a first ask with), and sending the door back with its envelope, every byte at Fast Origin Transfer (PICTURE_DOOR_ECHO). The file route's echo is already bounded by UPLOAD_REQUESTS_PER_OPEN in the line uploads (docs/file-upload-admission-refusals.md).",
  },
  {
    id: "workflows",
    feature: "Workflow runs (#507)",
    // The five-minute job's look for steps parked for room at Amazon SES (SES_WAKE_JOB_COMMANDS, every run of every day a
    // billing month touches) is a company cost; until it has a line of its own it is priced whole on every plan that can
    // run workflows, and so park a step (#4246). A plan with no runs a day parks nothing.
    monthlyUsd: (tier) => (DAILY_RUNS_BY_TIER[tier] * WORST_COMMANDS_PER_RUN + (DAILY_RUNS_BY_TIER[tier] > 0 ? SES_WAKE_JOBS_PER_DAY * SES_WAKE_JOB_COMMANDS : 0)) * DAY_WINDOWS * COMMAND,
    sources: [{ file: "lib/flow-limits.ts", names: ["DAILY_RUNS_BY_TIER", "WORST_COMMANDS_PER_RUN", "TRIAL_DAILY_RUNS", "ACTIVE_FLOWS_BY_TIER", "WORKFLOW_LIMITS", "SES_WAKE_JOBS_PER_DAY", "SES_WAKE_JOB_COMMANDS"] }],
    basis: "Every new run of every UTC day a billing month touches (32) at the run ceiling of commands, and the scheduled mail job's look for steps parked for room at Amazon SES, every run of every such day, priced whole on each plan that can run workflows (a company cost with no line of its own yet; a plan with no runs a day parks nothing). Steps run in the five-minute job, whose time the schedule bounds (a company fixed cost); emails and the owner's notices come out of the monthly emails.",
  },
  {
    id: "imports",
    feature: "Imports from another platform: rows, starts, steps, reports, and Store's emails to people brought over",
    monthlyUsd: (tier) => {
      const a = IMPORT_ALLOWANCES[tier];
      const rows = a.rows * (IMPORT_WORST_COMMANDS_PER_ROW * COMMAND + IMPORT_WORST_BYTES_PER_ROW * DB_BYTE);
      // An upload's batch and count are written only over the import as it was read (JOB_WRITE_IF).
      const uploads = (a.rows / IMPORT_MIN_ROWS_PER_UPLOAD) * request("heavy", 4 + JOB_WRITE_IF_EXTRA_COMMANDS, 0);
      // Every start priced as a members upload that holds the month's emails and is left until the five-minute job gives it up,
      // with its finish written only over the one read and, at the start, an old upload given up at an end's worst.
      const starts = a.starts * request("light", 20 + JOB_WRITE_IF_EXTRA_COMMANDS + IMPORT_END_EXTRA_COMMANDS + HELD_UPLOAD_SWEEP_COMMANDS);
      // A step's one give-back (its end, or a send tried again) never below zero.
      // A members step's invitations are written only to memberships not marked removed: one MGET more inside its script (Claude 7 on #3473).
      const steps = a.steps * request("step", 10 + GIVE_BACK_FLOOR_EXTRA_COMMANDS + INVITE_GONE_READ_COMMANDS);
      const reports = a.reports * request("light", 4, MAX_REPORT_ROWS * 400);
      // Each email to somebody brought over, Store's own or (Studio, Scale) one of the monthly emails, with the store's
      // deleted people, the list's rows, the stop mark and its own stop link read and written before it goes
      // (MOVED_EMAIL_EXTRA_COMMANDS), and its invitation's reminder held for a missing postal address at most
      // MOVE_HELD_PASSES times (MOVED_EMAIL_COMMANDS_PRICED).
      const movedExtra = Math.max(a.movedEmails, monthlyEmails(tier)) * MOVED_EMAIL_COMMANDS_PRICED * COMMAND;
      // The five-minute job's passes over an import paused by its plan, every one its keeping allows for each start,
      // never more than a billing month holds (Codex L on #3980): every PAUSED_IMPORT_CHECK_SECONDS one works on it, at its commands and
      // bytes at the most, and every pass, that one included, reads its record.
      const pausedChecks = Math.min(a.starts * PAUSED_IMPORT_CHECKS, PAUSED_IMPORT_CHECKS_MONTH) * (PAUSED_IMPORT_PASS_COMMANDS * COMMAND + PAUSED_IMPORT_PASS_BYTES * DB_BYTE);
      const pausedReads = Math.min(a.starts * PAUSED_IMPORT_PASSES, PAUSED_IMPORT_PASSES_MONTH) * (PAUSED_IMPORT_SKIP_COMMANDS * COMMAND + PAUSED_IMPORT_SKIP_BYTES * DB_BYTE);
      const paused = pausedChecks + pausedReads;
      return rows + uploads + starts + steps + reports + a.movedEmails * PER_EMAIL + movedExtra + paused;
    },
    sources: [
      { file: "lib/import-limits.ts", names: ["IMPORT_ALLOWANCES", "IMPORT_WORST_COMMANDS_PER_ROW", "IMPORT_WORST_BYTES_PER_ROW", "IMPORT_MIN_ROWS_PER_UPLOAD"] },
      { file: "lib/imports.ts", names: ["takeImportRows", "reserveMoved", "IMPORT_LIMITS", "HELD_UPLOAD_SWEEP_COMMANDS", "JOB_WRITE_IF_EXTRA_COMMANDS", "IMPORT_END_EXTRA_COMMANDS", "MOVED_EMAIL_EXTRA_COMMANDS", "MOVE_HELD_PASSES", "MOVE_HELD_PASS_COMMANDS", "MOVE_HELD_RETRY_MS", "PAUSED_IMPORT_CHECK_SECONDS", "PAUSED_IMPORT_CHECKS", "PAUSED_IMPORT_CHECKS_MONTH", "PAUSED_IMPORT_PASSES", "PAUSED_IMPORT_PASSES_MONTH", "PAUSED_IMPORT_PASS_COMMANDS", "PAUSED_IMPORT_PASS_BYTES", "PAUSED_IMPORT_SKIP_COMMANDS", "PAUSED_IMPORT_SKIP_BYTES"] },
      // The store's deleted people, the list's rows, the stop mark and the stop link read and written before each email
      // to somebody brought over.
      { file: "lib/suppression.ts", names: ["suppressedAmong"] },
      { file: "lib/contacts.ts", names: ["leftListAmong"] },
      { file: "lib/checkout-recovery.ts", names: ["moveStopLink", "remindersStoppedAmong"] },
      { file: "lib/mail.ts", names: ["GIVE_BACK_FLOOR_EXTRA_COMMANDS"] },
      { file: "app/api/store/import/route.ts", names: ["import-start-month", "import-step-month", "import-report-month"] },
      // The store's deleted people, checked where a chunk of past buyers or members is written (review of #3383).
      { file: "lib/imported-purchases.ts", names: ["GRANT_UNLESS_ERASED", "grantUnlessErased"] },
      { file: "lib/move-members.ts", names: ["INVITE_UNLESS_ERASED", "INVITE_GONE_READ_COMMANDS = 1;", "local gone = redis.call(\"MGET\", unpack(marks))"] },
    ],
    basis: "Every row of the month at its command and transfer ceiling, every upload at the fewest rows one counts, every start, step and report download; Store's own emails to people brought over (Studio and Scale send theirs from the monthly emails). Who was deleted from the store is read once a chunk of past buyers or members (CHUNK, 250 rows) before the repeat check and once more inside the script that writes the chunk (GRANT_UNLESS_ERASED, INVITE_UNLESS_ERASED: its EVAL and one HMGET), three commands a chunk; each row's own writes are the same HSETNX as before, moved inside that script, and a row found deleted there writes nothing and lets go of its repeat-check field (one HDEL in place of those writes). A store made before every store had a list is given one once (lib/store.ts ensureListId). Before each email to somebody brought over, the store's deleted people and the creator's list's rows are read (one HMGET each a portion: suppressedAmong, leftListAmong), and before each member's email or reminder the stop mark is read and, once the day and the month have room for it, its stop link written with its three erasure notes (one link a store and address, the same on every email and every pass: lib/checkout-recovery.ts moveStopLink): MOVED_EMAIL_EXTRA_COMMANDS an email at the most, priced on every one of Store's own and, on Studio and Scale, on every monthly email (the most of those a month can be to people brought over); the mark a stop link may leave is taken in the store's data room with each invitation (RECOVER_TRACE_BYTES), and the link itself is a reminder email's key (tests/store-data-registry.ts). The same mark is written when a member's first email or reminder bounces for good or is marked as spam (lib/mail-health.ts heardFromSender, one SET in the sender's notice, a company cost, and the same room), so the reminder is not sent to them; the reminder reads it with the stop mark read already counted. Since 16 November 2026 (Claude 7, MEDIUM on #3473) the members script also reads, in one MGET, whether each row's membership was marked removed after the step read the catalog (INVITE_GONE_READ_COMMANDS, one command a step), and writes each new invitation's link and the chunk's reminders inside it, the same SETs and the one ZADD it wrote just after; the removal's mark is a studio request of its own (lib/move-members.ts dropProductInvites, the studio line). While the store's plan is not running or not paid, the five-minute job passes over an import that waits (newCostCode) until its keeping runs out (IMPORT_KEEP_SECONDS): every PAUSED_IMPORT_CHECK_SECONDS (two hours) one pass works on it (PAUSED_IMPORT_CHECKS for each start, never more than a billing month's PAUSED_IMPORT_CHECKS_MONTH), priced at PAUSED_IMPORT_PASS_COMMANDS and PAUSED_IMPORT_PASS_BYTES (the store's record at its ceiling), and every pass reads its record (PAUSED_IMPORT_PASSES for each start, never more than PAUSED_IMPORT_PASSES_MONTH), priced at PAUSED_IMPORT_SKIP_COMMANDS and PAUSED_IMPORT_SKIP_BYTES, as measured in tests/import-paused.test.ts.",
  },
  {
    id: "clickfunnels",
    feature: "Moving from ClickFunnels (#519): dry runs, saved pages read, funnel checks and funnels made",
    monthlyUsd: (tier) => {
      const a = IMPORT_ALLOWANCES[tier];
      return a.checks * request("heavy", 8 + 6, BATCH_BYTES)
        + a.buyerChecks * request("heavy", 506 + 6, BATCH_BYTES)
        + a.pageReads * request("heavy", 4, 2 * MAX_TRIMMED_PAGE_CHARS)
        + a.funnelChecks * request("heavy", 29, 10 * MAX_PAGE_BYTES)
        + a.funnelSaves * request("write", 200, 30 * MAX_PAGE_BYTES);
    },
    sources: [
      { file: "lib/import-limits.ts", names: ["IMPORT_ALLOWANCES"] },
      { file: "app/api/store/import/route.ts", names: ["import-preview-month", "import-preview-buyers-month"] },
      { file: "app/api/store/import/funnel/route.ts", names: ["import-cf-page-month", "import-cf-plan-month", "import-cf-save-month"] },
      { file: "docs/clickfunnels-import.md", names: ["Worst-case commands per call"] },
    ],
    basis: "Each path's monthly figure at docs/clickfunnels-import.md's command ceilings, each request at its shape and the bytes it moves.",
  },
  {
    id: "funnel-share",
    feature: "Sharing and copying funnels, starters and saved sections (#510)",
    monthlyUsd: (tier) => {
      const l = SHARE_LIMITS[tier];
      const kept = (l.shares * 2 * l.bundleBytes + l.savedBlocks * MAX_SECTION_BYTES) * DB_BYTE_MONTH;
      // A link's reads by other stores are counted by the calendar month: a billing month touches two.
      const linkReads = 2 * l.shares * (IMPORTS_PER_SHARE_MONTH * request("light", 6, l.bundleBytes) + PREVIEWS_PER_SHARE_MONTH * request("light", 4, 20_000));
      const own = l.importsPerMonth * request("write", 300, l.bundleBytes + 30 * MAX_PAGE_BYTES)
        + l.previewsPerMonth * request("light", 30, 50_000)
        + l.appliesPerMonth * request("write", MAX_APPLY_PAGES * 10, MAX_APPLY_PAGES * 4 * MAX_PAGE_BYTES)
        // Each link's creation fenced by the store's erasure (CREATE_STORE_SHARE: its HGET and GET more, Codex L-20261120-1836, and the admitted owner ref it carries, SHARE_FENCE_EXTRA_BYTES, L-20261121-0043).
        + l.sharesPerMonth * request("write", 60 + SHARE_FENCE_EXTRA_COMMANDS, 10 * MAX_PAGE_BYTES + 3 * l.bundleBytes + SHARE_FENCE_EXTRA_BYTES)
        + l.exportsPerMonth * request("write", 40, 10 * MAX_PAGE_BYTES + l.bundleBytes);
      return kept + linkReads + own;
    },
    sources: [
      { file: "lib/funnel-share-rules.ts", names: ["SHARE_LIMITS", "IMPORTS_PER_SHARE_MONTH", "PREVIEWS_PER_SHARE_MONTH", "PREVIEWS_PER_STORE_HOUR", "MAX_APPLY_PAGES"] },
      { file: "lib/funnel-share-store.ts", names: ["storeMonthKey", "shareMonthKey", "SHARE_FENCE_EXTRA_COMMANDS", "SHARE_FENCE_EXTRA_BYTES", "CREATE_STORE_SHARE"] },
      { file: "lib/saved-blocks.ts", names: ["MAX_SECTION_BYTES"] },
    ],
    basis: "Links and sections kept, every link read by others at its monthly figure in both calendar months a billing month touches, and every import, preview, update from a section, link made and file exported of the store's window, each page read and written with its earlier version.",
  },
  {
    id: "team-scheduling",
    feature: "Team event types and each host's calendar (#522)",
    monthlyUsd: (tier) => {
      const limits = TEAM_LIMITS[tier];
      // Hosts whose calendars a store's team calls can have read: every host of every team call, at most everybody on the store.
      const hosts = Math.min(limits.eventTypes * limits.hosts, MAX_TEAM + 1);
      const readings = hosts * Math.ceil((UTC_DAYS * 86_400) / SYNC_SECONDS) * TEAM_READING;
      // Every page of every visit after the first a team call's page, each reading each host's claims, state and connection.
      const views = VISITS_INCLUDED[tier] * (PAGES_PER_VISIT - 1) * (limits.hosts * TEAM_COMMANDS_PER_HOST_VIEW + TEAM_COMMANDS_PER_VIEW) * COMMAND;
      return readings + views;
    },
    sources: [
      { file: "lib/team-scheduling-rules.ts", names: ["TEAM_LIMITS", "TRIAL_TEAM_LIMITS", "SETUP_TEAM_LIMITS"] },
      { file: "lib/host-calendar.ts", names: ["SYNC_SECONDS", "STALE_SECONDS", "prefetchHosts", "HOST_READING_CONFIG_BYTES", "HOST_READING_FENCE_BYTES", "HOST_READING_FENCE_COMMANDS", "HOST_LOCK_OWNER_COMMANDS"] },
      { file: "lib/team-booking.ts", names: ["prefetchHosts", "readClaims", "rrKey"] },
      { file: "lib/team.ts", names: ["MAX_TEAM"] },
    ],
    basis: "Each host's calendar read at most once a sync interval all month (eleven commands: nine including EVAL plus the exact config GET before keeping a reading, and HOST_LOCK_OWNER_COMMANDS more for its lock taken under its own value and let go by compare-and-delete; HOST_READING_FENCE_BYTES for the extra config argument, script and envelope; and its wait for the calendar inside the page that asked); oversized raw config is unknown before refresh. Every later page of every visit reads each host's claims (one command each), every host's calendar state and connection in one command, and the team's round-robin counts.",
  },
  {
    id: "own-call-host-claims",
    feature: "An ordinary weekly call checked against its store owner's time on other stores' teams at the reservation, inside ORDER_COMPUTE (lib/host-claims.ts, 9 November 2026; read only at the checkout since 16 November 2026)",
    // No visit reads the owner's claims (owner's decision of 16 November 2026 on #3490, "ler só no checkout"): they are
    // read at the hold and the move, inside the order they are admitted as (ORDER_COMPUTE), so nothing a visit.
    monthlyUsd: () => 0,
    sources: [
      { file: "lib/calls.ts", names: ["ownerClaims", "claimOwner", "bookingOwn", "OWN_CLAIM_CAP"] },
      { file: "lib/host-claims.ts", names: ["readClaims", "claimHosts", "confirmClaim", "releaseClaim"] },
    ],
    basis: "Nothing a visit, since the owner's decision of 16 November 2026 on #3490 (\"ler só no checkout\"): an ordinary weekly call's page, its embedded calendar, its move page and a checkout reminder's check for an open time (lib/checkout-recovery.ts, hasOpenTime, through slotsForProduct) no longer read the store owner's claims. They are read at the reservation, inside the order it is admitted as (CALL_ORDER_UNITS, ORDER_COMPUTE): the hold reads the claims and runs the claim script (two commands) and refuses a time sold on another store as just taken, with nothing charged; the confirmation reads its diary entry and writes the claim and its lifetime (at most four); a move reads and writes again (two) and refuses the same way; a hold given back or a refund lets it go (one). A few commands inside that order's own work, which ORDER_COMPUTE prices at well over a whole page.",
  },
  {
    id: "quizzes",
    feature: "Course quiz submissions",
    monthlyUsd: ALL_TIERS_SAME(QUIZ_MONTHLY_SUBMISSIONS * request("light", 8)),
    sources: [{ file: "lib/quiz-usage-rules.ts", names: ["QUIZ_MONTHLY_SUBMISSIONS"] }],
    basis: "Every submission of the month, a request and its writes.",
  },
  {
    id: "collections",
    feature: "Collections and picks (#508)",
    monthlyUsd: ALL_TIERS_SAME(0),
    sources: [{ file: "app/[handle]/shop/[collection]/page.tsx", names: ["isResting"] }],
    basis: "A collection page is a public page of the store: it rests with them and counts as a visit, so it is inside the visits line.",
  },
  {
    id: "embed",
    feature: "Selling from any website (#518)",
    monthlyUsd: ALL_TIERS_SAME(0),
    sources: [
      { file: "lib/embed-open.ts", names: ["isResting", "OPENS_PER_TEN_MINUTES"] },
      { file: "app/embed/[handle]/[product]/page.tsx", names: ["StoreBeacon", "const resting = store && product ? (times ? times.admitted === \"resting\" : await isResting(store)) : false;", "readScriptOpen(store, mode, query, Boolean(product))"] },
      { file: "app/embed/[handle]/join/page.tsx", names: ["StoreBeacon"] },
    ],
    basis: "Each render of a card is one of the store's public requests, taken once, after the store and the listing are read and before anything else (stock, keys, bumps, the summary, the script's open), as the store's own product page does (isResting, #4634); an open by the script does not take a second one, and an open of a product that cannot be read takes its own (readScriptOpen's counted, Claude 7 on #4645); a resting store's card reads nothing more. Its worst product render (limited stock with lapsed holds, keys, a bump, the summary, opened by the script) and a weekly call's times in a frame on a listed site (view=times: slotsForProduct, its held and booked times, the calendar and the call's sessions, Stripe stood in; not a team's) are each measured against COMMANDS.laterPage + COMMANDS.laterCount in tests/embed-card-metered.test.ts; an open of a card counts as a visit, sent by the card's own beacon like any page of the store (app/api/store/hit, through the host's browser check), and rests with the public pages, so it is inside the visits line, and a checkout from it is an order.",
  },
  {
    id: "certificate-page",
    feature: "A certificate's page and its tab's title (R20 finding 3; the anonymous-traffic audit, 9 November 2026)",
    monthlyUsd: ALL_TIERS_SAME(0),
    sources: [{ file: "app/[handle]/certificate/[id]/page.tsx", names: ["const load = cache(", "if (await isResting(store)) return { store, resting: true as const };", "if (found.resting) return <StoreResting store={found.store} />;"] }],
    basis: "A public page of the store: the page and its title share one load, which takes one of the store's public requests before the certificate, or the sample's listing and course, is read, and rests with the public pages. It reads no more than a product's page (the store, a listing, a course), 5 commands measured against COMMANDS.laterPage + COMMANDS.laterCount, so it is inside the visits and public-requests lines (tests/certificate-page-admission.test.ts).",
  },
  {
    id: "chat-address-fence",
    feature: "Atomic chat webhook setting: only the additional live-store fence",
    monthlyUsd: () => 10 * 24 * DAY_WINDOWS * (CHAT_ADDRESS_FENCE_EXTRA_COMMANDS * COMMAND + CHAT_ADDRESS_FENCE_EXTRA_BYTES * DB_BYTE),
    sources: [
      { file: "lib/chat-summary.ts", names: ["CHAT_ADDRESS_FENCE_EXTRA_COMMANDS", "CHAT_ADDRESS_FENCE_EXTRA_BYTES"] },
      { file: "app/api/store/chat-summary/route.ts", names: ['essentialLimitState("chat-summary", store.handle, 10, 3600)'] },
    ],
    basis: "At most ten first-message attempts per hour; 32 times 24 hours bounds a billing month of at most 31 days and its partial boundary hour. EVAL plus EXISTS, HEXISTS and SET replaces one SET, three extra billed Redis commands. The existing request and provider budgets are not re-certified by this incremental line. Includes 2 KiB of extra script/key/envelope transfer per attempt, above the sealed value already in the SET. No extra retained key.",
  },
  {
    id: "public-requests",
    feature: "Requests beyond the counted visit: pages drawn again, the cart, searches, downloads, the page after paying, reviews, members' pages to manage, forms (17 October 2026)",
    monthlyUsd: (tier) => {
      const limit = REQUESTS_PER_VISIT * VISITS_INCLUDED[tier] + EXTRA_REQUESTS[tier];
      return EXTRA_REQUESTS[tier] * laterPageCost() + limit * REQUEST_COMMANDS * COMMAND;
    },
    sources: [
      { file: "lib/traffic-rules.ts", names: ["REQUESTS_PER_VISIT", "EXTRA_REQUESTS", "requestLimitFor"] },
      // A collection's products paid before they are read, and a license check before it reads the product (4 November 2026).
      { file: "lib/page-read-rules.ts", names: ["COLLECTION_PRODUCTS_PER_UNIT", "collectionUnits", "BUNDLE_ITEMS_PER_UNIT", "bundleItemUnits"] },
      { file: "app/[handle]/shop/[collection]/page.tsx", names: ["collectionUnits(ids.length)", "bundleItemUnits(items.length)"] },
      { file: "app/api/store/licence/route.ts", names: ["takePublicRequest(store, \"buyer\")"] },
      // The course's start button (a "course-start" public request) keeps the learner's end on their student row (24 [E7]).
      // Measured on 9 November 2026 (synthetic Redis and Stripe, a store with one course): reading a learner's courses
      // right after recordEnrollment emptied their cache is GET, HGETALL, SET and one SISMEMBER for each course they
      // have, and one Stripe list (two when the typed address differs from its normal form); the import read (HGETALL)
      // and the community read (GET, ZSCORE, HGET, HGETALL) are added where the store has them. It is the reading the
      // course page makes on every visit. In the paying browser it only comes before the course page's, which then
      // finds it cached: GET, HGETALL and the SISMEMBERs more (and those two reads), no Stripe call more. On the
      // emailed-link branch the student row is read first (HGET), and a learner with no row adds that HGET alone; for a
      // row that exists the reading, the row's HSET and, for a new end, its room are paid first as one more public
      // request (takePublicRequest), a later page of its own, refused past the store's window (C2's L-1 on #3445).
      { file: "app/api/store/course/start/route.ts", names: ["purchaseStamp(store, email, product.id)", "noteStudentStamp(", "takePublicRequest(store, \"buyer\")"] },
      // A license key's device activation or release (610 [WP9] unit 2): at most ACTIVATION_COMMANDS commands and the record's
      // bytes, counted as ACTIVATION_REQUEST_UNITS requests before anything is read (the price is held in tests/licence-activations.test.ts);
      // its record takes its room in the store's data room before it is written (tests/store-data-registry.ts).
      { file: "lib/licence-activations.ts", names: ["ACTIVATION_COMMANDS", "ACTIVATION_REQUEST_UNITS", "MAX_ACTIVATION_RECORD_BYTES", "needData(store"] },
      // A community search and its access checks, and the one walk of its archive, paid before they read (4 November 2026).
      { file: "lib/community-read-rules.ts", names: ["SEARCH_UNITS", "SEARCH_ROOM_UNITS", "SEARCH_UNITS_PER_CONVERSATION", "SEARCH_UNITS_PER_CHECK", "TICKET_SESSION_PAGE_BYTES", "TICKET_PAYMENT_PAGE_BYTES", "REFUND_CHECK_WAITS", "TICKET_REFUND_READ_BYTES", "WALK_COMMANDS_PER_UNIT", "WALK_BYTES_PER_UNIT"] },
      { file: "app/[handle]/community/search/page.tsx", names: ["searchUnits({ room: config.chat.on, conversations })", "checkUnits(checks)", "{ shared: true }"] },
      // Each refund question of that reading inside the calls and bytes it is priced at, enforced (Claude 2's review of #3395).
      { file: "lib/community-access.ts", names: ["const REFUND_READ: RefundReadLimits = { calls: REFUND_CHECK_WAITS, maxBytes: TICKET_REFUND_READ_BYTES }", "purchaseRefunded(account, session, REFUND_READ)", "keptUnlessLost(account, intent, refundReader(account, REFUND_READ))"] },
      { file: "lib/refunds.ts", names: ["if (left <= 0) throw new RefundReadCapped(", "limits.maxBytes"] },
      { file: "lib/community-walk.ts", names: ["walkUnits(", "indexedWords(", "INDEXED_WORDS_BYTES"] },
      // A member's locked spaces read their products as a collection page reads its cards, paid before they are read (542 [CM1], 6 November 2026);
      // read in rounds since 7 November 2026, each round paying what its first reads add; nothing is read twice (the pre-orders once, every
      // listing and bundle item kept and handed on, never read again in a later round), so the rounds pay and read what one read of them would.
      { file: "lib/community-locked.ts", names: ["MAX_UNLOCK_PRODUCTS = MAX_COLLECTION_PRODUCTS", "units <= 0 || (await take(units))", "pay(collectionUnits(read.size + ids.length) - collectionUnits(read.size))", "pay(bundleItemUnits(items.size + fresh.length) - bundleItemUnits(items.size))", "ids.filter((id) => !asked.has(id))", "soon ??= await soonState(store)", "productsBuyableNow(store, listings, Date.now(), { soon, listings: known })"] },
      { file: "lib/mail-product-sellable.ts", names: ["known ? known.soon : await soonState(store)", "deliverableItems(p, [...bundles, ...known.listings.values()])"] },
      { file: "app/[handle]/community/page.tsx", names: ["takePublicRequest(store, \"buyer\", undefined, units)"] },
      // The studio's "View as a member" reads them the same way, paid in studio requests before it reads.
      { file: "app/studio/community/page.tsx", names: ["unlocksOf(store, config, (units) => countStudio(store, null, units)"] },
      { file: "lib/traffic.ts", names: ["countRequest", "takePublicRequest", "requestsKey"] },
      { file: "lib/metered-limits.ts", names: ["withinStore"] },
      // A sign-up credited to an affiliate takes one of these before its lead is written (18 October 2026).
      { file: "lib/affiliate-leads.ts", names: ["takePublicRequest(store)", "count?: boolean"] },
      // A person handed to the creator's email platform is read against the store's deletions twice, one HGET before it is marked and one inside the atomic job publication (#3908): HAND_OVER_ERASED_READS commands, held in tests/email-sync-erased-replay.test.ts.
      { file: "lib/email-sync.ts", names: ["HAND_OVER_ERASED_READS"] },
      // The offers after a cart read what the buyer already has from the creator's Stripe account, counted before (556 [CT1], 1 November 2026).
      { file: "lib/cart-offers.ts", names: ["takeBuyerReadExact(store, CART_OFFER_REQUEST_UNITS)", "CART_OFFER_REQUEST_UNITS = NEXT_OFFER_REQUEST_UNITS"] },
      // A confirmed answer to a poll in a broadcast takes POLL_VOTE_REQUEST_UNITS before it is kept (125 [F2-EMAIL-POLLS], 11 November 2026).
      { file: "lib/email-poll-vote.ts", names: ["takeBuyerRead(store, POLL_VOTE_REQUEST_UNITS)"] },
      // A course's "Next step" reads what the student has through the same door, only when nothing else keeps the card away (560 [AS1], 10 November 2026).
      { file: "lib/course-next-step.ts", names: ["takeBuyerRead(store, 1)", "readListing(store, step.productId)", "takeBuyerRead(store, CART_OFFER_REQUEST_UNITS - 1)", "ownedHere(store, input.email)", "paypalOwned(store, input.email", "if (!nextStepShown({ step, courseProductId, product, owned: false, dismissed: false }).shown"] },
      // A member price's proof reads what the visitor holds from the creator's Stripe account (two calls at most) and the purchases
      // brought over, counted before, at the next product's own count and inside its bounds (620 [SZ4], 6 November 2026;
      // MAX_MEMBER_QUALIFYING listings and MEMBER_PRICE_STRIPE_CALLS held under NEXT_OFFER_READ's in tests/member-price.test.ts).
      { file: "lib/member-price.ts", names: ["takeBuyerRead(store, MEMBER_PRICE_REQUEST_UNITS)", "MEMBER_PRICE_REQUEST_UNITS = NEXT_OFFER_REQUEST_UNITS", "MEMBER_PRICE_STRIPE_CALLS = 2"] },
      // A come-back link's checkout reads whether the person has a membership still running before it opens (R43, follow-up to #3371).
      { file: "lib/winback-send.ts", names: ["takeBuyerRead(store, WINBACK_OPEN_REQUEST_UNITS)", "WINBACK_OPEN_STRIPE_CALLS - 2"] },
      { file: "lib/winback.ts", names: ["WINBACK_OPEN_STRIPE_CALLS", "WINBACK_OPEN_REQUEST_UNITS"] },
      // A member's page and each action on it read one list of memberships for each customer of the address its link holds, side by side,
      // at most MANAGE_CUSTOMERS_MAX, the link's record within MANAGE_GRANT_BYTES (inside LINK_BYTES of tests/store-data-registry.ts):
      // Stripe bills no API call and no store command or byte is added, so the request's own cost is unchanged (R43 F1 on #2985, 9 November 2026).
      { file: "lib/membership-manage.ts", names: ["MANAGE_CUSTOMERS_MAX = 20", "MANAGE_GRANT_BYTES = 700", "Promise.allSettled(customersOf(grant)"] },
      // The member's checkout, which proves the claim again under that same count, makes one customer on the creator's account
      // with the proved address so the buyer cannot type another over it (Codex X4 on #2999): one more call inside those five.
      { file: "lib/fair-coupon.ts", names: ["MEMBER_CUSTOMER_STRIPE_CALLS = 1", "memberCustomer(account: string, email: string)"] },
      // A code only for people who bought here before reads what the typed email bought from the creator's Stripe account, counted before (554 [DS1], unit 2, 11 November 2026).
      // A call's deposit code reads the creator's Stripe account for the typed code, counted before (rule MR audit G2, 14 November 2026).
      { file: "app/api/store/book/route.ts", names: ["takeBuyerRead(store, DEPOSIT_CODE_REQUEST_UNITS)"] },
      { file: "lib/deposit-code.ts", names: ["DEPOSIT_CODE_REQUEST_UNITS = NEXT_OFFER_REQUEST_UNITS"] },
      { file: "lib/returning-code.ts", names: ["takeBuyerRead(store, RETURNING_CODE_REQUEST_UNITS)", "RETURNING_CODE_REQUEST_UNITS = NEXT_OFFER_REQUEST_UNITS", "RETURNING_TRIES = 6", "RETURNING_LINKS_PER_ADDRESS = 3", "RETURNING_LINK_SECONDS = 1800", "kind: \"transactional\""] },
      // A course's "More from" shelf reads what a student owns the same way, counted before (628 [HN4](b), 10 November 2026).
      { file: "lib/course-shelf.ts", names: ["takeBuyerRead(store, SHELF_REQUEST_UNITS)", "SHELF_REQUEST_UNITS = NEXT_OFFER_REQUEST_UNITS", "ownedHere(store, email)"] },
      { file: "app/[handle]/course/[product]/page.tsx", names: ["shelfShown(store, course.shelf, product.id, access.learner.email)"] },
      // A signed proposal or agreement takes one more before the workflows that start on signing are checked (635 [GL3], 2 November 2026).
      { file: "lib/agreement-flow-trigger.ts", names: ["SIGNED_TRIGGER_UNITS", "takePublicRequest(store, \"buyer\", Date.now(), SIGNED_TRIGGER_UNITS)"] },
      // An opening of a buyer's orders page takes ORDERS_OPEN_UNITS before anything is read, and its meter more before each read
      // that grows with what the buyer has (C3-77, MR, 4 November 2026; ORDERS_OPEN_READ in tests/plan-cost-registry.test.ts).
      { file: "lib/buyer-orders.ts", names: ["takePublicRequest(store, \"buyer\", Date.now(), ORDERS_OPEN_UNITS)", "takePublicRequest(this.store, \"buyer\", Date.now(), units)", "callsFor(store: Store, email: string, meter?: OrdersMeter)", "meter.takeFor(ORDERS_CALL_MOVES, () => paidCalls(store), (calls) => ordersMovesCommands(calls.length))", "else this.left += most - n", "withinOpening", "purchasesFor(store: Store, email: string, meter?: OrdersMeter)"] },
      { file: "lib/buyer-orders-rules.ts", names: ["ORDERS_OPEN_UNITS", "ORDERS_OPEN_SECONDS", "ORDERS_OPEN_COMMANDS", "ORDERS_UNIT_COMMANDS", "ORDERS_READ_MS", "ORDERS_IMPORTED_ENTRY_COMMANDS", "ORDERS_CALL_MOVES", "ORDERS_MOVES_READ_COMMANDS", "ordersMovesCommands", "ORDERS_LISTING_COMMANDS", "ORDERS_KEY_COMMANDS", "ORDERS_FEED_COMMANDS", "ORDERS_ROOM_COMMANDS", "ORDERS_PROGRESS_COMMANDS"] },
      // The bookings' moves are read a hundred at an MGET, all in one trip (C3-82, MR, 4 November 2026).
      { file: "lib/call-moves-read.ts", names: ["MOVES_PER_MGET", "MOVE_BYTES", "MOVE_KEY_BYTES", "moveReads"] },
      { file: "lib/call-records.ts", names: ["const perRead = 100;", '["MGET", ...lot.map(movedKey)]'] },
      // A request for the link to that list, and a download from it, read the same purchases the same way: each takes ORDERS_OPEN_UNITS
      // before it reads, its meter the rest before each read, and the store's "too many" answer without room (C3-78, MR, 4 November 2026).
      // A download from it reads only the purchase asked for, by its reference: DOWNLOAD_LOOKUP_UNITS after the grant (one read) and before the rest, and only the
      // listings it hands over through the meter, never read again (DOWNLOAD_LOOKUP_READ in tests/plan-cost-registry.test.ts).
      { file: "lib/buyer-orders.ts", names: ["export async function requestOrdersLink", "withinOpening(Promise.all([purchasesFor(store, raw, meter), callsFor(store, raw, meter)]), meter, ORDERS_LINK_READ_MS)", "afterAnswer(() => sendLink(store, raw, email, origin))", "export async function findPurchase", "takePublicRequest(store, \"buyer\", Date.now(), DOWNLOAD_LOOKUP_UNITS)", "withinOpening(lookUp(store, email, kind, reference, meter, want), meter, DOWNLOAD_LOOKUP_MS)", "DOWNLOAD_LOOKUP_MS)) as Row", "await meter.take(count)", "const find = finderFor(store, meter)", "function onlyFinder(store: Store, meter: OrdersMeter)"] },
      { file: "lib/buyer-orders-rules.ts", names: ["DOWNLOAD_LOOKUP_UNITS", "DOWNLOAD_LOOKUP_MS", "DOWNLOAD_LOOKUP_COMMANDS", "ORDERS_LINK_READ_MS"] },
      { file: "app/api/store/orders/route.ts", names: ["export const maxDuration = 30", "requestOrdersLink", "if (result === \"busy\") return tooMany();"] },
      { file: "app/api/store/download/route.ts", names: ["findPurchase(store, token", "if (error instanceof OrdersBusy) return tooOften();", "const item = await listing(line.productId);", "const owner = await listing(bumped ? bumped.id : purchase.productId);"] },
      { file: "app/[handle]/orders/page.tsx", names: ["export const maxDuration = 30", "openOrders(store, token)", "withinOpening(reading, meter)", "purchasesFor(store, email, meter)", "callsFor(store, email, meter)", "extrasFor(store, email, listed, meter)", "<PurchaseCard", "<OlderPurchases"] },
      { file: "lib/purchase-cards.ts", names: ["meter.take(keyed.length * ORDERS_KEY_COMMANDS)", "meter.take(podcasts.length * ORDERS_FEED_COMMANDS)", "meter.take(ids.length * ORDERS_LISTING_COMMANDS)", "meter.take(new Set(courses.map(({ courseId }) => courseId)).size * ORDERS_PROGRESS_COMMANDS)", "readCoursesExact(courses.map(({ courseId }) => courseId))"] },
      // A course's progress asks only about its own lessons, one 0 or 1 each (560 [AS1]).
      { file: "lib/learn.ts", names: ["export async function lessonsDoneIn", "[\"SMISMEMBER\", doneKey(course.id, email), ...ids]"] },
      { file: "components/purchase-card.tsx", names: ["<OrdersBundle"] },
      // An opening asks the creator's Stripe account ORDERS_STRIPE_CALLS times at the most, a payment plan's refund check taken
      // before it is made; a bundle's products are read only when the buyer asks, by their own request: ORDERS_BUNDLE_UNITS
      // after the grant (one read) and before the rest, the listings and keys through the meter (C3-80, 4 November 2026; ORDERS_BUNDLE_READ in
      // tests/plan-cost-registry.test.ts, the page's bytes and the calls in tests/orders-page-bounds.test.ts).
      { file: "lib/buyer-orders.ts", names: ["if (meter && calls > 0 && !meter.stripe(calls))", "if (shown >= MAX_LISTED) {", "if (meter?.older.length && refundCalls(session) > 0) {", "if (purchases.length >= ORDERS_OLDER_MOST) {", "if (meter && !checked && !meter.stripe(1)) return null;", "if (!meter.stripe(taken.filter(disputed).length)) return wait;", "return this.stripe(1);", "export async function bundleFor", "takePublicRequest(store, \"buyer\", Date.now(), ORDERS_BUNDLE_UNITS)", "export async function olderFor", "takePublicRequest(store, \"buyer\", Date.now(), ORDERS_OLDER_UNITS)", "if (purchases.length === 0 && calls.length === 0 && unchecked === 0) return;", "await meter.take(keyed.length * ORDERS_KEY_COMMANDS)", "await linesOf(find, bundleFromMeta(meta, \"bundle\"), lines)"] },
      { file: "lib/buyer-orders-rules.ts", names: ["ORDERS_STRIPE_CALLS", "ORDERS_STRIPE_LISTS", "PLAN_REFUND_CALLS", "ORDERS_PAGE_BYTES", "LINK_SHOWN", "ORDERS_BUNDLE_UNITS", "ORDERS_BUNDLE_BYTES", "ORDERS_BUNDLE_PER_HOUR", "ORDERS_OLDER_UNITS", "ORDERS_OLDER_COMMANDS", "ORDERS_OLDER_BYTES", "ORDERS_OLDER_PER_HOUR", "ORDERS_OLDER_MOST", "ORDERS_ONE_CLICK_LISTS"] },
      // Both buttons' requests, and the same requests made by the page's own forms without JavaScript, go through one way each
      // (lib/purchase-cards.ts, askBundle and askOlder): the link's limit and the request's call, then their units (C3-80).
      { file: "app/api/store/orders/older/route.ts", names: ["export const maxDuration = 30", "askOlder(store,"] },
      { file: "app/api/store/orders/bundle/route.ts", names: ["export const maxDuration = 30", "askBundle(store,"] },
      { file: "lib/purchase-cards.ts", names: ["withinStore(\"orders-older\"", "olderFor(store, token, older", "withinStore(\"orders-bundle\"", "bundleFor(store, token, reference, which)", "if (error instanceof OrdersBusy) return { ok: false, status: 429"] },
      { file: "app/[handle]/orders/page.tsx", names: ["await askBundle(store, token,", "await askOlder(store, token, asked)", "if (token && (bundleAsked || olderAsked))"] },
      // A certificate's PDF takes one before its record is read and the rest of CERTIFICATE_PDF_UNITS before it is drawn, on the public side; a sample
      // is kept by the CDN five minutes (C3, 4 November 2026; CERTIFICATE_PDF_READ in tests/plan-cost-registry.test.ts).
      { file: "app/[handle]/certificate/[id]/pdf/route.ts", names: ["takePublicRequestExact(store, \"public\", now, 1)", "takePublicRequestExact(store, \"public\", now, CERTIFICATE_PDF_UNITS - 1)", "public, max-age=0, s-maxage=300"] },
      { file: "lib/certificate-pdf.ts", names: ["CERTIFICATE_PDF_UNITS = 2", "CERTIFICATE_PDF_MAX_BYTES = 256_000"] },
      // A short link that opens takes one after its link and store are read, and comes off the site's hour of unpaid opens
      // (Claude 5, 7 November 2026; SHORT_LINK_OPEN_READ in tests/plan-cost-registry.test.ts).
      { file: "app/l/[code]/route.ts", names: ["admitShortLinkOpen(code,", "payShortLinkOpen(code, link, admission)"] },
      { file: "lib/short-link-open.ts", names: ["takePublicRequestRefusal(store, \"public\", now, SHORT_LINK_OPEN_UNITS)", "[\"DECR\", admission.key], [\"EXPIRE\", admission.key, SHORT_LINK_UNPAID_KEY_SECONDS]"] },
      { file: "lib/short-link-open-rules.ts", names: ["SHORT_LINK_OPEN_UNITS", "SHORT_LINK_COUNT_COMMANDS", "SHORT_LINK_READ_COMMANDS", "SHORT_LINK_REST_COMMANDS", "SHORT_LINK_REFUND_COMMANDS", "SHORT_LINK_OPENS_PER_ADDRESS", "SHORT_LINK_UNPAID_READ_UNITS", "SHORT_LINK_MISSES_PER_ADDRESS"] },
      // A funnel's own address (no-store) takes one before its funnels are read and a collection's units before its product
      // steps' listings (Claude 5, 7 November 2026); MAX_FUNNEL_PAGES held inside MAX_COLLECTION_PRODUCTS in tests/plan-cost-registry.test.ts.
      { file: "app/[handle]/go/[funnel]/route.ts", names: ["takePublicRequest(store, \"public\", now)", "takePublicRequest(store, \"public\", now, collectionUnits(productSteps))"] },
      // The picture its shared link unfolds into is paid for the same way, CERTIFICATE_CARD_UNITS as many as the PDF and lighter than it
      // (153 KB, 0.59 s of CPU cold, measured; audit R41, item 3), so CERTIFICATE_PDF_READ prices it too (tests/certificate-card-standing.test.ts).
      { file: "app/[handle]/certificate/[id]/opengraph-image.tsx", names: ["takePublicRequest(store, \"public\", now, 1)", "takePublicRequest(store, \"public\", now, CERTIFICATE_CARD_UNITS - 1)"] },
      { file: "lib/certificate.ts", names: ["CERTIFICATE_CARD_UNITS = 2"] },
      // A quiz try takes QUIZ_TRY_UNITS after its per-connection limit and before the listing, the access or the course is
      // read, never one of the store's buyer actions (#3466, 16 November 2026): at its heaviest it sends 30 commands, inside
      // two later pages' (tests/quiz-try-admission.test.ts); the try written is in the quizzes line besides.
      { file: "app/api/store/course/quiz/route.ts", names: ["withinLimit(\"quiz-connection\"", "takeBuyerRead(store, QUIZ_TRY_UNITS)", "withinLimit(\"quiz-student\""] },
      { file: "lib/quiz-usage-rules.ts", names: ["QUIZ_TRY_UNITS = 2", "QUIZ_TRIES_PER_CONNECTION_MINUTE", "QUIZ_TRIES_PER_STUDENT_HOUR"] },
      // A product's shared card reads its picture from the file store and draws: one request before its listing, the rest of
      // PRODUCT_CARD_UNITS before the picture is read (tests/c1-cost-product-card.test.ts).
      { file: "app/[handle]/p/[product]/opengraph-image.tsx", names: ["takePublicRequest(store, \"public\", now, 1)", "takePublicRequest(store, \"public\", now, PRODUCT_CARD_UNITS - 1)"] },
      { file: "lib/public-read-rules.ts", names: ["PRODUCT_CARD_UNITS = 9"] },
      // A payment request first written down as paid takes one more before the workflow that starts on it is checked (635 [GL3], 2 November 2026).
      { file: "lib/payment-flow-trigger.ts", names: ["PAID_TRIGGER_UNITS", "takePublicRequest(store, \"buyer\", Date.now(), PAID_TRIGGER_UNITS)"] },
      // An affiliate's own page and the store's map read in proportion to the store: counted first, paid before they read (4 November 2026).
      { file: "lib/public-read-rules.ts", names: ["AFFILIATE_PAGE_UNITS", "AFFILIATE_STRIPE_PAGES_PER_UNIT", "AFFILIATE_KEPT_INVOICES_UNITS", "AFFILIATE_FIELDS_PER_UNIT", "AFFILIATE_ROWS_PER_UNIT", "PUBLIC_LISTINGS_PER_UNIT", "AFFILIATE_LOAD_BYTES_PER_UNIT", "AFFILIATE_CODE_FIELDS_PER_UNIT", "SITEMAP_POST_PAGES_PER_UNIT", "SITEMAP_LINES_PER_UNIT", "affiliatePageUnits", "affiliateLoadUnits", "sitemapUnits", "LIBRARY_WAITING_UNITS"] },
      { file: "app/library/page.tsx", names: ["takePublicRequest(store, \"buyer\", undefined, LIBRARY_WAITING_UNITS)"] },
      { file: "lib/affiliate-page-admission.ts", names: ["bookSize(store)", "codeOwnerCount(store)", "takePublicRequest(store, \"buyer\", now, affiliateLoadUnits(", "takePublicRequest(store, \"buyer\", now, units, { shared: true })", "isResting(store, now)", "claimRefresh(store)"] },
      { file: "lib/affiliate-book-snapshot.ts", names: ["BOOK_FRESH_SECONDS", "BOOK_KEEP_SECONDS", "BOOK_SNAPSHOT_MAX_BYTES", "BOOK_LOCK_SECONDS", "BOOK_READ_SECONDS", "AFFILIATE_PAGE_MAX_SECONDS"] },
      { file: "app/[handle]/affiliates/page.tsx", names: ["admitAffiliatePage(store, affiliate)"] },
      { file: "lib/store-sitemap.ts", names: ["sitemapSize(store)", "takePublicRequest(store, \"public\", now, sitemapUnits(size))", "await aboutListed(store)"] },
      // A community's public About page (233 [SK1], 6 November 2026): counted as a page, its products paid before they are read, and its
      // counts worked out at most every ABOUT_FRESH_SECONDS for ABOUT_REFRESH_UNITS, held against their cost in tests/sk1-community-about.test.ts.
      { file: "lib/community-about.ts", names: ["isResting(store, now)", "takePublicRequest(store, \"public\", now, listingUnits(config.access.length))", "takePublicRequest(store, \"public\", now, ABOUT_REFRESH_UNITS)", "ABOUT_FRESH_SECONDS", "ABOUT_POSTS_READ"] },
      { file: "app/[handle]/store-sitemap/route.ts", names: ["paidStoreSitemap(store)"] },
      // A booking page is counted before its call is read, and its open times are taken before the creator's Stripe account is asked,
      // for a page and for a booking's move (traffic audit, 9 November 2026; bookTimesRead held in tests/plan-cost-registry.test.ts).
      { file: "app/[handle]/book/[product]/page.tsx", names: ["if (await isResting(store)) {", "if (!proved || (await isResting(store, undefined, \"buyer\"))) return", "!(await payBookTimes(store, pkg ? \"buyer\" : \"public\"))", "(await payBookTimes(store, \"buyer\")) ? await slotsForMove("] },
      // The calendar embedded on a creator's listed site pays for its times as the booking page does (pre-review, 9 November 2026),
      // held in the frame's own count, one INCRBY for both (tests/embed-card-metered.test.ts), and given back when not drawn.
      { file: "app/embed/[handle]/[product]/page.tsx", names: ["await admitPageAndHold(store, timesHold)", "bookTimesUnits(idsOfKind(store, \"call\").length)", "if (times && !calendar) await times.release();", "timesPaid ? await slotsForProduct("] },
      { file: "lib/traffic.ts", names: ["export async function admitPageAndHold(", "countRequests(folder, store, window, who, now, 1 + hold,", "if (hold > 0) await redisPipeline([[\"DECRBY\", key, hold]])"] },
      { file: "lib/book-page-admission.ts", names: ["bookTimesUnits(idsOfKind(store, \"call\").length)", "takePublicRequest(store, \"buyer\", now, units)", "holdPublicRequests(store, units, now)", "[\"HEXISTS\", bookingDiaryKey(store.callsId), session]"] },
      { file: "lib/book-page-rules.ts", names: ["BOOK_STRIPE_READS", "BOOK_TIMES_BASE_UNITS", "BOOK_LISTINGS_IN_BASE", "BOOK_LISTINGS_PER_UNIT", "bookTimesUnits", "bookingDiaryKey", "BOOK_POST_EXTRA_UNITS"] },
      // Booking a time and moving a booking pay for the times they read, before Stripe is asked (review of #3478).
      { file: "app/api/store/book/route.ts", names: ["if (!(await payBookTimes(store, owned ? \"buyer\" : \"public\", Date.now(), BOOK_POST_EXTRA_UNITS))) return back(\"slow\");", "if (previous) await releaseOwnHold(store, previous).catch(() => {});", "const prepared = pkg ? await prepareSession(store, pkg, linkOrigin(request, store)) : null;", "await releaseOwnHold(store, result.session, { openedHere: true })"] },
      { file: "app/api/store/book/move/route.ts", names: ["const inDiary = await bookedHere(store, session);", "if (!inDiary) return back(\"unknown\");", "if (!(await payBookTimes(store, \"buyer\"))) return back(\"unavailable\");"] },
      // A search of the store page: the read of every listing the store record does not carry, once for everybody, kept
      // ten minutes and paid as the store's shared work; then the matches it shows and their checkout boxes, each paid
      // before it is read (lib/store-search-index.ts, c1-cost-store-search).
      { file: "app/[handle]/page.tsx", names: ["searchStorePaid(store, wantedSearch)"] },
      { file: "lib/store-search-index.ts", names: ["takePublicRequest(store, \"public\", undefined, units, { shared: true })", "takePublicRequest(store, \"public\", undefined, 1)", "paidRead(store, shownIds)", "paidRead(store, missing)", "takePublicRequest(store, \"public\", undefined, units)"] },
      // The open cart counts what is left of each limited product in it, as a product's page does (513 [PF1], unit 3, 2 November 2026): one read each, at most MAX_CART.
      { file: "app/api/store/cart/route.ts", names: ["withinStore(\"cart-read\"", "stockLeft(store, p)"] },
      // A count settles its lapsed holds in one HDEL and one STOCK_SELL a product at the most (Claude 5's MÉDIO on #4472), STOCK_PAGE_SETTLE_COMMANDS_MOST.
      { file: "lib/stock.ts", names: ["MAX_CHECKS", '["HDEL", stockKey(store.statsId, product.id), ...letGo]', "sellCommand(store.statsId, product.id, paid)", "#ARGV > ${MAX_CHECKS}"] },
      // A stamped copy or a preview kept in the store's storage: its measurement (a Blob and an R2 listing) is
      // STORAGE_MEASURE_UNITS public requests taken before it lists, and a store found without room is not listed
      // again for NO_ROOM_NOTE_SECONDS; a copy stamped on the fly for a store without room is held at its worst before
      // the original is read and settled at its measured work (C3-136, 12 November 2026; STORAGE_MEASURE_READ and
      // FLY_BASE, FLY_CPU_MS, FLY_BYTE held in tests/plan-cost-registry.test.ts).
      { file: "lib/stamp-cost-rules.ts", names: ["MEASURE_LIST_PAGES", "STORAGE_MEASURE_UNITS", "NO_ROOM_NOTE_SECONDS", "FLY_HOLD_SECONDS", "FLY_BASE_UNITS", "FLY_SHARE_COMMANDS", "FLY_CPU_MS_PER_UNIT", "FLY_CPU_PER_WALL_MS", "FLY_BYTES_PER_UNIT", "FLY_MAX_BYTES", "flyUnits", "flyHoldUnits"] },
      { file: "lib/pdf-stamp.ts", names: ["meter.take(STORAGE_MEASURE_UNITS)", "noRoomKey(folder)", "NO_ROOM_NOTE_SECONDS", "if (!(await roomNotedOut(file)))", "const held = flyHoldUnits(file.bytes);", "await meter.take(held)", "meter.give(held - used)", "meter.take(used - held)", "meter.take(flyUnits(0, stamped.bytes.byteLength))"] },
      { file: "lib/pdf-preview.ts", names: ["if (await roomNotedOut(file)) return null;", "writeWithinStorage(file, pathname, bytes, \"application/pdf\", store, meter)"] },
      { file: "app/api/store/download/route.ts", names: ["export const maxDuration = 60;", "holdPublicRequests(store, units, now, \"buyer\", { shared: true })", "givePublicRequests(store, units, now, { shared: true })", "copyMeter(store)"] },
      { file: "app/api/store/preview/route.ts", names: ["export const maxDuration = 60;", "holdPublicRequests(store, units, now)", "givePublicRequests(store, units, now)"] },
      { file: "lib/file-store.ts", names: ["for (let page = 0; page < BLOB_LIST_PAGES; page += 1)"] },
      // A join request's grant and erasure note are written in SAVE_GRANT_IF_LIVE (Codex L-20261120-2002): one EVAL and at
      // most JOIN_GRANT_CALLS inside it, in place of the plain four-command pipeline, inside the join's own request
      // (withinStore "join-ip"); a store whose erasure began writes nothing and sends no email.
      { file: "lib/store-join.ts", names: ["SAVE_GRANT_IF_LIVE", "JOIN_GRANT_CALLS", "withinStore(\"join-ip\""] },
      { file: "lib/vault.ts", names: ["for (let page = 0; page < VAULT_LIST_PAGES; page += 1)"] },
      // A waitlist's confirm press writes its entry back in WAIT_CONFIRM (#4268), one EVAL and WAIT_CONFIRM_CALLS inside it, and takes WAIT_CONFIRM_UNITS more of the store's requests before it writes (#4404).
      { file: "lib/waitlist.ts", names: ["WAIT_CONFIRM", "WAIT_CONFIRM_CALLS", "WAIT_CONFIRM_UNITS", "takePublicRequest(store, \"public\", Date.now(), WAIT_CONFIRM_UNITS)"] },
      // A join's place is written in WAIT_JOIN, fenced by the coming-soon mark (#4462, 16 November 2026; since the merge
      // of main of 18 November 2026, over main's exact join): one EVAL and at most WAIT_JOIN_CALLS inside it, a coming-soon
      // check more where the HSETNX of a new place or the HASH_SWAP_IF of a place asked again was, inside the join's own
      // request (withinStore "waitlist-ip").
      { file: "lib/waitlist.ts", names: ["WAIT_JOIN", "WAIT_JOIN_CALLS", "withinStore(\"waitlist-ip\""] },
      // A link of a sent email that goes through its redirect (124 [F2-EDIT-SENT-LINKS], 6 November 2026): one request, counted before the change is read.
      { file: "app/go/[handle]/[id]/[link]/route.ts", names: ["takePublicRequest(store, \"public\", Date.now(), SENT_LINK_REQUEST_UNITS)", "readSentLinks(id)"] },
      { file: "lib/sent-link-rules.ts", names: ["SENT_LINK_REQUEST_UNITS = 1"] },
      // A sign-up (a list, a waitlist, a free download) writes its contact only over the row it was decided from (consent audit of 9 November 2026; review of #3448), and an unsubscribe, a purchase noted, a link's token and a taken-back permission do the same: each worst case, a script counted as 1 plus the calls inside it, in tests/contacts-write-cost.test.ts.
      { file: "lib/contacts.ts", names: ["CONTACT_COMMANDS_MOST", "CONTACT_FENCED_WRITE_CALLS", "CONTACT_WRITE_CALLS"] },
    ],
    basis: "An affiliate's lead for a confirmed sign-up (lib/affiliate-leads.ts, 18 October 2026) takes one of the window's requests before it is written, and is not credited past them; its few commands stay inside a later page's, held in tests/affiliate-leads.test.ts. An affiliate's own page (lib/affiliate-page-admission.ts) and the store's map (lib/store-sitemap.ts) count what they would read first, with a few commands, and take that many of the window's requests before reading it (lib/public-read-rules.ts; affiliatePageRead, affiliateLoadRead and sitemapRead held in tests/plan-cost-registry.test.ts), so neither reads past the window; the affiliate program's book is worked out for all its affiliates at most every BOOK_FRESH_SECONDS and kept that long (lib/affiliate-book-snapshot.ts), the load that works it out paying for it in full outside its connection's share of the day, every other load paying for its own part. Every request of the window is counted, pages and public routes together, and the store rests at REQUESTS_PER_VISIT for each visit of its figure and EXTRA_REQUESTS more: the visits line already prices three pages a visit (tests/traffic-cost.ts), so the extra ones are priced here at a later page each (a review ceiling no public route passes), and every one at its count. A buyer's stamped copy or a PDF's preview kept in the store's storage measures the store first (a Blob and an R2 listing of at most MEASURE_LIST_PAGES pages each): STORAGE_MEASURE_UNITS of these requests, taken before it lists, refused without them (nothing is listed or kept); a store found without room is not measured again for NO_ROOM_NOTE_SECONDS by any of its copies or previews; and a copy stamped on the fly for a store without room (never the file unstamped) is held at flyHoldUnits before its original is read, the function's whole time, two processors' CPU and every byte read and sent, and settled at the work measured; refused, the buyer is asked to try again (lib/stamp-cost-rules.ts). The open cart's count of its limited products (513 [PF1], unit 3, 2 November 2026) adds at most MAX_CART reads, and asks the creator's Stripe account, which costs us nothing but the wait, only about a hold that ran out, at most MAX_CHECKS times a product; a hold settled, by being counted sold or let go, is not asked about again; a count that settles holds writes at most one HDEL and one STOCK_SELL a product whatever their number (STOCK_PAGE_SETTLE_COMMANDS_MOST, besides its read), and pages counting at the same time each pay their own inside their own request, the one that comes second counting nothing (Claude 5's MÉDIO on #4472; tests/stock-settle-pages.test.ts); a sale still written the old way (a field each) is read and counted, never written, by a page's count (Claude 7's MÉDIO on #4472; tests/stock-sell-cost.test.ts). A sign-up's contact is written only over the row it was decided from (lib/contacts.ts): without a race one round is at most CONTACT_COMMANDS_MOST.upsertRound commands (a script is one plus its CONTACT_WRITE_CALLS calls; a waitlist confirmation's, fenced by its link since #4268, plus its CONTACT_FENCED_WRITE_CALLS, the fence's PTTL and TIME more, and the round is priced at that dearer one), inside a later page's commands. A sign-up a public request pays for (the list's or the waitlist's confirmation): its first round with the read back of an answer in another shape is at most CONTACT_COMMANDS_MOST.upsertPublic, inside the later page's commands that request pays for; each round more, after a row changed meanwhile, first takes one public request of the store's (payRound, takePublicRequest), at most upsertRound commands inside it, or is not made and the sign-up is refused for the visitor to try again (Codex Z on #3448, 6751568157; held with contended runs in tests/contacts-write-cost.test.ts). A waitlist's confirm press (app/api/store/waitlist/confirm/route.ts) does more than its page's one request pays for when it writes: it reads the link and the store, then the link and the entry again, writes the entry back only while its link and the entry are still there (WAIT_CONFIRM, #4268: one EVAL and at most WAIT_CONFIRM_CALLS calls inside it) and signs the address up (upsertPublic), at most 26 commands measured against the page's 18; so before it writes anything it takes WAIT_CONFIRM_UNITS more of the store's public requests (takePublicRequest), or writes nothing and is refused, and the whole press, that request's own count included, stays inside the two it is paid by (held in tests/waitlist-confirm-cost.test.ts). An order's sign-up goes round up to three times (CONTACT_COMMANDS_MOST.upsert), inside its own line, order-contact-write. An unsubscribe (CONTACT_COMMANDS_MOST.unsubscribe), a purchase noted, the links' tokens (tokens(n)) and a taken-back permission are held the same way.",
  },
  {
    id: "page-readings",
    feature: "How a page was read: time on page, reading depth, the store page item by item (639 [GL7](25), 4 November 2026)",
    monthlyUsd: (tier) => readingsCost(REQUESTS_PER_VISIT * VISITS_INCLUDED[tier] + EXTRA_REQUESTS[tier]),
    sources: [
      { file: "lib/page-read.ts", names: ["readCeiling", "publicVisitLimit(requestLimitFor(store, now / 1000)) / READ_SAMPLE", "readSlot", "slots: pending + (readSlot(window.id, place) ? 1 : 0)", "if (!window || window.slots < 1", "window.slots -= 1;", "if (readingsFull(pass, now) || spentHere(pass.nonce, now)) return false;", "admitReading", "ADMIT_READING", "noteReadStore", "if n > tonumber(ARGV[1]) then"] },
      { file: "app/api/store/read/route.ts", names: ["if (readingsFull(pass)) return done();", "if (spentHere(pass.nonce)) return done();", "admitReading(pass)"] },
      { file: "lib/traffic.ts", names: ["noteReadStore(store.statsId, resting || store.suspended ? null : store, now, at)", "if (n <= limit) return { counted: \"all\", at: n - hold };"] },
    ],
    basis: "Readings have their own count in the store's window, apart from its public requests, so they never make its pages rest; it stops at one reading for every READ_SAMPLE requests the public pages may answer (readCeiling). The slot is reserved before a token is made (the review of #2571, 5 November 2026): a page gets a token only when its own request, counted by its page check, is the one place of its block of READ_SAMPLE drawn for readings (readSlot), and once for it, so a window's public requests carry at most its ceiling of tokens, every one priced here at readBeaconCost (tests/traffic-cost.ts, 10 commands at the worst, every billed command counted, the cost lane's CX-35; since Codex G's review of #2571 the mark and the count are one script, whose count's expiry is priced once a window), whether it is counted or refused, and none inside the visits line, with the window's ceiling mark once for each ceiling its tokens can carry (readCeilingMarksCost, #2571, the review at 5d245b24); held over a whole window, every page drawn, in tests/page-read-ceiling.test.ts. A token sent again costs no command on the server that spent it (spentHere) and, on another, its mark and one of the window's readings, after which that server asks nothing more of the window: sending one again anywhere, any number of times, stays inside the window's ceiling and one refusal a server (the review of #2571 at 59e575c0, tests/page-read-replay.test.ts).",
  },
  {
    id: "studio",
    feature: "The studio's own reads and writes: every page of it drawn (STUDIO_PAGE_UNITS each), every save and read, its refreshing; and the never-paused plan, cancel, delete and data-download requests (17 October 2026)",
    // And the beside pool's read, take and give-back on a product save while the store pays, priced on every studio
    // request (besideSaveUsd; TAKE_DATA's inner commands, as Upstash bills them).
    monthlyUsd: (tier) => figureCost(STORE_ALLOWANCES[tier], "studio") + ESSENTIAL_PER_DAY * DAY_WINDOWS * request("heavy", 40, 200_000) + PAUSED_PER_DAY * DAY_WINDOWS * request("light", 8) + besideSaveUsd(tier) + aboutFenceUsd(tier) + newFeedFenceUsd(tier) + teamLogFenceUsd(tier) + thanksNoteFenceUsd(tier),
    sources: [
      // A product's long description written fenced by the store's erasure (aboutFenceUsd).
      { file: "lib/product-about-live.ts", names: ["ABOUT_FENCE_EXTRA_COMMANDS", "ABOUT_WRITE_IF_STORE_LIVE"] },
      // Goal save/removal: EVAL plus EXISTS, HEXISTS and one SET or DEL; four billed commands inside the studio request.
      { file: "lib/sales-goal.ts", names: ["SALES_GOAL_WRITE_COMMANDS"] },
      { file: "lib/store-allowance-rules.ts", names: ["STORE_ALLOWANCES", "studio"] },
      { file: "lib/studio-allowance-rules.ts", names: ["STUDIO_PAGE_UNITS", "ESSENTIAL_PER_DAY", "ESSENTIAL_NEEDS"] },
      { file: "lib/store-data.ts", names: ["BESIDE_SAVE_COMMANDS", "poolTakeCommands"] },
      // A new calendar's first reading, fenced on the settings (newFeedFenceUsd).
      { file: "lib/calendar-sync.ts", names: ["NEW_FEED_READING_FENCE_COMMANDS", "KEEP_NEW_FEED_READING"] },
      { file: "lib/studio-route.ts", names: ["countStudio", "studio-essential"] },
      // Many sales at once (767 [STN14] unit 4): one studio request for each order asked, taken before any counter or send (review of #3543).
      { file: "app/api/store/sales-bulk/route.ts", names: ["countStudio(store, null, extra)", "asked.references.length - 1"] },
      // Contact paste admits its complete command/transfer work before any contact read or atomic import write; same studio figure, no extra allowance.
      { file: "lib/contact-import-rules.ts", names: ["CONTACT_IMPORT_WORK", "pastedContactWork"] },
      // A team's host addresses/hours: EVAL + GET + HEXISTS + HSET, before any successful save response.
      { file: "lib/team-booking.ts", names: ["TEAM_WRITE_MAX_COMMANDS", "WRITE_TEAM_IF_LIVE", "writeTeam"] },
      // The activity log's fence, priced on every studio request (teamLogFenceUsd).
      { file: "lib/team.ts", names: ["TEAM_LOG_COMMANDS", "TEAM_LOG_FENCE_COMMANDS", "KEEP_LOG_IF_LIVE"] },
      { file: "lib/studio-route.ts", names: ["logTeam(access.store.sid"] },
      // An after-payment thanks note kept only while its store is live, priced on every studio request (thanksNoteFenceUsd).
      { file: "lib/live-fence.ts", names: ["KEEP_IF_STORE_LIVE", "STORE_KEEP_LIVE_COMMANDS", "keepIfStoreLive"] },
      { file: "lib/thanks-note-store.ts", names: ["keepIfStoreLive(await storeLiveFence(room)"] },
      // A product's removal admits its ordinary request and WAITLIST_DROP_UNITS together before anything goes, for its
      // waitlist's hold and drop (or its drop finished when asked again): at most WAITLIST_DROP_COMMANDS commands and
      // WAITLIST_DROP_BYTES bytes inside the additional unit (#4462; tests/waitlist-removed-drop-pending.test.ts).
      { file: "lib/waitlist.ts", names: ["WAITLIST_DROP_UNITS", "WAITLIST_DROP_COMMANDS", "WAITLIST_DROP_BYTES", "holdWaitlistDrop", "finishWaitlistDrop"] },
      { file: "app/api/store/product/route.ts", names: ["1 + WAITLIST_DROP_UNITS"] },
      // A person's erasure reads the store's waitlist marks (two SCARD and two SMEMBERS, in ERASE_FIXED_COMMANDS) and
      // counts each mark read (ERASE_PER.waitlists), capped at MAX_WAITLIST_MARKS; paid with the rest of the erasure.
      { file: "lib/erasure-rules.ts", names: ["ERASE_FIXED_COMMANDS = 576", "waitlists: [3, 1_000]"] },
      { file: "lib/waitlist.ts", names: ["MAX_WAITLIST_MARKS", "waitlistMarks"] },
      { file: "lib/person-erasure.ts", names: ["waitlists: scope.waitlistMarks ?? 0"] },
      // An active store may clear its assistant notes repeatedly: settings admission takes one studio request first.
      { file: "app/api/store/assistant-memory/route.ts", names: ["guardStoreWrite", "forgetMemory"] },
      { file: "lib/assistant-memory-store.ts", names: ["MEMORY_FORGET_COMMANDS"] },
      // The health copy checks the erasure prints atomically with its write (EVAL + HMGET + SET, two commands over SET).
      // A snapshot with no list id reads its list fresh first (listForNaming): the record read again and, for a store
      // with no list, the day's try mark (SET NX, LIST_TRY_COMMANDS), whether or not the try is its own (Claude 3's
      // LOW on #4944); the list's making itself is priced once a day in the store-readings line.
      { file: "lib/member-health.ts", names: ["memberHealth", "keepUnlessErased", "listForNaming", "LIST_TRY_COMMANDS"] },
      // A Search Console page's delayed cache write is fenced on the store's own key and its erasure in one step:
      // EVAL + EXISTS + HEXISTS + SET, three billed commands over its former SET, within the studio request that opened it.
      { file: "lib/search-console.ts", names: ["storeSearches", "KEEP_SEARCHES_IF_LIVE"] },
      // A deal entering a stage takes one more studio request before the workflow its stage starts is checked (17 October 2026).
      { file: "lib/deal-stage-trigger.ts", names: ["STAGE_TRIGGER_UNITS", "countStudio(store, null, STAGE_TRIGGER_UNITS)"] },
      // A store that kept tasks about people before their count has every task read once to make it, after tasksRecountUnits studio requests are taken (review of #1959, 4 November 2026).
      { file: "lib/crm.ts", names: ["TASKS_RECOUNT_UNITS", "tasksRecountUnits", "TASK_COUNT_FIELD"] },
      // A field saved from the studio is counted as CRM_VALUE_SAVE_UNITS studio requests, the second taken before anything is
      // read (C3-125, 4 November 2026; tests/plan-cost-registry.ts, CRM_VALUE_SAVE).
      { file: "lib/crm.ts", names: ["CRM_VALUE_SAVE_UNITS", "CRM_VALUE_SAVE_TRIPS", "CRM_VALUE_SAVE_COMMANDS", "CRM_VALUE_SAVE_BYTES", "CRM_VALUE_SCRIPT_CALLS"] },
      { file: "app/api/store/crm/route.ts", names: ["body.action === \"value\" ? CRM_VALUE_SAVE_UNITS : 1"] },
      { file: "lib/store-request.ts", names: ["typeof units === \"function\" ? units(body) : units"] },
      // A campaign landing's save checks its words against up to AD_REVIEWS of the product's reviews: AD_CONTEXT_UNITS studio requests first, at the reviews' heaviest, refused without reading (Claude 5's review of #1950; tests/ad-context-cost.test.ts holds the bytes).
      { file: "lib/ad-context.ts", names: ["AD_REVIEWS", "AD_REVIEW_BYTES", "STUDIO_REQUEST_BYTES", "AD_CONTEXT_UNITS"] },
      // And the product's page it reads, measured first (keptPageBytes) and read no further (readPageWithin), counted at pageReadUnits in the save and the list (Claude 5's return on #1950; tests/campaign-landing-page-cost.test.ts).
      { file: "lib/ad-context.ts", names: ["pageReadUnits"] },
      { file: "lib/sales-page-store.ts", names: ["keptPageBytes", "readPageWithin", "PageGrown"] },
      { file: "app/api/store/campaign-landing/route.ts", names: ["countStudio(store, null, AD_CONTEXT_UNITS + pageReadUnits(bytes))", "countStudio(store, null, pageReadUnits(bytes))"] },
      // The agenda of everyone's tasks reads every task: tasksRecountUnits(people) studio requests first, refused without reading (review of f6bd3d1f4, M1).
      { file: "app/api/store/person-tasks/route.ts", names: ["countStudio(store, null, units)", "TasksRecountRefused", "countStudio(store, null, tasksRecountUnits(people))", "taskPeople(store.statsId)"] },
      // Explaining a funnel check reads that funnel's checks again: FUNNEL_EXPLAIN_READ_UNITS more studio requests first, a studio page's in all (26 [E9]).
      { file: "lib/funnel-explain.ts", names: ["FUNNEL_EXPLAIN_READ_UNITS", "STUDIO_PAGE_UNITS - 1"] },
      { file: "app/api/store/funnel-explain/route.ts", names: ["countStudio(store, null, FUNNEL_EXPLAIN_READ_UNITS)", "readFunnelChecks"] },
      // Marktmorgen Path reading its store's money and counts again takes PATH_READ_UNITS studio requests first, at most once every PATH_MONEY_SECONDS (18 October 2026).
      { file: "lib/path.ts", names: ["PATH_READ_UNITS", "countStudio(store, null, units)"] },
      // A reading of the affiliate book not counted ahead (the studio's page, its spreadsheet, the payout file, the PayPal press, payday,
      // the PayPal settling) takes KEPT_INVOICES_STUDIO_UNITS studio requests before it reads and writes back the kept invoices,
      // priced in tests/affiliate-kept-invoices-counted.test.ts; refused, it reads none and nothing is paid (Claude 7's MEDIUM on #3378).
      { file: "lib/api-read-rules.ts", names: ["KEPT_INVOICES_STUDIO_UNITS"] },
      { file: "lib/affiliates.ts", names: ["takeAllowance(store, \"studio\", KEPT_INVOICES_STUDIO_UNITS)", "keptPaid"] },
      // A reading of PayPal asked for by a view or a press takes paypalReadingUnits studio requests before PayPal is asked,
      // and ends its calls inside PAYPAL_READING_MS of a 60 s function; refused, it reads nothing (C5-20261121-1459-PAYPAL-READING).
      { file: "lib/paypal-payouts.ts", names: ["paypalReadingUnits", "PAYPAL_READING_BASE_UNITS", "PAYPAL_READING_MS", "takeAllowance(store, \"studio\", paypalReadingUnits(open.size, lines))"] },
      // The daily job's try of a batch whose answer is not known reads the whole affiliate book: unknownRetryUnits studio
      // requests first, at the programme's size; not counted or no room, nothing is read or sent (unit #96).
      { file: "lib/paypal-payouts.ts", names: ["unknownRetryUnits", "UNKNOWN_RETRY_BASE_UNITS", "takeAllowance(store, \"studio\", unknownRetryUnits(sizes))"] },
      { file: "app/studio/affiliates/page.tsx", names: ["export const maxDuration = 60", "settlePayPal(store, { paced: true })"] },
      { file: "app/api/store/affiliates/paypal/route.ts", names: ["export const maxDuration = 60", "settlePayPal(store, { press: true })"] },
      // The invoices of a store's own plan take one billing request of the day (the essential counter) before Stripe is asked, none without a plan subscription (601 [KB22] U5).
      { file: "lib/plan-invoices.ts", names: ["PLAN_INVOICES_PER_DAY", "PLAN_INVOICES_SHOWN", "takeEssentialBelow(store, PLAN_INVOICES_PER_DAY)", "await take()"] },
      { file: "lib/studio-route.ts", names: ["takeEssential", "takeEssentialBelow", 'essentialTakeBelow("studio-essential", store.sid || store.handle, Math.min(below, ESSENTIAL_PER_DAY), 86_400)'] },
      { file: "lib/path-atomic.ts", names: ["WRITE_PATH", "FORGET_PATH", "PATH_DATA_CHANGE"] },
      { file: "lib/path-growth-facts.ts", names: ["PATH_GROWTH_READ_UNITS", "PATH_GROWTH_PRODUCTS", "PATH_GROWTH_CAMPAIGNS", "PATH_GROWTH_REVIEWS", "await charge(PATH_GROWTH_READ_UNITS)"] },
      { file: "lib/path-board-rules.ts", names: ["PATH_BOARD_ROOM_BYTES", "PATH_BOARD_ROWS", "PATH_BOARD_JOIN_UNITS"] },
      { file: "app/api/store/path/route.ts", names: ["PATH_BOARD_JOIN_UNITS", "board_leave", "delete"] },
      { file: "components/path-missions.tsx", names: ["PathMissions"] },
      { file: "lib/path-campaign.ts", names: ["pathCampaign"] },
      { file: "lib/path-checkout.ts", names: ["pathCheckoutNotice"] },
      { file: "components/path-studio-reminder.tsx", names: ["readStudioPathInvitation", "PathStudioReminder"] },
      { file: "lib/path-studio-reminder.ts", names: ["readPath", "readStudioPathInvitation"] },
      { file: "lib/path-reminder-rules.ts", names: ["PATH_REMINDER_UNITS"] },
      { file: "lib/path-reminder.ts", names: ["sendPathReminder", "PATH_REMINDER_UNITS"] },
      { file: "lib/path-facts.ts", names: ["PATH_SALE_PAGES", "PATH_REFUND_PAGES", "PATH_MONEY_SECONDS"] },
      { file: "app/studio/paused/page.tsx", names: [`SHOWN_PER_DAY = ${PAUSED_PER_DAY};`, "studio-paused"] },
      // A removed membership's invitations from an import: a page of the store's invitations per studio request, paid first.
      // The first is taken before the removal, where the membership is noted among those whose invitations wait to be deleted
      // (Claude 3, MEDIUM on #3473): the note's SISMEMBER, SCARD and SADD, then the mark, the count, the first page and the
      // note's SREM, ten commands at the most in that one request (UNIT_COST.studio's twenty), and a page at its heaviest within its 50,000 bytes (INVITE_READ_BYTES_MAX, INVITE_DROP_BYTES_MAX, held by tests/move-invites-page-bytes.test.ts); the requests for the most the scan can answer (the store's invitations counted by HLEN, INVITES_PER_UNIT a request) are taken before the first HSCAN, never after it (Codex G on #4831), and an answer past that count pays the rest before anything on it is deleted.
      { file: "app/api/store/product/route.ts", names: ["countStudio(guarded.store, null, units)"] },
      { file: "lib/move-members.ts", names: ["INVITES_PER_UNIT = 22;", "if (extra > 0 && !(await pay(extra))) throw new InvitesUnpaidError();", "if (!(await pay(1))) throw new InvitesUnpaidError();", "if (!firstPaid && !(await pay(1))) throw new InvitesUnpaidError();", "if (covered > 1 && !(await pay(covered - 1))) throw new InvitesUnpaidError();", "PENDING_MAX = 20;"] },
      { file: "app/api/store/product/route.ts", names: ["await notePendingInvites(guarded.store, id, pay);", "await dropProductInvites(removed.store, id, pay, !!before)"] },
      // A discount code scheduled ahead (511 [CK3]) takes SCHEDULE_UNITS more studio requests before Stripe is asked, one for each try the
      // five-minute job may make to switch it on, and since #4522 one for each of the STOP_TRIES runs that may switch it off when the last
      // try left it live (each run at most two calls to the creator's Stripe account, which bills none, and a few commands),
      // and one for each try of the email that it failed (unit 2: a few commands; the email itself from the store's email figure, EMAIL_SITES).
      { file: "app/api/store/discount/route.ts", names: ["countStudio(store, null, SCHEDULE_UNITS)"] },
      { file: "lib/discount-schedule-rules.ts", names: ["SCHEDULE_UNITS = ACTIVATION_TRIES + STOP_TRIES + NOTICE_TRIES", "STOP_TRIES = 3", "NOTICE_TRIES = 3", "MAX_SCHEDULED_CODES", "NOTICE_RETRY_SECONDS"] },
      // The terminal notice handoff is six commands including EVAL and its five calls. Failed enqueue work
      // spends the same NOTICE_TRIES counter before ZADD can fail; successful handoff restores that reservation
      // before tellOne counts its actual send. No fourth notice phase or unpaid indefinite repair is added.
      { file: "lib/discount-schedule.ts", names: ["FAIL_AND_TELL", "notices: entry.notices + 1", "entry.notices < NOTICE_TRIES"] },
      { file: "app/api/cron/imports/route.ts", names: ["activateScheduledCodes("] },
      // A delivery check (479 [SB2], unit 2) takes DELIVERY_CHECK_UNITS studio requests before the product is read and
      // anything it hands over is asked for; tests/delivery-check.test.ts holds them over the check at its worst.
      { file: "app/api/store/delivery-check/route.ts", names: ["countStudio(store, null, DELIVERY_CHECK_UNITS)"] },
      { file: "lib/delivery-check-rules.ts", names: ["DELIVERY_CHECK_UNITS", "MAX_DELIVERY_ITEMS", "DELIVERY_ITEM_MS", "ADDRESS_READ_BYTES"] },
      // The totals of every store take a page of each other store's studio, as the Terms say (C4-4, owner's decision of 4 November 2026, C4-18).
      { file: "app/studio/totals/page.tsx", names: ["countStudio(store, null, STUDIO_PAGE_UNITS)"] },
      // The studio's one search box (766 [STN13]): STUDIO_SEARCH_UNITS studio requests taken before its one exact read of every product's card (readCardsExact, never filled in from the products' records), with the store's minute and day counters (two commands each) inside them, counted first so a search they refuse takes none; tests/stn13-studio-search.test.ts holds the dearest search, MAX_PRODUCTS cards, under them.
      { file: "app/api/store/studio-search/route.ts", names: ["countStudio(access.store, null, STUDIO_SEARCH_UNITS)", "studio-search", "studio-search-day"] },
      { file: "lib/studio-allowance-rules.ts", names: ["STUDIO_SEARCH_UNITS"] },
      { file: "lib/studio-search-rules.ts", names: ["SEARCHES_PER_MINUTE", "SEARCHES_PER_DAY"] },
      { file: "lib/catalog.ts", names: ["readCardsExact"] },
      // A list file or the buyers audience holds the units of each read before it is made and counts every byte it moved (R31, reviews of #3354).
      { file: "lib/list-download.ts", names: ["listDownloadHeld", "listDownloadUnits", "listPageMost", "jsonBytes", "holdStudio(store, units)", "holdStudio(store, need - holding)"] },
      { file: "lib/contacts.ts", names: ["CONTACT_READ_BYTES", "LIST_PAGE_READ_BYTES", "read: ListRead = plainRead"] },
      { file: "lib/free.ts", names: ["readFieldsWhole(store.statsId)", "valuesOf(statsId, fields", "through: ListRead = plainRead"] },
      { file: "lib/crm.ts", names: ["valueReadBytes", "\"HMGET\""] },
      { file: "app/api/store/leads/route.ts", names: ["holdListDownload(store)", "held.read", "held.send", "held.settle"] },
      { file: "app/api/store/audience/route.ts", names: ["holdListDownload(store)", "held.read", "held.send", "held.settle"] },
      // A workflow's history (639 [GL7](19)): listing its versions, putting one back (and each try again) and the save that keeps one measure what they move
      // in Redis and take that many studio requests at UNIT_COST.studio's 50 KB before any of it is read; an ordinary save keeps a version at most once a
      // pause of edits, so an autosave inside it reads no versions (Claude 5 on #1927, coordinator's decision B; held in tests/flow-history-cost.test.ts).
      { file: "lib/flow-versions-rules.ts", names: ["FLOW_VERSION_PAUSE_SECONDS = 600", "STUDIO_REQUEST_BYTES = 50_000", "FLOW_HISTORY_OVERHEAD_BYTES", "flowHistoryUnits", "listVersionsBytes", "restoreTryBytes", "restoreBytes", "keepVersionBytes"] },
      { file: "lib/flow-versions.ts", names: ["FLOW_HISTORY_SIZE", "payFlowHistory", "countStudio(store, null, flowHistoryUnits(bytes))", "keepFlowVersionOnce", "\"NX\", \"EX\", FLOW_VERSION_PAUSE_SECONDS"] },
      { file: "lib/flows.ts", names: ["keepFlowVersionOnce(store, store.listId, flows[at], flow)", "payFlowHistory(store, restoreBytes(", "payFlowHistory(store, restoreTryBytes(", "opts.again", "redis.sha1hex(now)"] },
      { file: "app/api/store/mail/route.ts", names: ["payFlowHistory(store, listVersionsBytes(", "FlowHistoryNotPaid"] },
    ],
    basis: "A list file or the buyers audience, which walks the whole list, takes from the figure the units of its commands and of every byte it reads and sends (lib/list-download.ts): each read held before it is made at the most it can answer with (a page of the list at the whole list as counted, the store's fields' values for the page's people at their longest), counted at what it moved, and the file held before it is sent; a read the figure has not the units for is never made, and what was held and not used is given back. Its fields' values are read for the people in the file only, never the whole of a field's values. Once a plan has ended it takes ENDED_LIST_DOWNLOADS of its own instead, priced in the line closure. Every studio request of the window at the studio shape; a page drawn takes STUDIO_PAGE_UNITS of them, more than a heavy read costs (held below). Past the figure the studio shows one page, drawn at most PAUSED_PER_DAY times a day; changing or canceling the plan, deleting the store and downloading its sales take a small daily figure instead. What a page reads of the store's numbers past that is the store's own readings (line store-readings), never more of these.",
  },
  {
    id: "store-readings",
    feature: "A store's readings of its own numbers (visits, sales, memberships), from its counts and its Stripe account, kept for the pages that show them (C4-4; owner's decision of 4 November 2026, inbox C4-18)",
    monthlyUsd: (tier) =>
      // The heavy readings (sales) at their shape, the rest at the dearest light one. A product update's search for its
      // buyers is counted in the studio's requests (lib/product-updates.ts, updateReadUnits), not here.
      DAY_WINDOWS * (HEAVY_READINGS_PER_DAY * readShapeCost(SALES_READ_SHAPE)
        + (STORE_READINGS_PER_DAY - HEAVY_READINGS_PER_DAY) * Math.max(readShapeCost(STATS_READ_SHAPE), readShapeCost(MEMBERS_READ_SHAPE)))
      + (STORE_ALLOWANCES[tier].studio / STUDIO_PAGE_UNITS) * readShapeCost(KEPT_READINGS_SHAPE)
      + READING_KINDS.length * READING_COPY_MAX_BYTES * DB_BYTE_MONTH * (READING_KEEP_SECONDS / (30 * 86_400))
      // A store from before lists: its one try a UTC day to be given one (lib/store-readings.ts, listForNaming), shared
      // by its sales readings and its calendar feed (one mark), at its worst every day (review of 2c1af02e0).
      + DAY_WINDOWS * readShapeCost(LIST_MADE_SHAPE),
    sources: [
      { file: "lib/store-reading-rules.ts", names: ["STORE_READINGS_PER_DAY", "HEAVY_READINGS_PER_DAY", "READING_FRESH_SECONDS"] },
      { file: "lib/store-readings.ts", names: ["READING_KEEP_SECONDS", "READING_COPY_MAX_BYTES", "takeStoreReading", "readingsLeft", "keptReading", "READING_KINDS", "HEAVY_KINDS", "listForNaming", "listTryKey"] },
      // 426 [BX2]: the twelve months of earnings are one of the day's heavy readings, within SALES_READ_SHAPE, kept as the fourth kind (tests/bx2-u2-year-read.test.ts).
      { file: "lib/earnings-read.ts", names: ["readEarningsYear", 'keptReading(store, "earnings"', "EARNINGS_STRIPE_PAGES", "EARNINGS_PAYPAL_SALES", "EARNINGS_PAYPAL_REFUNDS"] },
      { file: "app/api/store/calendar/[token]/route.ts", names: ["listForNaming(store)"] },
      { file: "lib/read-ceilings.ts", names: ["LIST_MADE_SHAPE", "STORE_LOCK_TRIES"] },
      { file: "app/studio/page.tsx", names: ["keptStats(current, undefined, freshNumbers)", "keptSales(current, undefined, freshNumbers)", "readingsLeft(current)"] },
      { file: "app/studio/totals/page.tsx", names: ["keptNumbers(store)", "keptMembers(store)"] },
      { file: "lib/read-ceilings.ts", names: ["STATS_READ_SHAPE", "SALES_READ_SHAPE", "MEMBERS_READ_SHAPE", "STORE_READING_SHAPES", "KEPT_READINGS_SHAPE"] },
    ],
    basis: "Every reading of every UTC day of the window, each counted before it is read: HEAVY_READINGS_PER_DAY of the store's sales from Stripe and PayPal (its recent sales or its twelve months of earnings, each within SALES_READ_SHAPE and counted as one of them), the rest of STORE_READINGS_PER_DAY at the dearer of its visits and its memberships (STORE_READING_SHAPES); what a studio page reads of the kept readings (up to three, READING_COPY_MAX_BYTES each) and of the day's counts (two) for every page the studio figure allows; and the readings kept a day, one of each of READING_KINDS (four since the earnings). The page itself is the studio's STUDIO_PAGE_UNITS, as the Terms say.",
  },
  {
    id: "calendar-feed",
    feature: "The private booking calendar a creator subscribes to (/api/store/calendar/<token>.ics): every answer from the last good copy, and the copy made again (C4-4, 4 November 2026)",
    monthlyUsd: () =>
      DAY_WINDOWS * (CALENDAR_BUILDS_PER_DAY + CALENDAR_CREDITS_PER_DAY) * readShapeCost(CALENDAR_BUILD_SHAPE)
      + (UTC_DAYS * 24 + 1) * CALENDAR_POLLS_PER_HOUR * readShapeCost(CALENDAR_POLL_SHAPE)
      + (UTC_DAYS * 24 + 1) * CALENDAR_REFUSED_PRICED_PER_HOUR * readShapeCost(CALENDAR_REFUSED_SHAPE)
      + CALENDAR_FILE_BYTES * DB_BYTE_MONTH * (CALENDAR_COPY_SECONDS / (30 * 86_400)),
    sources: [
      { file: "lib/calendar-sync.ts", names: ["bookedCalendarFeed", "CALENDAR_BUILDS_PER_DAY", "CALENDAR_CREDITS_PER_DAY", "CALENDAR_POLLS_PER_HOUR", "CALENDAR_REFRESH_SECONDS", "CALENDAR_COPY_SECONDS", "CALENDAR_MAX_EVENTS", "keptSlots", "takeCounted(", "withinPace("] },
      { file: "lib/call-records.ts", names: ["bookingsChangedKey", "bookingCreditsKey", "changedCommands(callsId"] },
      { file: "app/api/store/calendar/[token]/route.ts", names: ["bookedCalendarFeed(owner"] },
      { file: "lib/read-ceilings.ts", names: ["CALENDAR_POLL_SHAPE", "CALENDAR_BUILD_SHAPE", "CALENDAR_FILE_BYTES", "CALENDAR_REFUSED_SHAPE", "CALENDAR_REFUSED_PRICED_PER_HOUR", "moveReads(calls) + roomReads(calls)", "listingReads(listings)"] },
      // Every call listing read LISTINGS_PER_MGET at one MGET (calendar-feed room, option B, 10 November 2026).
      { file: "lib/catalog-rules.ts", names: ["LISTINGS_PER_MGET", "listingReads"] },
      { file: "lib/catalog.ts", names: ['["MGET", ...lot]', "UnknownReplyError(\"a store's product records\")"] },
      // Each booking's room read in shared MGETs, its moves too (calendar-feed room, 10 November 2026).
      { file: "lib/call-rooms.ts", names: ["ROOM_KEYS_PER_MGET", "ROOM_KEYS_PER_BOOKING", "roomReads", '["MGET", ...lot]', "UnknownReplyError(\"the bookings' rooms\")"] },
      { file: "lib/call-moves-read.ts", names: ["moveReads", "MOVES_PER_MGET"] },
      { file: "lib/calendar-limits.ts", names: ["CALENDAR_REFUSED_PER_HOUR", "CALENDAR_RETRIES_PER_DAY"] },
      { file: "lib/calendar-sync.ts", names: ["calendarAttemptsKey"] },
      { file: "lib/calendar-sync.ts", names: ["stopFeedToken"] },
      { file: "lib/store.ts", names: ["handleLeadsToStore", "storeHandleKey"] },
      { file: "app/api/store/stores/route.ts", names: ["forgetStoreCalendar(result.store.statsId)"] },
    ],
    basis: "A store's feed answers its calendar app from the last good copy of the file, at most CALENDAR_POLLS_PER_HOUR times in any sixty minutes (a sliding hour), counted before the copy is read (each a CALENDAR_POLL_SHAPE: the token, its settings, the pace and the copy, the copy sent); the file is made again only after a booking was made, moved or let go, or once the copy is CALENDAR_REFRESH_SECONDS old, at most CALENDAR_BUILDS_PER_DAY times a UTC day and once more for each booking made, moved or let go that day up to CALENDAR_CREDITS_PER_DAY (its credits, given where the change is marked), counted before it is made (each a CALENDAR_BUILD_SHAPE: the store, five Stripe pages, every call listing, the bookings' moves and rooms, all read in shared MGETs and each room made, the copy kept); the copy itself kept CALENDAR_COPY_SECONDS at its largest. One feed a store (a new address replaces the old). Refused answers past the pace read only the token, its settings and the pace, and are counted (CALENDAR_REFUSED_SHAPE); every one the address may get in an hour before it stops, and the stop, are priced (CALENDAR_REFUSED_PRICED_PER_HOUR, lib/calendar-sync.ts CALENDAR_REFUSED_PER_HOUR). Past that the address is let go (its token deleted, the studio showing a new one and why), so what still asks it is an unknown address, answered from the token's one read like any address that leads nowhere. A store deleted or closed is refused with the copy's own read (its handle let go, or leading to another store: a tombstone in the copy's place), and a deleted store's feed is forgotten at its deletion (forgetStoreCalendar). None of it is the studio's requests: an app asking on its own must never spend a figure the creator sees. A making that failed (Stripe did not answer) is given back CALENDAR_RETRIES_PER_DAY a day (inbox C4-53), inside the same priced figure: every try of the day, made or failed, is one of CALENDAR_BUILDS_PER_DAY + CALENDAR_CREDITS_PER_DAY (calendarAttemptsKey), so no failure is unpriced.",
  },
  {
    id: "campaign-landing-erasure-fence",
    feature: "Campaign mutations refuse store erasure before changing either the text or its room",
    monthlyUsd: (tier) => campaignLandingFenceCost(STORE_ALLOWANCES[tier]),
    sources: [
      { file: "lib/campaign-landing-store.ts", names: ["LANDINGS_FENCE_COMMANDS", "WRITE_LANDINGS", "storeIdCommand", "erasingField"] },
      { file: "lib/store-allowance-rules.ts", names: ["STORE_ALLOWANCES", "NON_PAYING_ALLOWANCES"] },
      { file: "app/api/store/campaign-landing/route.ts", names: ["guardStoreWrite"] },
    ],
    basis: "In addition to the existing studio request, every studio unit funds six internal commands (EXISTS and HEXISTS on each of three compare-and-swap attempts) and 4096 wire bytes. No extra round trip. The trial uses the same per-unit surcharge in nonPayingWorst; free-share carries its share. Prices and visible allowances do not change.",
  },
  {
    id: "api-hook-access-writes",
    feature: "Adding and removing a webhook endpoint and taking back a product through the API, beyond the one API request each takes (#5010 row 150)",
    // Every API request of the month as the dearest of the three (the most it can be).
    monthlyUsd: (tier) => STORE_ALLOWANCES[tier].api * API_HOOK_ACCESS_EXTRA_COMMANDS * COMMAND,
    sources: [
      { file: "app/api/v1/hooks/route.ts", names: ["addEndpoint(writer.store", "removeEndpoint(writer.store, id, false)", "webhooksView(writer.store, { log: false })"] },
      { file: "app/api/v1/access/route.ts", names: ["takeAccess(writer.store, body)"] },
    ],
    basis: "Each of the three takes one unit of the store's API figure, as every API request does, and sends more commands than the unit's 20 and TAKE_COMMANDS: the webhook settings are written by a compare-and-set script and read back, and a gift is read before it is taken back, each script billed as Upstash bills it (one, and every redis.call written in it). The excess of the dearest, API_HOOK_ACCESS_EXTRA_COMMANDS, measured through the real routes at their dearest (the last of MAX_ENDPOINTS endpoints added, one removed from a full list, a gift taken back), with the webhook settings' write losing the race to another write on every try but the last, and on every try (lib/webhooks.ts CONFIG_WRITE_TRIES; Claude 4 3Kc's MEDIUM on #5249), in tests/api-hook-access-writes-cost.test.ts, is priced on every API request of the plan's month, the most it can be. Nothing the customer reads changes: the terms, the pricing page and the developers' page still say only a contact added or a product given counts as API_WRITE_UNITS.",
  },
  {
    id: "creator-card-erasure-fence",
    feature: "Business-card saves and removals refuse a store that is erasing, moved or gone before changing the card or its room",
    monthlyUsd: (tier) => creatorCardFenceCost(STORE_ALLOWANCES[tier]),
    sources: [
      { file: "lib/creator-card.ts", names: ["CARD_FENCE_COMMANDS", "CARD_LIVE", "SAVE_CARD", "DROP_CARD"] },
      { file: "lib/store-live-cache.ts", names: ["storeLiveFence"] },
      { file: "app/api/store/creator-card/route.ts", names: ["guardStoreWrite", "await storeLiveFence(store)"] },
    ],
    basis: "In addition to the existing studio request, every studio unit funds the card fence's two inner commands (HGET of the erasing field, GET of the store's id key or, for a store from before ids, its record) and 2048 wire bytes for the keys, ref and longer script. No extra round trip: the fence is inside the card's own script (Codex L-20261121-0150). The trial uses the same per-unit surcharge in nonPayingWorst; free-share carries its share. Prices and visible allowances do not change.",
  },
  {
    id: "rest-api",
    feature: "The REST API: every request with one of the store's keys, a contact added or a product given as API_WRITE_UNITS of them (17 October 2026)",
    monthlyUsd: (tier) => figureCost(STORE_ALLOWANCES[tier], "api"),
    sources: [
      { file: "lib/store-allowance-rules.ts", names: ["STORE_ALLOWANCES", "API_WRITE_UNITS"] },
      { file: "lib/api-guard.ts", names: ["takeAllowance", "API_RATE"] },
      { file: "lib/api-write.ts", names: ["ADDS_PER_DAY", "GIVES_PER_DAY", "monthly_limit", "notDeleted", "grantUnlessErased"] },
      // A course's students, the affiliates and the bookings take further requests for what they read, before reading it (4 November 2026).
      { file: "lib/api-read-rules.ts", names: ["API_UNIT_COMMANDS", "API_UNIT_BYTES", "API_UNIT_SENT_BYTES", "API_UNIT_STRIPE_PAGES", "API_UNIT_ROUND_TRIPS", "studentsPageWork", "bookWork", "bookingsWork"] },
      { file: "lib/api-read.ts", names: ["studentPage", "chargeBook", "bookingsWork"] },
      { file: "lib/call-moves-read.ts", names: ["MOVES_PER_MGET", "MOVE_BYTES", "MOVE_KEY_BYTES", "moveReads"] },
      { file: "lib/mcp-tools.ts", names: ["chargeBook"] },
      { file: "app/api/v1/sales/route.ts", names: ["takeMoreApi(store, API_SALES_UNITS - 1)"] },
      { file: "lib/api-sales.ts", names: ["charge(apiReadUnits(listingsWork(listingsToRead(store, wanted))), API_SALES_UNITS - 1)"] },
      { file: "lib/store-allowance-rules.ts", names: ["API_SALES_UNITS"] },
      { file: "lib/api-sales.ts", names: ["SALES_PAGE", "SALES_TITLE_IDS", "SALE_TEXT_LIMITS", "cutText"] },
    ],
    basis: "The plan's API requests at a light request each; a write takes API_WRITE_UNITS of them, more than a write costs, and a page of sales API_SALES_UNITS, more than API_SALES_READ, and the listings it reads for titles as further requests (held below). A reading that reads more than a page (a course's students, the affiliates, the bookings) takes further requests for its work before it reads, each priced above what it pays for at every size (apiReadCost, held below); refused, nothing more is read. The per-minute and daily limits only spread them. A product given reads who was deleted from the store before (one HMGET), once more in the script that writes it (its EVAL and one HMGET, the same HSETNX) and, when it emails, once more before sending (one HMGET): inside the units a write takes.",
  },
  {
    id: "inbox",
    feature: "The inbox: visitors' chats and messages, contact forms filed (17 October 2026)",
    monthlyUsd: (tier) => figureCost(STORE_ALLOWANCES[tier], "inbox") + CONTACT_LIVE_MONTH,
    sources: [
      { file: "lib/store-allowance-rules.ts", names: ["STORE_ALLOWANCES", "inbox"] },
      { file: "lib/inbox.ts", names: ["takeAllowance", "INBOX_OPEN_FENCE_COMMANDS", "CONTACT_LIVE_COMMANDS", "INBOX_LIVE_BYTES", "INBOX_OPEN_WRITE", "INBOX_STORE_LIVE"] },
      { file: "lib/store-contact.ts", names: ["MAX_PER_DAY", "contactStoreLive"] },
      { file: "lib/inbox-rules.ts", names: ["NEW_PER_DAY", "VISITOR_PER_HOUR"] },
    ],
    basis: "Every message that arrives in the window, written with its index. Each new conversation checks the same live identity and the erasing field in its write: two extra inner Redis calls and INBOX_LIVE_BYTES extra wire bytes, priced on every inbox unit. The contact form also checks before mail: its EVAL plus those two reads and bounded wire bytes, at two store-counter identities times MAX_PER_DAY times DAY_WINDOWS, even if sending or filing fails and no inbox unit was taken (CONTACT_LIVE_MONTH). A trial carries that same contact admission cost. No raw legacy store record is returned across the database wire; GETRANGE bounds its JSON read inside Lua to MAX_STORE_BYTES plus one. The notices and replies are store emails (line store-email).",
  },
  {
    id: "integrations",
    feature: "Calls to other services: meetings and Zoom, a host's calendar checked by hand, Discord, email platforms, Meta ads, PayPal, affiliate kits and pay-to, outreach reads of a business's site, person lookups, the vault, video upload doors and captions, email pictures (17 October 2026)",
    // A press of "Pay with PayPal" takes its units at its size (paypalPressUnits); payday's auto-pay takes none, so it is added at its most (Claude 7 on #4488).
    monthlyUsd: (tier) => figureCost(STORE_ALLOWANCES[tier], "integration") + STORE_ALLOWANCES[tier].integration * VAULT_REFUSED_PASS + PAYPAL_PRESSES_UNTAKEN * PAYPAL_PRESS,
    sources: [
      { file: "lib/store-allowance-rules.ts", names: ["STORE_ALLOWANCES", "integration"] },
      { file: "lib/metered-limits.ts", names: ["withinService", "withinServiceWhy"] },
      { file: "app/api/store/affiliates/paypal/route.ts", names: ['withinServiceWhy("paypal-pay", store.handle, 6, 3600, store, paypalPressUnits(sizes))', "bookSizes(store)", "maxDuration = 60"] },
      { file: "lib/paypal-payouts.ts", names: ["payWithPayPal", "holdLock(lock)", "withLock(`nl:pp:${statsId}:lock`, 120, 5_000", "readBook(store, undefined, { titles: false })", "paypalPressUnits", "PAYPAL_PRESS_BASE_UNITS", "PAYPAL_PRESS_UNIT_COMMANDS"] },
      { file: "lib/affiliate-payday.ts", names: ["claimMonth", "if (!(await keepMonth(store.statsId, month))) throw", "payWithPayPal(store)"] },
    ],
    basis: "Every call of the window, held at 2 GB for ten seconds while the other service answers; what the service charges is nothing to us, and AI captions are bought apart. A press of \"Pay with PayPal\" costs more than a call (its own commands with both lock EVALs, its whole book read with no product read for its title, up to sixty seconds), so it takes PAYPAL_PRESS_BASE_UNITS and one more for each PAYPAL_PRESS_UNIT_COMMANDS of its book read at the program's size, counted first, which cover it at every size; payday's auto-pay, one a month, takes no unit and is added once at its most (PAYPAL_PRESS). The bytes the press's book read moves are the open question every reader of the whole book shares, not priced here and never zero.",
  },
  {
    id: "free-share",
    feature: "This store's share of the stores that pay nothing: free trials, stores with no plan, ended plans (17 October 2026, the owner's \"Teto mínimo pago pela empresa\")",
    monthlyUsd: () => nonPayingWorst() / PAID_STORES_PER_FREE_STORE,
    sources: [
      { file: "lib/free-pool-rules.ts", names: ["PAID_STORES_PER_FREE_STORE", "FREE_POOL_BASE_STORES", "freePoolSize"] },
      { file: "lib/free-pool.ts", names: ["admitNonPaying"] },
      { file: "lib/store-allowance-rules.ts", names: ["NON_PAYING_ALLOWANCES"] },
    ],
    basis: "A store that pays nothing does nothing that costs us without one of the month's places, and each PAID_STORES_PER_FREE_STORE paying stores add one place: so each paying store carries 1/PAID_STORES_PER_FREE_STORE of the worst window one of them can cost (nonPayingWorst). The FREE_POOL_BASE_STORES places the company pays for itself are a fixed cost, covered by the minimum paid base.",
  },
  {
    id: "buyer-actions",
    feature: "What buyers do inside what they bought: community posts, comments, likes, votes, reports, messages, live-room messages, RSVPs, picture doors and phones signed up; lesson comments, hand-ins and their doors, lessons marked done, certificates (18 October 2026)",
    monthlyUsd: (tier) => figureCost(STORE_ALLOWANCES[tier], "buyer"),
    sources: [
      { file: "lib/store-allowance-rules.ts", names: ["STORE_ALLOWANCES", "buyer"] },
      { file: "lib/buyer-actions.ts", names: ["takeBuyerAction", "restingAway"] },
      { file: "app/api/store/community/route.ts", names: ["takeBuyerAction(store, owner ? \"owner\" : \"buyer\")", "UNCOUNTED"] },
      // 543 [CM2]: a post or comment held for approval is the same action, inside the community's and the member's ceilings; since unit 2 it also puts its store on
      // the daily notice's list and line (two ZADDs), and a hold with its HOLD_SWEEP sweep at its most stays inside one action's 100 commands (tests/cm2-u2-daily-notice.test.ts);
      // a hold first sweeps at most HOLD_SWEEP expired items. A member's visit to the community reads their own held items with one read (heldOf), MGET only when they have some.
      { file: "lib/community-approval.ts", names: ["holdPost", "holdComment", "MAX_HELD", "MAX_MINE", "needData", "HOLD_SWEEP", "heldOf", "ZREVRANGEBYSCORE"] },
      { file: "app/api/store/community/rsvp/route.ts", names: ["takeBuyerAction(store)"] },
      // A challenge's join or check-in (19 [E2] unit 1): one buyer action a press, before anything is read.
      { file: "app/api/store/community/challenge/route.ts", names: ["takeBuyerAction(store)"] },
      { file: "app/api/store/community/chat/route.ts", names: ["takeBuyerAction"] },
      { file: "app/api/store/community/messages/route.ts", names: ["takeBuyerAction"] },
      { file: "app/api/store/community/push/route.ts", names: ["takeBuyerAction"] },
      { file: "app/api/store/community/upload/route.ts", names: ["takeBuyerAction", "head(pathname)", "takePicturePlace"] },
      { file: "app/api/store/course/comment/route.ts", names: ["takeBuyerAction"] },
      // The hand-in's head of its file and its deletes are priced with the door the file came through (TASK_DOOR_COST).
      { file: "app/api/store/course/task/route.ts", names: ["takeBuyerAction(store)", "headFile(path)", "deleteFile(path, \"site_cleanup\")", "releaseTaskHold(file.path)"] },
      // The assignment door also asks the file store once whether the browser's name is already a file (one head, and
      // a listing it may take back), after its buyer action is taken (9 November 2026).
      { file: "app/api/store/course/task/upload/route.ts", names: ["takeBuyerAction(on.store)", "head(pathname)", "dropTaskDoor(pathname)"] },
      // A buyer's file for review (750 [CD1] unit 2): every step takes one public request first (takeBuyerRead), opening
      // and closing one buyer action each; this route's own commands are SUBMISSION_STEP_COMMANDS, inside the hundred.
      { file: "app/api/store/course/submission/route.ts", names: ["takeBuyerRead(store)", "takeBuyerAction(store)"] },
      { file: "lib/submission-store.ts", names: ["SUBMISSION_STEP_COMMANDS"] },
      { file: "app/api/store/course/progress/route.ts", names: ["takeBuyerAction"] },
      { file: "app/api/store/course/certificate/route.ts", names: ["takeBuyerAction(store)"] },
      // The download takes one buyer read, then, before any note is read, the rest of what its most costs to read
      // (Codex J's review of #3031, M3; tests/sq1-lesson-notes-review.test.ts, tests/sq1-lesson-notes-second.test.ts), read
      // in base64 so no escaping can grow it (third review, M3; tests/sq1-lesson-notes-third.test.ts). A save, an emptied note and a course's notes
      // cleared are each one buyer action, under the same hourly limit. The course's page counts a student's notes
      // there, once the course is no longer open to them, with one buyer read (Claude 4's focal return, C4-2).
      { file: "app/api/store/course/note/route.ts", names: ["takeBuyerAction(store)", "takeBuyerRead(store)", "takeBuyerRead(store, units)", "NOTE_SAVES_PER_HOUR", "clearCourseNotes"] },
      { file: "lib/lesson-notes-rules.ts", names: ["MAX_NOTES_BYTES_PER_STUDENT", "NOTE_DOWNLOAD_BYTES_PER_UNIT", "NOTE_DOWNLOAD_READ_BYTES", "NOTE_DOWNLOAD_UNITS"] },
      { file: "lib/lesson-notes.ts", names: ["redisPipelineBase64([[\"HGETALL\", key]])", "NOTE_DOWNLOAD_UNITS - 1", "admit(noteReadUnits())"] },
      { file: "app/[handle]/course/[product]/page.tsx", names: ["notesDownloadAfterAccess(store.statsId ?? \"\", access, course.id, () => takeBuyerRead(store))"] },
      // Removing a like spends at most five commands after its buyer action is taken: EVAL, two ZSCOREs and two writes.
      { file: "lib/community-points.ts", names: ["REMOVE_POINT", "award"] },
      { file: "lib/lesson-comments-rules.ts", names: ["COMMENTS_PER_DAY", "COMMENTS_PER_MINUTE"] },
      { file: "lib/community-text.ts", names: ["RATE_LIMITS", "EVENT_WRITES_PER_HOUR", "CHALLENGE_WRITES_PER_HOUR"] },
    ],
    basis: "Every action of the window at the heaviest one's cost; the creator's own acts there are studio requests (line studio), a deletion follows an action already counted, and the per-person limits only spread them. The reads beside them (pictures, calendar files, lesson downloads, sign-in links, podcast episodes) are public requests on the buyers' side (line public-requests), a picture as PICTURE_REQUEST_UNITS of them.",
  },
  {
    id: "webhooks",
    feature: "Webhook deliveries: each try to one of the creator's endpoints, the first one, every retry and every test (18 October 2026)",
    monthlyUsd: (tier) => figureCost(STORE_ALLOWANCES[tier], "webhook"),
    sources: [
      { file: "lib/store-allowance-rules.ts", names: ["STORE_ALLOWANCES", "webhook"] },
      { file: "lib/webhooks.ts", names: ["takeAllowance(store, \"webhook\", 1, now)", "ATTEMPT_TIMEOUT_MS", "RETRY_MINUTES"] },
    ],
    basis: "Every try of the window, each held at 2 GB while the endpoint answers; past the figure a delivery is not tried and is marked failed with the reason.",
  },
  {
    id: "task-files",
    feature: "Files students hand in (18 October 2026: room by plan)",
    monthlyUsd: (tier) => (TASK_ROOM_BYTES[tier] / GB) * STORAGE_PER_GB,
    sources: [
      { file: "lib/assignment-rules.ts", names: ["TASK_ROOM_BYTES", "taskRoomFor", "TRIAL_TASK_ROOM_BYTES"] },
      { file: "app/api/store/course/task/route.ts", names: ["taskRoomFor(store)"] },
      { file: "app/api/store/course/task/upload/route.ts", names: ["taskRoomFor(on.store)"] },
    ],
    basis: "The plan's room for students' work, all of it kept, at the dearest store a file may be in; it sits beside the plan's own storage, which does not hold students back.",
  },
  {
    id: "database-storage",
    feature: "What a store keeps in the database: its data room, and every record kept outside it (18 October 2026: a room by plan)",
    // The beside pool (C1-20261117) is kept beside the room, never inside it: MAX_PRODUCTS products' worth, all held.
    // Its sweep (PR 2), once in a store's life, priced whole in every month: every batch reads the store and moves
    // MOVE_BESIDE_BATCH products' fields, slots and shares (BESIDE_SWEEP_USD).
    monthlyUsd: (tier) => (DATA_ROOM_BYTES[tier] + BESIDE_POOL_BYTES + reserveBytes(tier)) * DB_BYTE_MONTH + BESIDE_SWEEP_USD,
    sources: [
      { file: "lib/store-data-rules.ts", names: ["DATA_ROOM_BYTES", "NON_PAYING_DATA_ROOM_BYTES", "ORDER_DATA_BYTES", "ITEM_DATA_BYTES", "orderReserveFor", "contentRoomFor", "BESIDE_POOL_BYTES"] },
      { file: "lib/store.ts", names: ["moveBesideToPool", "MOVE_BESIDE_BATCH", "MOVE_BESIDE_BATCHES", "MOVE_BESIDE_BATCH_COMMANDS", "MOVE_BESIDE_SWEEP_COMMANDS"] },
      { file: "lib/store-data.ts", names: ["TAKE_DATA", "needData", "keepFor"] },
      { file: "lib/order-data.ts", names: ["ORDER_WRITE", "orderWrite", "ORDER_KEY_BYTES", "ORDER_ENTRY_BYTES"] },
      { file: "lib/order-admission.ts", names: ["used + holding + bytes > room", "orderDataBytes(items)"] },
      { file: "tests/store-data-registry.ts", names: ["FAMILIES", "reserveBytes", "partAverage"] },
      { file: "lib/spend-cost-table.ts", names: ["UPSTASH_MICRO_USD_PER_GB_MONTH", "daily average"] },
    ],
    basis: "The plan's data room full every day of the month, at Upstash's storage rate: everything a store keeps and what its orders leave is taken from it before it is written (orders' room held at the checkout at the most an order can take, and charged what each of its writes really adds, lib/order-data.ts), and past it a write is refused, never an order. Every record kept outside it (tests/store-data-registry.ts, which fails for a key family that does not say how it is bounded) at what it keeps on average over a month, which is what Upstash bills: each part at every unit of every window its expiry touches.",
  },
  {
    id: "community-pictures",
    feature: "Pictures in community posts (18 October 2026: a number by plan)",
    monthlyUsd: (tier) => ((COMMUNITY_PICTURES[tier] * PICTURE_BYTES) / GB) * STORAGE_PER_GB,
    sources: [
      { file: "lib/community-picture-rules.ts", names: ["COMMUNITY_PICTURES", "TRIAL_COMMUNITY_PICTURES", "picturesLimitFor"] },
      { file: "lib/community-files.ts", names: ["takePicturePlace", "givePicturePlace", "sweepCommunityUploads"] },
      { file: "app/api/cron/courses/route.ts", names: ["sweepCommunityUploads"] },
    ],
    basis: "Every picture the plan lets a community keep, each at the most one may weigh, at the dearest store a file may be in. A door takes a place before it is given; a picture deleted, or a door never used (swept a day on), gives it back.",
  },
  {
    id: "takedown-held-links",
    feature: "Links held after a copyright notice, with their pictures, until they go back or their window ends (C6-92, 10 November 2026)",
    monthlyUsd: () => ((MAX_STORE_LINKS * MAX_IMAGE_BYTES) / GB) * STORAGE_PER_GB,
    sources: [
      { file: "lib/store-link.ts", names: ["MAX_STORE_LINKS"] },
      { file: "lib/product-image.ts", names: ["MAX_IMAGE_BYTES"] },
      { file: "lib/store.ts", names: ["heldPlaces(store) >= MAX_STORE_LINKS", "holdStoreLink", "restoreHeldLink", "dropHeldLink"] },
      { file: "lib/takedown-hold.ts", names: ["COUNTER_NOTICE_DAYS", "RESTORE_BY_WEEKDAYS", "heldDue"] },
      { file: "lib/takedown.ts", names: ["holdLink", "settleHeld", "deleteHeld"] },
      { file: "vercel.json", names: ["/api/cron/takedowns"] },
    ],
    basis: "A held link keeps its place in the store's list (addStoreLink counts it against MAX_STORE_LINKS), so a store holds at most MAX_STORE_LINKS pictures between its live and held links, each at the most a picture may weigh, all month, at the dearest store a file may be in, although a link picture is drawn at 320 px. Its record stays inside the store record's own ceiling (MAX_STORE_BYTES). The copies, deletes and the daily job's reads that hold, put back or delete a link follow a takedown the company presses on a notice: a company cost, outside this line.",
  },
];

/**
 * What one payment can leave behind once its plan ends (18 October 2026):
 * everything the store may keep, its plan's storage, its students' room and
 * its community's pictures, kept until its closing day, CLOSING_DAYS after
 * the end and never sooner than a week after the last notice
 * (lib/plan-closing.ts). Since that day a plan that ends keeps nothing past
 * it (lib/plan-closing-rules.ts, keptRoomFor), so this happens once a
 * payment at most, and is added once to each payment's worst case.
 */
export const PER_PAYMENT_LINES: CostLine[] = [
  {
    id: "stats-life-fill",
    feature: "A store's all-time numbers filled from its kept days, the first time anything reads its numbers (lib/stats.ts, readLife; reported by C4-4, 4 November 2026)",
    monthlyUsd: () => readShapeCost(LIFE_FILL_SHAPE),
    sources: [
      { file: "lib/stats.ts", names: ["KEPT_DAYS", "DAY_FIELDS_MAX", "lifeLockKey(statsId)", "filled"] },
      { file: "lib/read-ceilings.ts", names: ["LIFE_FILL_SHAPE"] },
    ],
    basis: "Once for each store, under a lock and marked filled so it never happens twice: two reads of each of KEPT_DAYS days, an HINCRBY for every field found (DAY_FIELDS_MAX a day at the most), its marks and the record read again (LIFE_FILL_SHAPE). Whichever reader comes first pays it (the studio's home page, the totals, the API, the weekly email), so it is priced here, once, in the first payment's worst case, like the closing.",
  },
  {
    id: "retained-files",
    feature: "Files a store keeps after its plan ends, until its closing day (18 October 2026: nothing past it)",
    monthlyUsd: (tier) => ((paidStorageBytes(tier) + TASK_ROOM_BYTES[tier] + COMMUNITY_PICTURES[tier] * PICTURE_BYTES) / GB) * STORAGE_PER_GB * ((CLOSING_DAYS + WARN_WEEK_DAYS) / 30),
    sources: [
      { file: "lib/plan-closing-rules.ts", names: ["CLOSING_DAYS", "KEEP_NOTHING_FROM", "keptRoomFor"] },
      { file: "lib/plan-closing.ts", names: ["if (!closes && held <= keptRoomFor(endedAt))", "communityFolder(store.community.id)", "removeStored"] },
    ],
    basis: "All a plan may keep, kept for its closing days and the week a late last notice adds, once after the payment that was the last. A plan that ended before 18 October 2026 keeps the old rule (a store with no plan's room, with no date): a legacy exposure of docs/funded-exposure-review.md, when no plan could yet be bought.",
  },
  {
    id: "retained-data",
    feature: "What a store keeps in the database after its plan ends, until its closing day (18 October 2026)",
    monthlyUsd: (tier) => ((DATA_ROOM_BYTES[tier] + BESIDE_POOL_BYTES) * ((CLOSING_DAYS + WARN_WEEK_DAYS) / 30) + cappedByteMonths(tier, CLOSING_DAYS + WARN_WEEK_DAYS)) * DB_BYTE_MONTH,
    sources: [
      { file: "lib/store-data-rules.ts", names: ["DATA_ROOM_BYTES", "NON_PAYING_DATA_ROOM_BYTES", "BESIDE_POOL_BYTES"] },
      { file: "lib/plan-closing-rules.ts", names: ["CLOSING_DAYS"] },
      { file: "tests/store-data-registry.ts", names: ["cappedByteMonths", "lifetimeByteMonths", "partAverage"] },
      { file: "docs/funded-exposure-review.md", names: ["What a store keeps in the database after its closing day"] },
      { file: "lib/closed-store-data.ts", names: ["eraseClosed", "WALK_GAP_MS"] },
    ],
    basis: "The room full, and every record outside it with no expiry of its own (capped), for the closing days and the week a late last notice adds. A record a unit writes, which goes by itself, is not counted here a second time: each window's share of the database line is at least the whole life of what that window writes (tests/closing-cost.test.ts, lifetimeByteMonths), so it is paid for to its end, past the plan's end and the store's closing. Until 18 October 2026 this line counted those records again, at the most they hold at once.",
  },
  {
    id: "exit-notice",
    feature: "A closed store's moved notice, kept in its old addresses' values for 90 days after its closing day (97 [D2-OPEN-EXIT])",
    monthlyUsd: () => MAX_ADDRESSES * (EXIT_RELEASED_MAX_BYTES + KEY_NAME_BYTES) * (EXIT_NOTICE_DAYS / 30) * DB_BYTE_MONTH,
    sources: [
      { file: "lib/exit-redirect-rules.ts", names: ["EXIT_NOTICE_DAYS", "EXIT_RELEASED_MAX_BYTES", "exitHoldSeconds", "releasedValue"] },
      { file: "lib/store.ts", names: ["closeStoreRecord", "releasedValue(new Date(now), exitNotice)"] },
      { file: "lib/store-field-rules.ts", names: ["MAX_ADDRESSES"] },
    ],
    basis: "Once for each store, so against each of its payments, like the closure: every address it can have (MAX_ADDRESSES, its own and the ones it used before) held for the whole EXIT_NOTICE_DAYS at the longest value a notice can make (EXIT_RELEASED_MAX_BYTES) and its name, at Upstash's storage rate. The addresses were already held RELEASE_QUARANTINE_DAYS with a short value; the whole is counted here again, not only the difference. Writing them is the closing's own SETs (closure), with no command more. A visit to an old address already reads its key, so the notice adds no command per visit (lib/exit-redirect-rules.ts).",
  },
  {
    id: "closure",
    feature: "Closing the store (18 October 2026): its records deleted, its followers read, its whole exports and list downloads after its plan ended, its last steps",
    monthlyUsd: (tier) => closureCost(tier).total,
    sources: [
      { file: "lib/closed-store-data.ts", names: ["walkPage", "FOLLOWERS", "prepareStore", "decideCalendars", "stopRenewals", "DEL_BATCH", "FOLLOW_BATCH", "RENEWALS_AT_ONCE", "dueForErasure", "CLOSING_UNHELD", "fencedBy", "ownsAnother", "CLAIM_PAGES", "clearClaims", "servesAnother", "claimsLeft"] },
      { file: "lib/redis-lock.ts", names: ["applyIfHeld", "CLOSING_FENCED", "FENCED_KEYS"] },
      { file: "lib/closed-store-data.ts", names: ["queueDeleted", "admitDeleted", "BATCH_SWAP", "DELETE_SETTLES_MS", "if (!entry.deleted) await finish(entry, now)", "settleDeletedStore({ ref, sid: entry.sid, email: entry.email, holds: entry.holds ?? [entry.handle] })", "await forgetBoth(entry.statsId ?? null, entry.sid)", "await queueStoreForget(entry.statsId ?? null, entry.sid, Date.now(), typeof entry.community === \"string\" ? entry.community : null)", "await queueUnseenFiles(entry.statsId ?? null, entry.sid, Date.now(), typeof entry.community === \"string\" ? entry.community : null)"] },
      { file: "lib/team.ts", names: ["memberStoresExact", "MEMBER_STORES_READ", "dropTeam", "KeysNotSwept"] },
      { file: "lib/store.ts", names: ["storeForIdExact", "MAX_STORES_PER_ACCOUNT"] },
      { file: "lib/store.ts", names: ["await queue(store)", "applyIfHeld(held, changes)", "storeExactly", "settleDeletedStore", "DELETED_HOLD"] },
      { file: "lib/store-forget-retry.ts", names: ["FORGET_TRY_COMMANDS", "forgetBoth"] },
      { file: "lib/store-field-rules.ts", names: ["MAX_ADDRESSES"] },
      { file: "app/api/store/stores/route.ts", names: ["deleteStore(ref, queueDeleted)"] },
      { file: "lib/plan-closing-rules.ts", names: ["ENDED_STORE_EXPORTS"] },
      { file: "app/api/store/export/route.ts", names: ["ENDED_STORE_EXPORTS", "storeExport(store)"] },
      { file: "lib/store-export.ts", names: ["EXPORT_STRIPE_PAGES", "EXPORT_PAGE_SECONDS", "EXPORT_COMMANDS"] },
      { file: "lib/plan-closing-rules.ts", names: ["ENDED_LIST_DOWNLOADS"] },
      { file: "lib/list-download.ts", names: ["holdEndedListDownload", "ENDED_LIST_DOWNLOADS", ":list-ended:", "read: plainRead"] },
      { file: "lib/crm.ts", names: ["PERSON_ARG_BYTES = 35;", "valuesOf"] },
      { file: "lib/free.ts", names: ["Math.ceil(MAX_LEADS / 500) + 10"] },
      { file: "lib/store-export.ts", names: ["listValuesShape(store)"] },
      { file: "lib/free.ts", names: ["contacts * fields * PERSON_ARG_BYTES", "Math.ceil(contacts / LIST_VALUES_PER_READ) * fields", "LIST_VALUES_PER_READ = 1_000;", "readValues(LIST_VALUES_PER_READ)", "if (!valued.has(email)) waiting.add(email);"] },
      { file: "lib/joined-stores.ts", names: ["QUARTERS_KEPT", "PERSON_RECORD_MONTHS"] },
      { file: "lib/plan-closing-rules.ts", names: ["DEL_BATCH", "FOLLOW_BATCH", "RENEWALS_AT_ONCE", "CLAIM_PAGES"] },
      { file: "tests/store-data-registry.ts", names: ["closingBytes", "followedBytes", "TRIAL_UNITS"] },
      { file: "lib/data-families.ts", names: ["FOLLOWED_FAMILIES", "CLOSING"] },
      { file: "lib/order-data.ts", names: ["ORDER_KEY_BYTES"] },
      { file: "lib/plan-closing.ts", names: ["stateSaver", "const check = async", "await save.check();", "await saveFinal.check();", "closeOne"] },
      { file: "lib/closing-buyers-rules.ts", names: ["BUYER_NOTICE_DAYS", "BUYER_SEND_DAYS"] },
    ],
    basis: "Once for each store, so against each of its payments: a store that paid one month and closed carries all of it in that month's margin. Its keys deleted, the room's at the fewest bytes a key it counts can weigh and the rest at a mark's, DEL_BATCH at a command, each name sent back once: no longer than KEY_NAME_BYTES, and never more than that share of a key beside the ORDER_KEY_BYTES the room charges it, which the registry counts beside every key too (what Redis keeps beside it); its ENDED_STORE_EXPORTS whole exports once its plan has ended, its own and never refused, each at the largest store there can be: its room and its record, every product, course, lesson, post and form there can be, read together, and every page of its sales at Stripe; its ENDED_LIST_DOWNLOADS list downloads once its plan has ended, its own and never taken from its studio figure, each at the largest list its room and its record can hold (endedListDownloadCost); what its followers read, the room and what they read outside it, FOLLOW_BATCH entries at a command; and its last steps' commands, for its owner and every one of its team as a host; and its daily visits from its plan's end to the walk (closeOne), CLOSING_VISIT_DAYS of them, each at CLOSING_VISIT_COMMANDS commands with the check that its closing state is still the one it read (one GET, Claude 7 on #3501) and its record read back (closingVisitCost, measured in tests/closing-visit-cost.test.ts); a store held past those days is visited again each day as a company exposure with no reviewed ceiling (CLOSING_HELD_VISITS, unknown, never zero). The walk's own time is its schedule's. Its id left in a person's records across stores that are the company's (the lists they joined, an affiliate's hub: tests/store-data-registry.ts) is the company's as those records are, and runs out with the quarter it was written in (lib/joined-stores.ts).  Reading the whole database to find its keys is the company's, a scheduled job bounded by its schedule (docs/funded-exposure-review.md). What an order leaves for it, a buyer's library entry and a renewal to stop, is in the order's cost (ORDER_COST); what it writes once its plan has ended is a store that pays nothing's, in the share of those (nonPayingWorst). A store its owner deletes from the studio (lib/store.ts deleteStore) takes the same walk instead, once, and never also closes, since its record goes with it: its marks read and its entry written under its lock (queueDeleted, the same reads as prepareStore's), its record read again and its entry rewritten or dropped when a walk begins (admitDeleted), each in one script and only over the exact entry read (BATCH_SWAP: the same one command as the plain write it replaces, with Lua's own HGET inside it), and its keys deleted and followed as a closed store's, with no export and no closing record; so its cost is this line's, already in its payments' worst case or, for a store that never paid, in nonPayingWorst (closureCost(\"creator\", true)), and its commands are within PREPARE_COMMANDS: its marks' reads within the hundred, and none of the (1 + MAX_TEAM) × (2 × 50 + 5) a closing store's hosts' claims take, in whose place its admission, once its record reads gone, does again what its delete does after the record (Claude 6's two LOWs and reviewer C3 on #3670): one DELETED_HOLD script for each address that still led to it (MAX_ADDRESSES at the most) and four removals (settleDeletedStore), and its webhooks, API keys and assistant notes forgotten once more (forgetBoth, FORGET_TRY_COMMANDS less the line's five) or, when that fails, the line's own commands (queueStoreForget, within those five: its two exact reads and three writes since #4348), and, once they are confirmed, its files put in line when nothing says they were seen to (queueUnseenFiles, three exact reads and the same three writes; Codex X6's LOW on #4348), so at most 1 + MAX_ADDRESSES + 4 + FORGET_TRY_COMMANDS + 6 commands an admission, run again only on a run after one not confirmed. Its later tries in that line are the company's, as a delete's are (FORGET_TRIES).",
  },
  {
    id: "deleted-store-files",
    feature: "A deleted store's files deleted (#4348, review by Claude 7 on f0320f0425): its folders listed and emptied at the delete and by the daily line, and its community's picture count forgotten",
    monthlyUsd: () => deletedStoreFilesCost(),
    sources: [
      { file: "lib/deleted-store-files.ts", names: ["DELETED_STORE_LIST_PAGES", "DELETED_STORE_DELETE_BATCH", "listFiles(prefix, DELETED_STORE_LIST_PAGES)", "deletedStoreFolders", "removeDeletedStoreFiles", "await forgetPictures(communityFolder(communityId))"] },
      { file: "lib/file-store.ts", names: ["maxPages = Number.POSITIVE_INFINITY", "storage listing exceeded page limit"] },
      { file: "lib/community-files.ts", names: ["[\"DEL\", countKey(communityFolder)]"] },
      { file: "lib/store-forget-retry.ts", names: ["FORGET_TRIES", "FORGET_LATE_PASSES", "if (files) await removeDeletedStoreFiles(sid, community, undefined, until);", "[\"HEXISTS\", KEPT, field], [\"HEXISTS\", FILES, sid]", "givenUp === 1 || filesSeen === 1 ? { files: false as const } : {}", "if (filesToo) await noteStoreFilesForgotten(sid);", "[\"HSET\", FILES, sid, \"1\"]", "tries: 1, first: now", "queueUnseenFiles", "[\"HEXISTS\", FILES, sid], [\"HEXISTS\", KEPT, field], [\"HEXISTS\", QUEUE, field]"] },
      { file: "app/api/store/stores/route.ts", names: ["forgetStoreFiles", "await listFiles(prefix, DELETED_STORE_LIST_PAGES)", "DELETED_STORE_DELETE_BATCH", "? noteStoreFilesForgotten(result.store.sid)"] },
    ],
    basis: "Once for each deleted store, so against each of its payments, like the closure it takes instead (a store that never paid carries it in nonPayingWorst). Every pass at its most: each of its DELETED_STORE_FOLDERS folders (vault/, stores/, images/, community/) listed to DELETED_STORE_LIST_PAGES pages of a thousand paths (a folder with more fails the pass, counted and finally given up and reported, never listed further), one delete a DELETED_STORE_DELETE_BATCH paths listed, each list page and each delete call at BLOB_ADVANCED_OPERATION (Blob's paid price, doubled as a review ceiling; never a free quota; the vault's operations taken at the same price), its community's picture count forgotten (one DEL) and the line's write of a pass cut off by the deadline (one HSET), both at COMMAND. Passes: the delete's own first try (forgetStoreFiles) and one round of the line at most, FORGET_TRIES + FORGET_LATE_PASSES in all: a round is entered with one try spent (tries: 1), so it lists FORGET_TRIES - 1 times and FORGET_LATE_PASSES passes the deadline cut off; it ends only once its files are noted as seen to (nl:forget:files, HSET's count read exactly, else the try fails) or it is given up (nl:forget:kept), and the delete that listed every folder notes it too; a delete cut off part way (its request's time out) that neither noted its files nor put them in line has its one round started by the walk's admission instead (queueUnseenFiles, lib/closed-store-data.ts admitDeleted: a store noted, given up or still in line is left as it is; Codex X6's LOW on #4348), so every round started after either (the walk's admission, lib/closed-store-data.ts admitDeleted) forgets keys only (files: false), and either read in another shape puts nothing in line (Claude 6's MEDIUM on 8a05d01969: a round that finished noted nothing, and the walk's next round listed again). The two notes, the delete's and the round's, at COMMAND each; the reads are queueStoreForget's, within FORGET_TRY_COMMANDS. The keys' own forgetting stays FORGET_TRY_COMMANDS (NOT_A_COST); the job's time is its schedule's. Held by tests/deleted-store-files-cost.test.ts, on the real code with Blob paged and counted.",
  },
];

/** The longest name of a closing store's key, sent back to be deleted: a review ceiling, held to every key a closing store makes (tests/closed-store.test.ts). */
export const KEY_NAME_BYTES = 128;
/**
 * Commands a closing store's last steps take at the most
 * (lib/closed-store-data.ts, prepareStore): for its owner and each of its
 * team as a host, fifty pages of their claims and their deletes, and the
 * stores they serve; and a hundred for its ids, team, keys for the API,
 * webhooks, email platform, phones, address, record and line in the walk.
 * Then the record's going (lib/store.ts, closeStoreRecord): the store's lock
 * (SET NX, tried again for LOCK_WAIT_MS: at most STORE_LOCK_TRIES), the record
 * read again (GET), the walk's entry written again, no longer pending (HSET),
 * its id taken out of its account's list at the address the record read again
 * names too (one more SREM: an account moved since), the record deleted only
 * while the lock is still held (EVAL, GET, DEL) and the lock let go (EVAL,
 * GET, DEL).
 */
export const CLOSE_RECORD_COMMANDS = STORE_LOCK_TRIES + 1 + 1 + 1 + 3 + 3;
/**
 * The walk's own read of a prepared store's record before it starts (lib/closed-store-data.ts startableBatch: one GET
 * per entry), so it never walks a store whose record is still there (Codex L, Codex P and Claude 2 cloud L on #3643).
 */
export const WALK_START_READ_COMMANDS = 1;
/**
 * A closing store whose plan reads running (paid or in trial) has its place in the final closing line read before
 * anything of it is touched (lib/closed-store-data.ts prepareStore: one ZSCORE), so a store whose plan runs again is
 * never erased while its closing day has not begun (Claude 5's MEDIUM on #3643). Read again under the store's lock from
 * the record closeStoreRecord already reads and the ZREM's own answer: no command more.
 */
export const PLAN_RUNS_READ_COMMANDS = 1;
/**
 * Whether a store in line is still due, read right before it is prepared (lib/closed-store-data.ts dueForErasure, #3156):
 * its place in the final closing line and the closing job's record, in one pipeline of two commands.
 */
export const DUE_READ_COMMANDS = 2;
/**
 * What the erasing mark adds to a store's preparation (Codex N1's HIGH on #3156, lib/closed-store-data.ts forgetLive and
 * prepareStore, lib/store.ts erasingSince and closeStoreRecord; Claude 5's LOW): the lock made to last before it
 * (holdLock: EVAL, GET, EXPIRE); its own fenced step (the EVAL, its read of the lock and the HSET); the mark read under
 * the lock before the record goes (one HGET); the mark read before anything is touched, for a store whose plan reads
 * running and whose closing day is out of the final line (one HGET, counted always); its HDEL in the record's own
 * fenced step; and, since Codex L-20261120-0448, the PayPal press's own lock taken around the mark (withLock: up to
 * PAYPAL_PRESS_LOCK_TRIES SETs over its 5 s wait, and its release, an EVAL with its GET and DEL), so a press already
 * sending finishes first and one after it is refused (lib/paypal-payouts.ts KEEP_OPEN_IF_LIVE).
 */
export const ERASING_MARK_COMMANDS = 3 + 3 + 1 + 1 + 1 + PAYPAL_PRESS_LOCK_TRIES + 3;
/**
 * What fencing the live store's deletes by the store's lock adds (#3156 on #3643: lib/closed-store-data.ts forgetLive,
 * fencedBy; lib/redis-lock.ts applyIfHeld, CLOSING_FENCED): the lock made to last again (holdLock: EVAL, GET, EXPIRE)
 * once before each host's claims and before the team and the last keys; each fenced step's EVAL and its read of the
 * lock (two commands beside its deletes) for each page of a host's claims and for the ten other steps (team, the two
 * steps of its keys for the API, webhooks, email platform, phones, Path, hosts' calendars and address, and the
 * record's closing); and the record's closing made as one fenced step with the record and its copy from before a move
 * deleted one DEL each (one DEL more than the fenced-del it replaces).
 */
export const FENCED_PREPARE_COMMANDS = (1 + MAX_TEAM) * 3 + 2 * 3 + 2 * ((1 + MAX_TEAM) * CLAIM_PAGES + 10) + 1;
/**
 * What prepareStore reads, for its owner and each of its team as a host, of whether they serve another store before
 * their own calendar goes, read exactly (Claude 6 on #3156): the stores they are on as one of a team
 * (lib/team.ts, memberStoresExact: the index, then each store's team, id and record, MEMBER_STORES_READ of them at the
 * most, past which it throws), and the stores they own (lib/closed-store-data.ts, ownsAnother: their first store, their
 * account's set and each of its stores, MAX_STORES_PER_ACCOUNT at the most, past which it throws). Until then five were
 * counted, though memberStores read up to fifty stores at three commands each. And, past MEMBER_STORES_READ, the one
 * SREM that takes the ids read that are no store they serve out of the index, so the next read goes past them (Codex G
 * on #3660, decideCalendarRuns), then each id taken out read again (its team's GET, MEMBER_STORES_READ at the most) and
 * one SADD that puts back those joined meanwhile or not known (Claude 1 C3 on #3660).
 */
export const SERVED_COMMANDS = 1 + 3 * MEMBER_STORES_READ + 1 + 2 + MAX_STORES_PER_ACCOUNT + MEMBER_STORES_READ + 1;
/**
 * Where a walk's preparation stopped in its hosts' claims (lib/closed-store-data.ts, clearClaims; Claude 4 on #3660):
 * read once (GET), and written when the claims are more than a walk reads (the lock made to last, then the SET in one
 * fenced step), deleted with the store's other keys (in a DEL already counted). A store whose hosts' claims are more
 * than CLAIM_PAGES pages a host (more than the claims can be, plan-closing-rules.ts) waits a walk and is prepared again
 * from where it stopped: each such walk is one more preparation at this count.
 */
export const CLAIMS_LEFT_COMMANDS = 3;
/**
 * A host whose serving another store could not be known at the preparation (lib/closed-store-data.ts, servesAnother;
 * Claude 4's MEDIUM on #3660) is kept in the store's batch entry and read again before the store is finished
 * (decideCalendars), each run until it is known: for each such host (its owner and its team, 1 + MAX_TEAM at the most)
 * the same read of the stores it serves (SERVED_COMMANDS) and one DEL of its calendar, and the entry written once
 * (HSET). Fewer commands than one preparation (PREPARE_COMMANDS, tests/closed-store.test.ts), and, as a walk that
 * stopped in its hosts' claims, each run it takes again is one more preparation at that count; it lasts only while a
 * reply does not read (rule 24), never as a plan's allowance, or while a longer index than is read is read past, at
 * most decideCalendarRuns reads, each stale id's share carried by STALE_ID_COMMANDS (Codex G on #3660).
 */
export const DECIDE_CALENDARS_COMMANDS = (1 + MAX_TEAM) * (SERVED_COMMANDS + 1) + 1;
/**
 * How many reads of a host's team index (a preparation, then each run's decideCalendars) decide whether they serve
 * another store at the most, for an index of `ids` ids, every reply reading (Codex G's MEDIUM on #3660): an index of
 * MEMBER_STORES_READ or fewer is decided by its first read; a longer one is read past, each read taking out of it the
 * ids it read that are no store the person serves (lib/team.ts, memberStoresExact), every one but the closing store
 * itself, so at least MEMBER_STORES_READ - 1 a read, until what is left is read in one go. Its lifetime bound: a host
 * is never read again once decided, and a reply that does not read (rule 24) is the only thing that takes it longer.
 */
export function decideCalendarRuns(ids: number): number {
  return ids <= MEMBER_STORES_READ ? 1 : 1 + Math.ceil((ids - MEMBER_STORES_READ) / (MEMBER_STORES_READ - 1));
}
/**
 * What one stale id in a host's team index costs to read past, at the most (decideCalendarRuns): its share of a read
 * of the stores they serve, with its DEL and the entry's HSET, over the MEMBER_STORES_READ - 1 ids each read takes
 * out. An id is stale in a person's index only where the SREM taking it out did not land: at a store's closing
 * (lib/team.ts, dropTeam: its team at the end, MAX_TEAM at the most, one in each teammate's index), carried here by
 * the closing store for each of its team places (PREPARE_COMMANDS); or at a removal from a live store's team, which is
 * then said not finished and repeated (KeysNotSwept), a reply that did not read (rule 24), never a plan's allowance.
 * Each id is read past once: it is out of the index after.
 */
export const STALE_ID_COMMANDS = Math.ceil((SERVED_COMMANDS + 2) / (MEMBER_STORES_READ - 1));
/**
 * What one stale id adds on the wire to the read past's removal, at the most (lib/team.ts TEAM_INDEX_OFF_TEAM v2, #5010
 * row 133): the team record exactly as it was read, sent back so the same step compares it byte for byte with what is
 * stored (no digest: redis.sha1hex is not confirmed on Upstash, Claude 5 ibuF's MEDIUM on #5175). A team record is at
 * most its capped size in tests/store-data-registry.ts, (MAX_TEAM + 10) KB; an id whose team is gone sends nothing.
 * Carried, as STALE_ID_COMMANDS is, by the closing store for each of its team places (PREPARE in closureCost).
 */
export const STALE_ID_WIRE_BYTES = (MAX_TEAM + 10) * 1024;
export const PREPARE_COMMANDS = (1 + MAX_TEAM) * (2 * CLAIM_PAGES + SERVED_COMMANDS) + CLAIMS_LEFT_COMMANDS + 100 + CLOSE_RECORD_COMMANDS + WALK_START_READ_COMMANDS + PLAN_RUNS_READ_COMMANDS + DUE_READ_COMMANDS + ERASING_MARK_COMMANDS + FENCED_PREPARE_COMMANDS + MAX_TEAM * STALE_ID_COMMANDS;

/**
 * Commands one daily visit of a closing store sends at the most (lib/plan-closing.ts, closeOne), outside what a
 * buyer's or a member's share already prices (CLOSING_BUYER_COST): its place in the final line, its record, the
 * creator's break, its closing state read, the check that the state is still the one the visit read before it acts
 * on it (stateSaver's check: one GET, also before the lost-day branch stops renewals), its start or a save, the hold
 * line and its work's counts. A review ceiling over every visit of a whole closing measured in
 * tests/closing-visit-cost.test.ts, the lost-day branch's included (Claude 7 on #3501, 6891502895 and 6892785667).
 */
export const CLOSING_VISIT_COMMANDS = 16;
/** What one such visit reads back at the most: its record at MAX_STORE_BYTES, and 128 KB for its state, its marks and its work's counts (as HELD_EXPOSURE's retry). */
export const CLOSING_VISIT_REPLY_BYTES = MAX_STORE_BYTES + 128 * 1024;
/**
 * The days a closing store is visited, once a day, from its plan's end to the walk: its CLOSING_DAYS, the week a late
 * last notice adds, the day its buyers' notices may start early, its closing day, and, when its state and its address
 * mark were both lost, a notice's length more (its buyers not told yet are told first) and the day it then closes;
 * and, once closed ("removed"), the ERASE_WITHIN_DAYS it stays in the final line until the walk deletes its records
 * and takes it out (lib/closed-store-data.ts), each day visited again (Claude 5 on #3501, 6907073223 and 6914305400).
 */
export const CLOSING_VISIT_DAYS = CLOSING_DAYS + WARN_WEEK_DAYS + BUYER_SEND_DAYS + 1 + BUYER_NOTICE_DAYS + 1 + ERASE_WITHIN_DAYS;
/** One daily visit of a closing store, in dollars: its commands and what it reads back. */
export function closingVisitCost(): number {
  return CLOSING_VISIT_COMMANDS * COMMAND + CLOSING_VISIT_REPLY_BYTES * DB_BYTE;
}
/**
 * A closing store held past those days (no company postal address yet, a notice that could not be sent, Stripe that
 * could not be asked) is visited again every day, at closingVisitCost, for as long as it is held. No reviewed ceiling
 * bounds how many are held or for how long, so the complete figure is unknown (null), never zero, as HELD_EXPOSURE's:
 * a company exposure outside the paid units, not a part of closure.
 */
export const CLOSING_HELD_VISITS = { monthlyVisits: 31, reviewedHeldStoreCeiling: null, reviewedHeldDaysCeiling: null, completeMonthlyCostUsd: null } as const;
/** One held closing store's visits in a month, modeled; the complete figure stays unknown (null). */
export function closingHeldMonthlyExposure(): { modeledUsd: number; completeUsd: null } {
  return { modeledUsd: CLOSING_HELD_VISITS.monthlyVisits * closingVisitCost(), completeUsd: null };
}

/** What the whole export reads at the most, for a store of `bytes`: every product, course, lesson, post and form there can be, each read together, and its contacts a thousand at a command, each page with a read of the store's fields' values for its people a field (lib/store-export.ts). */
export function exportCommands(bytes: number): number {
  // Every lesson there can be: one with no text takes next to nothing of the room, and is read all the same.
  const lessons = MAX_PRODUCTS * MAX_LESSONS;
  // The contacts' pages: a thousand at a command, as many as the room can hold and never more than lib/free.ts, listAsCsv, reads (MAX_LEADS).
  const contacts = Math.min(Math.ceil(bytes / 100 / 1000), MAX_LEADS / 500 + 10);
  // The people's values, one HMGET a field for each thousand of them, never more than the walk's pages (lib/free.ts, LIST_VALUES_PER_READ; lib/crm.ts, valuesOf; second and third cost reviews of #3354).
  return Math.ceil(EXPORT_COMMANDS.fixed + 3 * Math.ceil(MAX_PRODUCTS / 100) + Math.ceil(MAX_PRODUCTS / 100) + Math.ceil(lessons / BODIES_PER_READ) + Math.ceil(MAX_POSTS / 100) + EXPORT_COMMANDS.form * MAX_FORMS + contacts * (1 + MAX_CRM_FIELDS));
}

/**
 * The bytes a whole export or a list download of a store of `bytes` sends to
 * read its fields' values: each person's key with each field (lib/crm.ts,
 * valuesOf, PERSON_ARG_BYTES), for as many people as its room can hold, never
 * more than MAX_LEADS, at a hundred bytes a contact as exportCommands counts
 * them (second cost review of #3354).
 */
export function valueArgBytes(bytes: number): number {
  return Math.min(Math.ceil(bytes / 100), MAX_LEADS) * MAX_CRM_FIELDS * PERSON_ARG_BYTES;
}

/** What one whole export of a store of `bytes` costs at the most: its reads, the keys it sends for the fields' values, its time at 2 GB (a step's ten seconds for every 20 MB), and one list of its sales at Stripe waited on page by page, the other read beside it. */
export function exportCost(bytes: number, commands = exportCommands(bytes)): number {
  return request("heavy", commands, bytes + valueArgBytes(bytes)) + Math.ceil(bytes / 20_000_000) * request("step", 0) + (EXPORT_STRIPE_PAGES / 2) * EXPORT_PAGE_SECONDS * MEMORY_SECOND;
}

/**
 * What one list download costs at the most once a plan has ended
 * (lib/list-download.ts, holdEndedListDownload), its list as large as a store
 * of `bytes` can hold: every page the walk may take (lib/free.ts, listAsCsv,
 * up to MAX_LEADS / 500 + 10, whatever COUNT a page honors), each with one
 * read of the store's fields' values for its people a field (lib/crm.ts,
 * valuesOf), and its own reads (twenty commands); every byte of the store
 * read twice and sent twice (a review ceiling: the file's text is never more
 * than twice what it is read from, and a value is read for a person on the
 * list only), each person's key sent with each field (valueArgBytes); and
 * its time as a whole export's, a step's ten seconds for every 20 MB.
 */
export function endedListDownloadCost(bytes: number): number {
  const commands = 20 + (MAX_LEADS / 500 + 10) * (1 + MAX_CRM_FIELDS);
  return request("heavy", commands, 2 * bytes + valueArgBytes(bytes)) + 2 * bytes * ORIGIN_PER_BYTE + Math.ceil(bytes / 20_000_000) * request("step", 0);
}

/**
 * What closing one store costs at the most, once nobody pays for it: a store
 * of this plan, or a free trial's (`trial`, its room and its units). The
 * parts are said in the basis of the line closure.
 */
export function closureCost(tier: Tier, trial = false): { deletes: number; follows: number; exports: number; lists: number; prepare: number; visits: number; total: number } {
  const room = trial ? NON_PAYING_DATA_ROOM_BYTES.trial : DATA_ROOM_BYTES[tier];
  // A paying store's beside pool (C1-20261117): the records it holds for are deleted and followed with the room's;
  // they are not in an export or a list download, which read what the room holds.
  const kept = room + (trial ? 0 : BESIDE_POOL_BYTES);
  const roomKeys = kept / ORDER_KEY_BYTES;
  const keys = roomKeys + closingBytes(tier, trial) / MARK;
  const outside = followedBytes(tier, trial);
  const names = ((kept + closingBytes(tier, trial)) * KEY_NAME_BYTES) / (ORDER_KEY_BYTES + KEY_NAME_BYTES);
  const out = {
    deletes: names * DB_BYTE + Math.ceil(keys / DEL_BATCH) * COMMAND,
    follows: (kept + outside) * DB_BYTE + (Math.ceil((roomKeys + outside / MARK) / FOLLOW_BATCH) + FOLLOWED_FAMILIES.length * 4) * COMMAND,
    exports: ENDED_STORE_EXPORTS * exportCost(room + MAX_STORE_BYTES),
    lists: ENDED_LIST_DOWNLOADS * endedListDownloadCost(room + MAX_STORE_BYTES),
    prepare: PREPARE_COMMANDS * COMMAND + MAX_TEAM * STALE_ID_WIRE_BYTES * DB_BYTE,
    visits: CLOSING_VISIT_DAYS * closingVisitCost(),
    total: 0,
  };
  out.total = out.deletes + out.follows + out.exports + out.lists + out.prepare + out.visits;
  return out;
}

/** A deleted store's folders whose files go with it (lib/deleted-store-files.ts, deletedStoreFolders): vault/, stores/, images/, community/. */
export const DELETED_STORE_FOLDERS = 4;
/** Notes that a deleted store's files were seen to (lib/store-forget-retry.ts noteStoreFilesForgotten): the delete's and its one round's. */
export const DELETED_STORE_FILES_NOTES = 2;
/**
 * The most deleting a deleted store's files costs (line deleted-store-files): FORGET_TRIES + FORGET_LATE_PASSES
 * passes (the delete's own try and one round of the line at most), each listing every folder to
 * DELETED_STORE_LIST_PAGES pages and sending a delete a DELETED_STORE_DELETE_BATCH paths listed (each at
 * BLOB_ADVANCED_OPERATION), plus its DEL and the line's write (COMMAND each); and the two notes that its files were
 * seen to, the delete's and the round's (nl:forget:files, COMMAND each).
 */
export function deletedStoreFilesCost(): number {
  const listPages = DELETED_STORE_FOLDERS * DELETED_STORE_LIST_PAGES;
  const deleteCalls = (DELETED_STORE_FOLDERS * DELETED_STORE_LIST_PAGES * 1000) / DELETED_STORE_DELETE_BATCH;
  const pass = (listPages + deleteCalls) * BLOB_ADVANCED_OPERATION + 2 * COMMAND;
  return (FORGET_TRIES + FORGET_LATE_PASSES) * pass + DELETED_STORE_FILES_NOTES * COMMAND;
}

/** What one payment of this plan can leave behind after it, in dollars. */
export function perPaymentCost(tier: Tier): number {
  return PER_PAYMENT_LINES.reduce((sum, line) => sum + line.monthlyUsd(tier), 0);
}

/**
 * The page readings a window of `requests` requests counts at the most
 * (lib/page-read.ts, readCeiling: one for every READ_SAMPLE requests its
 * public pages may answer), each priced at readBeaconCost (639 [GL7](25)).
 */
export function readingsAtCeiling(requests: number): number {
  return Math.ceil(publicVisitLimit(requests) / READ_SAMPLE);
}

/**
 * What a window of `requests` requests can cost in page readings: every
 * reading its ceiling allows at readBeaconCost, the window's ceiling
 * mark once for each ceiling its tokens can carry (tests/traffic-cost.ts,
 * readCeilingMarksCost; tests/page-read-worst-commands.test.ts), and the
 * window's count given its expiry once, by the admission that makes it
 * (lib/page-read.ts ADMIT_READING, Codex G's review of #2571: one EXPIRE when
 * INCR answers 1, which a window's count does once).
 */
export function readingsCost(requests: number): number {
  return readingsAtCeiling(requests) * readBeaconCost() + readCeilingMarksCost() + COMMAND;
}

/**
 * The worst window a store that pays nothing can cost (17 October 2026): a
 * free trial, the largest of the three. Its visits, pages and orders at the
 * trial's figures, its emails if it is a trial of a plan with monthly emails,
 * an hour of video, its workflows over the fifteen UTC days a trial touches,
 * every store figure at the trial's, and Store's own imports, moves, shared
 * funnels, team calls and quizzes, which a trial has as Store has them. No AI
 * and no uploads: a trial has none (lib/ai-spend-policy.ts,
 * lib/upload-budget-policy.ts). A store with no plan or an ended one has
 * smaller figures in every one of these (held below).
 */
export function nonPayingWorst(): number {
  const creator = (id: string) => COST_LINES.find((line) => line.id === id)!.monthlyUsd("creator");
  const allowances = NON_PAYING_ALLOWANCES.trial;
  const requests = (REQUESTS_PER_VISIT * TRIAL_VISITS + TRIAL_EXTRA_REQUESTS) * (REQUEST_COMMANDS + 1) * COMMAND + TRIAL_EXTRA_REQUESTS * laterPageCost();
  return TRIAL_VISITS * visitCost()
    + requests
    // Every page reading the trial's window counts (line page-readings, 639 [GL7](25)).
    + readingsCost(REQUESTS_PER_VISIT * TRIAL_VISITS + TRIAL_EXTRA_REQUESTS)
    + TRIAL_ORDERS * (ORDER_COST + ORDER_BOUGHT_AGAIN)
    + TRIAL_ORDERS * ORDER_CONTACT_WRITE
    + TRIAL_MONTHLY_EMAILS * PER_EMAIL
    // The email gap's checks at the trial's figure, over the two calendar months a billing month touches (line mail-gap).
    + 2 * MAIL_GAP_TRIAL_CHECKS * (MAIL_GAP_COMMANDS_PER_CHECK * COMMAND + 2 * MAIL_GAP_MARK_BYTES * DB_BYTE)
    + CONTACT_LIVE_MONTH
    + TRIAL_VIDEO_HOURS * hourCost()
    + TRIAL_DAILY_RUNS * 15 * WORST_COMMANDS_PER_RUN * COMMAND
    + (Object.keys(allowances) as AllowanceKind[]).reduce((sum, kind) => sum + figureCost(allowances, kind), 0)
    // Each integration unit may be a vault open refused for storage, priced on top of its call (VAULT_REFUSED_PASS).
    + allowances.integration * VAULT_REFUSED_PASS
    // Each API request may be one of the three API writes that send more than their unit (line api-hook-access-writes).
    + allowances.api * API_HOOK_ACCESS_EXTRA_COMMANDS * COMMAND
    + campaignLandingFenceCost(allowances)
    // Its payday's auto-pay takes no integration unit (a press from the studio takes its own, paypalPressUnits).
    + PAYPAL_PRESSES_UNTAKEN * PAYPAL_PRESS
    // Its studio picture doors, checks and page saves, at its own studio figure (line studio-blob; Claude 7 on #2852).
    + studioBlobMonthly(allowances.studio)
    // Its business-card saves and removals' store fence, at its own studio figure (line creator-card-erasure-fence).
    + creatorCardFenceCost(allowances)
    // Its after-payment thanks-note saves' store fence, at its own studio figure (thanksNoteFenceCost, Claude 4 3Kc on #5164).
    + thanksNoteFenceCost(allowances)
    + ["imports", "clickfunnels", "funnel-share", "team-scheduling", "quizzes"].reduce((sum, id) => sum + creator(id), 0)
    // A store in its trial, or whose plan ended until its closing day, keeps its calendar feed and its readings of
    // its numbers (C4-4, review of #2111): their own lines, at Store's figures, which are more than a trial's.
    + ["calendar-feed", "store-readings"].reduce((sum, id) => sum + creator(id), 0)
    // The drip job's reads of its students' starts, at Store's figure, which is more than a trial's (lib/drip-start.ts:
    // a store that pays nothing reads only with one of the month's places).
    + creator("drip-start-read")
    // Its students' work and its community's pictures, kept for the trial and then to its closing day (lib/plan-closing.ts).
    + ((TRIAL_TASK_ROOM_BYTES + TRIAL_COMMUNITY_PICTURES * PICTURE_BYTES) / GB) * STORAGE_PER_GB * (1 + (CLOSING_DAYS + WARN_WEEK_DAYS) / 30)
    // Its data room, and what it keeps outside it at Store's figures, which are more than a trial's, for the trial and to its closing day
    // (what a unit writes is paid for to its end by the window that wrote it, tests/closing-cost.test.ts).
    + (NON_PAYING_DATA_ROOM_BYTES.trial * (1 + (CLOSING_DAYS + WARN_WEEK_DAYS) / 30) + reserveBytes("creator") + cappedByteMonths("creator", CLOSING_DAYS + WARN_WEEK_DAYS)) * DB_BYTE_MONTH
    // And its closing, at its room and its units (closure), or, deleted instead, its files (deleted-store-files).
    + closureCost("creator", true).total
    + deletedStoreFilesCost();
}

/**
 * Add-ons (since 17 October 2026): things a store pays for on its own
 * subscription, beside its plan, priced against what they collect, never
 * against the plan's price. Each is held to the owner's 60% after the 27.5%
 * stress tax by itself (tests/plan-cost-registry.test.ts, and the add-on's
 * own test), with every fee and reserve of its own payment: a plan's worst
 * month does not change when an add-on is bought, because nothing an add-on
 * does is taken from the plan's figures but what those figures already
 * price and refuse past (an inbox message, a store email, a public request).
 */
export type AddOnLine = {
  id: string;
  feature: string;
  /** What one payment of it collects, in dollars. */
  revenueUsd: number;
  /** Everything one payment of it can cost at full use, in dollars: its use, its payment's fees and its reserves. */
  monthlyUsd: () => number;
  /** Maximum total cost after reviewed TX taxes and a positive net cent; null without evidence. */
  allowedUsd: number | null;
  /** Whether it can be bought today: one that costs past its allowance may not be. */
  onSale: boolean;
  sources: Source[];
  basis: string;
};

const assistant = assistantMonthWorst();
export const ADD_ON_LINES: AddOnLine[] = [
  {
    id: "store-assistant",
    feature: "The Store assistant add-on, $49 a month per store: the AI chat on a store's pages, its pool of replies, its conversations and its list of unanswered questions (17 October 2026); the next product after a purchase, from the same pool (function 2); one checkout reminder asked for at checkout, its AI line from the same pool (function 3)",
    revenueUsd: assistant.revenueCents / 100,
    monthlyUsd: () => assistant.totalCents / 100,
    allowedUsd: assistant.allowedCents === null ? null : assistant.allowedCents / 100,
    onSale: ASSISTANT_ON_SALE,
    sources: [
      { file: "lib/store-assistant-rules.ts", names: ["ASSISTANT_PRICE_CENTS", "ASSISTANT_MESSAGES_MONTHLY", "ASSISTANT_INPUT_BYTES", "ASSISTANT_OUTPUT_TOKENS", "ASSISTANT_MESSAGE_COMMANDS", "ASSISTANT_MESSAGE_DB_BYTES", "ASSISTANT_PER_TEN_MINUTES", "ASSISTANT_PER_DAY", "ASSISTANT_STORE_PER_MINUTE", "ADD_ON_FEES", "DISPUTE_RESERVE_BPS", "REFUND_RESERVE_BPS", "REMITTANCE_BPS", "assistantMonthWorst"] },
      { file: "lib/store-assistant.ts", names: ["ASSISTANT_POOL", "pool(\"reserve\"", "pool(\"settle\"", "pool(\"release\"", "ASSISTANT_KEEP_SECONDS", "ASSISTANT_MISSED_KEPT"] },
      { file: "app/api/store/assistant/route.ts", names: ["\"assist\"", "\"assist-day\"", "\"assist-store\"", "withinStore(\"assist-ask\"", "withinStore(\"assist-read\"", "withinStore(\"assist-handoff\""] },
      { file: "lib/opening.ts", names: ["ASSISTANT_ON_SALE"] },
      { file: "lib/next-offer.ts", names: ["pool(\"reserve\"", "pool(\"settle\"", "pool(\"release\"", "assistantMessageWorstMicroUsd()", "takeBuyerRead(store, NEXT_OFFER_REQUEST_UNITS)", "NEXT_OFFER_KEEP_SECONDS"] },
      { file: "lib/next-offer-rules.ts", names: ["NEXT_OFFER_PRODUCTS", "NEXT_OFFER_CHOICES", "NEXT_OFFER_OUTPUT_TOKENS", "NEXT_OFFER_COMMANDS", "NEXT_OFFER_REQUEST_UNITS", "withinAssistantReply"] },
      { file: "app/api/store/assistant-next/route.ts", names: ["withinStore(\"assist-next-dismiss\""] },
      { file: "lib/assistant-reminder.ts", names: ["pool(\"reserve\"", "pool(\"settle\"", "pool(\"release\"", "assistantMessageWorstMicroUsd()", "takeBuyerRead(store, ASSIST_REMIND_REQUEST_UNITS)", "emailRoom(store, now)", "ASSIST_REMIND_KEEP_SECONDS"] },
      { file: "lib/assistant-reminder-rules.ts", names: ["ASSIST_REMIND_OUTPUT_TOKENS", "ASSIST_REMIND_PRODUCTS", "ASSIST_REMIND_COMMANDS", "ASSIST_REMIND_REQUEST_UNITS", "withinReminderReply"] },
      { file: "lib/checkout-recovery.ts", names: ["remindAssisted", "meter: { by: \"store\""] },
    ],
    basis: "One payment: every reply of the month's pool at its worst (Haiku 5.5 at 24 KiB in and 320 tokens out, the 10% provider allowance, the 45-second wait at 2 GB, and the message's own commands, bytes and day of keeping), the dearer provider's fee on the whole amount charged, the price and the buyer's tax on top at 27% (6.6% + 30 cents, lib/receiving-costs.ts, the one model every plan and add-on is held to since 18 October 2026), a 1.5% remittance allowance, and reserves of one payment in a hundred refunded and one disputed with both $15 fees. The pool is reserved at a message's worst before the store's facts are read or the model is asked, and settled at what was billed (at what the reads cost when it stops before the model or the provider refused), so no month can spend past it; every question is also one public request of the plan's window (withinStore with the scope assist-ask, line public-requests), so a question refused for a spent pool, or handed over by its words with no model, reads nothing of the catalog and is a request of the plan's own figure; handed-over questions are inbox messages and store emails of the plan's own figures (lines inbox, store-email), refused past them. The next product after a purchase (lib/next-offer.ts) asks the model at most once an order, reserved from the same pool at the same worst cost (its request is inside a chat message's caps: withinAssistantReply), so the pool's month is unchanged; when the pool is spent it chooses by the creator's rules with no model. Its reads and Stripe calls are NEXT_OFFER_REQUEST_UNITS public requests of the plan's window, each priced as a later page (public-requests; NEXT_OFFER_READ in tests/plan-cost-registry.test.ts); its line in the confirmation email is two reads inside the order's ORDER_COMPUTE, and no email of its own. The checkout reminder (lib/assistant-reminder.ts) asks the model at most once a checkout, only for a buyer who checked its box, reserved from the same pool at the same worst cost (its request is inside a chat message's caps: withinReminderReply), settled at what was billed, so the pool's month is unchanged; a spent pool or a failed call sends the fixed reminder with no AI line. Its email is one of the store's own emails (line store-email), checked for room before the model is asked and taken before it is sent, refused past the figure; its reads and two Stripe calls are ASSIST_REMIND_REQUEST_UNITS public requests (ASSIST_REMIND_READ in tests/plan-cost-registry.test.ts); the yes it keeps is under a kilobyte for three days, at most ASSIST_REMINDERS_PER_STORE_DAY a store a day (tests/store-data-registry.ts).",
  },
];

/**
 * A move of the sign-in address (app/api/auth/move), the company's cost: not a line of any plan, since the sign-in
 * records it rewrites are keyed by address, and admitted at most MOVES_PER_MONTH times a calendar month, all stores
 * together, before any of its work (lib/auth.ts takeMoveRoom; #2271, Codex G2's and Codex G's MEDIUM). Priced here
 * from the same rates as every line (COMMAND, DB_BYTE, DB_BYTE_MONTH, the call, CPU and memory), and held in
 * tests/move-cost.test.ts against the real route: every command the stand-in Redis runs, the commands each EVAL runs
 * inside included, every byte of every pipeline both ways, for an account at every bound the code keeps (five stores
 * at MAX_STORE_BYTES, nine earlier handles, ten passkeys at the passkey route's 16,000-byte body, two-step login, a
 * recovery address, a hundred browsers). It is the "account-moves" line of the LLC fixed costs (lib/llc-fixed-costs.ts,
 * FX275: 100% Marktmorgen), whose reviewed ceiling stays unknown while MOVE_COST_UNKNOWNS are open.
 */
/** The most tries lib/redis-lock.ts takeLock makes for a lock held by somebody else, in its whole wait: its waits grow 20, 40, 80, 160, then 250 ms, never less (the random part only lengthens them), and it stops once the next would pass the wait. */
export function lockTriesMost(waitMs: number): number {
  let tries = 1;
  let slept = 0;
  for (let wait = 20; slept + wait <= waitMs; wait = Math.min(wait * 2, 250)) {
    slept += wait;
    tries += 1;
  }
  return tries;
}
/** Each lock a tap takes, how often, and how long its code waits for it (the text that says so, held in tests/move-cost.test.ts). */
export const MOVE_TAP_LOCKS: Record<string, { takes: number; waitMs: number; source: { file: string; text: string } }> = {
  // moveAccount: the store at the old address and each of the account's other stores, each under its own lock.
  "nl:store:lock:": { takes: MAX_STORES_PER_ACCOUNT, waitMs: 8_000, source: { file: "lib/store.ts", text: "const LOCK_WAIT_MS = 8_000;" } },
  // movePasskeys: the passkeys of both addresses.
  "nl:pk:lock:": { takes: 2, waitMs: 4_000, source: { file: "lib/passkeys.ts", text: "return withLock(lockKey(email), 5, 4_000, work);" } },
  // moveTwoStep: the two-step login of both addresses.
  "nl:2fa:lock:": { takes: 2, waitMs: 4_000, source: { file: "lib/two-step.ts", text: "return withLock(lockKey(email), 5, 4_000, work);" } },
};
/**
 * Commands a tap runs when no lock is waited on, every EVAL's own commands included: measured 234 (tests/move-cost.test.ts)
 * since the merge of main's per-store pace (lib/move-pace.ts takeMove reads the store and takes its count first; the
 * owner's decision of 18 November 2026 on #2271), 226 before it, 213 before #2271's place among the open broken moves
 * and the exact read of every store of the account.
 */
export const MOVE_TAP_COMMANDS_UNCONTENDED = 240;
/** Pipelines a tap sends, each a trip to the database one after another: measured 101 (tests/move-cost.test.ts). */
export const MOVE_TAP_PIPELINES = 105;
/**
 * Bytes a tap moves through the database both ways, as the REST API carries them, with every store at MAX_STORE_BYTES:
 * measured 26,374,335 since main's per-store pace reads the store once more (takeMove), 25,372,214 before it, 21,369,012
 * before #2271 read every store of the account to know whether any pays.
 */
export const MOVE_TAP_BYTES_UNCONTENDED = 26_500_000;
/** A lock's try (SET NX EX and its answer), in bytes, at the most. */
export const LOCK_TRY_BYTES = 256;
const lockRetries = (each: (lock: { takes: number; waitMs: number }, retries: number) => number) =>
  Object.values(MOVE_TAP_LOCKS).reduce((sum, lock) => sum + each(lock, lock.takes * (lockTriesMost(lock.waitMs) - 1)), 0);
/** The most commands a tap runs: the measured tap and every try of every lock. */
export const MOVE_TAP_COMMANDS_MOST = MOVE_TAP_COMMANDS_UNCONTENDED + lockRetries((_, retries) => retries);
/** The most bytes: twice the measured tap and every lock's try, since a record's quote or backslash is two bytes on the wire. */
export const MOVE_TAP_BYTES_MOST = 2 * (MOVE_TAP_BYTES_UNCONTENDED + lockRetries((_, retries) => retries * LOCK_TRY_BYTES));
/** The most seconds: every trip one after another at ROUND_TRIP_SECONDS, and every lock's whole wait with its tries. */
export const MOVE_TAP_SECONDS_MOST = MOVE_TAP_PIPELINES * ROUND_TRIP_SECONDS
  + lockRetries((lock, retries) => lock.takes * (lock.waitMs / 1000) + retries * ROUND_TRIP_SECONDS);
/** One tap in dollars: its call, CPU and memory for every second (CPU the whole time, as lib/backup-cost.ts prices its route), its commands and bytes. */
export const MOVE_TAP_COST = CALL + MOVE_TAP_SECONDS_MOST * (CPU_SECOND + MEMORY_SECOND) + MOVE_TAP_COMMANDS_MOST * COMMAND + MOVE_TAP_BYTES_MOST * DB_BYTE;
/**
 * A broken move's record (lib/auth.ts markBrokenMove), key and value, noted with its copy, at the most: two addresses
 * of MAX_EMAIL_LENGTH, its time, its token and the copy's print of 64 hex each (tests/move-cost.test.ts).
 */
export const MOVE_BROKEN_RECORD_BYTES = 1_024;
/** A month's count of moves (lib/auth.ts takeMoveRoom, nl:auth:move-room:), key and value, at the most. */
export const MOVE_ROOM_KEY_BYTES = 128;
/** The broken moves' places the code keeps at the most (lib/auth.ts MAX_OPEN_BROKEN_MOVES, held in tests/move-broken-stock.test.ts). */
export const MOVE_BROKEN_OPEN_MOST = MAX_OPEN_BROKEN_MOVES;
/** One place in the index of open broken moves (nl:auth:move-broken:open): its token of 64 hex, its score and the set's own bytes, at the most. */
export const MOVE_BROKEN_PLACE_BYTES = 128;
/**
 * What the month's moves keep: the broken-move records of every move holding a place, two a move, at most
 * MOVE_BROKEN_OPEN_MOST of them at any time, each with its place, kept the whole month (they have no expiry: they are
 * the evidence that keeps a split account from a login without its second step until it is repaired, and a new move
 * is refused, writing nothing, while every place is held, #2271); and a count a store that moved and the company's
 * two, each kept 32 days, so into the next month too. Since the owner's decision of 18 November 2026 on #2271 this
 * file writes only the company's two (the per-store count is main's lib/move-pace.ts); the count a store is kept here
 * as an upper bound, so this never says less than before.
 */
export const MOVES_MONTH_KEPT = MOVE_BROKEN_OPEN_MOST * (2 * MOVE_BROKEN_RECORD_BYTES + MOVE_BROKEN_PLACE_BYTES) * DB_BYTE_MONTH + 2 * (MOVES_PER_MONTH + 2) * MOVE_ROOM_KEY_BYTES * DB_BYTE_MONTH;
/**
 * The month's moves in dollars: MOVES_PER_MONTH taps at their worst and what they keep. The "account-moves" line of the
 * LLC fixed costs, whose bounded part the owner approved at US$17 a month (11/11/2026 11:32 Fortaleza,
 * lib/llc-fixed-costs.ts accountMoves.boundedPartApproval): tests/move-cost.test.ts fails when this, rounded up to the
 * cent, passes it. MOVE_COST_UNKNOWNS are outside that approval.
 */
export const MOVES_MONTH_COST = MOVES_PER_MONTH * MOVE_TAP_COST + MOVES_MONTH_KEPT;
/** What MOVES_MONTH_COST does not bound, each open, never zero: while any is, the fixed-cost line's reviewed ceiling stays unknown. */
export const MOVE_COST_UNKNOWNS: readonly string[] = [
  "Sessions: the tap logs out every session of both addresses (lib/auth.ts endAllSessions: one SMEMBERS, then two DEL a session); no count of an account's sessions bounds them. Priced with the one session the move was asked from.",
  "Memberships: each team the address is on (lib/team.ts moveMemberships) takes its team's lock (4 s), reads and writes the team, copies its pipeline access and moves its API keys (lib/api-key-pause.ts movedMaker); no count bounds the teams one address may be on. Priced with none.",
  "Phone devices: lib/phone-alerts.ts movePhoneDevices reads every store of the account and every store the address helps run, with up to four compare-and-set tries of each one's device list; the lists' bytes are not bounded here and the member stores are counted with the memberships. Priced with no device lists.",
  "Undo and failures: a move refused or failing after the ways in moved (app/api/auth/move finishMove, undo and the catch that reads both addresses again) moves passkeys and two-step login back and logs out; not measured, priced as the tap that moved.",
  "Repairs before the room: app/api/auth/move repairs both addresses (lib/move-repair.ts repairMove) before takeMoveRoom, at every tap of a link, so that work is not counted by MOVES_PER_MONTH.",
  "The ask and refused taps: the link's ask (app/api/store/address/route.ts, two company emails, MOVE_ASKS_PER_HOUR) is counted by the hour for an address, not by the month; and every tap reads the link, the second step and the room before it is refused. Neither is in MOVES_PER_MONTH.",
];
/**
 * The PayPal watch's two list reads (lib/paypal-sales.ts, watchPayPal, swept by lib/checkout-sweep.ts through
 * lib/paypal-delivery.ts, sweepPayPal; Claude 5 on #2909), in Redis commands, held to what the real sweep sends by
 * tests/paypal-watch-cost.test.ts:
 * - rangeReadsPerStoreRun: each sweep of a store with PayPal reads its pending payments and its orders due a refund
 *   look, one ZRANGEBYSCORE each, due orders or not (one only when the run's deadline passes during the first list);
 * - ordersPerRangeRead: each read asks for at most PAYPAL_WATCH_BATCH orders (lib/paypal-sales.ts), so one sweep looks
 *   at no more than that many of each list.
 * Why they are the five-minute job's, not a plan's: NOT_A_COST.PAYPAL_WATCH_BATCH.
 */
export const PAYPAL_WATCH_RANGES = { rangeReadsPerStoreRun: 2, ordersPerRangeRead: 25 } as const;

/**
 * One run of the five-minute job that takes group places back, for one store (lib/group-buy.ts, revokeRefundedGroups;
 * Claude 7's MEDIUM on #3410), in Redis commands and Stripe calls, held to what the real job sends in its worst run by
 * tests/group-buy-refunds-cost.test.ts:
 * - jobCommands: the run's own commands, whatever the rows: the four GETs of its start (the store's mark, anchor, pass
 *   and the account the anchor is of), the five of a switch to an account with no anchor (ZSCORE, ZRANGEBYSCORE, two
 *   ZADD, ZREMRANGEBYRANK), the retry list's HGETALL, the three of its place in the lost disputes (GET, SMISMEMBER of
 *   the read set, SET or DEL) and one write a page read (the pass's SET, or the EVAL that ends it), at most ten pages;
 * - chargeLookups (CHARGE_REFUND_LOOKUPS) charges asked a run (GET /refunds?charge=), each with commandsPerLookup
 *   commands: one GET of its purchase's held mark before and one SET EX after; a part past them holds with none;
 * - lostDisputePages (LOST_DISPUTE_PAGES) pages of closing events (GET /events);
 * - commandsPerOtherRow: a row (a refund, a lost dispute or a retry entry) of a payment that paid for no group purchase
 *   (SISMEMBER, GET, SADD, EXPIRE; a retry entry one HDEL more). A group row's own commands (a refund on its way: two,
 *   and one SET NX of its alert mark over a week; one going through: the work that takes its places back, once a
 *   purchase) are the rows' and the purchases', bounded by the pages read.
 * Why they are the five-minute job's, not a plan's: NOT_A_COST.CHARGE_REFUND_LOOKUPS.
 */
export const GROUP_REFUND_RUN = { jobCommands: 23, chargeLookups: 10, commandsPerLookup: 2, lostDisputePages: 3, commandsPerOtherRow: 4 } as const;

/**
 * One run of the daily IndexNow job, for the whole site (app/api/cron/indexnow/route.ts; lib/indexnow.ts,
 * announceNewPages; Claude 3 xuXy's doubt on #5434, OWNER-20261124-0059-DOUBT-NOT-APPROVED (b)), in Redis commands, as
 * Upstash bills a script (its EVAL and every redis.call inside it), held to the schedule, the route, the release
 * script's own text and to what the real job sends in its worst run by tests/indexnow-run-cost.test.ts:
 * - runsPerMonth: once a UTC day (vercel.json, /api/cron/indexnow), DAY_WINDOWS of them a month; only Vercel's
 *   scheduled call and the company's own hand carry the secret (cronAllowed): a run started by hand is one run more
 *   at commandsPerRunMost, and one that meets a run still going is busyRunCommandsMost;
 * - addressesPerRun: the sitemap's own addresses (sitemapUrls), written from the site's arrays (app/sitemap.ts), never
 *   from a store or a customer, so it grows only with a code change; addressBytes are theirs, kept for good in the
 *   sent set (nl:indexnow:sent, tests/store-data-registry.ts), and moved at most twice a run (the reads and the marks);
 * - claimCommandsMost: the claim of #5434 (lib/claim-mark.ts claimMark: SET NX EX, and one GET when its answer comes
 *   in another shape);
 * - readCommands: one SISMEMBER an address, every run, announced or not;
 * - markCommandsMost: one SADD a batch of at most INDEXNOW_BATCH addresses the engines took (200 or 202), and
 *   postsPerRunMost the POSTs to api.indexnow.org, one a batch, each inside its own timeout;
 * - releaseCommands: the claim let go (lib/redis-lock.ts RELEASE: its EVAL, GET and DEL);
 * - commandsPerRunMost: all of them; commandsPerMonthMost: runsPerMonth of those;
 * - routeSecondsMost: one Vercel call a run, at most the route's maxDuration.
 * Not counted in dollars here yet, never zero: the function's call and seconds, the bytes moved and kept, and the
 * POSTs (no dated source here gives IndexNow's price; the engines bill nothing we know of, which is not a source).
 * Why it is the company's, not a plan's: NOT_A_COST.INDEXNOW_BATCH.
 */
export const INDEXNOW_RUN = (() => {
  const addressesPerRun = sitemapUrls().length;
  const claimCommandsMost = 2;
  const markCommandsMost = Math.ceil(addressesPerRun / INDEXNOW_BATCH);
  const releaseCommands = 1 + (RELEASE.match(/redis\.call\(/g) ?? []).length;
  const commandsPerRunMost = claimCommandsMost + addressesPerRun + markCommandsMost + releaseCommands;
  return {
    runsPerMonth: DAY_WINDOWS,
    addressesPerRun,
    addressBytes: sitemapUrls().reduce((sum, url) => sum + Buffer.byteLength(url), 0),
    claimCommandsMost,
    readCommands: addressesPerRun,
    markCommandsMost,
    releaseCommands,
    busyRunCommandsMost: claimCommandsMost,
    commandsPerRunMost,
    commandsPerMonthMost: DAY_WINDOWS * commandsPerRunMost,
    postsPerRunMost: markCommandsMost,
    routeSecondsMost: 60,
  } as const;
})();

/**
 * The PayPal watch of a store whose creator disconnected PayPal (lib/store.ts, paypalPast; lib/paypal-delivery.ts,
 * sweepPayPal; Claude 7, 12 November 2026), held to what the real sweep sends by
 * tests/paypal-disconnected-window.test.ts:
 * - countReadsPerStoreRun: before anything else, one round trip of three ZCARD (pending payments, paid orders watched
 *   for a refund, paid orders owed their hand-over), every run while the account is kept;
 * - forgetWritesAtMost: when the three lists are empty and PAYPAL_OPEN_ORDER_SECONDS (three days, how long an order
 *   opened before the disconnection can still be approved) have passed, or the window is over, the kept account is
 *   forgotten with one store write (lib/store.ts, forgetPayPalPast) and the store is no longer swept for PayPal from
 *   the next run on (review of #3924, MEDIUM);
 * - windowSeconds: the account is kept at most PAYPAL_PAST_SECONDS (180 days, PayPal's refund window, the same as a
 *   paid order's watch) after the disconnection;
 * - studioCountReads: the studio's notice (components/paypal-waiting-notice.tsx) reads one ZCARD a page view, only
 *   while the account is kept.
 * While orders are left, the sweep then costs what a connected store's does (PAYPAL_WATCH_RANGES, HAND_OVER_BATCH),
 * so a disconnected store adds 3 commands a run to that, for at most windowSeconds; a store that never disconnected,
 * or whose lists are empty, adds nothing after those three days. Why it is the five-minute job's, not a plan's:
 * NOT_A_COST.PAYPAL_PAST_SECONDS.
 */
export const PAYPAL_PAST_WATCH = { countReadsPerStoreRun: 3, forgetWritesAtMost: 1, windowSeconds: 180 * 86_400, studioCountReads: 1 } as const;

/**
 * The PayPal watch's capture reads for one order (lib/paypal-sales.ts, watchPayPal, nextLook and unknownLook; Claude 2
 * on #4536), held to what the real watch asks by tests/paypal-watch-unknown-looks.test.ts, each sweep run at the
 * moment the order is next due:
 * - looksPerOrderWatched: an order whose capture stays standing is asked hourly for 7 days, every 6 hours to day 30,
 *   then daily to the end of the watch's 180 days, and leaves the watch;
 * - lateLookSeconds, lateLooksPerOrder: an order whose capture PayPal answers in a status the watch does not read (or
 *   about another capture) is never dropped, so after the watch's days it is asked every lateLookSeconds
 *   (LATE_LOOK_SECONDS) until its paid record ends at 400 days: at most lateLooksPerOrder more reads. Before this it
 *   was asked hourly to the end, about 9,600 reads an order.
 * A read PayPal fails, or a paid record Redis does not answer, is still looked at again in an hour; those are not
 * counted here, so they are not certified, never zero. Like the rest of the five-minute job (NOT_A_COST.PAYPAL_WATCH_BATCH),
 * a company fixed cost, not a plan's allowance, and not yet a dollar line of lib/llc-fixed-costs.ts.
 */
export const PAYPAL_WATCH_LOOKS = { looksPerOrderWatched: 410, lateLookSeconds: 30 * 86_400, lateLooksPerOrder: 8 } as const;

/**
 * Zoom's notice that a user removed the app (app/api/integrations/zoom/deauthorize, forgetUser in lib/meet-connect.ts;
 * Claude 7's MEDIUM 2 on #3333): a company cost, never a plan's, since Zoom sends it and no store asks for it. Each
 * notice at its most:
 * - guardCommands: the route's own guard, withinLimit's INCR and EXPIRE, claimMark's SET NX and its read back, and
 *   releaseMark's script (EVAL, GET, DEL) when the notice is let go for Zoom's retry;
 * - forgetFixedCommands: the deletion's mark, never lowered (MARK_GONE: EVAL, GET, SET ... EX GONE_SECONDS; Claude 3's
 *   LEVE on #5368), and the read of the user's stores (SMEMBERS), one pipeline;
 * - for each of at most storesPerPass (FORGET_PASS) stores: its renewal lock tried lockTries times in lockWaitMs
 *   (lib/redis-lock.ts takeLock, waits of 20 ms doubling to 250 ms), then storeCommandsAfterLock: the connection's
 *   GET, its DEL, the test mark's DEL and the store's SREM from the index, and the lock let go (EVAL, GET, DEL);
 * - markBytes kept markSeconds: the mark's key (58 bytes) and its value (at most the 16 digits KEEP_UNLESS_GONE
 *   reads), rounded up, one mark a Zoom account.
 * Bounded per sending address by the route's PER_MINUTE (noticesPerAddressMinute); a notice signed again by Zoom is a
 * new one. The bytes of the connections and the index read back are not in this line (their size is Zoom's tokens and
 * the account's stores): open, never zero. Held to the code by tests/zoom-notice-cost.test.ts; not yet a dollar line
 * of lib/llc-fixed-costs.ts.
 */
export const ZOOM_NOTICE_FORGET = {
  noticesPerAddressMinute: 120,
  guardCommands: 7,
  forgetFixedCommands: 4,
  storesPerPass: 50,
  lockWaitMs: 9_000,
  lockTries: 39,
  storeCommandsAfterLock: 7,
  markBytes: 128,
  markSeconds: 86_400,
} as const;
/** ZOOM_NOTICE_FORGET priced at the registry's rates: one notice at its most, and an address's minute at its most notices. */
export function zoomNoticeForgetCost(): { perNoticeUsd: number; perAddressMinuteUsd: number } {
  const z = ZOOM_NOTICE_FORGET;
  const commands = z.guardCommands + z.forgetFixedCommands + z.storesPerPass * (z.lockTries + z.storeCommandsAfterLock);
  const perNoticeUsd = commands * COMMAND + z.markBytes * DB_BYTE_MONTH * (z.markSeconds / (30 * 86_400));
  return { perNoticeUsd, perAddressMinuteUsd: perNoticeUsd * z.noticesPerAddressMinute };
}

/** Per-use costs that no monthly figure bounds yet: not in worstCost, so nothing here is certified. */
export type OpenItem = { id: string; what: string; names?: string[] };
export const OPEN: OpenItem[] = [];

/** Exported limit or cost constants that are not a per-store monthly cost, and why. */
export const NOT_A_COST: Record<string, string> = {
  MOVES_PER_MONTH_PAID: "The company's moves of the sign-in address in a calendar month (UTC) for stores with a running paid plan, all together (lib/auth.ts takeMoveRoom): one of the two parts of MOVES_PER_MONTH, kept apart so stores made for free never use up the paying stores' moves (Claude 5's focal review of #2271). Priced with MOVES_PER_MONTH.",
  MOVES_PER_MONTH_UNPAID: "The same for every other store (no plan, in a trial, or a plan that ended), all together: the other part of MOVES_PER_MONTH. Priced with MOVES_PER_MONTH.",
  MOVES_PER_MONTH: "The company's ceiling on moves of the sign-in address in a calendar month (UTC), all stores together (MOVES_PER_MONTH_PAID + MOVES_PER_MONTH_UNPAID: lib/auth.ts takeMoveRoom, one SET NX EX and one INCR of the store's kind's room taken at the tap before anything moves, after main's per-store pace (lib/move-pace.ts takeMove; the owner's decision of 18 November 2026 on #2271); a count that does not read refuses): the move's own work, its NOTE_MOVE_COPY EVAL (five commands at the most) and the rest of the tap, is never done past it (Codex G2's MEDIUM on #2271, Claude 1's decision). Not a plan's cost: a company cost, priced in dollars by MOVES_MONTH_COST (MOVES_PER_MONTH taps at MOVE_TAP_COST, every command counted with each EVAL's own, every byte, every lock's whole wait, for an account at every bound the code keeps, tests/move-cost.test.ts; and the records they keep, MOVES_MONTH_KEPT), the \"account-moves\" line of the LLC fixed costs (lib/llc-fixed-costs.ts, FX275), whose reviewed ceiling stays unknown, never zero, while MOVE_COST_UNKNOWNS are open (Codex G's MEDIUM on #2271). The two emails of the ask before it are company emails of the address-change request (app/api/store/address/route.ts, MOVE_ASKS_PER_HOUR), named among those unknowns.",
  SPIKE_ALERTS_PER_DAY: "At most this many emails a UTC day, for the whole site, telling the operator that a store used a mark of its window of requests early (TODOS-51 D, lib/traffic-spike.ts): no store's cost and no plan's; a company cost under MR item 2, one Resend email each at most SPIKE_ALERTS_PER_DAY a day, and none without the operator configured. It only ever tells; no count, store or page changes.",
  HOLDS_PER_ADDRESS: "lib/stock.ts: how many limited units one connection may hold on a store within one hold's time, an abuse bound that keeps a never-paying connection from holding a drop. Not a plan allowance; each press is still counted by the checkout's own lines.",
  TURN_LIMITS: "lib/studio-agent-rules.ts (631 [AA1], studio assistant, unit 1): the byte, step and token ceilings of one turn of the studio's assistant, pure rules. Nothing calls the model yet. They bound turnHoldMicroUsd, the whole turn at its most, which a turn reserves from the store's monthly AI budget (line ai, AUTOMATIC_AI_STORE_MICRO_USD) before its first call once a later unit wires it. Not a monthly figure of its own; unknown cost is not zero, and the wiring unit must cite its route here.",
  MEMORY_FORGET_COMMANDS: "lib/assistant-memory-store.ts forgetMemory is shared by three direct callers, not exclusively a company obligation. app/api/store/assistant-memory/route.ts POST forget belongs to an active store: guardStoreWrite(settings) reaches studioAccess/countStudio and takes one studio request before the operation; this caller and constant are cited by COST_LINES studio. app/api/store/stores/route.ts first attempts store-deletion cleanup after its essential delete admission. lib/store-forget-retry.ts later retries that deleted store as a company obligation, not as another active-store request. The constant bounds outer dispatches only: the measured lock path is eleven SET attempts plus three EVAL dispatches, deleting at most MAX_STORED_MEMORY_BYTES (55,264 bytes) without reading the note payload. Its 87-byte sample is a JSON-serialized stub reply, not RESP, wire or billed bytes. Lua-internal calls and expired data-room month cleanup are additional; sixteen is not a complete supplier invoice ceiling. The studio source citation records existing admission, not proof that its full command or function-time budget covers the lock wait. Complete active-store and company runtime, Lua and funding remain unknown, never zero; this shared exported constant is not a separate monthly allowance or margin approval.",
  FORGET_TRY_COMMANDS: "lib/store-forget-retry.ts forgetBoth adds assistant-note deletion to webhook and API-key cleanup. This is a company obligation after the original essential deletion request, not a per-plan allowance. The declared formula includes MEMORY_FORGET_COMMANDS but does not certify Lua-internal command costs, bytes, runtime or retention; its complete fixed-cost ceiling remains unknown and cannot approve a finite company base.",
  FORGET_TRIES: "lib/store-forget-retry.ts permits eight total attempts per deleted store in one round in its line, including the original deletion, and FORGET_LATE_PASSES more passes the deadline cuts off (since #4348; past them a cut-off pass is a failed try). The files' part of every pass is priced in the line deleted-store-files; this classification covers the keys' part. Up to seven later company attempts can repeat assistant-note cleanup. The closing walk's admission of a deleted store (lib/closed-store-data.ts admitDeleted) makes one more attempt and, when it fails while the line no longer holds that store, starts another round; the number of rounds is bounded only by the walk's admissions, one a run while its replies are not confirmed; since Claude 6's MEDIUM on 8a05d01969 every such round started after the store's files were seen to (nl:forget:files) or after one was given up forgets the keys only, so the files' part stays within the line deleted-store-files. This bounded work count is not a funded global case/retention or read-byte ceiling; costs remain unknown, never zero.",
  FORGET_PER_RUN: "lib/store-forget-retry.ts limits work to twenty-five stores per daily closing run, but first reads the entire active queue with HGETALL. The synthetic 2,000-row expired-deadline control produces a 166,893-byte JSON-serialized stub reply (not RESP, wire or billed bytes) and does no cleanup work. Twenty-five is not a queue-read byte bound. Complete queue, Lua, runtime, retention and company funding remain unknown; no finite fixed-cost or plan margin certification follows from this classification.",
  STATUS_VIEWS_PER_HOUR: "Requests in an hour, for the whole site, that read the runs on the public status page (247 [SP4] unit 2, lib/status-page.ts): not a plan's cost, since the page belongs to no store; a company cost under MR item 2, every kind of request priced at the rates of lib/spend-cost-table.ts and tests/traffic-cost.ts, held by tests/status-page.test.ts.",
  SHORT_LINK_UNPAID_PER_HOUR: "Short links opened in an hour that no store pays for and that read a found link's store (a store gone, a count that could not be made, a connection over its share; lib/short-link-open.ts), in one count every server instance shares, kept in units since 9 November 2026 (SHORT_LINK_UNPAID_READ_UNITS each, a code nobody has one unit, counted before it is looked up; a resting store's open never lands there): not a plan's cost, since no store is known or pays; a company cost under MR item 2, held as SHORT_LINK_UNPAID_COMPANY_COST with the resting hour beside it (SHORT_LINK_REST_UNPAID_PER_HOUR) and what each instance adds beyond them (a count a minute while either hour is used or a count is unreadable), the number of instances unknown, never zero (reviewed ceiling unknown, never zero; not a line of lib/llc-fixed-costs.ts, so CURRENT_COMMERCIAL_TERMS does not change), its worst month priced at every Redis wait's timeout in tests/short-link-open-cap.test.ts. A link that opens is its store's public request (public-requests, SHORT_LINK_OPEN_READ) and comes off the hour.",
  SHORT_LINK_STORE_READS_PER_HOUR: "Opens of one store's links an hour that may read its record without the store paying for them (lib/short-link-open.ts, the owner's decision 14 on #3330, 9 November 2026), in two counts of that store's own every server instance shares, taken before the read, the first day and in a cold burst alike: its reads this hour it did not pay for, and its opens in flight, each place lapsing SHORT_LINK_FLIGHT_MS after it was taken; a store in the list of stores that pay with fewer unpaid reads than the figure this hour is let past their sum, each read past it taking first a place among that store's own paid reads in flight (SHORT_LINK_PAID_FLIGHT_PER_STORE, lapsing SHORT_LINK_FLIGHT_MS later) and giving it back once the store pays for it (Claude 2's focal on #3330 and its re-reviews), never in a count another store fills: a paying store out of its own requests reads at most paidStoreReadsPerHour an hour unpaid. Not a plan's cost, since the store did not pay for those reads; a company cost under MR item 2, per resting store, the number of resting stores unknown, never zero: SHORT_LINK_UNPAID_COMPANY_COST.perRestingStore, priced in tests/short-link-open-cap.test.ts (worst month under monthCeilingUsdCents, awaiting the owner's approval).",
  SHORT_LINK_PAID_FLIGHT_PER_STORE: "A paying store's reads of its record past its opens in flight that may be in flight at once (lib/short-link-open.ts, Claude 2's focal re-review on #3330 @125a390e49), in a count of that store's own every server instance shares, each place lapsing SHORT_LINK_FLIGHT_MS after it was taken and given back once the store pays for the read, so a paying store with room opens SHORT_LINK_STORE_READS_PER_HOUR + this many at once whatever other stores do. Admitted only while the store's hour holds fewer than SHORT_LINK_STORE_READS_PER_HOUR unpaid reads, so a paying store that has just run out of its own requests reads at most both figures an hour unpaid: not a plan's cost, since the store did not pay for those reads; a company cost under MR item 2, per such store, their number unknown, never zero: SHORT_LINK_UNPAID_COMPANY_COST.perRestingStore.paidStoreReadsPerHour, priced in tests/short-link-open-cap.test.ts under paidMonthCeilingUsdCents, awaiting the owner's approval.",
  SHORT_LINK_PAID_REFUSALS_PER_HOUR: "A paying store's opens refused past its paid reads in flight (SHORT_LINK_PAID_FLIGHT_PER_STORE) that may be refused one by one in an hour (lib/short-link-open.ts, Claude 2's focal on #3330 @39da7f44db, LEVE 2): each counted in a count of that store's own every server instance shares, with the give-back of its places; past it, or a count that cannot be read, the store pauses on its own (paidPauseMark, Claude 2's focal on #3330 @f6b792b9c3, MEDIUM): SHORT_LINK_TIRED_MS, its mark written where none is and kept so in the instance's memory, never doubled and counted in no shared hour, each open refused on it counted in the store's own count (SHORT_LINK_UNPAID_COMPANY_COST.perRestingStore.paidPause, its number across instances unknown, never zero). The figure bounds refusals one by one: within one burst at once, every open past the paid flight on an instance takes the refusal path before any mark exists. Not a plan's cost, since the store did not pay for those refusals; a company cost under MR item 2, per such store, their number unknown, never zero: SHORT_LINK_UNPAID_COMPANY_COST.perRestingStore.paidRefusalsPerHour, priced in tests/short-link-open-cap.test.ts under paidRefusalMonthCeilingUsdCents, awaiting the owner's approval.",
  SHORT_LINK_KNOWN_UNPAID_PER_HOUR: "Opens past SHORT_LINK_UNPAID_PER_HOUR, in the same shared count, that may still read while the hour is used, only for a link its store paid for on that instance a moment ago (lib/short-link-open.ts): one its store pays for is given back to the count, one that ends unpaid stays counted, so the shared count's unpaid reads are at most the two figures together an hour; not a plan's cost, since the store did not pay for it; a company cost under MR item 2, held in SHORT_LINK_UNPAID_COMPANY_COST.knownPerHour and priced in tests/short-link-open-cap.test.ts.",
  SHORT_LINK_REST_UNPAID_PER_HOUR: "Opens in an hour of stores over their own requests, in a second count every server instance shares, apart from SHORT_LINK_UNPAID_PER_HOUR (lib/short-link-open.ts): the first open of a link whose store is found resting, moved there out of the shared count once its store is known, and a store asked again whether it still rests, counted there before it is read; each one read and at most one SET of the store's resting mark. Past it (since 9 November 2026, Claude 2's first cost review) a first one is refused, never counted in the shared hour, and the store's mark is kept SHORT_LINK_TIRED_MAX_MS; a store due to be asked again rests in the instance's memory a minute, nothing sent; so a store over its own requests never uses the hour every other store's links need. What resting stores read past it is held per resting store and per instance, their numbers unknown, never zero (SHORT_LINK_UNPAID_COMPANY_COST.perRestingStore). Not a plan's cost, since the store did not pay; a company cost under MR item 2, site-wide, held in SHORT_LINK_UNPAID_COMPANY_COST.restPerHour and priced in tests/short-link-open-cap.test.ts (reviewed ceiling unknown, never zero, not approved).",
  STATUS_COUNTS_PER_ADDRESS_PER_HOUR: "Times one address may make one server instance count a request on the public status page in an hour (247 [SP4] unit 2, lib/status-page.ts, lib/local-limit.ts): a pace that only refuses, held in memory at no cost, so one client cannot use up the hour's reads; the page's cost is the company's, priced in tests/status-page.test.ts.",
  REPLY_FILE_LIMITS: "The kinds and the largest size of one file a creator may attach to a reply to a buyer's submission (750 [CD1] unit 1, lib/submission-rules.ts, pure rules with no I/O): not an allowance and not metered. The file's bytes are reserved against the plan's own storage before its upload is authorized (preauthorizeSubmission, the same arithmetic as lib/storage-reservations.ts), and its upload starts and requests come from the monthly upload allowance (lib/upload-budget-policy.ts), both already priced per plan. Nothing reads, stores or sends anything in unit 1; the routes, the email for each reply and the video transfer when a file is watched get their cost lines with the units that add them, and that transfer is unmeasured, unknown, never zero.",
  STORE_FORGET_MONTH_READ_COMMANDS: "The unwired monthly owner-report reader in lib/store-forget-retry.ts sends exactly four Redis commands per invocation. It has no production caller today; before it is wired, its frequency and non-zero command cost must be included in the reviewed company fixed-cost ceiling. Unknown funding stays unknown, never zero, and this is not a store plan allowance.",
  BACKUP_RUNS_PER_MONTH: "The daily backup of the whole database is a company cost, never a plan's (273 [BK1], inbox C4-44): its worst month is priced from a review's caps by lib/backup-cost.ts and counted once among the LLC fixed costs (lib/llc-fixed-costs.ts, line backup, 100% Marktmorgen under FX275), whose reviewed ceiling stays unknown, never zero, while BACKUP_COST_UNKNOWNS are open.",
  BACKUP_DAYS_PER_MONTH: "The UTC days a billing month touches for the daily backup, a company cost (273 [BK1], inbox C4-49): its worst month is priced by lib/backup-cost.ts among the LLC fixed costs (lib/llc-fixed-costs.ts, line backup, 100% Marktmorgen under FX275), never a plan's allowance.",
  BACKUP_RUNS_PER_DAY: "The backup's runs a UTC day at the most, a run and one new try after a failure, counted before any cost (lib/backup-run.ts, 273 [BK1], inbox C4-49); priced in the company's backup line (lib/backup-cost.ts, lib/llc-fixed-costs.ts line backup), never a plan's allowance.",
  BACKUP_MONTHLY_COPIES: "The months whose database copy the backup keeps past its daily retention, the 3 newest (273 [BK1], inbox C1-20261108-2021-C4-37 item 4): a company cost, counted in the backup's storage ceiling (lib/backup-run.ts, backupPeakSets) and priced in its company line (lib/backup-cost.ts, lib/llc-fixed-costs.ts line backup, 100% Marktmorgen under FX275), never a plan's allowance.",
  BACKUP_REPORT_READS_PER_DAY: "The daily report's two reads of the backup's outcome, counted in the backup's company cost line (lib/backup-cost.ts, lib/llc-fixed-costs.ts line backup), never a plan's allowance (273 [BK1], inbox C4-44).",
  SUPPORT_SENDER_DAILY: "Mail to our own support sent on through SES (lib/inbound-mail.ts, ALTO 1 of the email audit, 9 November 2026): a company fixed cost under MR item 2, never a plan's, counted before each forward and priced at its ceilings by supportForwardMonthlyUsd above, whose month is in docs/funded-exposure-review.md; its complete figure stays unknown, never zero.",
  SUPPORT_DAILY: "Mail to our own support sent on through SES (lib/inbound-mail.ts, ALTO 1 of the email audit, 9 November 2026): a company fixed cost under MR item 2, never a plan's, counted before each forward and priced at its ceilings by supportForwardMonthlyUsd above, whose month is in docs/funded-exposure-review.md; its complete figure stays unknown, never zero.",
  SUPPORT_FILE_BYTES_DAILY: "Mail to our own support sent on through SES (lib/inbound-mail.ts, ALTO 1 of the email audit, 9 November 2026): a company fixed cost under MR item 2, never a plan's, counted before each forward and priced at its ceilings by supportForwardMonthlyUsd above, whose month is in docs/funded-exposure-review.md; its complete figure stays unknown, never zero.",
  SUPPORT_HELD_NOTICES_DAILY: "Mail to our own support sent on through SES (lib/inbound-mail.ts, ALTO 1 of the email audit, 9 November 2026): a company fixed cost under MR item 2, never a plan's, counted before each forward and priced at its ceilings by supportForwardMonthlyUsd above, whose month is in docs/funded-exposure-review.md; its complete figure stays unknown, never zero.",
  SUPPORT_CREATOR_SENDER_DAILY: "Mail to our own support sent on through SES (lib/inbound-mail.ts, ALTO 1 of the email audit, 9 November 2026): a company fixed cost under MR item 2, never a plan's, counted before each forward and priced at its ceilings by supportForwardMonthlyUsd above, whose month is in docs/funded-exposure-review.md; its complete figure stays unknown, never zero.",
  SUPPORT_ANNOUNCED_CREATOR_DAILY: "Mail to our own support sent on through SES (lib/inbound-mail.ts, ALTO 1 of the email audit, 9 November 2026): a company fixed cost under MR item 2, never a plan's, counted before each forward and priced at its ceilings by supportForwardMonthlyUsd above, whose month is in docs/funded-exposure-review.md; its complete figure stays unknown, never zero.",
  SUPPORT_PUBLIC_DAILY: "Mail to our own support sent on through SES (lib/inbound-mail.ts, ALTO 1 of the email audit, 9 November 2026): a company fixed cost under MR item 2, never a plan's, counted before each forward and priced at its ceilings by supportForwardMonthlyUsd above, whose month is in docs/funded-exposure-review.md; its complete figure stays unknown, never zero.",
  SUPPORT_ANNOUNCED_DAILY: "Mail to our own support sent on through SES (lib/inbound-mail.ts, ALTO 1 of the email audit, 9 November 2026): a company fixed cost under MR item 2, never a plan's, counted before each forward and priced at its ceilings by supportForwardMonthlyUsd above, whose month is in docs/funded-exposure-review.md; its complete figure stays unknown, never zero.",
  HELD_RECHECKS_PER_DAY: "Company recovery work plus separate post_cancellation retention exposure, never a paid plan allowance: HELD_EXPOSURE in this registry and docs/funded-exposure-review.md count50 global daily rechecks, two actual bounded reads each, retained full stores/keys and aggregate counters. Actual case cap/rates remain unknown until reviewed; no zero subsidy.",
  PAGE_INCLUDED_BYTES: "What one studio request's own price already moves through the database and on to the browser (lib/sent-bytes.ts; UNIT_COST.studio prices fifty kilobytes): spent once a request, whatever its parts (IncludedBytes, made once by the page and handed to each reading and sending; C3-112 (2)): a part that fits in what is left counts nothing beyond the request that asked, and one that does not counts one studio request a megabyte (LEDGER_BYTES_PER_UNIT, STUDIO_UNIT_SENT_BYTES, AGENDA_UNIT_BYTES, held in tests/plan-cost-registry.test.ts). A threshold inside the studio line, not a figure of its own.",
  FREE_CALL_HOLDS_PER_DAY: "A pace on how often one email address may hold a free intro call's time in one store in a day (lib/free-call-rules.ts, 551 [FB1]): every hold is first taken from the plan's own monthly orders as FREE_CALL_ORDER_UNITS, before any email, so it adds no cost and only refuses.",
  BUYER_CAP_MONTHS: "Queue item 307 EC1: the cap on one closing's buyers (lib/closing-buyers-rules.ts, buyerNoticeCap), a post-cancellation funded exposure of docs/funded-exposure-review.md (closingBuyersCost above), the company's, not a plan's line.",
  BUYER_PAGES_PER_RUN: "Pages of a closing store's checkouts read in one run of the daily closing job (lib/closing-buyers.ts): inside the same exposure, bounded by its cap.",
  HOLD_PAGES_PER_RUN: "Pages of a closing store's memberships held, released or ended in one run (lib/closing-holds.ts): inside the same exposure.",
  REFUNDS_PER_REQUEST: "Refunds of members' unused time in one request (lib/closing-refunds.ts): the creator's money on the creator's account; its calls inside the same exposure.",
  EMAILS_PER_BUYER_PER_ENDING: "Emails one closing takes for a buyer (lib/closing-buyers-rules.ts), inside the same exposure's cap.",
  STRIPE_CALLS_PER_MEMBER: "Calls to the creator's Stripe account one member's closing takes at the most, the closing's call budget per buyer its cap allows (lib/closing-holds.ts, takeCalls): inside the same exposure (CLOSING_BUYER_COST).",
  MEMBERS_AT_ONCE: "How many members one closing works on at once: a pace inside the daily job's minute, not a figure of its own.",
  REFUND_CALLS_PER_MEMBER: "The part of STRIPE_CALLS_PER_MEMBER set aside for a member's refund (lib/closing-holds.ts): inside the same budget, not added to it.",
  PICTURES_PER_MINUTE: "A pace on the pictures a function answers (lib/picture-pace.ts, MM-SA-04), held in memory with no store command: it only refuses, and what it lets through is the CDN's picture of line visits.",
  RESEND_PER_SALE_PER_DAY: "A pace on how often one sale's purchase email may be sent again in a day (lib/resend-limits.ts; app/api/store/resend and lib/sales-bulk.ts, 767 [STN14] unit 4): it only refuses, and each email it lets through is taken from the store's own email figure before it goes (lib/email.ts, EmailMeter); its counter is the guard resend-sale (METERED_EMAIL).",
  RESEND_PER_STORE_PER_HOUR: "The same pace per store in an hour (lib/resend-limits.ts), shared by one email sent again and many at once: it only refuses; each email is taken from the store's email figure before it goes; its counter is the guard resend-store (METERED_EMAIL).",
  PICTURE_READS_PER_MINUTE: "A pace on how often one picture is read by a function (lib/picture-pace.ts, MM-SA-04), held in memory with no store command: it only refuses.",
  PICTURE_DOORS_PER_HOUR: "A pace on the studio's picture doors a store opens in an hour (lib/picture-door.ts, pictureDoorHour; rule 24 inventory A1), counted before the file store is asked or anything is signed: it only refuses, and each door it lets through has already taken a studio request (line studio). What a door writes is not priced by it: a picture never put on anything stays in the file store, at most PICTURE_DOOR_MAX fresh ones a store at a time, each at most MAX_IMAGE_BYTES (lib/product-image.ts), and is not deleted once its note is a day old. That retained storage and the file store's per-write charge have no line yet, so they are not certified, never zero.",
  CENTS_PER_MINUTE: "AI captions are bought at their own price, charged before the work (lib/auto-captions-rules.ts).",
  INDEXNOW_BATCH: "Addresses the daily IndexNow job announces in one POST to api.indexnow.org (lib/indexnow.ts, announceNewPages; the protocol takes at most 10,000 a request), for the whole site: one run a UTC day (vercel.json), DAY_WINDOWS a month, of the sitemap's own addresses only (app/sitemap.ts, never a store's or a customer's, so as many as the site's pages and growing only with a code change). What a run sends is INDEXNOW_RUN (commandsPerRunMost: the claim of #5434, one SISMEMBER an address, one SADD a batch the engines took and the release script), held by tests/indexnow-run-cost.test.ts; a run that finds the claim held sends the claim only. A scheduled job, bounded by its schedule, the sitemap and the batch, a company fixed cost like HAND_OVER_BATCH, not a plan's allowance; its dollar figure (the commands, the function's call and seconds, the bytes moved and the sent set kept, and the POSTs, for which no dated source here gives a price) is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  LAUNCH_HOLD_SECONDS: "How long a waitlist launch may wait, from its start, while its store is switched off after notices (lib/waitlist.ts, runLaunches and holdLaunch): a scheduled job, bounded by its schedule (a company fixed cost), adding no email (nothing is reserved or sent while held). Each held run takes, beyond the GET of the launch's record and the store read it already made, one pipeline of two EXPIRE (its send list and its record), read exactly; once the bound passes (or a renewal reads in another shape in the hold's last week), one LRANGE of the addresses already handled and one pipeline of SET, HDEL, DEL and SREM, once a launch. While a launch sends, every batch after a run's first reads the store again (storeForHandle, two GET), so a switch-off stops the rest of the run: at most one read per LAUNCH_BATCH emails, inside the same deadline; each batch's record write renews its send list in the same pipeline (one EXPIRE per LAUNCH_BATCH emails), so the list never lapses while the record lives. Like the job's other per-store work, its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  MAX_PAGES_PER_STORE: "Pages of Stripe Checkout Sessions (GET /checkout/sessions, up to 100 each) the five-minute job reads per store per run in each of its two walks of the last day (lib/checkout-sweep.ts, walkDay; audit A2, 9 November 2026): the completed checkouts on every store it sweeps, and the expired ones (of the last OPEN_HOURS, 25 hours) on a store with reminders, a list or counted orders, never the open ones. On a store whose orders are counted, each page of expired checkouts also gives back the order place of each one that closed unpaid and that we recorded as holding one when it opened (lib/order-admission.ts, releaseExpiredHolds and holdCheckout, #3970): one MGET a page when any row names an hour still in the window, then one GETDEL and one EVAL (SETTLE_ADMITTED) once a checkout whose record matches, never again for it (the record, nl:orders:held:, is taken; tests/store-data-registry.ts); so at most 3 store commands a sweep for the pages plus 2 a checkout once, besides the walk keys below. So at most 2 x 3 = 6 list calls each time a store is swept; a run sweeps a store once, unless Redis's SCAN hands its key back on another page (#3064 makes that once a run too), so with one sweep a run 2 x 3 x 288 = 1,728 a UTC day, 55,296 a billing month of 32 UTC days; Stripe bills no API call, and each run stops at its deadline. Each walk keeps its place for the next run (nl:sweep:walk:, tests/store-data-registry.ts): one GET a walk and at most one SET or DEL, so at most 4 store commands each time a store is swept, with one sweep a run 1,152 a UTC day, 36,864 a billing month, and only 2 a sweep (the GETs) for a store whose day of checkouts fits in one run; each value at most 220 bytes, kept a day. Held by tests/checkout-sweep-complete.test.ts. On a store with affiliates on, each page of completed checkouts also asks which of its paid ones already had their affiliate step settled (nl:sweep:aff:, one ZMSCORE a page) and writes the ones settled that run (one EVAL a page, KEEP_AFFILIATE_SETTLED: its one ZADD, one ZREMRANGEBYSCORE and one EXPIRE together, so the mark never outlives its expiry; only when any were), so a settled checkout is never passed to noteSession again: its bond, contact, code and partner reads are made once a checkout, not once a run (#4413, Claude 4 cloud X and Codex G); held by tests/affiliate-bond-sweep.test.ts. Past 3 pages a run, a walk carries on next run instead of reading the same newest pages again, so every session of the day is read in turn; a walk that takes more than an hour to reach the end of the day is said in the log every run it goes on. A scheduled job, bounded by its schedule (a company fixed cost), not a plan's allowance; like the job's other per-store work, its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  PENDING_LINK_SECONDS: "How long the five-minute job reads again a paid order whose affiliate link could not be read at checkout (lib/affiliates.ts notePendingLinks, owner's decision 6, 9 November 2026) before the creator is told: a span, not a figure; the reads it allows are PENDING_LINK_COMMANDS each run, and it ends well inside the day the job reads a store's checkouts (CONFIRM_WITHIN_SECONDS).",
  PENDING_LINK_COMMANDS: "The most commands one pending order's read takes in a run of the five-minute job (a code and a record, for the first click and again for the last: lib/affiliates.ts creditedByClicks), only until PENDING_LINK_SECONDS after it is first seen paid (and never past PENDING_SWEEP_SECONDS less PENDING_TELL_MARGIN after its checkout opened), at most PENDING_LINK_SECONDS / 300 + 1 runs (25), so at most 100 commands an order; besides them one MGET of the marks a page of checkouts with a ZSCORE an order of when it was last read (in the same round trip, so an order read through the company's list is not read again in the same run), one SET at its first sight and one when it is decided, and a ZADD or a ZREM with an EXPIRE of the company's list of pending orders each run it is read (PENDING_DUE_BATCH). Once credited: its offers already paid read from the buyer's payments on the creator's Stripe account, at most PENDING_OFFER_PAGES requests; a membership's subscription changed by one idempotent request and, when its answer is lost, read back by one more, and its first invoice read by one; a booking's lead written by recordLead and, when that did not write it, tried again at the next runs inside the same deadline; every offer taken after paying without an affiliate on it reads the mark of the order it rides on once (one GET, whether that order was pending or not), and, when that order was credited through its pending link, the affiliate's record once (one more GET), both inside the offer's own order (line orders). Every Stripe request is made inside the run's deadline (stripeWait) or not at all. Past the deadline it is never read again: the creator's notice is tried at most REFUSED_TRIES times, one a run, each HEXISTS, the count of refusals (REFUSED_TRY_COMMANDS), two SETs of the mark, and the notice is one of the store's own emails (line store-email), taken from its figure before it is sent and refused past it, so at most REFUSED_TRIES emails an order and no email sent again on an uncertain answer. Writing the sale or a booking's lead once it is credited is noteSession's, noteCharge's and recordLead's, the order's own (line orders). Only an order whose read did not answer at checkout carries the mark (attributionOrPending): no buyer's choice makes one, and a read that answers adds none, at checkout fewer reads than before (the browser's own affiliate is read by its id alone). A scheduled job, bounded by its schedule and the deadline, a company fixed cost like MAX_PAGES_PER_STORE, not a plan's allowance; like the job's other per-store work, its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  PENDING_OFFER_PAGES: "Pages of a hundred of a buyer's payments read for the offers after paying of an order whose pending link was confirmed (lib/affiliates.ts creditOffersOf), at the most, as lib/upsell.ts reads them in its job (OFFER_PAGES_IN_JOB): reads on the creator's own Stripe account, inside the five-minute job's deadline, part of PENDING_LINK_COMMANDS's work; more than that is not known, and the order's offers are read again at the next run.",
  PENDING_DUE_BATCH: "Pending orders of the company's list the five-minute job reads by itself in one run (lib/affiliates.ts notePendingDue): one ZRANGEBYSCORE a run for the whole company, then for each its store, its mark and its checkout (one Stripe request), and the same work as a listed order's (PENDING_LINK_COMMANDS). A scheduled job, bounded by its schedule and the batch, a company fixed cost like HAND_OVER_BATCH, not a plan's allowance; not yet a line of lib/llc-fixed-costs.ts, so not certified, never zero.",
  PENDING_TELL_MARGIN: "What a pending link's deadline leaves before the five-minute job stops reading its checkout (lib/affiliates.ts): the notice's REFUSED_TRIES tries, one a run, and one run more. A span, not a figure; the work it allows is PENDING_LINK_COMMANDS.",
  PENDING_SWEEP_SECONDS: "The day the five-minute job reads a checkout for, as lib/affiliates.ts counts a pending link's deadline (CONFIRM_WITHIN_SECONDS, held equal by tests/affiliate-pending-link.test.ts). A span, not a figure.",
  PAYPAL_PENDING_BATCH: "PayPal orders whose affiliate link is pending that the five-minute job tries in one run of a store (lib/affiliates.ts notePayPalPendings): one ZRANGEBYSCORE of the store's list a run, only for a store selling through PayPal with an affiliate program, then for each order its paid record (GET), its listing's title and the same work as a Stripe order's (PENDING_LINK_COMMANDS), and a ZREM or a ZADD with its EXPIRE; besides them, once a run, the store's list of deleted people (lib/paypal-delivery.ts deletionListId: the store's record, and for a store from before lists the one write ensureListId makes, as an erasure does), and for each order the person's own-deletion mark (one HGET, erasedSincePaid) before its work and, once it is credited through its link, once more after it, with, when that says deleted, one EVAL taking back the bond (and, when its reply is not known, the ZADD and EXPIRE that keep the order for the next run, where it is read again but credited no more; Claude 4 cloud AB, MEDIUM on #3479). A scheduled job, bounded by its schedule and the batch, a company fixed cost like HAND_OVER_BATCH, not a plan's allowance; not yet a line of lib/llc-fixed-costs.ts, so not certified, never zero.",
  PLANS_PER_RUN: "Payment plans the daily plans job tries in one run (lib/plans.ts, settlePlans; app/api/cron/plans/route.ts): two read commands a run and, for each plan tried, at most eight Redis commands of its own (four more since a plan naming its store is put back only while that store is live, MOVE_IF_LIVE) and three calls to the creator's Stripe account (eleven for a plan past its own end with payments to give back: its paid invoices from the end on, the balance, and for at most three of them the refunds made and the refund, lib/plan-late-refunds.ts), inside a 25-second share of the run (PLAN_SETTLE_RUN, held by tests/payment-plan-stuck.test.ts). A plan its account refuses is tried at growing intervals for PLAN_GIVE_UP_DAYS, then once every PLAN_STUCK_RETRY_DAYS until the account answers (never let go), its creator emailed once (tellCommandsPerPlan; the email is the store's own, from its email figure); a payment after its end owed back for PLAN_OWED_TELL_DAYS tells its creator once the same way, and each buyer whose late payment was given back is emailed once from the store's transactional figure (lateTellCommandsPerPlan, at most lateTellsPerTry a try, lib/plan-late-notice.ts); a failure not its account's is tried at the next run, every try inside the limit. A scheduled job that keeps buyers from being charged past their last payment, bounded by its schedule and the limit: a company fixed cost, not a plan's allowance; Stripe bills no API call, and its Redis commands are not yet a line of lib/llc-fixed-costs.ts, so they are not certified, never zero.",
  REFUND_WATCH_BATCH: "Paid PayPal orders the refund watch looks at for a store in one run of the five-minute job (lib/paypal-sales.ts, watchPayPal; C4-13): one ZRANGEBYSCORE of the store's watch list a run, of PAYPAL_WATCH_BATCH orders (the one batch, priced as a read in NOT_A_COST.PAYPAL_WATCH_BATCH), then for each due order one GET of its capture at PayPal (no dated source here gives PayPal's price per API call: an open gap, never zero), the paid record's GET and one write of the list, each order no more often than nextLook (hourly the first week, then every six hours, then daily; daily until the paid record ends, 400 days, only for a status not known here) (PAYPAL_REFUND_WATCH, held by tests/paypal-reversed-access.test.ts). A scheduled job, bounded by its schedule and the batch, a company fixed cost like HAND_OVER_BATCH, not a plan's allowance; its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  PENDING_SWEEP_BATCH: "Pending PayPal orders the sweep asks PayPal about for a store in one run of the five-minute job (lib/paypal-sales.ts, watchPayPal; Claude 6's second money review of #3392): one ZRANGEBYSCORE of the store's pending list a run, of PAYPAL_WATCH_BATCH orders (the one batch, priced as a read in NOT_A_COST.PAYPAL_WATCH_BATCH), then for each order the opened record's and the paid record's GET, one GET of the order at PayPal (no dated source here gives PayPal's price per API call: an open gap, never zero) and at most one write of the list, ZREM or ZADD XX to its back; each order at most 30 days, its opened record's life (PAYPAL_PENDING_SWEEP, held by tests/paypal-reversed-access.test.ts). A scheduled job, bounded by its schedule and the batch, a company fixed cost like REFUND_WATCH_BATCH, not a plan's allowance; its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  HAND_OVER_BATCH: "PayPal orders still owed their hand-over that the five-minute job's sweep of a store tries again in one run (lib/paypal-delivery.ts, handOverAgain; #2909): one ZRANGEBYSCORE of the list a store with PayPal a run, then for each order tried at most four commands of its own (GET of the paid record, ZSCORE of the refund mark, at most two ZREM or ZADD of the list) besides the hand-over's own work, which is the order's (line orders): at most 1 + HAND_OVER_BATCH x 4 commands of its own a store a run, and at most HAND_OVER_BATCH hand-overs tried, each order at most once a run (PAYPAL_HAND_OVER_RETRY, held by tests/paypal-handover-cost.test.ts). A receipt the sender did not accept reruns its order's hand-over at most receiptTriesPerOrder times in its window, each try at most commandsPerReceiptTry commands (PAYPAL_RECEIPT_RETRY_COMMANDS an order), and at most one request a sender attempt through the one sender kept for it. The same sweep's watch of PayPal refunds (watchPayPal, lib/paypal-sales.ts) reads, for each payment refunded in full that it tells the store's webhooks of, the person's own-deletion note once (PAYPAL_REFUND_TOLD); its other per-order commands are REFUND_WATCH_BATCH and PAYPAL_REFUND_WATCH. A scheduled job, bounded by its schedule and the batch, a company fixed cost like MAX_PAGES_PER_STORE, not a plan's allowance; like the job's other per-store work, its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  OUTBOX_PER_RUN: "Webhook events noticed once (a free copy's confirmed address, a list sign-up) that could not be queued when they happened, given to emitEvent again by the five-minute job (lib/webhook-outbox.ts, replayKept; #4284, #4275): one ZRANGEBYSCORE a run (OUTBOX_JOB_COMMANDS), then at most OUTBOX_PER_RUN events a run, each at most OUTBOX_COMMANDS_PER_EVENT commands of its own besides emitEvent's, which is the event's own as when it is queued at once; each kept at most a week (OUTBOX_KEEP_SECONDS) and at most OUTBOX_RECORD_MAX_BYTES, and at most OUTBOX_MAX_KEPT kept at once in the whole site (a company ceiling counted in the write that keeps one, past which the event is let go and said: at most 4 MB of records and as many members in line, held by tests/webhook-outbox.test.ts), waiting twice as long after each failed try (OUTBOX_FIRST_WAIT_SECONDS, never past a day). Keeping one costs the request that noticed it two commands more, only when its queueing failed. A scheduled job, bounded by its schedule and the batch, a company fixed cost like MAX_PAGES_PER_STORE, not a plan's allowance; its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  STRIPE_LOOKUPS_PER_STORE: "Calls to the creator's Stripe account the five-minute job makes per store per run to tell whose a refunded charge is and to read a canceled member's address (lib/webhooks.ts, watchStore): a scheduled job, bounded by its schedule (a company fixed cost); Stripe bills no API call, and a membership's charge (three calls) is taken from the same ten, so no run asks more than before.",
  DEMO_SESSIONS_PER_DAY: "Sessions the whole site may open in a day, the studio demo without sign-up (256 [KJ1], lib/studio-demo-rules.ts; off while STUDIO_DEMO_ON is false): not a plan's cost, since a demo session belongs to no store; a company exposure under MR item 2, priced in docs/studio-demo.md ($1.53 a day at the most, held by tests/studio-demo-rules.test.ts) and covered from the minimum base, with its line in docs/funded-exposure-review.md needed before it is turned on.",
  DEMO_COMMANDS_PER_DAY: "Database commands the demo's accepted openings and actions together may send in a day (refusals are priced apart, DEMO_REFUSALS_PER_DAY), reserved at the worst before a session opens: the studio demo without sign-up (256 [KJ1], lib/studio-demo-rules.ts; off while STUDIO_DEMO_ON is false): not a plan's cost, since a demo session belongs to no store; a company exposure under MR item 2, priced in docs/studio-demo.md ($1.53 a day at the most, held by tests/studio-demo-rules.test.ts) and covered from the minimum base, with its line in docs/funded-exposure-review.md needed before it is turned on.",
  DEMO_SESSIONS_PER_ADDRESS_PER_DAY: "Demo sessions one address or network may open in a day: a pace that only refuses, inside the day's caps of the studio demo without sign-up (256 [KJ1], lib/studio-demo-rules.ts; off while STUDIO_DEMO_ON is false): not a plan's cost, since a demo session belongs to no store; a company exposure under MR item 2, priced in docs/studio-demo.md ($1.53 a day at the most, held by tests/studio-demo-rules.test.ts) and covered from the minimum base, with its line in docs/funded-exposure-review.md needed before it is turned on.",
  DEMO_SESSION_WORST_COMMANDS: "The most commands one demo session can send, reserved whole when it opens: inside the day's commands of the studio demo without sign-up (256 [KJ1], lib/studio-demo-rules.ts; off while STUDIO_DEMO_ON is false): not a plan's cost, since a demo session belongs to no store; a company exposure under MR item 2, priced in docs/studio-demo.md ($1.53 a day at the most, held by tests/studio-demo-rules.test.ts) and covered from the minimum base, with its line in docs/funded-exposure-review.md needed before it is turned on.",
  DEMO_REFUSALS_PER_DAY: "Refused demo requests counted in a day, past which the door answers after its reads (one, or two for a made-up cookie) and writes nothing: priced at their worst in the studio demo without sign-up (256 [KJ1], lib/studio-demo-rules.ts; off while STUDIO_DEMO_ON is false): not a plan's cost, since a demo session belongs to no store; a company exposure under MR item 2, priced in docs/studio-demo.md ($1.53 a day at the most, held by tests/studio-demo-rules.test.ts) and covered from the minimum base, with its line in docs/funded-exposure-review.md needed before it is turned on.",
  RESEARCH_ANSWERS_PER_DAY: "New answers the company's creator survey takes in one UTC day from everyone together (app/api/creators/route.ts, lib/creator-research-room.ts; Claude 7 on #3584): a cap that only refuses, one counter a day (INCR and EXPIRE NX), inside the list's own ceiling RESEARCH_MAX_ANSWERS. The company's own research form, not a store's or a plan's cost.",
  RESEARCH_RESERVED: "Places of the company's creator survey list kept for signed-in accounts, one an account (app/api/creators/route.ts, lib/creator-research-room.ts; Claude 3's LOW 1 on #3584, option A): inside the list's own ceiling RESEARCH_MAX_ANSWERS, so no byte or answer is added. Priced per answer: one GET of the session, only when the request carries its cookie, and one LRANGE of the list inside the keeping script (at most RESEARCH_MAX_ANSWERS rows of RESEARCH_ANSWER_MAX_BYTES), each answer still under the connection's 5 an hour. The company's own research form, not a store's or a plan's cost.",
  DEMO_REFUSALS_PER_ADDRESS_PER_DAY: "Refused demo requests one address or network may count in a day, each counted for the whole site only inside it, so one address cannot spend the day's DEMO_REFUSALS_PER_DAY: a pace that only refuses, inside the day's counted refusals of the studio demo without sign-up (256 [KJ1], lib/studio-demo-rules.ts; off while STUDIO_DEMO_ON is false): not a plan's cost, since a demo session belongs to no store; a company exposure under MR item 2, priced in docs/studio-demo.md ($1.53 a day at the most, held by tests/studio-demo-rules.test.ts) and covered from the minimum base, with its line in docs/funded-exposure-review.md needed before it is turned on.",
  DEMO_REFUSALS_PER_SESSION: "Refused actions one live demo session may count in its own record, whoever shares its address, past which its next actions are answered after one read and write nothing: priced with each day's openings in the studio demo without sign-up (256 [KJ1], lib/studio-demo-rules.ts; off while STUDIO_DEMO_ON is false): not a plan's cost, since a demo session belongs to no store; a company exposure under MR item 2, priced in docs/studio-demo.md ($1.53 a day at the most, held by tests/studio-demo-rules.test.ts) and covered from the minimum base, with its line in docs/funded-exposure-review.md needed before it is turned on.",
  DEMO_REFUSAL_WORST_COMMANDS: "The commands one refused demo request sends at the most, priced with the refusals of the studio demo without sign-up (256 [KJ1], lib/studio-demo-rules.ts; off while STUDIO_DEMO_ON is false): not a plan's cost, since a demo session belongs to no store; a company exposure under MR item 2, priced in docs/studio-demo.md ($1.53 a day at the most, held by tests/studio-demo-rules.test.ts) and covered from the minimum base, with its line in docs/funded-exposure-review.md needed before it is turned on.",
  CHARGE_REFUND_LOOKUPS: "Charges whose refunds the five-minute job that takes group places back reads in one run for one store (lib/group-buy.ts, revokeRefundedGroups, chargeRefundsSettled): one GET /refunds?charge= of one page of up to 100, only for a succeeded part refund of a payment that paid for a group purchase on a charge read refunded in full without covering it by itself, after the handled mark and the payment's purchase were read (no extra store command), so at most CHARGE_REFUND_LOOKUPS calls a store every five minutes, inside the run's deadline; a part past it holds the anchor and is read next run. Each charge is asked once a run at most (a second part of it reads the run's answer), and one found with a part on its way is asked again only after CHARGE_HELD_RECHECK_SECONDS (an hour): one GET of its purchase's held mark before a lookup (none once the run's lookups are spent) and one SET EX after a lookup that found it held. The same job's other store commands a run, besides the refund rows: the GET of the store's mark, anchor, pass and the account the anchor is of (one pipeline of 4); with no anchor of the store's account today, one ZSCORE and one ZRANGEBYSCORE of the accounts left, then up to two ZADD and one ZREMRANGEBYRANK, at most REFUND_ACCOUNTS_KEPT (16) members; the HGETALL of the retry list; the GET, SMISMEMBER and SET or DEL of its place in the lost disputes; the SET of the pass after each page read; one EVAL at the pass's end; and, for a group refund on its way over a week, one SET NX EX of its purchase's alert mark. So at most GROUP_REFUND_RUN.jobCommands (23) + 2 x CHARGE_REFUND_LOOKUPS (20) = 43 commands of the job's own a store a run, whatever the rows, 43 x 288 runs a UTC day x 32 UTC days = 396,288 a store a billing month, plus GROUP_REFUND_RUN.commandsPerOtherRow (4) for each row read of a payment that paid for no group purchase (held by tests/group-buy-refunds-cost.test.ts). A scheduled job, bounded by its schedule (a company fixed cost) like MAX_PAGES_PER_STORE, not a plan's allowance; Stripe bills no API call. Like the job's other per-store work, its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  PAYPAL_PAST_SECONDS: "How long after a creator disconnects PayPal the five-minute job still asks PayPal about the orders it took (lib/paypal-sales.ts, paypalMerchant; lib/paypal-delivery.ts, sweepPayPal; Claude 7, 12 November 2026): 180 days, PayPal's refund window, the same as a paid order's watch (nextLook). Each run first counts the store's three PayPal lists with three ZCARD in one round trip; with none left, once three days have passed since the disconnection (PAYPAL_OPEN_ORDER_SECONDS: an order opened before it can still be approved until then), the kept account is forgotten (one store write) and the store leaves the sweep; with some left the run costs what a connected store's does (PAYPAL_WATCH_BATCH, HAND_OVER_BATCH). So at most 3 x 288 runs a UTC day x 32 UTC days = 27,648 commands a disconnected store a billing month on top of those, for at most 180 days, plus one ZCARD a studio page view while the account is kept (PAYPAL_PAST_WATCH, held by tests/paypal-disconnected-window.test.ts). A scheduled job, bounded by its schedule, the window and the batches, a company fixed cost like MAX_PAGES_PER_STORE, not a plan's allowance; like the job's other per-store work, its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  PENDING_GIVE_UP_SECONDS: "How long after its order was opened a PayPal payment PayPal never confirmed is canceled (lib/paypal-sales.ts, watchPayPal and cancelOrder; Claude 7, 12 November 2026): 29 days, one day before the pending order's record ends (30 days, watchLater), so the cancellation runs while the record still says which store, product and price it was. A time, not a cost: the order was already on the pending list, read under PAYPAL_WATCH_BATCH; its cancellation adds once per order one round trip of two commands (SET NX of its mark, CANCELED_KEPT_SECONDS; ZADD NX on the notice queue) and one of two (ZREM, DEL), and one ZREM of the queue once its buyer's notice went, besides its notices (CANCEL_NOTICE_TRIES). Never zero: those commands are the job's, uncounted in dollars like its other per-store work.",
  CANCEL_NOTICE_TRIES: "The most times a canceled PayPal order's buyer notice is tried (lib/paypal-sales.ts, cancelOrder and retryCancelNotices; lib/paypal-cancel.ts, tellCanceled; Claude 7, 12 November 2026): 1 + CANCELED_KEPT_SECONDS / CANCEL_NOTICE_EVERY_SECONDS = 121, the first at the cancellation and then one every six hours only while the sender certainly refused it (\"refused\": nothing sent); one the sender took, or may have taken (\"uncertain\"), is never tried again, so at most one buyer notice delivered an order. The creator's notice is tried the same way, on its own place in the queue, so at most one creator notice delivered an order too. Each under its own idempotency key (nimbus-paypal-cancel: and nimbus-paypal-cancel-creator: with the order). They are counted as the order's emails (meter \"order\", EMAIL_SITES): an order canceled this way never gets its receipt, because its record is let go with the cancellation, so they take the place of the order's confirmation and its second email. A refused try sends nothing; its commands (one GET of the mark, one ZADD or ZREM of the queue, one store read) are the job's. Never zero.",
  CANCELED_KEPT_SECONDS: "How long a canceled PayPal order's mark is kept (lib/paypal-sales.ts, canceledKey; Claude 7, 12 November 2026): 30 days, at most one key of about a kilobyte an order canceled (nl:ppsell:canceled: in tests/store-data-registry.ts). It bounds the notice's tries (CANCEL_NOTICE_TRIES) and is read by the page a buyer comes back to (app/[handle]/thanks/page.tsx, canceledFor): one GET a view, only when the order is neither paid nor pending, inside the page's own thanks-view limit. A time, not a plan's allowance; never zero.",
  CANCEL_NOTICE_EVERY_SECONDS: "How long after the sender refused a canceled PayPal order's buyer notice it is tried again (lib/paypal-sales.ts, retryCancelNotices; Claude 7, 12 November 2026): six hours, so at most 4 tries an order a day and CANCEL_NOTICE_TRIES in all. A time, not a cost; never zero.",
  CANCEL_NOTICE_BATCH: "The canceled PayPal orders' buyer notices one run of the five-minute job tries again, for every store together (lib/paypal-sales.ts, retryCancelNotices, called once a run by lib/checkout-sweep.ts): one ZRANGEBYSCORE of the queue a run (288 a UTC day, 9,216 a 32-day month, for the company, not a store), with LIMIT 0 25, then for each due order at most one GET, one store read, one send try and one ZADD or ZREM. A scheduled job, bounded by its schedule and the batch, a company fixed cost like MAX_PAGES_PER_STORE, not a plan's allowance; like the job's other work, its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  PAYPAL_WATCH_BATCH: "PayPal orders the five-minute job's sweep of a store with PayPal reads from each of its two lists in one run (lib/paypal-sales.ts, watchPayPal; Claude 5 on #2909): one ZRANGEBYSCORE of the pending payments and one of the orders due a refund look, each with LIMIT 0 PAYPAL_WATCH_BATCH, so 2 commands a store a run, due orders or not, and each reply at most PAYPAL_WATCH_BATCH order ids (at most 36 characters each); a store is swept at most once a run (lib/checkout-sweep.ts walks the list of stores once, stops at its end or the run's deadline, and skips a store already swept that run when SCAN hands its key back on another page), so at most 2 x 288 runs a UTC day x 32 UTC days = 18,432 of these reads a store a billing month (PAYPAL_WATCH_RANGES, held by tests/paypal-watch-cost.test.ts). A scheduled job, bounded by its schedule and the batch, a company fixed cost like MAX_PAGES_PER_STORE, not a plan's allowance. Not stated here: the commands and PayPal calls of each order read (at most PAYPAL_WATCH_BATCH of each list a run), which are bounded in number by the batch but not yet counted command by command. Like the job's other per-store work, its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  LOST_DISPUTE_PAGES: "Pages of Stripe's closing events (GET /events, up to 100 each) read per store per run by each of the seven five-minute jobs that take things back after a lost dispute (lib/refunds.ts, lostDisputesSince; lib/licence-keys.ts, lib/call-meetings.ts, lib/review-proof.ts, and the checkout sweep's gifts, pre-orders and purchases for several, lib/gifts.ts, lib/preorders.ts and lib/group-buy.ts, asked only of a store that ever sold one, and the checkout sweep's certificates' refund pass, lib/certificate-refunds.ts, asked of a store with a course at most once every CERTIFICATE_PASS_EVERY_SECONDS, and priced per plan in its own line, certificate-refund-pass; queue 388 [TB14]), so at most 7 x LOST_DISPUTE_PAGES calls a store every five minutes, inside each run's deadline and with no other call per dispute: a scheduled job, bounded by its schedule (a company fixed cost); Stripe bills no API call. Each lost dispute read becomes one row, handled once (its event id kept as read), with the store commands a refund row of the same job takes (SISMEMBER, SADD and EXPIRE of the read set, or for gifts, pre-orders and purchases for several the SISMEMBER, SADD and EXPIRE of the read set, the GET of the payment's gift, pre-order or purchase for several and the read of that gift, pre-order or purchase for several and of what it gave (GET, HGET or HGETALL), each reply read in its exact shape so a row left unknown is read again next run, at most once a row a run, and the closing write: the key revoked (first the sale's place marked refunded, one HSETNX through the store's room, and one HGET when it already holds a key, lib/licence-keys.ts REFUNDED_SALE; Claude 2's second review of #2868; a full refund still pending marks it PENDING_REFUND_SALE instead and is read again each run until it settles, and when it goes through, or a failed or canceled refund row is read, one EVAL of SALE_SWAP turns that mark final or clears it, never growing the place, after the same payment lookups as a refund row and inside REFUND_LOOKUPS; Claude 2's focal review of #2868; a succeeded refund that is only part of a charge read as refunded in full first reads that charge's refunds, one GET /refunds?charge= of up to 100 rows taken from the same REFUND_LOOKUPS, with no store command, and is held as pending while one of them is still on its way; Claude 2's focal money review of #2868 at 9fa5c95602), the meeting ended, the review marked, the gift, pre-order or places of a purchase for several taken back as for a full refund; for a call refunded in full, the calendar feed's changed mark too: SET, INCRBY and EXPIRE, lib/call-records.ts, markBookingsChanged, at most REFUND_LOOKUPS a store a run), at most 100 x LOST_DISPUTE_PAGES rows a job a run, inside the same schedule and deadline as the refund rows. When there are more than a run may read, the job keeps its place in one key (GET at the start, then, once every row read is handled, one SMISMEMBER of the read set, or for the certificates' pass one ZMSCORE of its set of rows handled, and SET or DEL: 3 commands a run, lib/refunds.ts, lostCursorKey and confirmLostRead; a run that could not handle every row writes nothing) and the next run reads on from there.",
  MEET_REFUND_PLACE_COMMANDS: "The Redis commands one run of the meetings' refund job (lib/call-meetings.ts, refundsOf, in the five-minute meetings job for each store with meetings still to come) sends for its place in the store's refunds, outside the rows it reads: one GET of the anchor and one of the pass, for a store with no anchor yet one SET NX EX of it before Stripe is asked anything (so a first turn that fails still leaves the next one reading from there; pre-review of claude5/call-refund-stores-cursor), its reply read exactly and, when another run wrote one first (null), one GET of that one (Codex X4 on #3462), then at most three writes (at the end of a pass the anchor written, the read set's expiry renewed and the pass deleted; otherwise the pass kept or deleted and the anchor and the read set written or their expiry renewed, so a call's refund held for later never lets them lapse), so at most 7 a store a run where it was at most 3 before; held by tests/call-meetings-refund-pass.test.ts. The pass (nl:meet:rf:<callsId>:pass, one key a store under 400 bytes, kept seven days after it last moved) lets a read longer than a run go on from the last refund read instead of the newest pages again (Claude 5's audit of the Stripe reads, A3; pre-review of claude5/call-refunds-confirmed), so no Stripe page is added: a run still reads at most REFUND_PAGES (2) pages of GET /refunds, one of them the newest page when it resumes a pass, and makes at most REFUND_LOOKUPS (10) checkout lookups. A scheduled job, bounded by its schedule (a company fixed cost); Stripe bills no API call.",
  MEET_REFUND_ROW_COMMANDS: "The Redis commands one refund row of the meetings' refund job (lib/call-meetings.ts, refundsOf) sends at the most outside the meeting's own closing writes (callRefunded, markBookingsChanged and releaseClaim, as before): one SMISMEMBER of the read set (the refund read before, and the mark of a call's refund held for later), one write of at most three commands (SADD and EXPIRE of the read set, with the SREM of the call mark once handled; or SADD and EXPIRE of the call mark of one held for later, the owner's decision 18), and one SET NX EX of the day's alert for a call's refund on its way more than seven days (at most once a day a charge, nl:meet:rf:<callsId>:said:<charge>); only a row whose refund may end a meeting (on its way, whatever its charge reads, or succeeded on a charge read refunded in full, or a lost dispute) sends any. At most 100 x REFUND_PAGES rows a run, plus the lost disputes' rows (LOST_DISPUTE_PAGES). A scheduled job, bounded by its schedule (a company fixed cost).",
  MEET_CHARGE_READS: "Calls to the creator's Stripe account one run of the meetings' refund job makes to read a charge's refunds (GET /refunds?charge=, up to 100 rows, lib/call-meetings.ts chargeRefundsSettled, at the pinned STRIPE_LIST_VERSION), only for a call's refund that succeeded on a charge read refunded in full without covering it by itself (a refund in parts, the owner's decision 18), each charge once a run, apart from the checkout lookups (REFUND_LOOKUPS), so a part held for later never takes the lookups of new refunds; no store command is sent for it. A scheduled job, bounded by its schedule (a company fixed cost); Stripe bills no API call.",
  MEET_REFUND_STORES: "The stores one run of the meetings' refund job (lib/call-meetings.ts, readRefunds, in the five-minute meetings job) reads the refunds of, at the most: the 20 whose turn is oldest (the stores never read first, in the order they came in, then the ones read longest ago), so every store with meetings to come has its turn in a known order (before: ZRANGEBYSCORE nl:meet:stores ... LIMIT 0 20 by the last meeting's end took the same twenty every run and the 21st onwards never had a refund read). 20 is a ceiling, not the rate: the meetings get six seconds of the run in all (app/api/cron/mail/route.ts), so the stores really read a run are as many as fit in what is left of them, often five to twelve, and the rotation takes ceil(stores / that) runs; a store not reached keeps its turn, a store whose read failed or that did not read keeps an anchor (written before Stripe is asked, or one a day back), so its next turn reads from there however long the rotation, and a turn that waited more than a day is said in the log once a day. Each store read costs what MEET_REFUND_PLACE_COMMANDS, MEET_REFUND_ROW_COMMANDS, MEET_CHARGE_READS, REFUND_PAGES, REFUND_LOOKUPS and LOST_DISPUTE_PAGES price, as before (at most 20 stores a run before too). Held by tests/call-meetings-refund-stores.test.ts. A scheduled job, bounded by its schedule (a company fixed cost); Stripe bills no API call.",
  MEET_REFUND_TURN_COMMANDS: "The Redis commands one run of the meetings' refund job (lib/call-meetings.ts, readRefunds) sends on the store list and its rotation, outside each store's own refunds: the ZRANGEBYSCORE and ZREM of the stores whose last meeting ended a day ago (as before), one ZUNIONSTORE and one ZINTERSTORE that keep the rotation (nl:meet:refund-turns, one member a member of nl:meet:stores, no more, with a time each: the list's members a second time, under 100 bytes each, in tests/store-data-registry.ts) in step with the list, one ZRANGEBYSCORE of the stores new to it (at most 1,000) and one ZADD XX GT stamping them with the time they came in, one ZRANGEBYSCORE WITHSCORES of the 20 oldest turns, one ZADD XX of the turns taken, only when the oldest turn waited more than a day one SET NX EX of the day's log line (nl:meet:refund-turns:said): 9 a run at most, where it was 3 before; plus one SET NX EX of the anchor of each store of the turn that did not read (at most MEET_REFUND_STORES, in the same pipeline as the ZADD). Held by tests/call-meetings-refund-stores.test.ts. A scheduled job, bounded by its schedule (a company fixed cost).",
  NOTICE_STORES_PER_RUN: "The stores one run of the daily notice of held community items reads, at the most (543 [CM2] unit 2, lib/community-held-notice.ts, noticeHeldStores, in the courses job; Claude 2's MEDIUM on #3033): 500, in their turn, the store that waited longest first, and only stores whose community held something in the last HELD_DAYS + 1 days. A run sends storesWithHeld's three commands (ZREMRANGEBYSCORE, ZUNIONSTORE, ZRANGEBYSCORE), one ZSCORE a store in line and, for stores let go, one pipeline of a ZREM and their ZSCOREs and at most one ZADD; each store visited is its store read (storeForId: the GET of its id and the store's own read) and NOTICE_VISIT_COMMANDS more, the queue counted read only (heldWaiting: one ZRANGEBYSCORE and one MGET of at most MAX_HELD records, each at most the bytes its hold took from the data room), the day's mark (SET NX) and its turn passed (ZADD). Nothing is swept, claimed, noted or deleted by the run: an expired item is refused by the sweeps a member's hold and the creator's queue already run. Its email is the store's own figure (EMAIL_SITES). Held by tests/cm2-u2-daily-notice.test.ts. A scheduled job, bounded by its schedule and this ceiling, a company fixed cost like MEET_REFUND_STORES, not a plan's allowance; its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  GIVEN_UP_LINES_PER_DAY: "A cap on the lines passed-over Stripe events leave for each endpoint of a store a day, at most MAX_ENDPOINTS endpoints a store a day, past which one summary line an endpoint counts the rest (lib/webhooks.ts, markGivenUp): no endpoint is called and no delivery taken; what the lines keep is bounded in tests/store-data-registry.ts (nl:hooks:d:, nl:hooks:evt:), and the job that writes them is the five-minute schedule's (a company fixed cost). Each line written is read back once, one GET of a notice line, only on a reply it cannot read (lib/webhooks.ts, writeLines; DELIVERY_READ_BACK), inside the same five-minute schedule.",
  SKIPPED_LINES_PER_DAY: "A cap on the lines a store's log gets in a UTC day for messages not kept (too large to keep, or made with the month's webhook deliveries used), each reason on its own, past which one summary line an endpoint counts the rest (lib/webhooks.ts, skippedLines): no endpoint is called and no delivery taken; what the lines and the day's counts keep is bounded in tests/store-data-registry.ts (nl:hooks:d:, nl:hooks:wait:). Each line written is read back once, one GET of a notice line, only on a reply it cannot read, and a message whose line is not there then gives its day's count back with one DECR and its place's mark with one DEL (lib/webhooks.ts, writeLines and countNotKept; DELIVERY_READ_BACK, held in tests/webhooks-read-back-cost.test.ts): at most MAX_ENDPOINTS GETs, one DECR and one DEL a message, inside the request or the job that made the message. The day's count is taken once a message (SKIP_COUNT, Codex X6 on #3446: one EVAL billed 1 + GET + INCR + EXPIREAT + SET + EXPIREAT, where the INCR and its EXPIREAT were two) and its mark let go with one DEL once its lines are in the log: four commands more a message not kept, which sends nothing and takes no delivery, so far fewer than the delivery it stands for.",
  DISCONNECT_COMMANDS_PER_PERSON: "What each person kept adds to the studio's Discord Disconnect (app/api/store/discord/route.ts, action disconnect; lib/discord-store.ts, forgetServer), past the studio unit the press takes: the five calls FORGET_PEOPLE makes for them inside its one script (GET and DEL of their address link, HGET and HDEL of their row, ZREM of their due entry). With nobody kept the whole press is measured at 13 billed commands, inside one studio unit's envelope of 27 (20 + TAKE_COMMANDS + LOCKED_UNTIL_STAR_COMMANDS), its last step DROP_SERVER_IF_EMPTY (Board #5285 row #3017; Claude 7 HHH's MEDIO on #5380, coordinator's rule 964c (2)); each person kept adds exactly these five (tests/discord-disconnect-route-envelope.test.ts). A person is forgotten once, by the press that finishes, and every person kept was written by one counted join (discord-join, a public request of the plan's window, line public-requests), so these commands are at most five for each join the plan's public requests already counted; a press that cannot finish forgets nobody and takes its own studio unit. Not a monthly figure of its own; its dollar price is that of five commands a join, never zero.",
  DISCORD_DUE_PER_RUN: "People the Discord job checks again in one run (lib/discord-store.ts, dueMembers; lib/discord-access.ts, sweepDiscord, every 30 minutes; #4239): one ZRANGEBYSCORE of the line and one ZADD XX that leases those handed out (DUE_LEASE_SECONDS), with at most one ZREM of entries that are nobody, so the line itself is at most 3 commands a run whatever its length (held by tests/discord-due-lease.test.ts); then for each person at most three commands more than before the lease: the ZREM of dropDue when their store, server or member record is gone, the second readMember of a rejoin and the ZADD of checkSoon putting them back, besides the check's own work (the member and role reads and Discord's calls, unchanged). At most DISCORD_DUE_PER_RUN people a run. A scheduled job, bounded by its schedule and the batch, a company fixed cost like HAND_OVER_BATCH, not a plan's allowance; its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  DISPUTE_LOOKUPS_PER_STORE: "The same job's separate budget of calls per store per run to tell whose a disputed payment is (lib/webhooks.ts, paymentMeta): inside the same schedule, the same ten as before, each call of a membership's lookup counted.",
  EMAIL_CODE_TRIES: "Wrong six-digit codes one sign-in request may try before its code stops working (lib/auth.ts, takeSignInCode; 652 [WG12]): each try is first the machine's count (SET NX and INCR, codeRateAnswer), then one HMGET, then one pipeline of SET NX and INCR for the address's hour, SET NX and INCR for its day, HINCRBY, TTL and GET, and on the right code the link's GETDEL, a GET of the newest-code mark (read after the spend, Codex CX1 on #2736) and a DEL; no email, no supplier call. A company cost (the account's sign-in), bounded per request by this and per address and per machine by the limits below.",
  EMAIL_CODE_TRIES_PER_ADDRESS_HOUR: "Code tries one address may take in the hour, all its requests together (652 [WG12], Claude 4): the bound on the commands above for one address, past which a try is refused after its count; the requests themselves are bounded by the sign-in limits (RATE_LIMIT, ADDRESS_LIMIT).",
  EMAIL_CODE_TRIES_PER_ADDRESS_DAY: "Code tries one address may take in a day from its first, all its requests together (Claude 3 on #2736): past them only the link opens, so the guesses against one address stay at this many a day, whatever the hourly limit renews.",
  EMAIL_CODE_TRIES_PER_IP_HOUR: "Code tries one machine may take in the hour (Claude 3 on #2736), counted before any record is read: the bound on the reads a machine can buy with made-up request ids, two commands each past it.",
  OLD_PAYMENT_LOOKUPS_PER_READING: "Lookups of a refunded or disputed payment's own invoice (GET /invoice_payments filtered by the payment, the invoice expanded, one call each) one reading of a store's numbers may ask the creator's Stripe account (lib/stats.ts, paymentOfStoreInvoice; #4549), only for a refund or dispute in the reading's window whose payment the invoices it already read do not confirm, at most OLD_PAYMENT_LOOKUPS_PER_READING (10) a reading, so at most 10 more calls than before per reading. Past it, or when Stripe cannot be asked or answers in another shape, the payment stays unconfirmed and the kept total reads unknown. No store command; Stripe bills no API call: bounded by the readings of the store's numbers its own pages and jobs already make, whose costs are their own lines. Held by tests/stats-old-payment-confirm.test.ts (10 calls at most). Its dollar figure is not a line of lib/llc-fixed-costs.ts, not certified, never zero.",
  DISPUTE_READS_PER_READING: "Questions about a dispute (GET /disputes?charge=) one reading of a store's booked calls may ask Stripe, only for a charge Stripe marks as disputed (lib/calls.ts, callOrLost; lib/refunds.ts, keptUnlessLost); one for a booking read alone (paidCall). Past it, or when Stripe cannot be asked, the booking keeps its time. No store command and no other call; Stripe bills no API call: bounded by the readings the store's own pages and jobs already make, whose costs are their own lines.",
  REVIEWED_VAT_FX_ALLOWANCES: "The reviewed allowances for the exchange-rate movement between a store sale with EU or UK VAT and the payment of its OSS or HMRC return (lib/eu-vat-collection-cost.ts, 789 [IV1] step 3, unit 6): not an allowance of a plan and not metered. Each, with its https source and the days it holds, sets one part of what the platform's fee carries beside the VAT, taken from the creator's charge, never from Marktmorgen's revenue or a plan. Empty on purpose: with none reviewed the cost of receiving the VAT is unknown (null), so every collection is refused, never collected at zero. The OSS, IOSS and UK VAT registrations and filings are LLC fixed costs (FX275), not this.",
  TAX_OBSERVATION_LIMITS: "Inactive diagnostic processing bounds: CURRENT_TAX_OBSERVATION_POLICY is null, so no production journal IO is enabled. Activation requires explicit scope, absolute retention, atomic data-room reservation and full-lifetime paid storage/work cost evidence; these limits are not a zero cost or a funded allowance.",
  BACKUP_FILES_PAGES_PER_STORE: "The provider pages one complete listing of one source of one store may take in the backup files route (273 [BK1] files part 1, lib/backup-files-contract.ts, lib/backup-files-source.ts): a bound that only refuses (a store past it is answered over_bound, never complete), not a figure of its own. What the route spends is a company cost (the company's backup, 100% Marktmorgen under FX275), priced by backupFilesRouteWorstMonth (lib/backup-files-source.ts, held by tests/backup-files-cost.test.ts; Claude 7's MÉDIO on #3313): each admitted page, counted by takeDayPage against the review's maxPagesPerDay a source a UTC day before any provider call, at BACKUP_FILES_PAGE_MICRO_USD (1,548, the dated review's ceiling per call of docs/backup-costs-2026-11-08.md section 5b: the function held its whole maxDuration at 2 GB on CPU in the dearest region, a full page of answer as Fast Origin Transfer and Fast Data Transfer with its CDN Request, the two Upstash commands of the count and a page of Upstash bandwidth, one listing and one Blob signing token as Advanced Operations, no free quota), for each source on, and the one call a source a day the Worker may be refused past it (BACKUP_FILES_DAY_CEILING_REFUSALS, lib/backup-files-contract.ts: the Worker stops that source for the rest of the UTC day; priced at a whole page; Codex N1's LOW 1 on #3313), 32 UTC days a month, plus R2's rounding block and 10% room; 0 while BACKUP_FILES_ROUTE_REVIEW (lib/backup-files-review.ts) is null, since the route answers 404 before any command; unknown (null), never zero, if Bunny Stream, whose listing price is not read, is turned on. At a review of 40 pages a day that is 9,418,148 micro-dollars, $9.42 a month. It joins LLC_FIXED_COST_IDS (lib/llc-fixed-costs.ts) once #3481, which changes that same line, is in (rule 3: one pull request at a time on it); until then the owner's review of the route is what admits any of it, and nothing calls the route.",
  BACKUP_FILES_OBJECTS_PER_MONTH: "The objects the backup Worker may copy for one store in a month, all sources together (273 [BK1] files part 1, item 8, lib/backup-files-contract.ts): the Worker's own ceiling before each copy, at the 10,000 its R2 operations are priced at in docs/backup-costs-2026-11-08.md, section 5b. Nothing in this code spends them: the Worker that copies is not built (only its contract is), and its per-plan line comes with it, from that section; the route that lists for it is priced by backupFilesRouteWorstMonth (BACKUP_FILES_PAGES_PER_STORE).",
  BACKUP_DELETION_RECORDS_PER_MONTH: "The deletion records one store may have written in a UTC month for the backup (273 [BK1] files part 3, lib/backup-deletions.ts): a ceiling counted before each record (SET NX EX and INCRBY), past which a deletion is still done with no record, never a figure of its own. Each record is one RPUSH entry of at most RECORD_BYTES_MOST bytes (enforced before it is written), kept at most 15 days and read once by the route; 4 commands a deleteFile call for each store it names, 2 past the ceiling. Off behind its own review, not the route's: nothing is written while BACKUP_FILES_ROUTE_REVIEW or BACKUP_DELETION_RECORDS_REVIEW (lib/backup-files-review.ts) is null, so turning the route on never turns these writes on. Their per-store line (these commands and bytes, and the calls past the ceiling, bounded only by the deletions a plan lets a store make, docs/backup-costs-2026-11-08.md 5b) must become a line of each plan's worst month before the owner fills that review; until then it is unknown, never zero.",
  BACKUP_STORES_READS_PER_PAGE: "The records one stores page of the backup files route reads at the most (273 [BK1] files part 3, lib/backup-stores.ts): a bound that only refuses (a SCAN naming more fails the page, before any record is read), not a figure of its own. With BACKUP_STORES_PAGE_COMMANDS and BACKUP_STORES_PAGE_BYTES it prices the worst stores page at backupStoresPageWorstMicroUsd (Upstash's paid commands and transfer, lib/spend-cost-table.ts), a company cost of the backup counted against the review's own maxStoresPagesPerDay, never the listings' figure. Off: the route answers 404 while BACKUP_FILES_ROUTE_REVIEW is null; the month (at most 31 times that figure times that price) must be a line of the company's backup cost before the owner's review; until then it is unknown, never zero.",
  QUIET_PER_HOUR: "Sale notifications to the creator's phone: one per counted order at most, inside the order's compute. An alert's devices write their last sends together in one script after they answered (lib/phone-alerts.ts PHONE_STATE_IF_LISTED, keepStates: its EVAL, a GET of the device list and one HSET per device still listed, N + 2 commands where N plain HSETs were sent before; Codex G-20261120-1824, Claude 4's M1 on #5001), at most MAX_STORE_DEVICES devices. Not yet a measured share of ORDER_COMPUTE: at MAX_STORE_DEVICES the plain HSETs alone were already above its remainder, a gap that predates this script.",
  UPDATE_END_NOTICE_TRIES: "Tries, a day apart, of the one company email that tells a creator a product update which waited to the end of its 60 days was not sent to everyone (lib/product-updates.ts, tellEnded; Claude 7 on #3403, MEDIUM 1): at most UPDATE_END_NOTICE_TRIES emails on the company meter for each such send, under one idempotency key, and a send waits only while its store is switched off or its plan has no email, so at most one a send. Like the mail job's other company notices, its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  UPDATE_HELD_LOOK_SECONDS: "How long a product update held while its store is switched off rests between looks (lib/product-updates.ts, hold and advanceUpdates; Claude 7 on #3403, MEDIUM 2): out of the five-minute queue (nl:updq) into nl:updheld, so a held send is read once a day, not every run: at most 60 looks in its 60 days (and UPDATE_END_NOTICE_TRIES - 1 more while its creator's notice is retried), each the lock's claim and release, the send's GET, its store's read and one SET, then one ZADD and, once it is confirmed, one SREM (Codex V on #3403: the source is kept until the destination is confirmed), instead of the 17,280 runs of a send polled every five minutes; each run of the mail job adds one ZRANGEBYSCORE of the held set and, when any are due, one SADD and, once it is confirmed, one ZREM. A scheduled job, bounded by its schedule (a company fixed cost), not a plan's allowance; its dollar figure is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  UPDATE_HELD_PER_RUN: "Held product updates one run of the mail job puts back in the queue at most (lib/product-updates.ts, advanceUpdates): one ZRANGEBYSCORE with this LIMIT, then one SADD and one ZREM; the rest wait for the next run. The cost of each held send is UPDATE_HELD_LOOK_SECONDS's.",
  VERCEL_CPU_MICRO_USD_PER_HOUR: "A rate, not a cap.",
  ASKS_PER_TEN_MINUTES: "A burst limit under ANSWERS_MONTHLY (line ai).",
  STORE_ASKS_PER_MINUTE: "A burst limit under ANSWERS_MONTHLY (line ai).",
  CALENDAR_ADDS_PER_TEN_MINUTES: "A burst limit per store on calendar adds, each one of the store's studio requests (line studio) that reads one remote calendar (R27): it only refuses, before the read.",
  CALENDAR_ADDS_PER_CONNECTION_TEN_MINUTES: "The same per connection, whatever store it is signed in to (R27): it only refuses, before the read.",
  TRIAL_MONTHLY_EMAILS: "The free trial's emails: in nonPayingWorst (line free-share).",
  MOVES_PER_30_DAYS: "Moves of the sign-in address one account may finish in 30 days (lib/move-pace.ts, app/api/auth/move; Claude 7's review of #3326), counted by its store's id before the move does anything and refused when the count cannot be read: each finished move is at most MOVE_END_EMAILS (2) company emails at its end and the company's carrying work, held in SCOPES (move-done) as a company cost per account, not a plan allowance.",
  SUPPORT_PER_DAY: "The daily cap on \"Send this to support\" requests (lib/help-support.ts): two company emails each, nothing kept, held in SCOPES (help-support) as a company cost, not a plan allowance.",
  DAILY_CAPS: "The choices of a host's own daily booking cap: how many calls a host takes, not a cost.",
  KIT_PER_DAY: "A daily burst limit under the writing jobs an affiliate kit takes (line ai).",
  PITCHES_PER_DAY: "Outreach pitches are drafts the creator sends from their own mailbox: nothing is sent from here, and reading a business's site is a call out (line integrations).",
  OPENS_PER_DAY: "A daily burst limit on one numbers link: each opening is one of the store's public requests (line public-requests).",
  MAX_RANGES_PER_DAY: "How many time ranges a host may set on one day of the week: a setting, not a use.",
  MAX_DAILY_POINTS: "The highest daily cap a creator may choose for the points posts, comments and finished lessons make a member (lib/community-point-rules.ts, 112 [E2-POINTS] unit 1): a bound on a number shown on the leaderboard, a setting, not a use. The rules are pure and nothing calls them yet; keeping the points (one Redis write per awarded fact) is unit 2, which must add its own cost line and ceiling before any command.",
  DEFAULT_DAILY_CAP: "The daily cap on points from posts, comments and finished lessons until the creator picks one (lib/community-point-rules.ts, 112 [E2-POINTS] unit 1): a setting, not a use. No command, call or byte; unit 2 adds the cost line of keeping points.",
  REQUEST_LIMITS: "How many payment requests a store keeps open and in all: each costs only the store emails it sends (line store-email), the order its payment becomes (line orders) and its record in the data room (line database-storage).",
  NON_PAYING_REQUEST_LIMITS: "The same for a store that pays nothing: its emails and orders are in its own figures (nonPayingWorst), its records in its data room.",
  NON_PAYING_ALLOWANCES: "The figures of a store that pays nothing: in nonPayingWorst (line free-share).",
  PIPELINES_BY_TIER: "How many deal pipelines a store keeps: a setting in one record counted in the store's data room (tests/store-data-registry.ts, nl:crm:pipes:); changing or moving deals are studio requests (line studio), and a deal entering a stage takes one more before its workflow is checked (lib/deal-stage-trigger.ts, STAGE_TRIGGER_UNITS).",
  GIFT_REFUND_PAGES_PER_STORE: "Pages of the creator's refunds (GET /refunds, up to 100 each, newest first) the checkout sweep reads per store per run for gifts (lib/gifts.ts, revokeRefundedGifts; CX-123 rule 24, r24 money inventory item 1), asked only of a store that ever sold one, each page from the last one's final row (starting_after) until has_more is false: at most GIFT_REFUND_PAGES_PER_STORE calls a store every five minutes for gifts, and at most GIFT_REFUND_PAGES_PER_STORE + PREORDER_REFUND_PAGES_PER_STORE for the two together, inside each run's deadline; a run that stops with pages left keeps the anchor and goes on next run from where it stopped (the pass, nl:gift:<store>:refunds:pass, a JSON of under 300 bytes kept a week, in the store's data family and erased with it): one more GET in the run's first read (with the GETs of the sold mark and of the anchor), one SET with EX of the pass for each page read whole with more after it (at most GIFT_REFUND_PAGES_PER_STORE a run), and at the end of a pass one SET of the anchor with one DEL of the pass instead of the anchor's SET alone; a run that resumes a pass reads the newest page first, inside the same GIFT_REFUND_PAGES_PER_STORE pages. Each refund read is one row handled as before, with the store commands a refund row of the same job takes (the SISMEMBER of the read set and the GET of the payment's gift, then for a full refund of one sold here the reads of that gift and of what it gave, the course removal, the writes that take it back and the mark of the row as read, a SADD with the EXPIRE that keeps the read set thirty days from its last mark), each reply read in its exact shape, at most 100 x GIFT_REFUND_PAGES_PER_STORE rows a run instead of 100. Every run also reads the refunds to try again (one HGETALL of nl:gift:<store>:refunds:retry, at most REFUND_RETRY_CAP = 100 rows), also when the anchor is read in another shape: at most GIFT_REFUND_REREADS_PER_STORE of them a run and at most REFUND_REREAD_MS = 2 seconds of the run (at least one when the deadline allows), in the order of their ids from the one after the last this store's runs read (focal review of #3302, MEDIUM: the place moves with the store's own runs, never with the clock; one more GET of that place, nl:gift:<store>:refunds:retry:from, a refund id, in the same request as the HGETALL, and one SET with EX of it, kept as long as the list, in a run that read one again), each first read again from Stripe by itself (one GET /refunds/{id} with its charge expanded, on the store's account, inside the run's deadline; review of #3302, Claude 2 MEDIUM), then tried again as one refund row of the job, with the same store commands, only when it succeeded on a charge refunded in full, and one HDEL once handled or once Stripe failed or canceled it or its charge is not refunded in full; an anchor read in another shape then ends the run (no page of refunds asked of Stripe, no pass or anchor written). A page with a refund Stripe finished whose work could not be done puts those rows on that list with one HLEN and one HMGET of the page's refund ids in one request (only the ids not on the list yet count against its cap; Claude 5 on #3302), one HSET of at most 100 fields and one EXPIRE, at most once a page read (GIFT_REFUND_PAGES_PER_STORE a run): at most 100 more rows (those on the list) and 1 + 4 x GIFT_REFUND_PAGES_PER_STORE more commands a run (the HGETALL, and the HLEN, the HMGET, the HSET and the EXPIRE of each page), plus one HDEL for each row on the list handled or let go, plus the GET and the SET with EX of the place on the list, and at most GIFT_REFUND_REREADS_PER_STORE more calls to Stripe a store a run (the reads of single refunds). A pass that read a row not readable ends with the DEL of the pass alone, the anchor kept. A scheduled job, bounded by its schedule (a company fixed cost); Stripe bills no API call.",
  GIFT_REFUND_REREADS_PER_STORE: "Refunds on the list to try again (nl:gift:<store>:refunds:retry) read again from Stripe by themselves per store per run before any is taken back (lib/gifts.ts, revokeRefundedGifts; review of #3302, Claude 2 MEDIUM; the owner's decision 18 of 9 November 2026): one GET /refunds/{id} with its charge expanded each, on the store's account, at most GIFT_REFUND_REREADS_PER_STORE = 10 a run, in the order of their ids from the one after the last this store's runs read, within REFUND_REREAD_MS = 2 seconds of the run, each inside the run's deadline; no Redis command of its own beyond the store commands of GIFT_REFUND_PAGES_PER_STORE (a row let go takes the one HDEL counted there). A scheduled job, bounded by its schedule (a company fixed cost) like GIFT_REFUND_PAGES_PER_STORE; Stripe bills no API call; its runtime is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  PREORDER_REFUND_PAGES_PER_STORE: "Pages of the creator's refunds (GET /refunds, up to 100 each, newest first) the checkout sweep reads per store per run for pre-orders (lib/preorders.ts, revokeRefundedPreorders; CX-123 rule 24, r24 money inventory item 1), asked only of a store that ever sold one, each page from the last one's final row (starting_after) until has_more is false: at most PREORDER_REFUND_PAGES_PER_STORE calls a store every five minutes for pre-orders, and at most GIFT_REFUND_PAGES_PER_STORE + PREORDER_REFUND_PAGES_PER_STORE for the two together, inside each run's deadline; a run that stops with pages left keeps the anchor and goes on next run from where it stopped (the pass, nl:pre:<store>:refunds:pass, a JSON of under 300 bytes kept a week, in the store's data family and erased with it): one more GET in the run's first read (with the GETs of the sold mark and of the anchor), one SET with EX of the pass for each page read whole with more after it (at most PREORDER_REFUND_PAGES_PER_STORE a run), and at the end of a pass one SET of the anchor with one DEL of the pass instead of the anchor's SET alone; a run that resumes a pass reads the newest page first, inside the same PREORDER_REFUND_PAGES_PER_STORE pages. Each refund read is one row handled as before, with the store commands a refund row of the same job takes (the SISMEMBER of the read set and the GET of the payment's pre-order, then for a full refund of one sold here the hand-over's giving mark taken around it (one SET NX EX, and one EVAL that lets it go; a row whose mark another run holds is not handled this run, lib/preorders.ts: a refund Stripe finished goes on the list to try again below, any other holds the anchor, and the next run reads it again), the reads of that pre-order and of what it gave, the course removal, the writes that take it back and the mark of the row as read, a SADD with the EXPIRE that keeps the read set thirty days from its last mark; the release job's own refund check takes the same mark, with one HGET of the entry under it), each reply read in its exact shape, at most 100 x PREORDER_REFUND_PAGES_PER_STORE rows a run instead of 100. Every run also reads the refunds to try again (one HGETALL of nl:pre:<store>:refunds:retry, at most REFUND_RETRY_CAP = 100 rows), also when the anchor is read in another shape: at most PREORDER_REFUND_REREADS_PER_STORE of them a run and at most REFUND_REREAD_MS = 2 seconds of the run (at least one when the deadline allows), in the order of their ids from the one after the last this store's runs read (focal review of #3302, MEDIUM: the place moves with the store's own runs, never with the clock; one more GET of that place, nl:pre:<store>:refunds:retry:from, a refund id, in the same request as the HGETALL, and one SET with EX of it, kept as long as the list, in a run that read one again), each first read again from Stripe by itself (one GET /refunds/{id} with its charge expanded, on the store's account, inside the run's deadline; review of #3302, Claude 2 MEDIUM), then tried again as one refund row of the job, with the same store commands, only when it succeeded on a charge refunded in full, and one HDEL once handled or once Stripe failed or canceled it or its charge is not refunded in full; an anchor read in another shape then ends the run (no page of refunds asked of Stripe, no pass or anchor written). A page with a refund Stripe finished whose work could not be done puts those rows on that list with one HLEN and one HMGET of the page's refund ids in one request (only the ids not on the list yet count against its cap; Claude 5 on #3302), one HSET of at most 100 fields and one EXPIRE, at most once a page read (PREORDER_REFUND_PAGES_PER_STORE a run): at most 100 more rows (those on the list) and 1 + 4 x PREORDER_REFUND_PAGES_PER_STORE more commands a run (the HGETALL, and the HLEN, the HMGET, the HSET and the EXPIRE of each page), plus one HDEL for each row on the list handled or let go, plus the GET and the SET with EX of the place on the list, and at most PREORDER_REFUND_REREADS_PER_STORE more calls to Stripe a store a run (the reads of single refunds). A pass that read a row not readable ends with the DEL of the pass alone, the anchor kept. A scheduled job, bounded by its schedule (a company fixed cost); Stripe bills no API call.",
  PREORDER_REFUND_REREADS_PER_STORE: "Refunds on the list to try again (nl:pre:<store>:refunds:retry) read again from Stripe by themselves per store per run before any is taken back (lib/preorders.ts, revokeRefundedPreorders; review of #3302, Claude 2 MEDIUM; the owner's decision 18 of 9 November 2026): one GET /refunds/{id} with its charge expanded each, on the store's account, at most PREORDER_REFUND_REREADS_PER_STORE = 10 a run, in the order of their ids from the one after the last this store's runs read, within REFUND_REREAD_MS = 2 seconds of the run, each inside the run's deadline; no Redis command of its own beyond the store commands of PREORDER_REFUND_PAGES_PER_STORE (a row let go takes the one HDEL counted there). A scheduled job, bounded by its schedule (a company fixed cost) like PREORDER_REFUND_PAGES_PER_STORE; Stripe bills no API call; its runtime is not yet a line of lib/llc-fixed-costs.ts, so it is not certified, never zero.",
  CERTIFICATE_REFUND_LOOKBACK_SECONDS: "How far back lib/certificate-refunds.ts reads a store's refunds on its first pass, and how long its place (twice this, written again on every pass) and its set of rows handled (twice this and a day after the last one marked, trimmed below the place) are kept: a time, not a cost; the keys are in tests/store-data-registry.ts.",
  CERTIFICATE_REFUND_SETTLE_SECONDS: "How old a refund or a lost dispute must be before lib/certificate-refunds.ts takes a certificate for it: PAID_SECONDS (lib/learn.ts) and five minutes, so a certificate issued on an answer about the buyer's courses kept from before the refund is withdrawn too (review of #3409, L1). A wait, not a cost: such a row holds the place and is read again at a later run, inside the ceilings of the line certificate-refund-pass.",
  CERTIFICATE_REFUND_PASS_MS: "The most time lib/certificate-refunds.ts takes of one checkout-sweep run for one store (review of #3409, L4), so a store with many refunds does not hold up the stores after it; what is left is read from where it stopped at the next run. A time slice, not a cost.",
};

/** What a scope of a counter in the code is: counted in a line, an abuse guard, or open. */
export type ScopeClass = { line: string } | { open: string } | { guard: string };
const guard = (why: string): ScopeClass => ({ guard: why });
const line = (id: string): ScopeClass => ({ line: id });
const ACCOUNT = guard("Sign-in and account security, per address or connection: a company cost per creator account, not per store use.");
const PUBLIC = line("public-requests");
const SERVICE = line("integrations");
const BURST = (under: string): ScopeClass => guard(`A burst limit per connection, person or day, under the store's figure (line ${under}).`);
const METERED_EMAIL = guard("Per connection or person; the email it sends is taken from the store's figure before it goes (lib/email.ts, EmailMeter).");

export const SCOPES: Record<string, ScopeClass> = {
  // Counted in a line.
  "import-preview": line("clickfunnels"), "import-preview-month": line("clickfunnels"), "import-preview-buyers-month": line("clickfunnels"),
  "import-cf-page": line("clickfunnels"), "import-cf-page-month": line("clickfunnels"), "import-cf-plan": line("clickfunnels"),
  "import-cf-plan-month": line("clickfunnels"), "import-cf-save": line("clickfunnels"), "import-cf-save-month": line("clickfunnels"),
  "import-start": line("imports"), "import-start-month": line("imports"), "import-step": line("imports"), "import-step-month": line("imports"),
  "import-rows": line("imports"), "import-report": line("imports"), "import-report-month": line("imports"),
  // An AI suggestion of an import's columns: its model call is reserved in the store's AI budget (line ai, askModel); this only spaces the asks.
  "import-columns": BURST("ai"),
  "countUse:shareMonthKey(opened.id": line("funnel-share"), "countUse:storeMonthKey(statsId": line("funnel-share"),
  "countUse:storeMonthKey(store.statsId": line("funnel-share"), "countUse:storeUseKey(statsId": line("funnel-share"), "countUse:key: string": line("funnel-share"),
  // A copy into another store of the same account (18 October 2026): the destination's own previews and imports, the same line.
  "countUse:storeMonthKey(to.statsId": line("funnel-share"), "countUse:storeUseKey(to.statsId": line("funnel-share"),
  ai: line("ai"), ask: line("ai"), "ask-day": line("ai"), "ask-store": line("ai"), "chat-summary": line("ai"),
  "embed-open": line("embed"), checkout: line("orders"), upsell: line("orders"), "group-place": line("orders"),
  // Tries of a code only for people who bought here before, per connection and store; each read is taken from the public requests first (lib/returning-code.ts).
  "returning-code": BURST("public-requests"),
  // Links one address can be sent by one store in an hour; each email is taken from the store's figure before it goes (lib/returning-code.ts).
  "returning-code-address": METERED_EMAIL,
  book: line("orders"), "paypal-return": line("orders"),
  "podcast-feed": line("visits"), "<dynamic:allowance[0]>": line("visits"),
  "<dynamic:scope>": guard("withinStore and withinService pass their scope on to withinLimit (lib/metered-limits.ts)."),
  "<dynamic:scope: string>": guard("The definitions of withinLimit, withinMonth, withinStore and withinService themselves (lib/request-guard.ts, lib/metered-limits.ts)."),
  api: line("rest-api"), "studio-essential": line("studio"), "studio-paused": line("studio"), "bundle-picker": line("studio"),
  // The studio's one search box (766 [STN13]): its counters, checked before the search's STUDIO_SEARCH_UNITS studio requests are taken and counted inside them when it is answered.
  "studio-search": BURST("studio"), "studio-search-day": BURST("studio"),
  // Sign-in and account security.
  join: ACCOUNT, passkey: ACCOUNT, "google-signin": ACCOUNT, "google-signin-back": ACCOUNT, "passkey-change": ACCOUNT, "passkey-remove-locked": ACCOUNT, "move-ask": ACCOUNT, "move-done": ACCOUNT, "two-step": ACCOUNT, "two-step-backup": ACCOUNT, "two-step-change": ACCOUNT,
  "two-step-rescue": ACCOUNT, "recovery-address": ACCOUNT, "recovery-address-change": ACCOUNT, "lost-email": ACCOUNT, "lost-email-ip": ACCOUNT,
  "discord-return": ACCOUNT, "metaads-return": ACCOUNT, "meet-return": ACCOUNT, report: guard("Takedown reports, per connection: a company cost."),
  "stock-hold": guard("Holds one connection may start on a store's limited products within one hold's time (lib/stock.ts, HOLDS_PER_ADDRESS): a bound on held units, not per store use."),
  "mail-ses": guard("The email provider's own notices: a company cost."), "mail-inbound": guard("The email provider's inbound notices, per connection: a company cost; what is sent on to a creator is one of their store's emails (lib/inbound-mail.ts)."),
  "mail-clicked": guard("A click beacon from a store page opened from an email link, which the page itself counts: a few commands and no work, per connection."),
  "stream-hook": guard("The video service's own notices: a company cost."), "zoom-notice": guard("Zoom's own notices: a company cost, priced per notice and per address a minute by ZOOM_NOTICE_FORGET (the deletion's mark kept a day and up to FORGET_PASS stores walked)."),
  "plan-refund": guard("The plan refund route (app/api/billing/refund, 305 [SY1]): at most PER_DAY (10) a store a day, each a bounded Stripe reading (MAX_CALLS) and one write; the money is the reviewed refund exposure (docs/funded-exposure-review.md), a company cost."),
  "plan-withdraw": guard("The plan withdrawal route (app/api/billing/withdraw, 588 [KB9] unit 3): at most PER_DAY (10) a store a day, each a bounded Stripe reading (MAX_CALLS) and, once per withdrawal, the plan refund flow; the money is the reviewed refund exposure under the money-back guarantee (docs/funded-exposure-review.md), a company cost."),
  "plan-refund-review": guard("The plan refund's review page (app/studio/refund, 305 [SY1]): drawn at most SHOWN_PER_DAY (20) a store a day, each a bounded Stripe reading (MAX_CALLS) and one short key: a company cost."),
  "help-support": guard("\"Send this to support\" from the studio's help (lib/help-support.ts, 491 [PP2] complement): at most SUPPORT_PER_DAY (5) requests a store in 24 hours, counted before sending and refused when the count cannot be read; each is SUPPORT_EMAILS_PER_REQUEST (2) emails on the company meter and nothing kept: a company cost."),
  "metaads-deauth": guard("Meta's own notices: a company cost."), "outreach-stop": guard("A recipient's stop link: a company cost."),
  "free-conn": PUBLIC, "free-net": PUBLIC,
  // Public requests: counted in the store's window as well (lib/metered-limits.ts, withinStore).
  "ads-event": PUBLIC, "aff-join": PUBLIC, "aff-open": PUBLIC, "aff-partner": PUBLIC, "book-move": PUBLIC, "cart-read": PUBLIC, "come-back": PUBLIC, "course-start": PUBLIC,
  "discord-join": PUBLIC, download: PUBLIC, "orders-bundle": PUBLIC, "orders-older": PUBLIC, "form-ip": PUBLIC, heard: PUBLIC, "join-ip": PUBLIC, "manage-card": PUBLIC, "manage-card-back": PUBLIC,
  "manage-leave": PUBLIC, "manage-open": PUBLIC, "move-open": PUBLIC, "podcast-link-ip": PUBLIC, review: PUBLIC, "review-view": PUBLIC,
  "store-search": PUBLIC, "thanks-view": PUBLIC, "tier-switch": PUBLIC, tip: PUBLIC, "pay-request": PUBLIC, "pay-request-view": PUBLIC, "agreement-sign": PUBLIC, "agreement-view": PUBLIC, "waitlist-ip": PUBLIC, "welcome-open": PUBLIC,
  "course-start-order": BURST("public-requests"), "review-order": BURST("public-requests"), "join-address": BURST("public-requests"),
  "waitlist-address": BURST("public-requests"), "numbers-link": BURST("public-requests"), preview: BURST("public-requests"),
  // "Email me when it's back" (623 [SZ7]): asking and confirming are public requests; its confirmation and restock emails are the store's own, taken before they go.
  "stock-alert-ip": PUBLIC, "stock-alert-link": PUBLIC, "stock-alert-address": BURST("public-requests"),
  "stock-alert-leave": guard("A back-in-stock list's stop link, per connection: honored at once whatever the store's figures, two reads and two deletes; a company cost."),
  "affhub-address": METERED_EMAIL, "affhub-ip": METERED_EMAIL, "library-address": METERED_EMAIL, "library-ip": METERED_EMAIL,
  "erase-address": METERED_EMAIL, "erase-ip": METERED_EMAIL,
  "podcast-link-address": METERED_EMAIL, "contact-ip": METERED_EMAIL, "contact-store": METERED_EMAIL, "remind-ask": METERED_EMAIL,
  "remind-store": METERED_EMAIL, "assist-remind-store": METERED_EMAIL, "resend-sale": METERED_EMAIL, "resend-store": METERED_EMAIL, "creator-inbound": METERED_EMAIL,
  "support-sender-hour": guard("Mail to our own support sent on through SES, counted before it is fetched or sent (lib/inbound-mail.ts): a company fixed cost, priced at its ceilings by supportForwardMonthlyUsd, never a plan's."), "support-sender-day": guard("Mail to our own support sent on through SES, counted before it is fetched or sent (lib/inbound-mail.ts): a company fixed cost, priced at its ceilings by supportForwardMonthlyUsd, never a plan's."), "support-forward": guard("Mail to our own support sent on through SES, counted before it is fetched or sent (lib/inbound-mail.ts): a company fixed cost, priced at its ceilings by supportForwardMonthlyUsd, never a plan's."), "support-public": guard("Mail to our own support sent on through SES, counted before it is fetched or sent (lib/inbound-mail.ts): a company fixed cost, priced at its ceilings by supportForwardMonthlyUsd, never a plan's."), "support-creator-day": guard("Mail to our own support sent on through SES, counted before it is fetched or sent (lib/inbound-mail.ts): a company fixed cost, priced at its ceilings by supportForwardMonthlyUsd, never a plan's."), "support-announced-creator": guard("Mail to our own support sent on through SES, counted before it is fetched or sent (lib/inbound-mail.ts): a company fixed cost, priced at its ceilings by supportForwardMonthlyUsd, never a plan's."), "support-announced": guard("Mail to our own support sent on through SES, counted before it is fetched or sent (lib/inbound-mail.ts): a company fixed cost, priced at its ceilings by supportForwardMonthlyUsd, never a plan's."), "support-announced-from": guard("Mail to our own support sent on through SES: one store owner's address's share of the creators' reserve of announcements a day, counted before the message is read (lib/inbound-mail.ts; review of #3481): a company fixed cost inside the announcements' ceilings priced by supportForwardMonthlyUsd, never a plan's."),
  "inbox-reply": METERED_EMAIL, "inbox-tell": METERED_EMAIL,
  // The Store assistant (an add-on, ADD_ON_LINES): its asks are burst limits under its month's pool, the rest public requests.
  assist: guard("A burst limit per connection under the Store assistant's monthly pool (add-on line store-assistant)."),
  "assist-day": guard("A daily limit per connection under the Store assistant's monthly pool (add-on line store-assistant)."),
  "assist-store": guard("A per-minute limit per store under the Store assistant's monthly pool (add-on line store-assistant)."),
  "assist-ask": PUBLIC, "assist-read": PUBLIC, "email-poll-vote": BURST("public-requests"), "assist-handoff": PUBLIC, "assist-next-dismiss": PUBLIC,
  "quiz-connection": BURST("public-requests"), "quiz-student": BURST("public-requests"),
  "lesson-comment": BURST("buyer-actions"), "lesson-comment-day": BURST("buyer-actions"), "task-hand-in": BURST("buyer-actions"), "submission-open": BURST("buyer-actions"), "lesson-note": BURST("buyer-actions"), "task-upload": BURST("buyer-actions"),
  // Per store, under a figure of the window.
  "api-add": BURST("rest-api"), "api-give": BURST("rest-api"),
  "picture-door": BURST("studio"),
  "inbox-new": BURST("inbox"), "chat-send": BURST("inbox"), "chat-start": BURST("inbox"),
  // A buyer's report of a problem with an order (567 [GD1] (a), app/api/store/order-problem): at most ORDER_PROBLEM_PER_DAY a buyer a store, each one inbox message from the store's figure (lib/inbox.ts, open) and its notice from the store's email figure (tellTeam).
  // Its own commands beyond the message (the per-buyer counter, the order's mark, the room: ORDER_PROBLEM_COMMANDS in
  // lib/order-problem.ts) are taken from the lookup's buyer requests (found.meter, ORDERS_UNIT_COMMANDS each, priced as
  // the store's public requests) before they are sent, never from this unit, which the message uses (Claude 7 on #3837).
  "order-problem": BURST("inbox"),
  // Calls to other services: counted in the store's window as well (lib/metered-limits.ts, withinService).
  "meet-host": SERVICE, "meet-manage": SERVICE, "meet-start": SERVICE, "metaads-start": SERVICE, "discord-connect": SERVICE, esync: SERVICE,
  "paypal-connect": SERVICE, "paypal-pay": SERVICE, "paypal-sell-connect": SERVICE, "aff-kit": SERVICE, "aff-payto": SERVICE, "outreach-find": SERVICE,
  "person-find": SERVICE, "vault-open": SERVICE, "vault-sign": SERVICE, "stream-door": SERVICE, "stream-captions": SERVICE, "mail-picture": SERVICE,
  "host-calendar": SERVICE, "outreach-find-day": BURST("integrations"),
  // Calendar adds (R27): each reads one remote calendar inside one of the store's studio requests.
  "calendar-add": BURST("studio"), "calendar-add-ip": BURST("studio"),
};

/** The store figures, each priced by a line (lib/store-allowance-rules.ts, takeAllowance). */
export const KIND_LINES: Record<AllowanceKind, string> = {
  studio: "studio", api: "rest-api", inbox: "inbox", email: "store-email", transactional: "transactional-email", integration: "integrations",
  buyer: "buyer-actions", webhook: "webhooks",
};

/**
 * Every file that sends email, and the meters it may count them against
 * (lib/email.ts, EmailMeter): "company" for what we send a creator about
 * their own account, "order" for an order's two emails, "monthly" for what
 * was taken from the monthly emails before, "store" for what is taken from
 * the store's own figures as it goes.
 */
const COMPANY = ["company"], ORDER = ["order"], MONTHLY = ["monthly"], STORE = ["store"];
export const EMAIL_SITES: Record<string, string[]> = {
  "lib/email.ts": ["company", "order", "monthly", "store"],
  // The acknowledgement of a buyer's withdrawal (EU art. 11a, 588 [KB9]): the store's transactional email, tried at most WITHDRAWAL_ACK_SENDS (3) times per order.
  "lib/withdrawal.ts": ["store"],
  // The receipt of a creator's withdrawal from their plan (EU art. 11a, 588 [KB9] unit 3), tried at most PLAN_WITHDRAW_ACK_SENDS (3) times, and a note to support tried at most PLAN_WITHDRAW_SUPPORT_TRIES (3) times, each counted before it is made: the company's.
  "lib/plan-withdrawal.ts": COMPANY, "lib/help-support.ts": COMPANY,
  "app/api/cron/mail-check/route.ts": COMPANY, "app/api/cron/monthly/route.ts": COMPANY, "app/api/cron/stripe-check/route.ts": COMPANY,
  "app/api/cron/usage/route.ts": COMPANY, "app/api/cron/weekly/route.ts": COMPANY, "lib/account-notice.ts": COMPANY, "lib/auth.ts": COMPANY,
  "lib/billing-reminders.ts": COMPANY, "lib/passkeys.ts": COMPANY, "lib/plan-closing.ts": COMPANY, "lib/closing-buyers.ts": COMPANY, "lib/closing-plan-guard.ts": COMPANY, "lib/plan-refund-flow.ts": COMPANY, "lib/plan-pause.ts": COMPANY,
  // The end of a move of the sign-in address: at most MOVE_END_EMAILS (2) company emails a move (app/api/auth/move
  // tellMoved: the old address every time, the new one only when something did not come along), on top of the two
  // of its ask (lib/auth.ts sendMoveLink), so up to four a finished move. Finished moves are counted before any of it,
  // at most MOVES_PER_30_DAYS (10) an account, by its store's id (lib/move-pace.ts, scope move-done; Claude 7's review
  // of #3326): at most 2 x 10 x 2 = 40 end emails an account in any calendar month. The asks are paced by move-ask.
  "app/api/auth/move/route.ts": COMPANY,
  "lib/recovery-address.ts": COMPANY, "lib/stats-report.ts": COMPANY, "lib/traffic-spike.ts": COMPANY, "lib/store-alerts.ts": COMPANY, "lib/low-stock-alert.ts": STORE, "lib/takedown.ts": COMPANY,
  "lib/trial-nudges.ts": COMPANY, "lib/two-step.ts": COMPANY, "lib/verify-mail.ts": COMPANY, "lib/yearly-offer.ts": COMPANY,
  "lib/inbound-mail.ts": ["store", "company"],
  "app/api/store/mail/route.ts": MONTHLY, "lib/api-write.ts": MONTHLY, "lib/community-mail.ts": MONTHLY, "lib/flows.ts": MONTHLY,
  "lib/imports.ts": MONTHLY, "lib/product-updates.ts": ["monthly", "company"], "lib/review-requests.ts": MONTHLY,
  "lib/mail.ts": ["monthly", "company"],
  "lib/call-packages.ts": ORDER, "lib/call-reminders.ts": ORDER, "lib/free.ts": ORDER, "lib/gifts.ts": ORDER, "lib/group-buy.ts": ["order", "store"],
  // Active shipment delivery uses sendQueuedShipmentMail in lib/email.ts.
  // The never-activated deployment retains its original one-shot ORDER sender.
  "lib/paypal-sales.ts": ORDER, "lib/preorders.ts": ORDER, "lib/shipments.ts": ORDER,
  // A PayPal order PayPal never confirmed, canceled (Claude 7, 12 November 2026): one notice to its buyer, tried again
  // only while the sender refused it (CANCEL_NOTICE_TRIES), and one to its creator, in place of the order's receipt.
  "lib/paypal-cancel.ts": ORDER,
  "lib/purchase-email.ts": ["order", "store"], "lib/calls.ts": ["order", "store"], "lib/licence-keys.ts": ["order", "store"],
  "lib/affiliate-hub.ts": STORE, "lib/affiliate-payday.ts": STORE, "lib/affiliates.ts": STORE, "lib/assignment-notify.ts": STORE,
  "lib/buyer-library.ts": STORE, "lib/erasure-request.ts": STORE, "lib/buyer-orders.ts": STORE, "lib/checkout-recovery.ts": STORE, "lib/checkout-trouble.ts": STORE, "lib/plan-stuck-notice.ts": STORE, "lib/plan-late-notice.ts": STORE,
  "lib/community-access.ts": STORE, "lib/community-event-mail.ts": STORE, "lib/community-held-notice.ts": STORE, "lib/inbox.ts": STORE, "lib/learn.ts": STORE, "lib/letter-access.ts": STORE,
  "lib/lesson-comment-notify.ts": STORE, "lib/member-nudge.ts": STORE, "lib/membership-manage.ts": STORE, "lib/membership-pause.ts": STORE,
  "lib/payment-recovery.ts": STORE, "lib/podcast-access.ts": STORE, "lib/quiet-sales.ts": STORE, "lib/store-contact.ts": STORE,
  "lib/store-join.ts": STORE, "lib/team.ts": STORE, "lib/api-key-pause.ts": STORE, "lib/tier-switch.ts": STORE, "lib/waitlist.ts": STORE,
  "lib/welcome-offer-send.ts": STORE, "lib/winback-send.ts": STORE,
  // The email that a scheduled discount code could not be switched on (511 [CK3], unit 2): the store's own email, taken before it goes.
  "lib/discount-schedule-notice.ts": STORE, "lib/yearly-ask.ts": STORE, "lib/yearly-switch.ts": STORE,
  // "Email me when it's back" (623 [SZ7]): the confirmation from the store's access emails (asked), the restock email from its emails, each taken before it goes.
  "lib/stock-alert-send.ts": STORE,
  // A payment request and its reminders are the store's own emails; its receipt is its order's (18 October 2026).
  "lib/payment-requests.ts": STORE, "lib/payment-request-store.ts": ORDER,
  // A proposal or agreement to sign, its new versions and its signed copies are the store's own emails (18 October 2026).
  "lib/agreements.ts": STORE,
};

/**
 * The most one page of sales weighs as JSON (lib/api-sales.ts), derived from the cuts the code makes: every text
 * is cut to its limit with control characters and lone surrogates dropped, so each unit left is at most
 * SALES_TEXT_BYTES bytes (a CJK character is three; a quote or a backslash, escaped, two). A sale holds its
 * checkout id, its product (an id and a title as the checkout writes it), its option, a bundle of
 * MAX_BUNDLE_ITEMS products, BUMP_KEYS.length checked boxes each with a bundle of its own, the first of them twice
 * (order_bump and order_bumps), the buyer's address and name, four utm tags and a site, two times; every listed product has
 * a catalog title (MAX_TITLE_LENGTH). SALES_KEY_BYTES is each object's keys and punctuation, with the kind, the
 * numbers, the time and the flags: tests/api-sales.test.ts holds a page built at these limits under the figure.
 */
const SALES_TEXT_BYTES = 3;
const SALES_KEY_BYTES = { sale: 600, entry: 32, bump: 50, page: 300 };
/** A time as the answer writes it ("2026-09-20T09:41:10.000Z"): opened_at and paid_at. */
const SALES_TIME_BYTES = 24;
const SALES_ENTRY_BYTES = SALES_KEY_BYTES.entry + SALES_SAFE_ID_LENGTH + SALES_LISTING_TITLE * SALES_TEXT_BYTES;
const SALES_BUMP_BYTES = SALES_KEY_BYTES.bump + SALES_ENTRY_BYTES + MAX_BUNDLE_ITEMS * SALES_ENTRY_BYTES;
export const API_SALE_BYTES = SALES_KEY_BYTES.sale + SALES_ID_LENGTH
  + SALES_SAFE_ID_LENGTH + SALE_TEXT_LIMITS.title * SALES_TEXT_BYTES + SALES_SAFE_ID_LENGTH
  + MAX_BUNDLE_ITEMS * SALES_ENTRY_BYTES + (BUMP_KEYS.length + 1) * SALES_BUMP_BYTES
  + (SALE_TEXT_LIMITS.email + SALE_TEXT_LIMITS.name + 4 * SALE_TEXT_LIMITS.utm + SALE_TEXT_LIMITS.site) * SALES_TEXT_BYTES
  + 2 * SALES_TIME_BYTES;
export const API_SALES_ANSWER_BYTES = SALES_KEY_BYTES.page + SALES_ID_LENGTH + SALES_PAGE * (API_SALE_BYTES + 1);
/**
 * One page of sales read through the API (GET /api/v1/sales, lib/api-sales.ts), at the most: Stripe waited on for
 * its whole ceiling (STRIPE_TIMEOUT_MS) on top of the request's own light seconds, at 2 GB; a CPU second through up
 * to SALES_PAGE expanded checkouts and the answer; the key, the store and the figure taken twice, and one read of up
 * to SALES_TITLE_IDS listings at 16 KB each; and an answer of up to API_SALES_ANSWER_BYTES on to the browser. It is
 * taken as API_SALES_UNITS API requests, which cost at least this with room (tests/plan-cost-registry.test.ts), so
 * it stays inside the plan's rest-api figure.
 */
export const API_SALES_READ = CALL + 1 * CPU_SECOND + (STRIPE_TIMEOUT_MS / 1000 + SHAPES.light.seconds) * MEMORY_SECOND
  + (20 + 2 * TAKE_COMMANDS + 1) * COMMAND + (20_000 + SALES_TITLE_IDS * 16_384) * DB_BYTE + API_SALES_ANSWER_BYTES * ORIGIN_PER_BYTE;

/**
 * One run of the one-time walk that notes the products of private podcast feeds granted before the product note
 * (#4471; lib/podcast-access.ts notePodcastProducts, run by app/api/cron/recount every hour until it is done): its
 * commands and bytes at their ceilings (NOTE_RUN_COMMANDS, NOTE_RUN_BYTES), each SCAN page taken at its COUNT (1,000
 * names, as if every key examined were a feed's index of another store). A company cost (100% Marktmorgen, FX275),
 * never a plan's: one run covers twice the database the daily backup accepts; on a larger one, how many runs it takes
 * is not known, so its total stays unknown, never zero (docs/funded-exposure-review.md). Once it is done, a run sends
 * two commands. What a deletion adds while it is not done is in its own units
 * (lib/erasure-rules.ts, ERASE_FIXED_COMMANDS and ERASE_PER.podcastProducts).
 */
export const PODCAST_NOTE_RUN_USD = NOTE_RUN_COMMANDS * COMMAND + NOTE_RUN_BYTES * DB_BYTE;

/** Additional Path growth reading: at most eight 256 KB products, three 80 KB campaigns, three bounded reviews and their indexes. Fifty commands and 3 MB include admission overhead; reserved separately before reading. No provider call. */
export const PATH_GROWTH_READ = request("write", 50, 3_000_000);

/**
 * One reading of a store's own plan invoices (601 [KB22] U5, lib/plan-invoices.ts), past the page's own
 * STUDIO_PAGE_UNITS: one GET of Stripe's invoice list waited on for its whole ceiling (STRIPE_TIMEOUT_MS) at 2 GB,
 * a CPU second and four megabytes of reading (PLAN_INVOICES_SHOWN invoices with their lines; the body is not capped
 * in bytes, but its download and parse run inside the same STRIPE_TIMEOUT_MS, lib/billing.ts onPlatform), and 64 KB
 * more sent on to the browser. Taken as one of the store's ESSENTIAL_PER_DAY requests of the day, only while fewer
 * than PLAN_INVOICES_PER_DAY were taken, before Stripe is asked (the counter countStudio keeps for "billing"), each priced in the studio line as a
 * heavy request and in platform-subscription-search as two Stripe GETs; tests/plan-cost-registry.test.ts holds this
 * under that, with room, so it adds nothing to either line. The wait is priced at the dearer of the model's
 * memory second and PLATFORM_SUBSCRIPTION_SEARCH's highest regional
 * rate; Stripe's tariff for the GET stays unknown, as there: not certified zero.
 */
export const PLAN_INVOICES_READ = CALL + 1 * CPU_SECOND + Math.max((STRIPE_TIMEOUT_MS / 1000) * MEMORY_SECOND, PLATFORM_SUBSCRIPTION_SEARCH.memoryUsdPerGet) + perMegabyte(4_000_000) + 65_536 * ORIGIN_PER_BYTE;

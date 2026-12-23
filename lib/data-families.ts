/**
 * The key families a store's data room counts, by the start of their names,
 * for the jobs that measure what a store keeps (lib/data-recount.ts).
 *
 * tests/store-data-registry.ts says how every key family the code makes is
 * bounded; that file is the tests', so the code reads these two lists, and
 * tests/data-recount.test.ts fails when they no longer say what the registry
 * says: COUNTED holds every family counted in the room (taken where it is
 * written, or kept by an order), ELSEWHERE every other one (expiring by
 * itself, capped, the company's, or priced by another line). A key belongs
 * to the family whose name is the longest start of its own.
 */

/** Families counted in a store's data room. */
export const COUNTED_FAMILIES: readonly string[] = [
  "nl:ab:", "nl:adsrv:ctx:", "nl:adsrv:sent:", "nl:aff:", "nl:agent:book:",
  "nl:paths:",
  "nl:agree:p:", "nl:agree:r:", "nl:agree:s:", "nl:agree:v:", "nl:amem:", "nl:blog:body:", "nl:blog:meta:", "nl:blog:pub:",
  "nl:call:busy:", "nl:call:confirmed:", "nl:call:series:", "nl:callteam:", "nl:callteam:rr:", "nl:catalog:", "nl:cert:",
  "nl:cm:", "nl:cm:unsub:", "nl:copy:", "nl:course:", "nl:crm:co:", "nl:crm:deals:", "nl:crm:pacc:", "nl:crm:pipes:", "nl:crm:tasks:", "nl:crm:v:", "nl:data:", "nl:dc:addr:",
  "nl:dc:mem:", "nl:dc:prod:", "nl:depth:", "nl:erased:", "nl:esync:tags:", "nl:form:r:", "nl:imp:buy:",
  "nl:imp:who:", "nl:inbox:", "nl:inbox:tok:", "nl:intro:c:", "nl:keys:", "nl:lc:", "nl:lnote:", "nl:learn:enr:", "nl:letters:i:", "nl:letters:s:", "nl:oprob:", "nl:withdraw:",
  "nl:lib:", "nl:ls:", "nl:mail:bc:", "nl:mail:bcs:", "nl:mail:enr:", "nl:mail:flowq", "nl:mail:flows:", "nl:mail:mk:",
  "nl:path:board:v1", "nl:path:board:owners:v1",
  "nl:mail:unsub:", "nl:mv:", "nl:mv:link:", "nl:outreach:", "nl:outreach:stoplink:", "nl:path:",
  "nl:payreq:due", "nl:payreq:o:", "nl:payreq:p:", "nl:payreq:r:", "nl:payreq:s:", "nl:person:",
  "nl:pfunnel:done:", "nl:pfunnel:seen:", "nl:pfunnels:", "nl:pkg:", "nl:pkg:s:", "nl:pkg:t:", "nl:pod:", "nl:pod:by:", "nl:pod:pids:",
  "nl:pod:t:", "nl:ppsell:back:", "nl:preview:", "nl:product:about:", "nl:product:landing:", "nl:product:note:", "nl:product:page:",
  "nl:product:pages:", "nl:product:pics:", "nl:rcpt:n:", "nl:rcpt:seq:", "nl:recover:off:", "nl:rev:", "nl:rev:all:", "nl:rev:new:",
  "nl:rev:hid:", "nl:rev:off:", "nl:rev:pay:", "nl:rev:stop:", "nl:rev:sum:", "nl:rev:vis:", "nl:sa:", "nl:sa:t:", "nl:save:", "nl:sblock:uses:",
  "nl:sold:", "nl:stamp:copy:", "nl:stock:", "nl:store:leads:", "nl:stream:cap:", "nl:stream:v:", "nl:sub:door:", "nl:sub:list:", "nl:sub:live:", "nl:sub:rec:", "nl:sub:setup:", "nl:sub:slots:", "nl:sub:who:",
  "nl:stamp:byfile:", "nl:stamp:who:",
  "nl:taxobs:v1:", "nl:tben:given:", "nl:tben:who:", "nl:tier:price:", "nl:upd:last:", "nl:upd:latest:", "nl:upd:off:", "nl:upd:stop:", "nl:vcard:", "nl:watch:last:",
  "nl:wf:held:", "nl:wf:log:", "nl:wf:run:", "nl:wf:runs:", "nl:wf:ver:", "nl:wf:ver:idx:", "nl:wl:", "nl:wl:t:", "nl:yearask:",
  "nl:yearly:price:",
];

/** Families bounded some other way, which a measure of the room leaves out. */
export const ELSEWHERE_FAMILIES: readonly string[] = [
  "nl:", "nl:*", "nl:2fa:", "nl:2fa:hold:", "nl:2fa:locked:", "nl:2fa:lock:", "nl:2fa:lockedset:", "nl:2fa:keptstar:", "nl:2fa:once:", "nl:2fa:rescue:",
  "nl:2fa:setup:", "nl:ab:paid:", "nl:account:stores:", "nl:adsrv:", "nl:adsrv:last:", "nl:adsrv:sub:",
  "nl:aff:leads:lock:", "nl:aff:link:", "nl:aff:payday:", "nl:aff:payday:lock", "nl:aff:pend:", "nl:aff:pend:due", "nl:aff:pend:pp:", "nl:aff:seen:", "nl:aff:session:", "nl:aff:unc:month:", "nl:affhub:", "nl:agent:book:lock:",
  "nl:paths:lock:",
  "nl:affhub:link:", "nl:affkit:", "nl:agree:lock:", "nl:ai-spend:v2:{", "nl:ai-spend:v2:{YYYY-MM}", "nl:ai:", "nl:ai:file:", "nl:ai:pdfno:", "nl:ai:stop:", "nl:alert:",
  "nl:alert:seen:", "nl:allow:", "nl:amem:lock:", "nl:api:hold:", "nl:api:k:", "nl:api:keys:", "nl:api:used:", "nl:ask:", "nl:ask:a:", "nl:ask:missed:",
  "nl:assist:c:", "nl:assist:missed:", "nl:assist:next:", "nl:assist:nextlock:", "nl:assist:pool:", "nl:assist:remind:", "nl:assist:remindq", "nl:assist:remindwho:",
  "nl:auth:devices:", "nl:auth:fresh:", "nl:auth:link:", "nl:auth:move:", "nl:auth:move-broken:", "nl:auth:move-broken:open", "nl:auth:move-room:", "nl:auth:moving:", "nl:auth:rec:",
  "nl:auth:second:",
  "nl:auth:code:", "nl:auth:linkcode:", "nl:auth:lastcode:", "nl:rl:code-addr:", "nl:rl:code-day:", "nl:rl:code-ip:",
  "nl:auth:rec:bound:", "nl:auth:rec:link:", "nl:auth:rec:set:", "nl:auth:rec:until:", "nl:auth:session:", "nl:auth:sessions:",
  "nl:backup:del:", "nl:backup:delcount:", "nl:backup:files:day:", "nl:backup:last-fail", "nl:backup:last-ok", "nl:backup:lock", "nl:backup:progress", "nl:backup:ran:",
  "nl:bench:ranges", "nl:bench:s:", "nl:billing:period-read:", "nl:billing:sync:after", "nl:billing:sync:cursor", "nl:busy:",
  "nl:cal:builds:", "nl:cal:busy:", "nl:cal:cfg:", "nl:cal:chg:", "nl:cal:err:", "nl:cal:good:", "nl:cal:lock:", "nl:cal:out:", "nl:cal:pace:", "nl:cal:refused:", "nl:cal:tok:",
  "nl:call:creator-reminded:", "nl:call:lock:", "nl:call:moved:", "nl:call:reminded:", "nl:call:remindq",
  "nl:certrefunds:n:", "nl:certrefunds:next:", "nl:certrefunds:seen:", "nl:certrefunds:since:",
  "nl:call:room:", "nl:card:link:", "nl:card:open:", "nl:card:opens:", "nl:catalog:move:cursor",
  "nl:chatsum:", "nl:cimg:", "nl:cimg:doors", "nl:cimg:n:", "nl:closed:batch", "nl:closed:claims:", "nl:closed:due", "nl:closed:erasing", "nl:closed:lock", "nl:closed:walk", "nl:closing:credit:", "nl:closing:final", "nl:closing:held", "nl:closing:lock", "nl:closing:paid:", "nl:closing:refund:", "nl:closing:shut:", "nl:closing:told:", "nl:closing:undo", "nl:closing:work:", "nl:cm:ap:stores", "nl:cm:ap:turns", "nl:cm:evmail:",
  "nl:cm:evmailq", "nl:cm:evq", "nl:cm:link:", "nl:cm:mail:", "nl:cm:mailq", "nl:cm:rl:", "nl:confirm:", "nl:confirm-room:",
  "nl:contract-reserve:v1", "nl:copy:lock:", "nl:cotrouble:", "nl:cotrouble:mail:", "nl:coursegone:", "nl:courses:drip", "nl:courses:lock", "nl:crefund:told:",
  "nl:creators:responses", "nl:crm:co:lock:", "nl:crm:erased:", "nl:crm:fields:", "nl:crm:gen:", "nl:crm:pacc:lock:", "nl:crm:stages:", "nl:crm:tasklock:", "nl:crm:taskrecount:", "nl:dc:due", "nl:dc:lock", "nl:dc:ok:", "nl:dsched:", "nl:dsched:due", "nl:dsched:lock:", "nl:dsched:tell",
  "nl:crm:co:gone:",
  "nl:dc:srv:", "nl:dc:state:", "nl:dir:listed", "nl:dir:page", "nl:domain:", "nl:dripstart:", "nl:dun:", "nl:dun:card:",
  "nl:dun:cards:", "nl:dun:count:", "nl:dun:cursor", "nl:dun:report:", "nl:erase:files:", "nl:erase:ix:", "nl:erase:link:", "nl:transparency:", "nl:transparency:acted:", "nl:transparency:since",
  "nl:esync:bad:", "nl:esync:cfg:", "nl:esync:fly:", "nl:esync:j:", "nl:esync:log:", "nl:esync:q", "nl:esync:seen:",
  "nl:exposure:v1:", "nl:exposure:v1:YYYY-MM", "nl:fair:c:", "nl:firstsale:", "nl:flow-rotate:", "nl:forms:", "nl:free:claim:",
  "nl:free:in:", "nl:free:n:", "nl:free:uses:", "nl:fshare:", "nl:fshare:n:", "nl:fshares:", "nl:fuse:",
  "nl:fuse:m:", "nl:gift:", "nl:gift:pi:", "nl:goal:", "nl:grp:", "nl:grp:pi:", "nl:grp:take:",
  "nl:gsc:conn", "nl:gsc:q:", "nl:gsc:state:", "nl:health:", "nl:heard:done:", "nl:heard:off",
  "nl:hooks:anchor:", "nl:hooks:cfg:", "nl:hooks:d:", "nl:hooks:evt:", "nl:hooks:log:", "nl:hooks:pos",
  "nl:hooks:q", "nl:hooks:stores", "nl:hooks:wait:", "nl:hookout:", "nl:hookout:due", "nl:host:claims:", "nl:hostcal:cfg:", "nl:hostcal:err:",
  "nl:hostcal:good:", "nl:hostcal:lock:", "nl:house:seed", "nl:house:seed:lock", "nl:import:",
  "nl:imports:active", "nl:imports:busy:", "nl:imports:cf:", "nl:imports:cf:lock:", "nl:imports:list:",
  "nl:inbound:support:bytes:", "nl:inbound:support:counted:", "nl:inbound:support:held:",
  "nl:imports:lock", "nl:imports:moved:", "nl:imports:rows:", "nl:inbound:counted:", "nl:inbound:seen:", "nl:indexnow:lock", "nl:indexnow:sent", "nl:join:t:",
  "nl:learn:link:", "nl:learn:paid:", "nl:learn:pass:", "nl:learn:passes:", "nl:learn:rate:addr:",
  "nl:learn:rate:ip:", "nl:leave:", "nl:letters:link:", "nl:letters:ok:", "nl:letters:rl:addr:", "nl:letters:rl:ip:", "nl:lib:joined:", "nl:lib:link:", "nl:list:try:", "nl:listed:", "nl:lock:plan-stop:", "nl:lostdispute:cursor:", "nl:mail-check:last",
  "nl:mail-check:lock", "nl:mail-check:runs", "nl:mail:clk:", "nl:mail:day:", "nl:mail:drafts:", "nl:mail:flowq:lease",
  "nl:mail:flowstats:", "nl:mail:health:", "nl:mail:lock", "nl:mail:paused:", "nl:mail:queue",
  "nl:mail:ramp:", "nl:mail:segs:", "nl:mail:used:", "nl:manage:link:", "nl:manage:opens:",
  "nl:manage:portal:", "nl:meet:conn:", "nl:meet:gone:", "nl:meet:lock:", "nl:meet:log:", "nl:meet:q", "nl:meet:r:",
  "nl:meet:refresh:", "nl:meet:refund-turns", "nl:meet:refund-turns:said", "nl:meet:rf:", "nl:meet:state:", "nl:meet:stores", "nl:meet:test:", "nl:meet:user:",
  "nl:meet:zoomseen:", "nl:member:c:", "nl:member:status:", "nl:metaads:conn:", "nl:metaads:gone:", "nl:metaads:gen", "nl:metaads:pass", "nl:metaads:read:", "nl:metaads:reading:",
  "nl:metaads:state:", "nl:metaads:stores", "nl:metaads:user:", "nl:mgap:checks:", "nl:mgap:gate:", "nl:mgap:last:", "nl:mnum:", "nl:monthly:lock",
  "nl:monthly:seen:", "nl:monthly:sent:", "nl:mv:due", "nl:mv:gone:", "nl:mv:open:", "nl:mv:pend:", "nl:next:", "nl:next:lock:", "nl:nlink:", "nl:nlink:opens:", "nl:none",
  "nl:order-confirmation:closed:", "nl:order-confirmation:erased:", "nl:order-confirmation:due", "nl:order-confirmation:person:", "nl:order-confirmation:row:",
  "nl:order-confirmation:source:", "nl:order-confirmation:store:",
  "nl:nudge:", "nl:nudge:count:", "nl:nudge:cursor", "nl:orders:folders:", "nl:orders:link:", "nl:orders:n:",
  "nl:orders:held:", "nl:orders:open:", "nl:orders:pending:", "nl:rcode:link:", "nl:orders:seen:", "nl:outreach:stop:all", "nl:pause:", "nl:pause:due",
  "nl:pause:last:", "nl:pay:currencies:", "nl:taxreg:", "nl:payreq:lock:", "nl:payreq:stores", "nl:payreq:w:", "nl:person:find:", "nl:phone:cfg:", "nl:phone:seen:",
  "nl:held:stores", "nl:held:retry:", "nl:held:month:", "nl:held:walk", "nl:held:refused:", "nl:held:silent:", "nl:held:answered:",
  "nl:forget:q", "nl:forget:kept", "nl:forget:month:", "nl:forget:files",
  "nl:phone:st:", "nl:picture-r2:drop", "nl:pictures:doors:", "nl:pinv:", "nl:pathlead:", "nl:pk:", "nl:pk:auth:", "nl:pk:cred:", "nl:pk:drop:", "nl:pk:lock:", "nl:pk:reg:", "nl:plan-disputes:seen", "nl:plan-refund:", "nl:plan-refund:ending", "nl:plan-refund:next", "nl:plan-withdraw:", "nl:plan:closing:",
  "nl:plan:closing:after", "nl:plan:ended", "nl:plan:paying", "nl:plans:late-told:", "nl:plans:lock", "nl:plans:pending", "nl:plans:retry",
  "nl:pm:c:", "nl:pm:day:", "nl:pm:done:", "nl:pm:r:", "nl:pm:t:",
  "nl:pod:by:*", "nl:pod:n:", "nl:pod:ok:", "nl:podnote:walk", "nl:pp:", "nl:pp:item:", "nl:pp:open:", "nl:pp:pace:", "nl:pp:press:", "nl:pp:settle:after", "nl:pp:stores", "nl:pp:unk:month:", "nl:ppsell:o:",
  "nl:ppsell:canceled:", "nl:ppsell:handover:", "nl:ppsell:own:", "nl:ppsell:paid:", "nl:ppsell:pending:", "nl:ppsell:refunded:", "nl:ppsell:reversed:", "nl:ppsell:sales:", "nl:ppsell:tell",
  "nl:ppsell:tell:", "nl:ppsell:watch:", "nl:pre:", "nl:pre:give:", "nl:pre:jobs", "nl:pre:pi:", "nl:pwyw:", "nl:quiet:at:",
  "nl:quiet:lock", "nl:quiet:seen:", "nl:quiet:sent:", "nl:quiz:usage:", "nl:read:once:", "nl:recent:", "nl:recent:feed:",
  "nl:recount:", "nl:recount:ids", "nl:recount:lock", "nl:recount:state", "nl:recount:sum",
  "nl:recover:asks", "nl:recover:asks:s:", "nl:recover:carts:", "nl:recover:link:", "nl:recover:once:", "nl:recover:sent:", "nl:recover:tries:", "nl:ref:all", "nl:ref:by:",
  "nl:ref:c:", "nl:ref:code:", "nl:ref:cursor", "nl:ref:list:", "nl:ref:mine:", "nl:ref:mycode:",
  "nl:ref:owed", "nl:refused:", "nl:remind:", "nl:remind:failed:", "nl:remind:lock", "nl:report:", "nl:report:held", "nl:report:t:",
  "nl:resend-budget:{", "nl:rev:ask:due", "nl:rev:ask:sent:", "nl:rev:link:", "nl:rev:lock:", "nl:rev:refunds:seen:",
  "nl:reading:", "nl:reading:day:", "nl:rev:refunds:since:", "nl:rev:stores", "nl:rl:", "nl:rl:address:", "nl:rl:aff:addr:",
  "nl:rl:aff:click:", "nl:rl:aff:ip:", "nl:rl:cm:addr:", "nl:rl:cm:ev:", "nl:rl:cm:ip:", "nl:rl:creators:", "nl:rl:creators:day:",
  "nl:rl:export:", "nl:rl:free:addr:", "nl:rl:free:ip:", "nl:rl:hooks:test:", "nl:rl:licence:",
  "nl:rl:manage:addr:", "nl:rl:manage:ip:", "nl:rl:orders:addr:", "nl:rl:orders:ip:", "nl:rl:phone:quiet:",
  "nl:rl:phone:test:", "nl:rl:signin:", "nl:rl:team-invite:", "nl:rlm:", "nl:sa:due", "nl:sale:told:", "nl:sblocks:",
  "nl:sdemo:", "nl:sdemo:{<session>}:<family>[:<part>]", "nl:sender:", "nl:ses:did:", "nl:ses:h:", "nl:ses:maybe:", "nl:ses:once:", "nl:ses:rest:", "nl:ses:state", "nl:ses:told:",
  "nl:share:applied", "nl:share:lock", "nl:share:read-until", "nl:share:stores", "nl:ship:done:",
  "nl:ship:mail:all", "nl:ship:mail:closed:", "nl:ship:mail:due", "nl:ship:mail:erased:",
  "nl:ship:mail:person:", "nl:ship:mail:pool", "nl:ship:mail:pool:", "nl:ship:mail:row:", "nl:ship:mail:store:",
  "nl:slink:", "nl:slink:open:", "nl:slink:rest:", "nl:slink:store:", "nl:slink:tired:", "nl:sns:seen:", "nl:sold:lock:", "nl:soldbefore:", "nl:stamp:problem:", "nl:stats:",
  "nl:stamp:drop", "nl:stamp:noroom:", "nl:stamp:unnote",
  "nl:stock:back:", "nl:stock:lock:", "nl:storage:blob:", "nl:storage:pending:", "nl:store:before-catalog:", "nl:store:delivery:",
  "nl:store:delivery:over:", "nl:store:folder-owner:", "nl:store:handle:", "nl:store:id:", "nl:store:lock:",
  "nl:store:owner:", "nl:store:owner:*", "nl:store:photo:", "nl:stream:auto:", "nl:stream:autokept:month:", "nl:stream:autokeptcase:", "nl:stream:autoowed:", "nl:stream:autoq",
  "nl:stream:col:", "nl:stream:due", "nl:stream:gone", "nl:stream:lock", "nl:stream:peek:",
  "nl:rsum:", "nl:rsum:last:", "nl:rsum:lock:", "nl:rsum:ver:", "nl:search:", "nl:search:build:", "nl:status:views:", "nl:stripe-check:last", "nl:stripe-check:lock", "nl:stripe-check:runs", "nl:sub:due", "nl:sub:slotdue", "nl:sweep:aff:", "nl:sweep:cursor", "nl:sweep:walk:", "nl:tasks:bytes:", "nl:tasks:doors", "nl:tasks:held", "nl:tasks:taken:",
  "nl:platform:proof",
  "nl:sales:filters:",
  "nl:teams:state:", "nl:team:", "nl:team:invite:", "nl:team:lock:", "nl:team:log:", "nl:team:of:", "nl:tben:", "nl:ticket:in:", "nl:tier:", "nl:tier:resume:",
  "nl:traffic:c:", "nl:traffic:day:", "nl:traffic:folders:", "nl:traffic:n:", "nl:traffic:r:", "nl:traffic:read:", "nl:traffic:x:", "nl:trialnudge:cursor", "nl:upd:job:",
  "nl:operator:traffic-log", "nl:operator:traffic-reset:lock", "nl:traffic:spike-day:", "nl:traffic:spike:",
  "nl:updheld", "nl:updq", "nl:upload-budget:v2:{", "nl:upload-budget:v2:{YYYY-MM}", "nl:upsell-slots:", "nl:upsell:",
  "nl:upsell:pending", "nl:usage-watch:lock", "nl:usage-watch:told", "nl:usage-watch:told:", "nl:vault:ctl:", "nl:vault:fresh:", "nl:vault:up:", "nl:verified:", "nl:verified:cursor",
  "nl:voice:", "nl:voice:lock:", "nl:watch:due", "nl:watch:folders:", "nl:watch:monthly:",
  "nl:watch:opened:", "nl:watch:sec:", "nl:wb:", "nl:wb:cursor", "nl:wb:link:", "nl:wb:n:", "nl:wb:once:", "nl:wb:open:",
  "nl:weekly:lock", "nl:weekly:off", "nl:weekly:seen:", "nl:weekly:sent:", "nl:weekly:to:", "nl:wf:abandoned:", "nl:wf:day:", "nl:wf:ver:pause:",
  "nl:ls:due", "nl:wl:jobs", "nl:wo:due", "nl:wo:n:", "nl:wo:r:", "nl:wo:start:", "nl:yearask:count:",
  "nl:yearask:cursor", "nl:yearly-offer:", "nl:yearly:fallback:both", "nl:yearly:fallback:check",
  "nl:yearly:fallback:try:", "nl:yearly:fallback:void", "nl:yearly:link:",
  "nl:mail:pin:", "nl:ppsell:receipt:", "nl:ppsell:mail:", "nl:ppsell:start:", "nl:ppsell:try:",
  // A gift's checkout mark (lib/store-tip-checkout.ts, R20 finding 3).
  "nl:tip:co:",
];

/** Whether a key belongs to a family the room counts: the longest family name it starts with is one of COUNTED_FAMILIES. */
export function countedInRoom(key: string): boolean {
  let best = "";
  let counted = false;
  for (const name of COUNTED_FAMILIES) if (key.startsWith(name) && name.length > best.length) [best, counted] = [name, true];
  for (const name of ELSEWHERE_FAMILIES) if (key.startsWith(name) && name.length > best.length) [best, counted] = [name, false];
  return counted;
}

/**
 * What becomes of each family when a store closes (added 18 October 2026):
 * its files go on its closing day (lib/plan-closing.ts), and every record it
 * keeps here goes within ERASE_WITHIN_DAYS after (lib/closed-store-data.ts),
 * but for what CLOSING says is kept. tests/closing-families.test.ts fails
 * for a family of tests/store-data-registry.ts that has no rule here, for a
 * rule here that names no family, and for a rule that does not fit how the
 * registry says the family is bounded.
 *
 *   erase    the store's own keys, named by one of its ids (or, `by`, its
 *            address or its key), are deleted by the walk. `rest`: the days
 *            within which any other key of the family (a payment's, a
 *            token's, a person's, which names no store) is gone by itself.
 *   token    named by a token, not by the store: deleted through what the
 *            store's own record of it says (the follower of family `via`,
 *            lib/closed-store-data.ts), and otherwise gone within `rest` days.
 *   expires  names no store and holds none of its content: gone by itself
 *            within `days`.
 *   lapses   a person's own record across stores (lib/joined-stores.ts),
 *            in which the store's id is one member among others: not taken
 *            out buyer by buyer, because once the store is gone the id
 *            points at nothing and is never shown; it runs out by itself
 *            within `days` of being written, priced with what wrote it.
 *   detach   one person's or one account's, across stores: only this
 *            store's member is taken out (by the step `via`).
 *   index    a list of the company's that names stores: this store's
 *            members are taken out by the walk.
 *   company  the company's own record, a person's own sign-in, or the
 *            store's address held back from anyone else: kept, as the
 *            registry says why; `rest` when it is gone by itself.
 */
export type Closing =
  | { how: "erase"; rest?: number; by?: "handle" }
  | { how: "token"; via: string; rest?: number }
  | { how: "expires"; days: number }
  | { how: "lapses"; days: number }
  | { how: "detach"; via: string }
  | { how: "index" }
  | { how: "company"; rest?: number };

const E: Closing = { how: "erase" };
const er = (rest: number): Closing => ({ how: "erase", rest });
const X = (days: number): Closing => ({ how: "expires", days });
const T = (via: string, rest?: number): Closing => ({ how: "token", via, ...(rest ? { rest } : {}) });
const D = (via: string): Closing => ({ how: "detach", via });
const I: Closing = { how: "index" };
const C: Closing = { how: "company" };
const Cr = (rest: number): Closing => ({ how: "company", rest });
/** A person's record across stores: the quarter written in and twelve after (lib/joined-stores.ts, QUARTERS_KEPT), at most 31 days a month. */
const L: Closing = { how: "lapses", days: 13 * 3 * 31 };

export const CLOSING: Readonly<Record<string, Closing>> = {
  // Inactive diagnostic journal: its absolute expiry is bounded in checkout-sweep.ts.
  "nl:taxobs:v1:": X(1),
  "nl:": E, // a meter's records (lib/usage-billing.ts), named by the store's folder; "nl:" alone is no key
  "nl:*": C,
  // ---------------------------------------------------------------- an account's sign-in: a person's, not a store's
  // nl:2fa:lockedset: also holds one shared list of kept accounts, at most KEPT_ANY_MAX tags of 41 bytes (lib/two-step.ts KEEP_ANY).
  "nl:2fa:": C, "nl:2fa:hold:": C, "nl:2fa:locked:": C, "nl:2fa:lock:": C, "nl:2fa:lockedset:": C, "nl:2fa:keptstar:": Cr(400), "nl:2fa:once:": C, "nl:2fa:rescue:": C, "nl:2fa:setup:": C,
  "nl:auth:devices:": C, "nl:auth:fresh:": C, "nl:auth:link:": C, "nl:auth:move:": C, "nl:auth:move-broken:": C, "nl:auth:move-broken:open": C, "nl:auth:move-room:": C, "nl:auth:moving:": C, "nl:auth:rec:": C, "nl:auth:rec:bound:": C, "nl:auth:rec:link:": C,
  "nl:auth:rec:set:": C, "nl:auth:rec:until:": C, "nl:auth:second:": C, "nl:auth:session:": C, "nl:auth:sessions:": C,
  "nl:auth:code:": C, "nl:auth:linkcode:": C, "nl:auth:lastcode:": C, "nl:rl:code-addr:": C, "nl:rl:code-day:": C, "nl:rl:code-ip:": C,
  "nl:pk:": C, "nl:pk:auth:": C, "nl:pk:cred:": C, "nl:pk:drop:": C, "nl:pk:lock:": C, "nl:lock:plan-stop:": C, "nl:pk:reg:": C, "nl:rl:address:": C, "nl:rl:signin:": C,
  "nl:account:stores:": D("prepare"),
  // ---------------------------------------------------------------- a-b
  "nl:ab:": E, "nl:ab:paid:": X(40),
  "nl:adsrv:": E, "nl:adsrv:ctx:": X(4), "nl:adsrv:last:": E, "nl:adsrv:sent:": X(3), "nl:adsrv:sub:": X(400),
  "nl:paths:": E, "nl:paths:lock:": X(1),
  "nl:aff:": E, "nl:agent:book:": E, "nl:agent:book:lock:": X(1), "nl:aff:leads:lock:": X(1), "nl:aff:link:": X(1), "nl:aff:payday:": E, "nl:aff:payday:lock": C, "nl:aff:pend:": X(2), "nl:aff:pend:due": Cr(2), "nl:aff:pend:pp:": X(2), "nl:aff:seen:": X(2), "nl:aff:session:": X(30), "nl:aff:unc:month:": Cr(400),
  "nl:affhub:": L, "nl:affhub:link:": Cr(1), "nl:affkit:": E,
  // Proposals and agreements (lib/agreement-store.ts): the store's lists go, and each agreement and its versions through them.
  "nl:agree:s:": E, "nl:agree:p:": E, "nl:agree:r:": T("nl:agree:s:", 400), "nl:agree:v:": T("nl:agree:s:", 400), "nl:agree:lock:": X(1),
  // The creator's own notes for their assistant (lib/assistant-memory-store.ts): go with the store.
  "nl:amem:": E, "nl:amem:lock:": X(1),
  "nl:ai-spend:v2:{": C, "nl:ai-spend:v2:{YYYY-MM}": C, "nl:ai:": E, "nl:ai:file:": X(1), "nl:ai:pdfno:": X(1), "nl:ai:stop:": X(1),
  "nl:alert:": E, "nl:alert:seen:": Cr(2), "nl:allow:": E,
  "nl:api:hold:": E, "nl:api:k:": T("prepare"), "nl:api:keys:": E, "nl:api:used:": E,
  "nl:ask:": E, "nl:ask:a:": X(1), "nl:ask:missed:": E,
  "nl:assist:c:": X(1), "nl:assist:missed:": E, "nl:assist:next:": X(3), "nl:assist:nextlock:": X(1), "nl:assist:pool:": E, "nl:assist:remind:": X(3), "nl:assist:remindq": I, "nl:assist:remindwho:": X(3),
  "nl:backup:del:": C, "nl:backup:delcount:": C, // the backup's deletion records and their per-store month count (lib/backup-deletions.ts), the company's bookkeeping
  "nl:backup:files:day:": C, // the backup files route's day count (lib/backup-files-source.ts), no store's
  "nl:backup:last-fail": C, "nl:backup:last-ok": C, "nl:backup:lock": C, "nl:backup:progress": C, "nl:backup:ran:": C, // the company's daily backup run (lib/backup-run.ts), no store's
  "nl:bench:ranges": C, "nl:bench:s:": Cr(21),
  "nl:billing:period-read:": C, "nl:billing:sync:after": C, "nl:billing:sync:cursor": C,
  "nl:blog:body:": E, "nl:blog:meta:": E, "nl:blog:pub:": E,
  "nl:busy:": Cr(1),
  // ---------------------------------------------------------------- c
  "nl:cal:busy:": T("nl:cal:cfg:", 1), "nl:cal:cfg:": E, "nl:cal:err:": T("nl:cal:cfg:", 1), "nl:cal:good:": T("nl:cal:cfg:", 1),
  "nl:cal:lock:": T("nl:cal:cfg:", 1), "nl:cal:out:": E, "nl:cal:tok:": T("nl:cal:cfg:"),
  // The private feed's counts (C4-4), by the store's id, go with it, as its copy does; the changed mark and its makings, by the calls id, expire.
  "nl:cal:builds:": E, "nl:cal:pace:": E, "nl:cal:refused:": E, "nl:cal:chg:": X(40),
  // A store's readings of its numbers (lib/store-readings.ts, C4-4): by its id, gone with it.
  "nl:reading:": E, "nl:reading:day:": E,
  // A store with no list: its one try of the day to be given one (lib/store-readings.ts, listForNaming). By its id,
  // gone with it, as its readings' counts are (it also expires in two days).
  "nl:list:try:": E,
  "nl:call:busy:": E, "nl:call:confirmed:": X(430), "nl:call:creator-reminded:": E, "nl:call:lock:": E,
  "nl:call:moved:": X(730), "nl:call:reminded:": X(430), "nl:call:remindq": I, "nl:call:room:": E, "nl:call:series:": E,
  "nl:callteam:": E, "nl:callteam:rr:": E,
  "nl:card:link:": X(21), "nl:card:open:": E, "nl:card:opens:": X(21),
  "nl:catalog:": E, "nl:catalog:move:cursor": C,
  "nl:cert:": T("nl:course:"),
  // The certificates' refund pass (lib/certificate-refunds.ts): how far it read a store's refunds, and those it handled;
  // the store's turn for its pass and the month's checks, by its stats id.
  "nl:certrefunds:n:": E, "nl:certrefunds:next:": E, "nl:certrefunds:seen:": E, "nl:certrefunds:since:": E,
  "nl:chatsum:": E,
  // A posted picture's mark goes with its post through the follower of nl:cm: (Claude 6 on #3414); a door's own note by
  // itself within a day.
  "nl:cimg:": T("nl:cm:", 1), "nl:cimg:doors": C, "nl:cimg:n:": E,
  "nl:closing:lock": C,
  "nl:closed:batch": C, "nl:closed:claims:": C, "nl:closed:due": C, "nl:closed:erasing": C, "nl:closed:walk": C, "nl:closed:lock": C,
  // Queue item 307 [EC1]: a store's closing emails, the addresses told and its members' last payments, named by its folder; the stores whose members are held.
  "nl:closing:credit:": E, "nl:closing:told:": E, "nl:closing:paid:": E, "nl:closing:held": I, "nl:closing:final": I, "nl:closing:work:": E, "nl:closing:refund:": C,
  // A plan paid for a store already closing, until it is ended and returned (company); a closed store's address, hashed, until it expires.
  "nl:closing:undo": C, "nl:closing:shut:": Cr(30),
  "nl:cm:": E, "nl:cm:ap:stores": I, "nl:cm:ap:turns": I, "nl:cm:evmail:": X(30), "nl:cm:evmailq": I, "nl:cm:evq": I, "nl:cm:link:": X(1),
  "nl:cm:mail:": X(30), "nl:cm:mailq": I, "nl:cm:rl:": E, "nl:cm:unsub:": T("nl:cm:"),
  "nl:confirm:": X(40),
  // A checkout whose admitted room was given back, once (lib/purchase-email.ts), an hour past its held hours.
  "nl:confirm-room:": X(2),
  "nl:contract-reserve:v1": C,
  // A store copy's progress, named by the receiving store (lib/store-copy.ts), seven days; its one-step lock, a minute.
  "nl:copy:": er(7), "nl:copy:lock:": X(1),
  "nl:cotrouble:": E, "nl:cotrouble:mail:": E,
  // The courses a store dropped (lib/removed-courses.ts), named by its statsId: erased with it.
  "nl:coursegone:": E,
  "nl:course:": E, "nl:courses:drip": I, "nl:courses:lock": C,
  "nl:creators:responses": C,
  "nl:crefund:told:": X(2),
  "nl:crm:co:": E, "nl:crm:co:lock:": X(1), "nl:crm:deals:": E, "nl:crm:erased:": X(31), "nl:crm:fields:": E, "nl:crm:gen:": X(31), "nl:crm:pacc:": E, "nl:crm:pacc:lock:": X(1), "nl:crm:pipes:": E, "nl:crm:stages:": E, "nl:crm:tasklock:": X(1), "nl:crm:taskrecount:": X(1), "nl:crm:tasks:": E, "nl:crm:v:": E,
  // A person deleted from the store, kept off the store's companies (#4026), on its own line so main's edits above do not conflict.
  "nl:crm:co:gone:": E,
  // ---------------------------------------------------------------- d-f
  "nl:data:": E,
  "nl:dc:addr:": E, "nl:dc:due": I, "nl:dc:lock": C, "nl:dc:mem:": E, "nl:dc:ok:": E, "nl:dc:prod:": E, "nl:dc:srv:": E, "nl:dc:state:": X(1),
  "nl:depth:": E,
  // Discount codes waiting for their start (511 [CK3], lib/discount-schedule.ts): go with the store; the due list and the list to tell lose their members.
  "nl:dsched:": E, "nl:dsched:due": I, "nl:dsched:lock:": E, "nl:dsched:tell": I,
  "nl:dir:listed": I, "nl:dir:page": Cr(1),
  "nl:domain:": T("prepare"),
  // The drip job's start reads in the store's window (lib/drip-start.ts), named by the store's own id: go with the store.
  "nl:dripstart:": E,
  "nl:dun:": E, "nl:dun:card:": E, "nl:dun:cards:": E, "nl:dun:count:": E, "nl:dun:cursor": C, "nl:dun:report:": E,
  "nl:erase:files:": C, "nl:erase:ix:": E, "nl:erase:link:": Cr(1), "nl:transparency:": C, "nl:transparency:acted:": C, "nl:transparency:since": C, "nl:erased:": E,
  "nl:esync:bad:": E, "nl:esync:cfg:": E, "nl:esync:fly:": X(1), "nl:esync:j:": T("prepare", 7), "nl:esync:log:": E, "nl:esync:q": I,
  "nl:esync:seen:": X(30), "nl:esync:tags:": E,
  "nl:exposure:v1:": C, "nl:exposure:v1:YYYY-MM": C,
  "nl:fair:c:": E,
  "nl:firstsale:": C,
  "nl:flow-rotate:": X(1),
  "nl:form:r:": E, "nl:forms:": E,
  "nl:free:claim:": T("nl:erase:ix:", 7), "nl:free:in:": Cr(62), "nl:free:n:": C, "nl:free:uses:": X(7),
  "nl:fshare:": T("nl:fshares:"), "nl:fshare:n:": X(62), "nl:fshares:": E, "nl:fuse:": E, "nl:fuse:m:": E,
  // ---------------------------------------------------------------- g-l
  "nl:gift:": er(400), "nl:gift:pi:": X(400),
  "nl:goal:": E,
  "nl:grp:": er(400), "nl:grp:pi:": X(400), "nl:grp:take:": X(30),
  "nl:gsc:conn": C, "nl:gsc:q:": E, "nl:gsc:state:": C,
  "nl:health:": E,
  "nl:heard:done:": X(30), "nl:heard:off": I,
  "nl:hooks:anchor:": E, "nl:hooks:cfg:": E, "nl:hooks:d:": T("prepare", 7), "nl:hooks:evt:": X(30), "nl:hooks:log:": E,
  "nl:hooks:pos": C, "nl:hooks:q": I, "nl:hooks:stores": I, "nl:hooks:wait:": E,
  // A kept event (lib/webhook-outbox.ts) lives a week at most; a closed store's is let go by the replay (its store gone).
  "nl:hookout:": X(7), "nl:hookout:due": I,
  "nl:host:claims:": D("prepare"),
  "nl:hostcal:cfg:": D("prepare"), "nl:hostcal:err:": D("prepare"), "nl:hostcal:good:": D("prepare"), "nl:hostcal:lock:": D("prepare"),
  "nl:house:seed": C, "nl:house:seed:lock": C,
  "nl:imp:buy:": E, "nl:imp:who:": E,
  "nl:import:": X(14), "nl:imports:active": I, "nl:imports:busy:": E, "nl:imports:cf:": E, "nl:imports:cf:lock:": E,
  "nl:imports:list:": E, "nl:imports:lock": C, "nl:imports:moved:": E, "nl:imports:rows:": E,
  "nl:inbound:counted:": C, "nl:inbound:seen:": C,
  "nl:inbound:support:bytes:": C, "nl:inbound:support:counted:": C, "nl:inbound:support:held:": C,
  "nl:inbox:": E, "nl:inbox:tok:": T("nl:inbox:"),
  "nl:intro:c:": E,
  "nl:indexnow:lock": C,
  "nl:indexnow:sent": C,
  // The studio demo without sign-up (256 [KJ1], lib/studio-demo-rules.ts): the company's day and its sessions, no store's; each session ends 21 hours after it opened.
  "nl:sdemo:": C, "nl:sdemo:{<session>}:<family>[:<part>]": C,
  "nl:join:t:": T("nl:erase:ix:", 7),
  // License keys (lib/licence-keys.ts): a product's pool, keys, sales (with the mark of a sale refunded before it had a key, or whose full refund is still pending), records and buyers waiting.
  "nl:keys:": E,
  "nl:lc:": E,
  // A student's private lesson notes (290 [SQ1], lib/lesson-notes.ts), named by the store's statsId.
  "nl:lnote:": E,
  "nl:learn:enr:": E, "nl:learn:link:": X(1), "nl:learn:paid:": E, "nl:learn:pass:": T("nl:learn:passes:", 90), "nl:learn:passes:": E,
  "nl:learn:rate:addr:": X(1), "nl:learn:rate:ip:": X(1),
  "nl:leave:": E,
  "nl:lib:": L, "nl:lib:joined:": L, "nl:lib:link:": X(1),
  "nl:pm:c:": X(1), "nl:pm:day:": X(2), "nl:pm:done:": X(2), "nl:pm:r:": X(1), "nl:pm:t:": X(1),
  "nl:listed:": X(8),
  "nl:ls:": E, "nl:ls:due": I,
  "nl:lostdispute:cursor:": X(30), // a job's place in a store's lost disputes (lib/refunds.ts), thirty days at the most
  // ---------------------------------------------------------------- m
  "nl:mail-check:last": C, "nl:mail-check:lock": C, "nl:mail-check:runs": C,
  // The public status page's count of an hour's requests (247 [SP4] unit 2, lib/status-page.ts), the company's, kept two hours.
  "nl:status:views:": C, "nl:platform:proof": C,
  "nl:mail:bc:": T("nl:mail:bcs:"), "nl:mail:bcs:": E, "nl:mail:clk:": E, "nl:mail:day:": C, "nl:mail:drafts:": E, "nl:mail:enr:": E,
  "nl:mail:flowq": I, "nl:mail:flowq:lease": I, "nl:mail:flows:": E, "nl:mail:flowstats:": E, "nl:mail:health:": E, "nl:mail:lock": C,
  "nl:mail:mk:": T("nl:store:leads:", 400), "nl:mail:paused:": E, "nl:mail:queue": I, "nl:mail:ramp:": E, "nl:mail:segs:": E, "nl:sales:filters:": E,
  "nl:mail:unsub:": T("nl:store:leads:"), "nl:mail:used:": E,
  "nl:manage:link:": X(1), "nl:manage:opens:": X(1), "nl:manage:portal:": E,
  "nl:meet:conn:": E, "nl:meet:gone:": Cr(1), "nl:meet:lock:": E, "nl:meet:log:": E, "nl:meet:q": I, "nl:meet:r:": E, "nl:meet:refresh:": E,
  // The meetings' refund job's rotation (lib/call-meetings.ts): a member per member of nl:meet:stores, taken out with it
  // within a run (ZINTERSTORE), and the day's log line of a late turn.
  "nl:meet:refund-turns": Cr(1), "nl:meet:refund-turns:said": Cr(1),
  "nl:meet:rf:": E,
  "nl:meet:state:": X(1), "nl:meet:stores": I, "nl:meet:test:": E, "nl:meet:user:": I, "nl:meet:zoomseen:": C,
  "nl:member:c:": E, // a member price's coupon, named by the store's Stripe account, as nl:fair:c: (lib/fair-coupon.ts)
  "nl:member:status:": E,
  "nl:metaads:conn:": E, "nl:metaads:gone:": Cr(1), "nl:metaads:gen": C, "nl:metaads:pass": C, "nl:metaads:read:": E, "nl:metaads:reading:": E, "nl:metaads:state:": X(1), "nl:metaads:stores": I, "nl:metaads:user:": I,
  // The per-person email gap (374 [SU7], lib/mail-frequency.ts): records end by themselves within seven days, the month's count within forty.
  "nl:mgap:checks:": X(40), "nl:mgap:gate:": X(7), "nl:mgap:last:": X(7),
  "nl:mnum:": E,
  "nl:monthly:lock": C, "nl:monthly:seen:": Cr(40), "nl:monthly:sent:": Cr(62),
  "nl:mv:": E, "nl:mv:due": I, "nl:mv:gone:": X(1), "nl:mv:link:": T("nl:mv:"), "nl:mv:open:": X(2), "nl:mv:pend:": E,
  // ---------------------------------------------------------------- n-p
  "nl:next:": E, "nl:next:lock:": E,
  "nl:nlink:": E, "nl:nlink:opens:": E,
  "nl:none": C,
  "nl:nudge:": E, "nl:nudge:count:": E, "nl:nudge:cursor": C,
  // Constructed pre-URL origins are never activated. Pending/unknown have no
  // fixed TTL; built own erasers remove confirmed payloads and protect older
  // unresolved recipients with bounded row markers and dedicated fences.
  // Lifetime/copy/failure funding remains an activation blocker, not permission
  // to retain a closed store's payload without reviewed funding/cleanup.
  "nl:order-confirmation:closed:": C, "nl:order-confirmation:erased:": C, "nl:order-confirmation:due": C, "nl:order-confirmation:person:": C, "nl:order-confirmation:row:": C,
  "nl:order-confirmation:source:": C, "nl:order-confirmation:store:": C,
  "nl:orders:folders:": I, "nl:orders:link:": X(1), "nl:orders:held:": X(2), "nl:rcode:link:": X(1), "nl:orders:n:": E, "nl:orders:open:": E, "nl:orders:pending:": E,
  // Legacy marks expire in45days. The inactive original-window checkpoint
  // may retain its receipt for767days; this is not its legacy price envelope.
  "nl:orders:seen:": X(767),
  "nl:outreach:": E, "nl:outreach:stop:all": C, "nl:outreach:stoplink:": T("nl:outreach:"),
  // Emails published on the store (lib/letters.ts): the store's list goes, and each copy through it.
  "nl:letters:s:": E, "nl:letters:i:": T("nl:letters:s:", 400),
  // Who may read an email kept for members (lib/letter-access.ts): an answer kept for minutes, a link and the counts of links asked, an hour each.
  "nl:letters:ok:": X(1), "nl:letters:link:": X(1), "nl:letters:rl:addr:": X(1), "nl:letters:rl:ip:": X(1),
  // A buyer's withdrawal from an order (lib/withdrawal.ts, 588 [KB9]): the order and the time, gone by itself after 400 days.
  "nl:oprob:": X(7),
  "nl:withdraw:": X(400),
  // The owner's Path (lib/path.ts): deleted by the prepare step (forgetPath).
  "nl:path:": E,
  // An address already counted as one of a store's Path leads (lib/path-lead.ts, 13 [D10]): named by the store's id,
  // gone with it; a person's goes with them through the erasure index, and every one runs out in PATH_LEAD_DAYS.
  "nl:pathlead:": er(400),
  // Shared indexes survive; prepare/forgetPath removes only this store's member and reverse field.
  "nl:path:board:v1": D("prepare"), "nl:path:board:owners:v1": D("prepare"),
  "nl:pause:": E, "nl:pause:due": I, "nl:pause:last:": E,
  "nl:pay:currencies:": E, "nl:taxreg:": E,
  // Payment requests (lib/payment-request-store.ts): the store's lists go, and each request through them; its reminders and its place in the sweep's list are taken out.
  "nl:payreq:s:": E, "nl:payreq:o:": E, "nl:payreq:p:": E, "nl:payreq:r:": T("nl:payreq:s:", 400),
  "nl:payreq:due": I, "nl:payreq:stores": I, "nl:payreq:lock:": X(1), "nl:payreq:w:": X(1),
  "nl:person:": E, "nl:person:find:": X(1),
  "nl:pfunnel:done:": E, "nl:pfunnel:seen:": E, "nl:pfunnels:": E,
  "nl:phone:cfg:": E, "nl:phone:seen:": X(40), "nl:phone:st:": E,
  // A store's picture uploads not yet put on anything (lib/picture-door.ts): expires a day after its last note.
  "nl:picture-r2:drop": C,
  "nl:pictures:doors:": X(1),
  "nl:pinv:": Cr(30),
  "nl:pkg:": T("nl:pkg:s:"), "nl:pkg:s:": E, "nl:pkg:t:": T("nl:pkg:s:"),
  "nl:held:stores": I, "nl:held:retry:": Cr(2), "nl:held:month:": Cr(400), "nl:held:walk": C, "nl:held:refused:": Cr(3), "nl:held:silent:": Cr(3), "nl:held:answered:": Cr(3),
  // Deleted stores whose webhooks, keys and assistant notes are tried again (lib/store-forget-retry.ts): the line, and each month's counts.
  // nl:forget:files: deleted stores whose files were seen to, one field a store, taken out by the walk with the store.
  "nl:forget:q": C, "nl:forget:kept": C, "nl:forget:month:": Cr(400), "nl:forget:files": I,
  "nl:plan-disputes:seen": C, "nl:plan-refund:": C, "nl:plan-refund:ending": C, "nl:plan-refund:next": C, "nl:plan-withdraw:": Cr(400), "nl:plan:closing:": Cr(400), "nl:plan:closing:after": C, "nl:plan:ended": I, "nl:plan:paying": I, "nl:plans:late-told:": Cr(400),
  "nl:plans:lock": C, "nl:plans:pending": I, "nl:plans:retry": I,
  "nl:pod:": E, "nl:pod:by:": E, "nl:pod:pids:": E, "nl:pod:n:": X(2), "nl:pod:ok:": E, "nl:pod:t:": T("nl:pod:by:"),
  // The one-time walk that notes the products of feeds granted before nl:pod:pids: (lib/podcast-access.ts): its pattern, and its one company key.
  "nl:pod:by:*": C, "nl:podnote:walk": C,
  // nl:pp:settle:after: one store id for the whole company, where the daily PayPal settling stopped, gone in 7 days.
  "nl:pp:": E, "nl:pp:item:": X(400), "nl:pp:open:": E, "nl:pp:pace:": X(1), "nl:pp:press:": X(1), "nl:pp:settle:after": Cr(7), "nl:pp:stores": I, "nl:pp:unk:month:": Cr(400),
  "nl:ppsell:o:": T("nl:ppsell:sales:", 30), "nl:ppsell:own:": E, "nl:ppsell:paid:": T("nl:ppsell:sales:"), "nl:ppsell:pending:": E,
  // When telling a PayPal refund's webhooks first failed (lib/paypal-sales.ts, watchPayPal): only that time, named by
  // the order, gone within REFUND_TELL_MARK_SECONDS.
  "nl:ppsell:tell:": X(30),
  "nl:ppsell:back:": E, "nl:ppsell:refunded:": E, "nl:ppsell:reversed:": E, "nl:ppsell:sales:": E, "nl:ppsell:watch:": E, "nl:ppsell:handover:": E,
  // A PayPal order canceled because PayPal never confirmed it (lib/paypal-sales.ts, CANCELED_KEPT_SECONDS): named by the
  // order, written once and gone within thirty days; the company's line of its notices the sender refused, each member
  // gone once sent, once its store is gone or another store now (retryPayPalCancelNotices), or within thirty days.
  "nl:ppsell:canceled:": X(30), "nl:ppsell:tell": Cr(30),
  // A PayPal receipt tried again (lib/paypal-delivery.ts, lib/email.ts sendEmailPinned): the time of its first try,
  // named by the order and holding only that time, gone within RECEIPT_MARK_SECONDS; the sender kept for its key, the company's, a day.
  "nl:ppsell:receipt:": X(7), "nl:mail:pin:": Cr(1),
  // A PayPal connect started from the studio (lib/paypal-sales.ts, markOnboarding): one a store, holding "1", gone within a day.
  "nl:ppsell:start:": X(1),
  // A PayPal order's count of capture tries (lib/paypal-sales.ts, watchFirst): a number named by the order, gone
  // within the thirty days from its opening that its record keeps at most.
  "nl:ppsell:try:": X(30),
  // The receipt as first made (lib/paypal-delivery.ts), so every try sends the same bytes: the store's words and the
  // buyer's address, named by the order, gone within RECEIPT_MAIL_SECONDS, and with the person (lib/erasure-index.ts).
  "nl:ppsell:mail:": er(1),
  "nl:pre:": E, "nl:pre:give:": X(1), "nl:pre:jobs": I, "nl:pre:pi:": X(430),
  "nl:preview:": T("prepare", 400),
  "nl:product:about:": E, "nl:product:landing:": E, "nl:product:note:": E, "nl:product:page:": E, "nl:product:pages:": E, "nl:product:pics:": E,
  "nl:pwyw:": E,
  // ---------------------------------------------------------------- q-s
  "nl:quiet:at:": C, "nl:quiet:lock": C, "nl:quiet:seen:": Cr(2), "nl:quiet:sent:": Cr(30),
  "nl:quiz:usage:": E,
  // A page's reading token used (lib/page-read.ts, 639 [GL7](25)): gone with the token, two hours after its page was drawn.
  "nl:read:once:": X(1),
  "nl:recent:": E, "nl:recent:feed:": E,
  "nl:recount:": C, "nl:recount:ids": C, "nl:recount:lock": C, "nl:recount:state": C, "nl:recount:sum": C,
  "nl:recover:asks": I, "nl:recover:asks:s:": I, "nl:recover:carts:": E, "nl:recover:link:": T("nl:erase:ix:", 400), "nl:recover:off:": E, "nl:recover:once:": E, "nl:recover:sent:": X(15), "nl:recover:tries:": X(1),
  "nl:ref:all": C, "nl:ref:by:": C, "nl:ref:c:": C, "nl:ref:code:": C, "nl:ref:cursor": C, "nl:ref:list:": C, "nl:ref:mine:": C,
  "nl:ref:mycode:": C, "nl:ref:owed": C, "nl:refused:": X(45),
  "nl:remind:": C, "nl:remind:failed:": C, "nl:remind:lock": C,
  "nl:report:": C, "nl:report:held": I, "nl:report:t:": C,
  "nl:rev:": E, "nl:rev:all:": E, "nl:rev:hid:": E, "nl:rev:ask:due": I, "nl:rev:ask:sent:": X(120), "nl:rev:link:": T("nl:erase:ix:", 60), "nl:rev:lock:": E,
  "nl:rev:new:": E, "nl:rev:off:": E, "nl:rev:pay:": E, "nl:rev:refunds:seen:": E, "nl:rev:refunds:since:": E,
  "nl:rev:stop:": T("nl:erase:ix:", 400), "nl:rev:stores": I, "nl:rev:sum:": E, "nl:rev:vis:": E,
  "nl:rl:": er(1), "nl:rl:aff:addr:": X(1), "nl:rl:aff:click:": X(1), "nl:rl:aff:ip:": X(1), "nl:rl:cm:addr:": X(1), "nl:rl:cm:ev:": E,
  "nl:rl:cm:ip:": X(1), "nl:rl:creators:": C, "nl:rl:creators:day:": C, "nl:rl:export:": E, "nl:rl:free:addr:": X(1), "nl:rl:free:ip:": X(1), "nl:rl:hooks:test:": E,
  "nl:rl:licence:": X(1), "nl:rl:manage:addr:": X(1), "nl:rl:manage:ip:": X(1), "nl:rl:orders:addr:": X(1), "nl:rl:orders:ip:": X(1),
  "nl:rl:phone:quiet:": E, "nl:rl:phone:test:": E, "nl:rl:team-invite:": E,
  "nl:rlm:": er(62),
  // A store's receipt numbers (601 [KB22] U2, lib/receipt-number.ts): by its id, gone with it.
  "nl:rcpt:n:": E, "nl:rcpt:seq:": E,
  "nl:sale:told:": X(40),
  "nl:sa:": E, "nl:sa:due": I, "nl:sa:t:": T("nl:erase:ix:", 7),
  "nl:save:": E,
  "nl:sblock:uses:": E, "nl:sblocks:": E,
  "nl:sender:": C,
  "nl:ses:did:": C, "nl:ses:h:": C, "nl:ses:maybe:": C, "nl:ses:once:": C, "nl:ses:rest:": C, "nl:ses:state": C, "nl:ses:told:": C,
  // Global financial holds must not be erased to manufacture free quota.
  // They have no approved active funding; the production review is absent.
  "nl:resend-budget:{": C,
  "nl:share:applied": I, "nl:share:lock": C, "nl:share:read-until": I, "nl:share:stores": I,
  // The direct legacy source has400days. A pending source has no TTL;
  // cleanup owns its transition, so the walk cannot promise400days for all.
  "nl:ship:done:": C,
  "nl:ship:mail:all": C, "nl:ship:mail:closed:": C, "nl:ship:mail:due": C, "nl:ship:mail:erased:": C,
  "nl:ship:mail:person:": C, "nl:ship:mail:pool": C, "nl:ship:mail:pool:": C, "nl:ship:mail:row:": C, "nl:ship:mail:store:": C,
  "nl:slink:": T("nl:slink:store:"), "nl:slink:store:": E,
  // The hour counts (two hours each) and a resting store's check (a minute) and own count of the hour (two hours) are the
  // company's and gone by themselves, as its opens in flight (four minutes); its mark is kept at most 32 days and two hours
  // (a paying store until its window ends) and the studio's notice that its links were turned off 30 days.
  "nl:slink:open:": Cr(1), "nl:slink:rest:": Cr(36), "nl:slink:tired:": Cr(1),
  "nl:sns:seen:": C,
  "nl:sold:": E, "nl:sold:lock:": E,
  // A store whose earlier sales were not all read: one mark, erased with it (lib/yearly-offer.ts, soldBeforeUnknownKey).
  "nl:soldbefore:": E,
  // The notes of a file's stamped copies, listed by the file (Claude 5 iYwjc's MÉDIO on #5475): named by the store's id, erased with it.
  "nl:stamp:byfile:": E,
  "nl:stamp:copy:": T("prepare", 400), "nl:stamp:problem:": X(31),
  "nl:stamp:drop": C,
  // A store found without room for a new stamped copy or preview: one mark a store, kept NO_ROOM_NOTE_SECONDS (an hour), erased with it.
  "nl:stamp:noroom:": E,
  // Removed files whose copies are still to be taken out of their buyers' notes: one company list of "<store id> <file id>", each taken off once done.
  "nl:stamp:unnote": C,
  // The stamped copies noted for one person (board #5427, row #3312): named by the store's id, erased with it.
  "nl:stamp:who:": E,
  "nl:stats:": E,
  "nl:stock:": E, "nl:stock:back:": E, "nl:stock:lock:": E,
  "nl:storage:blob:": X(3),
  "nl:storage:pending:": X(1),
  // A buyer's files for review (750 [CD1]): the setup is named by the course, the record and the places by the store's files' folder.
  "nl:sub:door:": X(1), "nl:sub:due": I, "nl:sub:list:": E, "nl:sub:live:": E, "nl:sub:rec:": E, "nl:sub:setup:": E, "nl:sub:who:": E,
  // The buyer slots an upload was opened on (review of #3568, Claude 6): the store's list is erased with it, and the
  // company's list of stores with one due is a list naming stores, taken out by the walk.
  "nl:sub:slots:": E, "nl:sub:slotdue": I,
  "nl:store:before-catalog:": T("prepare"), "nl:store:delivery:": E, "nl:store:delivery:over:": I, "nl:store:folder-owner:": E,
  "nl:store:handle:": Cr(90), "nl:store:id:": E, "nl:store:leads:": E, "nl:store:lock:": E, "nl:store:owner:*": C,
  "nl:store:owner:": T("prepare"), "nl:store:photo:": E,
  "nl:stream:auto:": E, "nl:stream:autokept:month:": Cr(400), "nl:stream:autokeptcase:": Cr(400), "nl:stream:autoowed:": E, "nl:stream:autoq": I, "nl:stream:cap:": E, "nl:stream:col:": E, "nl:stream:due": I, "nl:stream:gone": C,
  "nl:stream:lock": C, "nl:stream:peek:": E, "nl:stream:v:": E,
  "nl:stripe-check:last": C, "nl:stripe-check:lock": C, "nl:stripe-check:runs": C,
  "nl:sweep:aff:": C,
  "nl:sweep:cursor": C,
  // The checkout sweep's place in one store's completed or expired checkouts of the day (lib/checkout-sweep.ts, walkDay):
  // the five-minute job's own, like its cursor; two keys a store at most, each kept a day.
  "nl:sweep:walk:": C,
  // ---------------------------------------------------------------- t-z
  // Consent state is token-keyed, encrypted, and expires after 600 seconds; the registry conservatively prices one day.
  "nl:teams:state:": X(1),
  "nl:tasks:bytes:": E, "nl:tasks:doors": C, "nl:tasks:held": C, "nl:tasks:taken:": X(1),
  "nl:team:": E, "nl:team:invite:": X(7), "nl:team:lock:": E, "nl:team:log:": E, "nl:team:of:": D("prepare"),
  "nl:tben:": E, "nl:tben:given:": E, "nl:tben:who:": E,
  "nl:ticket:in:": X(401),
  "nl:tier:": X(1), "nl:tier:price:": E, "nl:tier:resume:": X(128),
  "nl:traffic:c:": E, "nl:traffic:day:": E, "nl:traffic:folders:": I, "nl:traffic:n:": E, "nl:traffic:r:": E, "nl:traffic:x:": E,
  // A store's page readings counted in its window (lib/page-read.ts, 639 [GL7](25)): by its statistics id, gone a day after the window ends.
  "nl:traffic:read:": E,
  // The operator's early-use alarm (lib/traffic-spike.ts): a claim a store, window and mark, kept until a day after
  // the window ends, and the day's count of all of them, kept two days: the company's own, like the sweep's cursor.
  "nl:traffic:spike:": C, "nl:traffic:spike-day:": C,
  // The operator's lowering of a store's visits (lib/traffic-reset.ts): one record list, at most TRAFFIC_LOG_KEEP
  // entries expiring TRAFFIC_LOG_DAYS after the last reset, and its short lock: the company's own.
  "nl:operator:traffic-log": C, "nl:operator:traffic-reset:lock": C,
  "nl:trialnudge:cursor": C,
  "nl:upd:job:": X(120), "nl:upd:last:": E, "nl:upd:latest:": E, "nl:upd:off:": E, "nl:upd:stop:": T("nl:erase:ix:", 400), "nl:updheld": I, "nl:updq": I,
  // The creator's business card (lib/creator-card.ts): goes with the store.
  "nl:vcard:": E,
  "nl:upload-budget:v2:{": C, "nl:upload-budget:v2:{YYYY-MM}": C,
  "nl:upsell-slots:": X(8), "nl:upsell:": X(8), "nl:upsell:pending": I,
  "nl:usage-watch:lock": C, "nl:usage-watch:told": C, "nl:usage-watch:told:": C,
  // An upload's finish and cancel count and first answers (lib/vault.ts): a day after their last write.
  "nl:vault:ctl:": X(1), "nl:vault:fresh:": X(7), "nl:vault:up:": X(1),
  "nl:verified:": E, "nl:verified:cursor": C,
  "nl:voice:": E, "nl:voice:lock:": E,
  // A product's AI summary of its reviews (lib/review-ai-summary.ts): kept eight days, and goes with the store.
  "nl:rsum:": E, "nl:rsum:last:": E, "nl:rsum:lock:": E, "nl:rsum:ver:": E, "nl:search:": X(1), "nl:search:build:": E,
  "nl:watch:due": I, "nl:watch:folders:": I, "nl:watch:last:": E, "nl:watch:monthly:": C, "nl:watch:opened:": E, "nl:watch:sec:": E,
  "nl:wb:": E, "nl:wb:cursor": C, "nl:wb:link:": T("nl:erase:ix:", 60), "nl:wb:n:": E, "nl:wb:once:": E, "nl:wb:open:": X(1),
  "nl:weekly:lock": C, "nl:weekly:off": I, "nl:weekly:seen:": Cr(9), "nl:weekly:sent:": Cr(14), "nl:weekly:to:": { how: "erase", by: "handle" },
  "nl:wf:abandoned:": X(2), "nl:wf:day:": E, "nl:wf:held:": E, "nl:wf:log:": E, "nl:wf:run:": E, "nl:wf:runs:": E, "nl:wf:ver:": E, "nl:wf:ver:idx:": E, "nl:wf:ver:pause:": X(1),
  "nl:wl:": E, "nl:wl:jobs": I, "nl:wl:t:": T("nl:erase:ix:", 7),
  "nl:wo:due": I, "nl:wo:n:": E, "nl:wo:r:": E, "nl:wo:start:": E,
  "nl:yearask:": E, "nl:yearask:count:": E, "nl:yearask:cursor": C,
  "nl:yearly-offer:": C, "nl:yearly:link:": X(30), "nl:yearly:price:": E,
  // A failed yearly renewal moved to monthly (lib/yearly-fallback.ts): its tries lapse; the daily job takes each entry out of its list.
  "nl:yearly:fallback:both": I, "nl:yearly:fallback:check": I, "nl:yearly:fallback:try:": X(2), "nl:yearly:fallback:void": I,
  // A gift's checkout mark (lib/store-tip-checkout.ts, R20 finding 3): a hash names it, never the store; gone by itself in two days.
  "nl:tip:co:": X(2),
};

/**
 * The families whose keys a closing store's follower reads before the walk
 * deletes them (lib/closed-store-data.ts, FOLLOWERS): named here so what they
 * read can be priced without the walk (tests/plan-cost-registry.ts, closure).
 */
export const FOLLOWED_FAMILIES = [
  "nl:agree:s:", "nl:cal:cfg:", "nl:cm:", "nl:course:", "nl:erase:ix:", "nl:fshares:", "nl:inbox:", "nl:learn:passes:", "nl:letters:s:", "nl:mail:bcs:",
  "nl:mv:", "nl:outreach:", "nl:payreq:s:", "nl:pkg:s:", "nl:pod:by:", "nl:ppsell:sales:", "nl:slink:store:", "nl:store:leads:",
] as const;

/** The family a key belongs to, by the longest name it starts with; "" for none. */
export function closingFamilyOf(key: string): string {
  let best = "";
  for (const name of Object.keys(CLOSING)) if (key.startsWith(name) && name.length > best.length) best = name;
  return best;
}

/** What becomes of a key when its store closes; a key of no family is left as it is. */
export function closingOf(key: string): Closing | null {
  const family = closingFamilyOf(key);
  return family ? CLOSING[family] : null;
}

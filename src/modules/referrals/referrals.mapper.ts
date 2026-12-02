import type { Actor } from '../../core/actor.ts';
import { parseAnswers } from '../../core/answers.ts';
import type { PlainDate } from '../../core/time/plain-date.ts';
import type {
  CollectionMethod,
  FirstTimeReviewStatus,
  Referral,
} from '../../db/schema/referrals.ts';
import {
  firstTimeMarkerFor,
  voucherInstructionFor,
  type FirstTimeMarker,
  type VoucherDateRange,
  type VoucherInstruction,
} from '../voucher-config/derivations.ts';
import type { MatchKind } from './matching.ts';

/**
 * `referral.collectionMethod` is nullable in SQL for the reason given on the
 * column itself, but every write path sets it and the backfill migration
 * gave every pre-existing row one, so it should never actually be null by
 * the time a response is built. The fallback re-applies that same migration
 * rule rather than trusting the column blindly — `delivery` where
 * `isDelivery` is set, `collection` otherwise, **never** `referrer_collect`,
 * which nothing here can recover once lost.
 */
function collectionMethodOf(referral: Referral): CollectionMethod {
  return referral.collectionMethod ?? (referral.isDelivery === 1 ? 'delivery' : 'collection');
}

/**
 * Response mappers are the output allowlist — and for referrals they are also
 * the access-control boundary.
 *
 * **`reasonId` is admin-only.** It is the closest thing in this system to
 * special-category data: financial hardship, domestic abuse, immigration
 * status. A team lead runs the session and needs household size and delivery
 * flag; they do not need to know why someone is hungry.
 *
 * **`reviewComment` is admin-only** for the same kind of reason: it is an
 * administrator's note on why a referral was let through or turned away, and it
 * can name a referrer or record a suspicion.
 *
 * **`adminInfo` is admin-only and narrower still** — it is only emitted when a
 * caller asks for it, which is what keeps it off the referral list. See
 * `ReferralResponseOptions`. `ReferralSearchResult` (2026-08-15) and
 * `RepeatReferralMatchResponse` (2026-10-22) are the only responses carrying
 * more than one referral that do carry the note, each settled by the charity
 * and explained there; every other list still withholds it.
 *
 * That rule is enforced here rather than by hoping each query forgets to
 * select the column, because adding a column to a table must never widen an
 * API response by accident.
 */

export interface ReferralResponse {
  readonly id: string;
  readonly sessionId: string;
  readonly status: string;
  readonly referredAt: string;
  readonly adults: number;
  readonly children: number;
  readonly householdSize: number;
  /**
   * `collection`, `delivery` or `referrer_collect` — the sole source of truth
   * for whether this referral is a delivery. See `db/schema/referrals.ts`.
   */
  readonly collectionMethod: CollectionMethod;
  /**
   * Derived from `collectionMethod` (`delivery` means `true`, every other
   * method `false`), kept for callers that only care whether this is a
   * delivery. `referrer_collect` reads `false` here, the same as `collection`
   * — it is a collection in every respect except who walks in.
   */
  readonly isDelivery: boolean;
  readonly needsFuelHelp: boolean;
  readonly referrerOrganisation: string;
  readonly referrerName: string | null;
  readonly refereeFirstName: string | null;
  readonly refereeSurname: string | null;
  readonly refereeDateOfBirth: string | null;
  readonly refereeAddress: string | null;
  readonly refereePostcode: string | null;
  readonly refereePhone: string | null;
  readonly answers: Record<string, unknown>;
  /**
   * The release of the referral form these answers were given to; render them
   * with that release's questions (`GET /configuration-releases/bulk`). Null
   * never in practice — migration `0040` backfilled every referral — but the
   * column is nullable, so the contract says so.
   */
  readonly formId: string | null;
  /**
   * What became of the household, as against `status` above, which is what
   * became of the referral. `INITIAL_SPEC1.txt`, `#Referral maintenance`.
   *
   * **Not admin-only, unlike everything below it.** It is not personal
   * information, and a team leader running the session is already told who
   * turned up and who did not — withholding it here would hide from them
   * something the session screen has already shown them. It sits in `base`
   * for that reason.
   *
   * Optional only because it costs a query: it is present on every response
   * carrying **one** referral, and absent from the list, where the client
   * does not need it and a second query over the whole session would be the
   * price. See `ReferralResponseOptions.outcome`.
   */
  readonly outcome?: ReferralOutcome | undefined;
  /** Present only for an admin. */
  readonly reasonId?: string | undefined;
  readonly referrerEmail?: string | null | undefined;
  readonly referrerPhone?: string | null | undefined;
  readonly reviewComment?: string | null | undefined;
  /**
   * The administrators' own note about this household — free text, written by
   * the office rather than by the referrer.
   *
   * **Admin-only, and only on a response carrying one referral.** It is absent
   * rather than null for a team lead, and absent from the list for everybody:
   * see `ReferralResponseOptions.includeAdminInfo`.
   */
  readonly adminInfo?: string | null | undefined;
  /**
   * The administrators' one line for the picker. **On exactly the responses
   * `adminInfo` is on** — admin-only, one referral at a time — and gated by
   * the same option. A team lead never receives it here; they receive it on
   * the parcel instead (`ParcelResponse.picklistAdmin`), which is where the
   * picker needs it.
   */
  readonly picklistAdmin?: string | null | undefined;
  /**
   * How many times this household has been referred in the last fifteen
   * months, and the session date of the most recent of those. Admin-only,
   * like the four fields above, and only present when the caller supplies
   * it — `GET /referrals/:id` fetches it for an administrator only, so a
   * team lead's request costs no extra query.
   */
  readonly repeatReferrals?: RepeatReferralSummaryResponse | undefined;
  /**
   * The dedicated first-time review screen's own state — `INITIAL_SPEC1.txt`,
   * `#Christmas voucher and first-time selection`. Admin-only, like
   * `reasonId`: a team lead gets only the derived, dateless marker on a
   * parcel (`ParcelResponse.firstTimeMarker`), never this.
   */
  readonly firstTimeReview?: FirstTimeReviewResponse | undefined;
}

/** `{ status, previousSessionDate }` — admin-only, embedded in `ReferralResponse`. */
export interface FirstTimeReviewResponse {
  readonly status: FirstTimeReviewStatus;
  /** Set only when `status` is `previous_session`. */
  readonly previousSessionDate: string | null;
}

function toFirstTimeReviewResponse(referral: Referral): FirstTimeReviewResponse {
  return {
    status: referral.firstTimeReviewStatus,
    previousSessionDate: referral.firstTimeReviewDate,
  };
}

/**
 * What a caller has to ask for on top of the fields every referral response
 * carries.
 *
 * `repeatReferrals` and `includeAdminInfo` are admin-only whatever is passed
 * here — they decide whether the field is offered at all, and `actor.role`
 * decides whether it is given. `outcome` is not: see the field.
 */
export interface ReferralResponseOptions {
  /**
   * What became of the household, when the caller has paid for the query.
   *
   * **Supplied rather than derived here** because deriving it means reading
   * the referral's parcels, and a mapper does no I/O. Every route returning a
   * single referral supplies it; the list route does not.
   *
   * **No role gate.** Unlike the two below, this is passed straight through
   * to a team leader — see `ReferralResponse.outcome`.
   */
  readonly outcome?: ReferralOutcome | undefined;
  /**
   * The repeat-referral count, when the caller has paid for the query.
   * `GET /referrals/:id` fetches it for an administrator; nothing else does.
   */
  readonly repeatReferrals?: RepeatReferralSummaryResponse | undefined;
  /**
   * Emit `adminInfo`, and `picklistAdmin` with it.
   *
   * **Opt-in, so that the referral list cannot acquire it by accident.** The
   * charity asked for the note on the referral an administrator has open, not
   * on every row of a list they are scanning — and a list is the response most
   * likely to be widened later by somebody adding a column. Defaulting this on
   * would put a note about every household on a screen nobody asked to see it
   * on. `INITIAL_SPEC1.txt`, "Referral maintenance".
   */
  readonly includeAdminInfo?: boolean | undefined;
}

export function toReferralResponse(
  referral: Referral,
  actor: Actor,
  options: ReferralResponseOptions = {},
): ReferralResponse {
  const base: ReferralResponse = {
    id: referral.id,
    sessionId: referral.sessionId,
    status: referral.status,
    referredAt: referral.referredAt,
    adults: referral.adults,
    children: referral.children,
    householdSize: referral.adults + referral.children,
    collectionMethod: collectionMethodOf(referral),
    isDelivery: referral.isDelivery === 1,
    needsFuelHelp: referral.needsFuelHelp === 1,
    referrerOrganisation: referral.referrerOrganisation,
    referrerName: referral.referrerName,
    refereeFirstName: referral.refereeFirstName,
    refereeSurname: referral.refereeSurname,
    refereeDateOfBirth: referral.refereeDateOfBirth,
    refereeAddress: referral.refereeAddress,
    refereePostcode: referral.refereePostcode,
    refereePhone: referral.refereePhone,
    answers: parseAnswers(referral.answersJson),
    formId: referral.formId,
    // Spread for the same reason `adminInfo` is: a caller that did not pay
    // for the query gets no field at all, rather than a `null` a client would
    // have to read as "still to come".
    ...(options.outcome === undefined ? {} : { outcome: options.outcome }),
  };

  if (actor.role !== 'admin') return base;

  const { repeatReferrals, includeAdminInfo } = options;

  return {
    ...base,
    reasonId: referral.reasonId,
    referrerEmail: referral.referrerEmail,
    referrerPhone: referral.referrerPhone,
    reviewComment: referral.reviewComment,
    firstTimeReview: toFirstTimeReviewResponse(referral),
    // Spread rather than assigned, so an unasked-for field is absent rather
    // than null — a client cannot tell "you may not see this" from "there is
    // no note" if both arrive as null.
    ...(includeAdminInfo === true
      ? { adminInfo: referral.adminInfo, picklistAdmin: referral.picklistAdmin }
      : {}),
    ...(repeatReferrals === undefined ? {} : { repeatReferrals }),
  };
}

/**
 * `GET /referrals`'s envelope. `page` and `pageSize` echo the request back
 * so a client need not track its own page size, and `totalCount` is every
 * row the request matched — uncapped, so `totalCount` divided by `pageSize`
 * is the number of pages to show. See `INITIAL_SPEC1.txt`,
 * `#Checking referrals`.
 */
export interface ReferralListResponse {
  readonly referrals: ReferralResponse[];
  readonly page: number;
  readonly pageSize: number;
  readonly totalCount: number;
}

/**
 * What the referrer sees back after submitting.
 *
 * This is now the whole of the referrer's relationship with the system: there
 * is no edit key and no window, so the receipt is a confirmation to read rather
 * than a handle to come back with. It echoes the fixed fields so the
 * confirmation screen can show what was sent, and `status` so a referrer whose
 * address was not recognised is told their referral is waiting to be looked at
 * rather than being left to assume it is booked.
 *
 * No `reasonId` — the referrer chose it, so echoing it adds nothing, and this
 * response is the one most likely to be screenshotted or forwarded.
 */
export interface ReferralReceiptResponse {
  readonly id: string;
  readonly sessionId: string;
  readonly status: string;
  readonly adults: number;
  readonly children: number;
  readonly collectionMethod: CollectionMethod;
  readonly isDelivery: boolean;
  readonly needsFuelHelp: boolean;
  readonly refereeFirstName: string | null;
  readonly refereeSurname: string | null;
  readonly refereeAddress: string | null;
  readonly refereePostcode: string | null;
  readonly referredAt: string;
}

export function toReceiptResponse(referral: Referral): ReferralReceiptResponse {
  return {
    id: referral.id,
    sessionId: referral.sessionId,
    status: referral.status,
    adults: referral.adults,
    children: referral.children,
    collectionMethod: collectionMethodOf(referral),
    isDelivery: referral.isDelivery === 1,
    needsFuelHelp: referral.needsFuelHelp === 1,
    refereeFirstName: referral.refereeFirstName,
    refereeSurname: referral.refereeSurname,
    refereeAddress: referral.refereeAddress,
    refereePostcode: referral.refereePostcode,
    referredAt: referral.referredAt,
  };
}

/**
 * One household on the listener sheet, and **nothing else about them**.
 *
 * This is the narrowest mapper in the codebase and the only place a team
 * leader receives the reason for referral. That is a deliberate exception to
 * the rule enforced in `toReferralResponse`, not the rule being relaxed: the
 * listener is having a conversation about what went wrong, and cannot have it
 * without knowing what went wrong.
 *
 * What is absent is the point. No address, no postcode, no phone, no date of
 * birth, nothing about the referrer. A listener needs to know what happened,
 * not where the household lives — and this ends up on paper in a hall.
 *
 * `firstTimeMarker` and `voucherInstruction` are the one addition beyond
 * "what went wrong": the listener is the person actually talking to the
 * household, so they see whether it is new and what to do about a Christmas
 * voucher — `INITIAL_SPEC1.txt`, `#Listener sheet`. They are the **same two
 * derived enums** `Parcel` carries for the Client List screen, with the
 * same values and the same guarantee: no historic session date, nothing else
 * about the referral. The client renders any wording.
 *
 * `answers` is handed over **whole**, exactly as `toParcelResponse` does it.
 * The sheet's "Cause Details" is one of those answers, and which one is the
 * client's to know: the server keeps the form's releases but never reads them.
 * Picking the key out here would be the same guess that four hard-coded
 * dietary keys turned out to be.
 *
 * `pickNumber` is required, not optional: a listener sheet and the picking
 * sheets are carried round the same hall, and a listener has to be able to
 * match a household between the two. `listenerSheet` in the service refuses
 * the whole sheet with `NewClientsAssignedError` rather than call this mapper
 * for a household with no parcel yet, so there is no household to map that
 * lacks a number.
 */
export interface ListenerSheetHousehold {
  readonly referralId: string;
  readonly pickNumber: number;
  readonly refereeFirstName: string | null;
  readonly refereeSurname: string | null;
  /**
   * The reason's **label**, not its id. Null only if the label could not be
   * found at all, which should not happen and is not worth failing the whole
   * sheet over.
   */
  readonly reason: string | null;
  readonly needsFuelHelp: boolean;
  readonly answers: Record<string, unknown>;
  /**
   * The release of the referral form these answers were given to; render them
   * with that release's questions (`GET /configuration-releases/bulk`). Null
   * never in practice — migration `0040` backfilled every referral — but the
   * column is nullable, so the contract says so.
   */
  readonly formId: string | null;
  /**
   * `first_time`, `admin` or no marker at all — identical to
   * `Parcel.firstTimeMarker` and derived by the same
   * `derivations.ts#firstTimeMarkerFor`. Tells the listener whether the
   * household is new. Never the historic date or the raw review status;
   * safe for a team lead for that reason.
   */
  readonly firstTimeMarker: FirstTimeMarker | null;
  /**
   * The one Christmas-voucher instruction for this household, or `null`
   * outside the configured voucher range — identical to
   * `Parcel.voucherInstruction` and derived by the same
   * `derivations.ts#voucherInstructionFor`. Worked out fresh on every read,
   * never persisted on the parcel: an administrator may make the
   * first-time-review decision after the sheet has been produced once.
   */
  readonly voucherInstruction: VoucherInstruction | null;
}

/** The session's own date and the configured voucher range, for the derived status. */
export interface ListenerSheetVoucherContext {
  readonly sessionDate: PlainDate;
  readonly voucherRange: VoucherDateRange | undefined;
}

export function toListenerSheetHousehold(
  referral: Referral,
  reasonLabel: string | undefined,
  pickNumber: number,
  voucher: ListenerSheetVoucherContext,
): ListenerSheetHousehold {
  return {
    referralId: referral.id,
    pickNumber,
    refereeFirstName: referral.refereeFirstName,
    refereeSurname: referral.refereeSurname,
    reason: reasonLabel ?? null,
    needsFuelHelp: referral.needsFuelHelp === 1,
    answers: parseAnswers(referral.answersJson),
    formId: referral.formId,
    firstTimeMarker: firstTimeMarkerFor(referral.firstTimeReviewStatus),
    voucherInstruction: voucherInstructionFor(voucher.sessionDate, voucher.voucherRange, {
      status: referral.firstTimeReviewStatus,
      previousSessionDate: referral.firstTimeReviewDate,
    }),
  };
}

/**
 * What became of the household, as against what became of the referral:
 * `attended` | `no_show` | `booked` — the vocabulary attendance already
 * uses, rather than a second set of words for the same three states.
 *
 * `booked` means nothing has happened on the day yet, and covers all three
 * ways of getting there: the parcel is picked and waiting to be marked, no
 * picking list has been made for the session, or the referral was cancelled
 * before the day came. **A cancelled referral reads `booked` deliberately** —
 * `INITIAL_SPEC1.txt`, `#Referral maintenance`: the referral's own `status` is
 * where a cancellation is recorded, and the two answers must never contradict
 * each other.
 *
 * Used by `ReferralResponse` and by `RepeatReferralMatchResponse`. One type,
 * because "what happened to this household on that day" is one question.
 */
export type ReferralOutcome = 'attended' | 'no_show' | 'booked';

/** `{ count, mostRecentSessionDate }` — admin-only, embedded in `ReferralResponse`. */
export interface RepeatReferralSummaryResponse {
  readonly count: number;
  /**
   * The most recent match's session date, or `null` when `count` is 0.
   *
   * **May be a date in the future.** It is the session the most recent
   * matching referral is booked for, not a submission date or an
   * attendance date — a household referred twice for next Tuesday reports
   * next Tuesday before either referral has been picked, packed or handed
   * out. Do not assume this is in the past.
   */
  readonly mostRecentSessionDate: string | null;
}

/**
 * Trivial by design. `referrals.repository.ts#countRepeatReferrals` and the
 * service's empty-result short-circuit already return exactly this shape —
 * this function still exists because it is the allowlist boundary a reader
 * checks, not a query that happens to keep it narrow.
 */
export function toRepeatReferralSummary(summary: {
  readonly count: number;
  readonly mostRecentSessionDate: string | null;
}): RepeatReferralSummaryResponse {
  return { count: summary.count, mostRecentSessionDate: summary.mostRecentSessionDate };
}

/**
 * What the "list them in full" button on the review screen shows for one
 * repeat referral — `INITIAL_SPEC1.txt`, `#Reviewing a referral`.
 *
 * **No reason, no answers, no review comment, no normalised columns, no
 * status.** The spec names what the button shows and this is it, plus the
 * session date and outcome.
 *
 * **It does carry `adminInfo`**, by the charity's decision of 2026-10-22: the
 * administrator deciding what to do about a household that keeps coming back
 * wants what the office wrote about it last time. Always present, `null` for
 * "no note" — the route is admin-only outright, so it is never withheld. This is more sensitive than `reviewComment`
 * (already admin-only) — it carries another household's name, address,
 * phone number and date of birth — so it is only ever reached through
 * `GET /referrals/{id}/repeat-referrals`, which is admin-only.
 */
export interface RepeatReferralMatchResponse {
  readonly referralId: string;
  readonly sessionId: string;
  /** `YYYY-MM-DD`, London. The referral's **own** session, not a parcel's. */
  readonly sessionDate: string;
  readonly outcome: ReferralOutcome;
  /** Non-empty: which of date of birth, postcode and phone this referral shares. */
  readonly matchedOn: readonly MatchKind[];
  readonly refereeFirstName: string | null;
  readonly refereeSurname: string | null;
  readonly refereeDateOfBirth: string | null;
  readonly refereeAddress: string | null;
  readonly refereePostcode: string | null;
  readonly refereePhone: string | null;
  /** The administrators' own note on that earlier referral. */
  readonly adminInfo: string | null;
}

/**
 * The mapper's own input shape, deliberately **not** the service's
 * `RepeatReferralMatch` — that type also carries `postcodeNormalised` and
 * `phoneNormalised`, and declaring a narrower shape here is what stops them
 * leaking, rather than trusting every field-by-field copy below to remember
 * to omit them.
 */
interface RepeatReferralMatchInput {
  readonly id: string;
  readonly sessionId: string;
  readonly sessionDate: string;
  readonly outcome: ReferralOutcome;
  readonly matchedOn: readonly MatchKind[];
  readonly refereeFirstName: string | null;
  readonly refereeSurname: string | null;
  readonly refereeDateOfBirth: string | null;
  readonly refereeAddress: string | null;
  readonly refereePostcode: string | null;
  readonly refereePhone: string | null;
  readonly adminInfo: string | null;
}

export function toRepeatReferralMatch(
  match: RepeatReferralMatchInput,
): RepeatReferralMatchResponse {
  return {
    referralId: match.id,
    sessionId: match.sessionId,
    sessionDate: match.sessionDate,
    outcome: match.outcome,
    matchedOn: match.matchedOn,
    refereeFirstName: match.refereeFirstName,
    refereeSurname: match.refereeSurname,
    refereeDateOfBirth: match.refereeDateOfBirth,
    refereeAddress: match.refereeAddress,
    refereePostcode: match.refereePostcode,
    refereePhone: match.refereePhone,
    adminInfo: match.adminInfo,
  };
}

/** The `GET /referrals/{id}/repeat-referrals` body in full. */
export interface RepeatReferralListResponse extends RepeatReferralSummaryResponse {
  readonly matches: readonly RepeatReferralMatchResponse[];
}

export function toRepeatReferralListResponse(list: {
  readonly count: number;
  readonly mostRecentSessionDate: string | null;
  readonly matches: readonly RepeatReferralMatchInput[];
}): RepeatReferralListResponse {
  return {
    count: list.count,
    mostRecentSessionDate: list.mostRecentSessionDate,
    matches: list.matches.map(toRepeatReferralMatch),
  };
}

/**
 * One `POST /referrals/search` result — `INITIAL_SPEC1.txt`,
 * `#Searching for a referral`: the administrator's working row, so that the
 * person on the phone can be answered without opening anything.
 *
 * **The postcode and the phone number are returned; the date of birth and the
 * address are not.** That is not an inconsistency. The first two are what the
 * caller is reading out to identify themselves and what the administrator has
 * to read back to be sure they have the right household. The address is the
 * one that turns a postcode search in a hostel or a refuge into a screen of
 * other people's front doors, and the date of birth is never needed to
 * recognise a row — it is only ever an input here.
 *
 * **`answers` is handed over whole, exactly as the listener sheet and a parcel
 * hand it over.** The secondary cause of crisis and the additional crisis
 * detail the administrator needs on this screen live in there, under keys the
 * referral form owns. The server keeps the form's releases but never reads
 * them, so it does not know which keys those are and **must not guess** — extracting two of them by name
 * here would put the server in the business of knowing the form, which is the
 * one thing this design has consistently refused. The whole blob belongs to the
 * client; the client reads what it needs out of it.
 *
 * **The administrators' note rides this row, and only this row.** It is the one
 * response carrying more than one referral that carries `adminInfo` — the
 * charity settled that on 2026-08-15, because an administrator on the phone to
 * a household wants what the office learned last time it rang them at the same
 * moment it wants the causes. `INITIAL_SPEC1.txt`, `#Searching for a referral`.
 * It is **required and nullable here**, not optional as it is on
 * `ReferralResponse`: this endpoint is admin-only outright — a team lead gets a
 * `403` rather than a thinner row — so there is no recipient who gets the row
 * without the field, and "absent" would describe a role difference that cannot
 * happen. `null` means there is no note, and nothing else.
 *
 * **Still no review comment, referrer email or referrer phone**, and no date of
 * birth or address. `reasonId` is resolved by the client against the admin
 * referral-reasons lookup.
 */
export interface ReferralSearchResult {
  readonly referralId: string;
  /** `YYYY-MM-DD`, London — the referral's own session. */
  readonly sessionDate: string;
  readonly status: string;
  readonly refereeFirstName: string | null;
  readonly refereeSurname: string | null;
  readonly refereePostcode: string | null;
  readonly refereePhone: string | null;
  readonly reasonId: string;
  readonly referrerName: string | null;
  /**
   * Where the referral came from, which is what an administrator scans this
   * list by — the individual's name varies with who was on shift, the
   * organisation is what the household says on the phone.
   *
   * **Never null**, like `reasonId` and unlike everything else here: the
   * column is `NOT NULL`.
   */
  readonly referrerOrganisation: string;
  readonly answers: Record<string, unknown>;
  /**
   * The release of the referral form these answers were given to; render them
   * with that release's questions (`GET /configuration-releases/bulk`). Null
   * never in practice — migration `0040` backfilled every referral — but the
   * column is nullable, so the contract says so.
   */
  readonly formId: string | null;
  /**
   * The administrators' own note about the household, or `null` when there is
   * none. Always present — see the note above on why this is not optional.
   */
  readonly adminInfo: string | null;
}

/**
 * The mapper's own input shape, deliberately declared here rather than
 * imported from the service — the same pattern as `RepeatReferralMatchInput`
 * above. It is what stops a column added to the repository's candidate row
 * from reaching a client just because somebody selected it.
 */
interface ReferralSearchMatchInput {
  readonly id: string;
  readonly refereeFirstName: string | null;
  readonly refereeSurname: string | null;
  readonly refereePostcode: string | null;
  readonly refereePhone: string | null;
  readonly sessionDate: string;
  readonly status: string;
  readonly reasonId: string;
  readonly referrerName: string | null;
  readonly referrerOrganisation: string;
  readonly answersJson: string | null;
  readonly formId: string | null;
  readonly adminInfo: string | null;
}

export function toReferralSearchResult(match: ReferralSearchMatchInput): ReferralSearchResult {
  return {
    referralId: match.id,
    sessionDate: match.sessionDate,
    status: match.status,
    refereeFirstName: match.refereeFirstName,
    refereeSurname: match.refereeSurname,
    refereePostcode: match.refereePostcode,
    refereePhone: match.refereePhone,
    reasonId: match.reasonId,
    referrerName: match.referrerName,
    referrerOrganisation: match.referrerOrganisation,
    answers: parseAnswers(match.answersJson),
    formId: match.formId,
    adminInfo: match.adminInfo,
  };
}

/** The `POST /referrals/search` body in full. */
export interface ReferralSearchResponse {
  readonly count: number;
  readonly results: readonly ReferralSearchResult[];
}

export function toReferralSearchResponse(result: {
  readonly count: number;
  readonly results: readonly ReferralSearchMatchInput[];
}): ReferralSearchResponse {
  return {
    count: result.count,
    results: result.results.map(toReferralSearchResult),
  };
}

/**
 * One household on `GET /sessions/{sessionId}/referral-details`, the data
 * behind the Run Sheet — `INITIAL_SPEC1.txt`, `#Reviewing a referral`, the
 * team-leader paragraph.
 *
 * This is a wider read than the listener sheet — it hands a team leader a
 * household's address and phone number, which the listener sheet deliberately
 * withholds — and it is deliberately narrower than `ReferralResponse`: no
 * reason, no date of birth, no review comment, no referrer email. It exists so
 * the team can ring a household, not so they can read the referral.
 *
 * `picklistAdmin`, `answers`, `formId`, `voucherInstruction` and
 * `modelParcelName` are there because the Run Sheet shows the administrators'
 * line for the picker, the form's answers whole, what to do about a voucher
 * and which model parcel the current household grid gives the household, for
 * **every** household — including one not yet picked for, which has no
 * parcel to read them from. All are read or derived afresh on every read,
 * never copied.
 *
 * **No `firstTimeMarker`.** Settled by Pete on 2026-11-25: no longer needed
 * on the Run Sheet. It stays on the Client List and the listener sheet,
 * neither of which this change touches.
 *
 * **`answers` is back, carried whole, exactly as `ListenerSheetHousehold`
 * carries it — settled by Pete on 2026-11-24, reversing the narrower shape
 * this used to have.** The Run Sheet needed a specific answer (how a
 * household's parcel is actually being collected, in more detail than the
 * fixed `collectionMethod` column says) and the server does not know, and
 * will not learn, which key on the form that is — same reasoning as the fuel
 * help list. So the whole map comes back, `formId` with it so the client can
 * read it against the right release, and the client picks out what the
 * screen needs. **No separate `collectionMethod` or `isDelivery` field**:
 * the fixed column's three values are a poorer answer to the same question
 * now that the form's own answer is here.
 */
export interface ReferralDetailsHousehold {
  readonly referralId: string;
  readonly refereeFirstName: string | null;
  readonly refereeSurname: string | null;
  readonly refereeAddress: string | null;
  readonly refereePostcode: string | null;
  readonly refereePhone: string | null;
  readonly referrerName: string | null;
  /**
   * **Not nullable, unlike every other field here.** The column is `NOT NULL`.
   */
  readonly referrerOrganisation: string;
  readonly referrerPhone: string | null;
  /**
   * `null` when the household has no parcel yet — no pick list has been
   * generated for the session, or it was referred after one was. Unlike the
   * listener sheet, this does not refuse the list; it is a contact list open
   * before picking happens at all.
   */
  readonly pickNumber: number | null;
  /**
   * The referral's line for the picker, **current, not snapshotted** — the
   * same value `Parcel.picklistAdmin` reads, so an amendment shows on the
   * next read without a pick list being regenerated.
   */
  readonly picklistAdmin: string | null;
  /**
   * The referrer's dynamic answers, whole, exactly as stored — as on
   * `ListenerSheetHousehold`. The server does not read or filter them.
   */
  readonly answers: Record<string, unknown>;
  /**
   * The form release the answers were given to; see
   * `ListenerSheetHousehold.formId`.
   */
  readonly formId: string | null;
  /** Identical to `Parcel.voucherInstruction`; see `derivations.ts#voucherInstructionFor`. */
  readonly voucherInstruction: VoucherInstruction | null;
  /**
   * The name the **current** household grid gives a household of this size —
   * identical to `ModelSummaryHousehold.modelParcelName`, looked up fresh on
   * every read and never stored. `null` when the current grid has no entry
   * for it.
   */
  readonly modelParcelName: string | null;
}

export function toReferralDetailsHousehold(
  referral: Referral,
  pickNumber: number | null,
  voucher: ListenerSheetVoucherContext,
  modelParcelName: string | null,
): ReferralDetailsHousehold {
  return {
    referralId: referral.id,
    refereeFirstName: referral.refereeFirstName,
    refereeSurname: referral.refereeSurname,
    refereeAddress: referral.refereeAddress,
    refereePostcode: referral.refereePostcode,
    refereePhone: referral.refereePhone,
    referrerName: referral.referrerName,
    referrerOrganisation: referral.referrerOrganisation,
    referrerPhone: referral.referrerPhone,
    pickNumber,
    picklistAdmin: referral.picklistAdmin,
    answers: parseAnswers(referral.answersJson),
    formId: referral.formId,
    voucherInstruction: voucherInstructionFor(voucher.sessionDate, voucher.voucherRange, {
      status: referral.firstTimeReviewStatus,
      previousSessionDate: referral.firstTimeReviewDate,
    }),
    modelParcelName,
  };
}

/** The `GET /sessions/{sessionId}/referral-details` body in full. */
export interface ReferralDetailsResponse {
  readonly sessionId: string;
  readonly sessionDate: string;
  readonly startTime: string;
  readonly location: string;
  readonly referrals: readonly ReferralDetailsHousehold[];
}

export function toReferralDetailsResponse(
  session: {
    readonly id: string;
    readonly sessionDate: string;
    readonly startTime: string;
    readonly location: string;
  },
  referrals: readonly Referral[],
  pickNumberByReferral: ReadonlyMap<string, number>,
  voucher: ListenerSheetVoucherContext,
  modelParcelNameByReferral: ReadonlyMap<string, string | null>,
): ReferralDetailsResponse {
  return {
    sessionId: session.id,
    sessionDate: session.sessionDate,
    startTime: session.startTime,
    location: session.location,
    referrals: referrals.map((referral) =>
      toReferralDetailsHousehold(
        referral,
        pickNumberByReferral.get(referral.id) ?? null,
        voucher,
        modelParcelNameByReferral.get(referral.id) ?? null,
      ),
    ),
  };
}

/**
 * One household on `GET /sessions/{sessionId}/model-summary`: which model
 * parcel the **current** household grid gives it. `INITIAL_SPEC1.txt`,
 * `#Model parcels and the household grid`.
 *
 * The one place a team leader is told anything about the grid, so it is
 * narrow on purpose: a name and the two counts it was looked up from, never
 * the grid or a model parcel's contents. `adults` and `children` are the
 * stored counts, unclamped; the lookup clamps.
 *
 * `answers` is the referral's answer JSON whole, as on the listener sheet:
 * what the screen shows from it is the client's business, and the server
 * never looks inside it.
 */
export interface ModelSummaryHousehold {
  /** `null` until the household has a parcel, as on the Run Sheet. */
  readonly pickNumber: number | null;
  /**
   * `null` when the current grid has no entry for this household's size.
   * Never an earlier grid's answer: the screen shows the lookup as it stands.
   */
  readonly modelParcelName: string | null;
  readonly refereeFirstName: string | null;
  readonly refereeSurname: string | null;
  readonly adults: number;
  readonly children: number;
  readonly collectionMethod: CollectionMethod;
  readonly answers: Record<string, unknown>;
}

export interface ModelSummaryResponse {
  readonly sessionId: string;
  readonly households: readonly ModelSummaryHousehold[];
}

export function toModelSummaryResponse(
  sessionId: string,
  households: readonly {
    readonly referral: Referral;
    readonly pickNumber: number | null;
    readonly modelParcelName: string | null;
  }[],
): ModelSummaryResponse {
  return {
    sessionId,
    households: households.map(({ referral, pickNumber, modelParcelName }) => ({
      pickNumber,
      modelParcelName,
      refereeFirstName: referral.refereeFirstName,
      refereeSurname: referral.refereeSurname,
      adults: referral.adults,
      children: referral.children,
      collectionMethod: collectionMethodOf(referral),
      answers: parseAnswers(referral.answersJson),
    })),
  };
}

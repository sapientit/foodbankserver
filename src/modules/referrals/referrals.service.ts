import type { Actor } from '../../core/actor.ts';
import type { Clock } from '../../core/clock.ts';
import {
  ConflictError,
  NewClientsAssignedError,
  NotFoundError,
  UnprocessableError,
} from '../../core/errors.ts';
import type { Logger } from '../../core/log.ts';
import { normalisePhone } from '../../core/phone.ts';
import { instantToLondonWallClock, londonWallClockToInstant } from '../../core/time/london.ts';
import { addDays, comparePlainDates } from '../../core/time/plain-date.ts';
import type { Patch } from '../../core/types.ts';
import {
  REFERRAL_LIST_STALE_AFTER_DAYS,
  REPEAT_REFERRAL_LOOKBACK_DAYS,
} from '../../config/constants.ts';
import type { Database } from '../../db/client.ts';
import type { AttendanceStatus } from '../../db/schema/pick-lists.ts';
import {
  REFERRAL_STATUSES_HOLDING_A_PLACE,
  type NewReferral,
  type Referral,
} from '../../db/schema/referrals.ts';
import type { Session } from '../../db/schema/sessions.ts';
import type { ReferrersRepository } from '../referrers/referrers.repository.ts';
import type { ReferrersService } from '../referrers/referrers.service.ts';
import type { PickListsRepository } from '../pick-lists/pick-lists.repository.ts';
import type { SessionsRepository } from '../sessions/sessions.repository.ts';
import type { VoucherConfigRepository } from '../voucher-config/voucher-config.repository.ts';
import {
  assertCanSeeSession,
  SESSION_STATUSES_HIDDEN_FROM_TEAM_LEADS,
} from '../sessions/visibility.ts';
import { firstOfferableDate } from '../sessions/public-window.ts';
import { modelParcelNameFor, type ParcelGrid } from '../rules/engine.ts';
import {
  hasAnythingToMatchOn,
  matchKinds,
  normalisePostcode,
  type MatchableFields,
  type MatchKind,
} from './matching.ts';
import { normaliseSurname } from './surname.ts';
import type {
  ReferralSearchCandidate,
  RepeatReferralCandidate,
  ReferralListFilter,
  ReferralsRepository,
} from './referrals.repository.ts';
import {
  toListenerSheetHousehold,
  type ListenerSheetHousehold,
  type ListenerSheetVoucherContext,
  type ReferralOutcome,
} from './referrals.mapper.ts';
import type {
  ReferralAmend,
  ReferralSearch,
  ReferralSubmission,
  ReReferral,
} from './referrals.schema.ts';

export interface ReferralsServiceDeps {
  readonly db: Database;
  readonly repository: ReferralsRepository;
  readonly sessions: SessionsRepository;
  readonly referrers: ReferrersRepository;
  readonly referrersService: ReferrersService;
  /**
   * Cancelling a referral has to reach the parcel already picked for it, and
   * has to do so in the *same* batch as the referral update — so this is the
   * repository rather than the pick-lists service, which cannot hand back an
   * unexecuted statement. `listenerSheet` also reads it directly, for the
   * pick number against each household.
   */
  readonly pickLists: PickListsRepository;
  /**
   * Read once by `listenerSheet` to derive each household's
   * `voucherInstruction` — the same range the pick list's own instruction is
   * derived from. Never written here.
   */
  readonly voucherConfig: VoucherConfigRepository;
  readonly releases: ReleaseLookup;
  /** Read by `modelSummary` only — the rules module's service, not its table. */
  readonly householdGrid: HouseholdGridLookup;
  readonly clock: Clock;
  readonly logger: Logger;
}

/**
 * The two things this module needs from `configuration-releases`, reached
 * through its service rather than its repository. Which release a referral
 * was filled in under is recorded here; what the release says is never read.
 */
export interface ReleaseLookup {
  currentFormId(): Promise<string>;
  assertSubmittable(formId: string): Promise<void>;
}

/** What `modelSummary` needs from `rules`: the grid as it stands now. */
export interface HouseholdGridLookup {
  getGrid(): Promise<ParcelGrid>;
}

/**
 * One repeat referral in full, for the button behind the summary.
 *
 * Extends the repository's candidate row with what only the service can add:
 * which of the three fields matched, and what became of the referral. Carries
 * `postcodeNormalised` / `phoneNormalised` through from the candidate —
 * `referrals.mapper.ts` is the allowlist that drops them before this reaches
 * a client.
 */
export interface RepeatReferralMatch extends RepeatReferralCandidate {
  readonly outcome: ReferralOutcome;
  readonly matchedOn: readonly MatchKind[];
}

/** How many times this household has been referred in the last fifteen months, and when. */
export interface RepeatReferralSummary {
  readonly count: number;
  /** The most recent match's session date. May be a date **in the future** — it is the
   *  session a household is booked for, not a submission or attendance date. */
  readonly mostRecentSessionDate: string | null;
}

export interface RepeatReferralList extends RepeatReferralSummary {
  readonly matches: readonly RepeatReferralMatch[];
}

/**
 * The whole of `POST /referrals/search`'s answer.
 *
 * **No `matchedOn`, unlike the repeat-referral list.** The charity settled the
 * result row as who and when — session date, status, name, the two identifiers
 * the caller is holding, the reasons and the referrer — and dropped which of
 * the caller's values was the one that hit. It is not the same question as the
 * duplicate count's, where the whole point is why two referrals look alike, so
 * there is nothing to keep in step here.
 */
export interface ReferralSearchResults {
  readonly count: number;
  readonly results: readonly ReferralSearchCandidate[];
}

/**
 * One message, thrown from both the up-front read and the conditioned write.
 * They describe the same refusal and must not drift into wording it
 * differently — a client matching on the text would see two rules.
 */
const CANNOT_CANCEL_WITH_OUTCOME =
  'That referral already has an attendance outcome and can no longer be cancelled';

export function createReferralsService(deps: ReferralsServiceDeps) {
  const {
    db,
    repository,
    sessions,
    referrers,
    referrersService,
    pickLists,
    voucherConfig,
    clock,
    logger,
    releases,
    householdGrid,
  } = deps;

  async function getReferral(id: string): Promise<Referral> {
    const referral = await repository.findById(id);
    if (referral === undefined) {
      throw new NotFoundError('Referral not found');
    }
    return referral;
  }

  /**
   * The reviewed referral's own settled values, for repeat-referral
   * matching — **recomputed, not read** from `refereePostcodeNormalised` /
   * `refereePhoneNormalised`.
   *
   * Recomputing costs nothing here: this is one referral, not a table scan,
   * and the query the settled columns exist to speed up runs against every
   * *other* referral, not this one. Recomputing also cannot be stale, and it
   * means a referral written before migration `0019` backfilled the two
   * columns still matches correctly — there is nothing for an old row's
   * stored `null` to get wrong.
   */
  function settledFieldsOf(referral: Referral): MatchableFields {
    return {
      dateOfBirth: referral.refereeDateOfBirth,
      postcodeNormalised: normalisePostcode(referral.refereePostcode),
      phoneNormalised:
        referral.refereePhone === null ? null : normalisePhone(referral.refereePhone),
    };
  }

  /**
   * `REPEAT_REFERRAL_LOOKBACK_DAYS` (fifteen months, as days) back from now,
   * in London, as an ISO instant comparable with `referredAt`.
   *
   * Goes through `core/time` rather than subtracting milliseconds from the
   * instant directly: the window is counted in whole days on the London
   * calendar, and doing that arithmetic on instants is how a cutoff ends up
   * an hour out across the BST changeover. The wall-clock time of day carries
   * through unchanged; only the date moves.
   *
   * **Deliberately the same period as the retention purge** — see
   * `REPEAT_REFERRAL_LOOKBACK_DAYS`.
   */
  function repeatReferralCutoff(): string {
    const now = instantToLondonWallClock(clock.nowIso());
    const cutoffDate = addDays(now.date, -REPEAT_REFERRAL_LOOKBACK_DAYS);
    return londonWallClockToInstant(cutoffDate, now.time);
  }

  /**
   * `attended` if any of the referral's parcels was attended, else
   * `no_show` if any was marked as not turning up, else `booked` — which
   * covers both "picked but not yet marked" and "no pick list generated for
   * this referral's session yet". A referral can hold more than one parcel, so
   * this folds over all of them rather than reading one. Moving now deletes the
   * pending parcel on the session being left and is refused once an outcome
   * exists, so a referral moved from here on holds exactly one — but referrals
   * moved before that rule still hold two, and this has to keep reading them
   * correctly.
   */
  function deriveOutcome(attendances: readonly AttendanceStatus[]): ReferralOutcome {
    if (attendances.includes('attended')) return 'attended';
    if (attendances.includes('no_show')) return 'no_show';
    return 'booked';
  }

  /**
   * The same answer for one referral, for a response that carries it.
   *
   * **One query, and only routes that return a single referral pay it.** The
   * referral list does not — the client reads outcomes off the session screen,
   * and a second query over every household on a session is not worth a field
   * nobody asked for there. See `ReferralResponse.outcome`.
   *
   * A referral with no parcels at all — nothing generated for its session yet,
   * or a copy just made — reads `booked`, which is what `deriveOutcome` says
   * about an empty list and what the charity means by "still to come".
   */
  async function outcomeFor(referralId: string): Promise<ReferralOutcome> {
    const parcels = await pickLists.listParcelsForReferral(referralId);
    return deriveOutcome(parcels.map((parcel) => parcel.attendance));
  }

  /**
   * How many times this household has been referred in the last fifteen
   * months, and the session date of the most recent of those.
   * `INITIAL_SPEC1.txt`, `#Reviewing a referral`: the count is of
   * referrals, not of parcels handed over — see `countRepeatReferrals` for
   * why.
   *
   * **Neither this nor `listRepeatReferralsFor` takes an `Actor`**, following
   * `fuel-help.service.ts`: the role decides *whether* somebody may ask at
   * all, not *what* they get back, so there is nothing here to narrow. Both
   * are gated at the route by `requireRole('admin')`, which is where every
   * whole-endpoint role rule in this codebase lives. A referral is the other
   * shape — an administrator and a team leader both read one and see
   * different fields — and that narrowing is in the mapper.
   *
   * Takes the referral rather than its id because the only caller,
   * `GET /referrals/{id}`, has already loaded it. Re-reading the same row to
   * count against it would double the cost of the detail route for every
   * administrator, on every referral, whether or not the household has ever
   * been here before.
   *
   * One query, unless there is nothing to match on at all: a real case,
   * since postcode and phone can both be unrecognisable and date of birth
   * can be absent too, in which case this returns without touching the
   * database.
   */
  async function repeatReferralSummary(referral: Referral): Promise<RepeatReferralSummary> {
    const fields = settledFieldsOf(referral);

    if (!hasAnythingToMatchOn(fields)) {
      return { count: 0, mostRecentSessionDate: null };
    }

    return repository.countRepeatReferrals(fields, referral.id, repeatReferralCutoff());
  }

  /**
   * The referrals behind the summary above, in full — the button on the
   * review screen.
   *
   * Three queries when there is anything to find, issued together: the
   * count, the matching referrals, and their parcel attendance. The
   * attendance is a query of its own because a referral can hold a parcel on
   * each of two lists, and joining would duplicate the referral row. Moving no
   * longer creates that state — the parcel on the session being left is
   * deleted — but referrals moved before that rule are still in it.
   *
   * **`count` comes from its own query, not from `matches.length`.** The
   * list is capped at `REPEAT_REFERRAL_LIST_LIMIT` and the count is not, so
   * counting the rows returned would quietly report a household matched by a
   * whole hostel as having been referred fifty times. A list shorter than the
   * count is exactly how an administrator is told there are more.
   *
   * **`excludePostcode`** is the review screen's `Exclude postcode matches`
   * checkbox (`INITIAL_SPEC1.txt`, `#Reviewing a referral`), implemented by
   * nulling `postcodeNormalised` here rather than by branching any of the
   * three queries below. That one line is enough: `repeatReferralPredicate`
   * already skips a `null` field, `matchKinds` already cannot report evidence
   * for a `null` field, and `hasAnythingToMatchOn` already returns false —
   * correctly returning `{ count: 0, mostRecentSessionDate: null, matches: [] }`
   * with no query — when date of birth and phone are both absent too.
   * Branching the SQL instead would be a second place all of that could
   * drift out of step.
   */
  async function listRepeatReferralsFor(
    referralId: string,
    excludePostcode: boolean,
  ): Promise<RepeatReferralList> {
    const referral = await getReferral(referralId);
    const settled = settledFieldsOf(referral);
    const fields: MatchableFields = excludePostcode
      ? { ...settled, postcodeNormalised: null }
      : settled;

    if (!hasAnythingToMatchOn(fields)) {
      return { count: 0, mostRecentSessionDate: null, matches: [] };
    }

    // One cutoff for all three queries, not one each: they must describe the
    // same fifteen months, and `repeatReferralCutoff()` reads the clock.
    const cutoff = repeatReferralCutoff();

    // Issued together. The attendance query re-runs the predicate rather than
    // taking the ids the list returned — see the repository for why — so none
    // of the three waits on another.
    const [summary, candidates, attendances] = await Promise.all([
      repository.countRepeatReferrals(fields, referralId, cutoff),
      repository.listRepeatReferrals(fields, referralId, cutoff),
      repository.listAttendanceForRepeatReferrals(fields, referralId, cutoff),
    ]);
    const attendanceByReferral = new Map<string, AttendanceStatus[]>();
    for (const { referralId: id, attendance } of attendances) {
      const existing = attendanceByReferral.get(id);
      if (existing === undefined) {
        attendanceByReferral.set(id, [attendance]);
      } else {
        existing.push(attendance);
      }
    }

    const matches = candidates.map((candidate): RepeatReferralMatch => {
      const kinds = matchKinds(fields, {
        dateOfBirth: candidate.refereeDateOfBirth,
        postcodeNormalised: candidate.postcodeNormalised,
        phoneNormalised: candidate.phoneNormalised,
      });
      if (kinds.length === 0) {
        // The predicate this candidate came from guarantees at least one of
        // the three comparisons matched. An empty result here means the
        // predicate and this recomputation have drifted apart — a bug, not
        // a row to show an administrator.
        throw new Error('Repeat-referral candidate matched on nothing');
      }

      return {
        ...candidate,
        outcome: deriveOutcome(attendanceByReferral.get(candidate.id) ?? []),
        matchedOn: kinds,
      };
    });

    return {
      count: summary.count,
      mostRecentSessionDate: summary.mostRecentSessionDate,
      matches,
    };
  }

  /**
   * `POST /referrals/search`: an administrator looking a household up by
   * postcode, phone number and/or date of birth, by the start of a surname,
   * or both, when somebody rings in. The surname always narrows; it is never
   * one more way of widening the match. A postcode or phone that settles to
   * `null` is not searched on, so one sent with a surname leaves a search on
   * the surname alone — the same answer as leaving that box empty. `INITIAL_SPEC1.txt`, `#Searching for a referral`.
   *
   * **Settles every input itself, the same way `submit` does**, rather than
   * trusting a client to have done it: `normalisePostcode`, `normalisePhone`
   * and `normaliseSurname` are the one place each rule is written, and a
   * postcode or phone the rule cannot make sense of settles to `null` and is
   * simply not searched on — that is not an error, unlike a value that fails
   * the schema's shape check. Date of birth needs no settling; see
   * `matching.ts`.
   *
   * **If nothing settles to a value, this returns `{ count: 0, results: [] }`
   * without touching the database.** The surname is checked alongside
   * `hasAnythingToMatchOn` rather than added to `MatchableFields`, because
   * those are the repeat-referral match's fields and a name is never one.
   *
   * No self-exclusion, no fifteen-month cutoff and no status filter — see
   * `referralSearchPredicate` in the repository for why this is not built by
   * generalising the repeat-referral one. Two queries issued together, the
   * same shape as `listRepeatReferralsFor`: an unbounded count and the rows
   * capped at `REFERRAL_SEARCH_LIMIT`, ordered newest session first, both
   * from the one predicate so "3 of 40" cannot appear above three results
   * that are the whole answer.
   */
  async function searchReferrals(input: ReferralSearch): Promise<ReferralSearchResults> {
    const fields: MatchableFields = {
      dateOfBirth: input.dateOfBirth ?? null,
      postcodeNormalised: input.postcode === undefined ? null : normalisePostcode(input.postcode),
      phoneNormalised: input.phone === undefined ? null : normalisePhone(input.phone),
    };
    const surnameStart =
      input.surnamePrefix === undefined ? null : normaliseSurname(input.surnamePrefix);

    if (!hasAnythingToMatchOn(fields) && surnameStart === null) {
      return { count: 0, results: [] };
    }

    const [total, results] = await Promise.all([
      repository.countSearchResults(fields, surnameStart),
      repository.searchReferrals(fields, surnameStart),
    ]);

    return { count: total, results };
  }

  /**
   * The referral-details list for a session: everybody the team leader
   * running it needs to be able to ring. `INITIAL_SPEC1.txt`,
   * `#Reviewing a referral`, the team-leader paragraph.
   *
   * Same session-scoped shape as `listenerSheet` below, and the same
   * `REFERRAL_STATUSES_HOLDING_A_PLACE` filter — rejected and cancelled
   * referrals are not slipped back into view by this route either. Sorted by
   * surname then first name, the same comparator, for the same reason: this
   * is read by scanning for a name.
   *
   * **Unlike the listener sheet, a delivery is included.** The listener
   * sheet drops deliveries because nobody walks in for one; this is a
   * contact list for the session, and a delivery household is one the team
   * needs to be able to ring. Do not "fix" this to match the listener
   * sheet's filter — the two lists exist for different jobs.
   *
   * **Also unlike the listener sheet, a missing pick number does not refuse
   * the list.** This is a contact list, open before picking has happened at
   * all; a household not yet picked for just carries `pickNumber: null`
   * rather than blocking the whole screen — see `INITIAL_SPEC1.txt`,
   * `#Reviewing a referral`.
   *
   * The voucher-config row is read for the same reason `listenerSheet` reads
   * it: each household's `voucherInstruction` is derived fresh, never stored.
   *
   * The household grid is read for the same reason `modelSummary` reads it:
   * `modelParcelName` is the current grid's answer, looked up afresh on every
   * read and never stored — see `INITIAL_SPEC1.txt`,
   * `#Model parcels and the household grid`.
   */
  async function referralDetails(
    sessionId: string,
    actor: Actor,
  ): Promise<{
    session: Session;
    referrals: Referral[];
    pickNumberByReferral: Map<string, number>;
    voucher: ListenerSheetVoucherContext;
    modelParcelNameByReferral: Map<string, string | null>;
  }> {
    const [{ session, referrals: holdingAPlace, pickNumberByReferral }, voucherRow, grid] =
      await Promise.all([
        householdsOnSession(sessionId, actor),
        voucherConfig.find(),
        householdGrid.getGrid(),
      ]);

    const voucher: ListenerSheetVoucherContext = {
      sessionDate: session.sessionDate,
      voucherRange:
        voucherRow === undefined
          ? undefined
          : { startDate: voucherRow.startDate, endDate: voucherRow.endDate },
    };

    const modelParcelNameByReferral = new Map(
      holdingAPlace.map((referral) => [
        referral.id,
        modelParcelNameFor(grid, { adults: referral.adults, children: referral.children }) ?? null,
      ]),
    );

    return {
      session,
      referrals: holdingAPlace,
      pickNumberByReferral,
      voucher,
      modelParcelNameByReferral,
    };
  }

  /**
   * Which model parcel the **current** household grid gives each household
   * on a session — the team leader's model summary. `INITIAL_SPEC1.txt`,
   * `#Model parcels and the household grid`.
   *
   * The same households, order and pick numbers as `referralDetails`. The
   * grid is read on every call and nothing is stored, so an administrator's
   * grid edit shows on the next read even for a parcel generated under the
   * old one — that is what was asked for, not a historical record.
   *
   * A size the grid has no entry for is `null`, not a refusal: unlike
   * generation, this screen is still useful with the lookup incomplete. A
   * name in the grid always exists as a model parcel — `saveGrid` and
   * `deleteModelParcel` both guarantee it — so the name alone is enough.
   */
  async function modelSummary(
    sessionId: string,
    actor: Actor,
  ): Promise<{
    session: Session;
    households: { referral: Referral; pickNumber: number | null; modelParcelName: string | null }[];
  }> {
    const [{ session, referrals: holdingAPlace, pickNumberByReferral }, grid] = await Promise.all([
      householdsOnSession(sessionId, actor),
      householdGrid.getGrid(),
    ]);

    return {
      session,
      households: holdingAPlace.map((referral) => ({
        referral,
        pickNumber: pickNumberByReferral.get(referral.id) ?? null,
        modelParcelName:
          modelParcelNameFor(grid, { adults: referral.adults, children: referral.children }) ??
          null,
      })),
    };
  }

  /**
   * Everybody holding a place on a session, surname then first name, with
   * the pick number of each one already picked for. Behind both
   * `referralDetails` and `modelSummary`.
   */
  async function householdsOnSession(
    sessionId: string,
    actor: Actor,
  ): Promise<{
    session: Session;
    referrals: Referral[];
    pickNumberByReferral: Map<string, number>;
  }> {
    const session = await sessions.findById(sessionId);
    if (session === undefined) {
      throw new NotFoundError('Session not found');
    }
    // Before any referral is read: a closed session's households are not a
    // team lead's to see.
    assertCanSeeSession(actor, session);

    const [households, pickList] = await Promise.all([
      repository.list({ sessionId }),
      pickLists.findBySession(sessionId),
    ]);

    const holdingAPlace = households
      .filter((referral) =>
        REFERRAL_STATUSES_HOLDING_A_PLACE.some((status) => status === referral.status),
      )
      .sort(bySurnameThenFirstName);

    const parcels = pickList === undefined ? [] : await pickLists.listParcels(pickList.id);
    const pickNumberByReferral = new Map(
      parcels.map((parcel) => [parcel.referralId, parcel.pickNumber]),
    );

    return { session, referrals: holdingAPlace, pickNumberByReferral };
  }

  /**
   * The same read, narrowed to what the caller is allowed to know exists.
   *
   * **A team lead sees a pending referral but not a rejected one.** A pending
   * referral is a household that may well turn up, and the lead is the person
   * standing in the hall when they do — being unable to answer "am I expecting
   * the Robinsons?" helps nobody. A rejected one is not their concern, and the
   * reason it was rejected lives in `reviewComment`, which is admin-only; the
   * screen could show the refusal without ever being able to explain it.
   *
   * **Nor a referral booked onto a closed session** (confirmed or cancelled):
   * a team lead cannot see a closed session at all, so neither can they see
   * who was booked onto it. See `sessions/visibility.ts`. The session is only
   * loaded for a non-admin, so an administrator's read costs no extra query.
   *
   * `404`, not `403`: a team lead has no business learning that a rejected
   * referral exists, and a refusal that distinguishes the two says so.
   */
  async function viewReferral(id: string, actor: Actor): Promise<Referral> {
    const referral = await getReferral(id);
    if (actor.role === 'admin') return referral;

    if (referral.status === 'rejected') {
      throw new NotFoundError('Referral not found');
    }
    const session = await sessions.findById(referral.sessionId);
    // A referral whose session is gone cannot happen (the column is NOT NULL
    // and keyed), but refusing is the safe reading if it ever did.
    if (session === undefined) {
      throw new NotFoundError('Referral not found');
    }
    assertCanSeeSession(actor, session, 'Referral not found');
    return referral;
  }

  /**
   * The list, with the same visibility rules applied in SQL: no rejected
   * referral, and none booked onto a closed session (see `viewReferral`).
   */
  async function listReferrals(filter: ReferralListFilter, actor: Actor): Promise<Referral[]> {
    if (actor.role === 'admin') return repository.list(filter);

    // A team lead asking for rejected referrals by name gets an empty list
    // rather than an error: the status simply is not one of theirs.
    if (filter.status === 'rejected') return [];
    return repository.list({
      ...filter,
      excludeStatuses: ['rejected'],
      excludeSessionStatuses: SESSION_STATUSES_HIDDEN_FROM_TEAM_LEADS,
    });
  }

  /**
   * `REFERRAL_LIST_STALE_AFTER_DAYS` back from now, in London, as an ISO
   * instant comparable with `referredAt`. Same shape as
   * `repeatReferralCutoff`, a separate function because the two cutoffs
   * answer different questions and have no reason to move together.
   */
  function referralListStaleCutoff(): string {
    const now = instantToLondonWallClock(clock.nowIso());
    const cutoffDate = addDays(now.date, -REFERRAL_LIST_STALE_AFTER_DAYS);
    return londonWallClockToInstant(cutoffDate, now.time);
  }

  /**
   * The paginated `GET /referrals` list — `INITIAL_SPEC1.txt`,
   * `#Checking referrals`. Same visibility rules as `listReferrals`: an
   * admin sees everything the filter matches; a team lead never sees a
   * rejected referral or one booked onto a session hidden from them.
   */
  async function listReferralsPage(
    filter: ReferralListFilter,
    page: number,
    actor: Actor,
  ): Promise<{ referrals: Referral[]; totalCount: number }> {
    const staleCutoff = referralListStaleCutoff();
    if (actor.role === 'admin') return repository.listPage(filter, page, staleCutoff);

    if (filter.status === 'rejected') return { referrals: [], totalCount: 0 };
    return repository.listPage(
      {
        ...filter,
        excludeStatuses: ['rejected'],
        excludeSessionStatuses: SESSION_STATUSES_HIDDEN_FROM_TEAM_LEADS,
      },
      page,
      staleCutoff,
    );
  }

  /**
   * The listener sheet for a session: **one sheet, every household on it.**
   *
   * Not one per household — a listener is handed a single sheet and scans it
   * for whoever is in front of them. It is ordered by pick number, not by
   * surname as it once was.
   *
   * **A fixed number of queries whatever the session holds**: the referrals,
   * the reason list once, the pick list, and the one voucher-config row. A
   * reason lookup per household would be 25+ on a plan that allows 50, on a
   * page opened at the start of every session.
   *
   * The voucher-config row feeds each household's derived `voucherInstruction`
   * — worked out fresh here, never stored, exactly as the pick list's own is.
   * `firstTimeMarker` needs only the referral's own review status.
   *
   * Retired reasons are included in that lookup. A referral cites the reason it
   * was made under, and the charity deactivating that reason afterwards must
   * not blank it out on the sheet.
   *
   * Who appears is `REFERRAL_STATUSES_HOLDING_A_PLACE` — awaiting review,
   * accepted and read alike, because whether an administrator has got round to
   * reading a referral says nothing about whether the household is coming. A
   * cancelled or rejected household is not coming, and handing a volunteer the
   * name and crisis of somebody the food bank turned away is the harm this
   * endpoint exists to avoid.
   *
   * **Deliveries are left off too**, and for a different reason: a listener
   * sheet is for the conversation that happens when somebody walks in, and
   * nobody walks in for a delivery. Their name and their crisis on a sheet in
   * the hall would be somebody who was never going to be there.
   *
   * **Every household on the sheet needs a pick number**, so the sheet and
   * the picking sheets carried round the same hall can be matched against
   * each other. A household referred or moved here since the pick list was
   * made — or before one has ever been generated — has no parcel here and so
   * no number, whatever it held on a session it left, and
   * this refuses the *whole* sheet with `NewClientsAssignedError` rather than
   * print one with gaps in it or numbers that do not line up. This is new:
   * the listener sheet used to be available whether or not pick lists had
   * been made at all.
   */
  async function listenerSheet(sessionId: string, actor: Actor): Promise<ListenerSheetHousehold[]> {
    const session = await sessions.findById(sessionId);
    if (session === undefined) {
      throw new NotFoundError('Session not found');
    }
    // Before any referral is read: a closed session's households are not a
    // team lead's to see.
    assertCanSeeSession(actor, session);

    const [households, reasons, pickList, voucherRow] = await Promise.all([
      repository.list({ sessionId }),
      referrers.listReasons(false),
      pickLists.findBySession(sessionId),
      voucherConfig.find(),
    ]);

    const labelById = new Map(reasons.map((reason) => [reason.id, reason.label]));

    // Derived fresh, exactly like the pick list's own voucher instruction: an
    // administrator may make the first-time-review decision after the sheet
    // has already been produced once.
    const voucher: ListenerSheetVoucherContext = {
      sessionDate: session.sessionDate,
      voucherRange:
        voucherRow === undefined
          ? undefined
          : { startDate: voucherRow.startDate, endDate: voucherRow.endDate },
    };

    const coming = households.filter(
      (referral) =>
        REFERRAL_STATUSES_HOLDING_A_PLACE.some((status) => status === referral.status) &&
        referral.isDelivery !== 1,
    );

    const parcels = pickList === undefined ? [] : await pickLists.listParcels(pickList.id);
    const pickNumberByReferral = new Map(
      parcels.map((parcel) => [parcel.referralId, parcel.pickNumber]),
    );

    const picked: { referral: Referral; pickNumber: number }[] = [];
    const notYetPicked: string[] = [];
    for (const referral of coming) {
      const pickNumber = pickNumberByReferral.get(referral.id);
      if (pickNumber === undefined) {
        notYetPicked.push(referral.id);
      } else {
        picked.push({ referral, pickNumber });
      }
    }

    if (notYetPicked.length > 0) {
      throw new NewClientsAssignedError(
        'Households on this session have not been picked for yet, so the listener sheet cannot be produced',
        { details: { missingParcels: notYetPicked } },
      );
    }

    return picked
      .sort((left, right) => left.pickNumber - right.pickNumber)
      .map(({ referral, pickNumber }) =>
        toListenerSheetHousehold(referral, labelById.get(referral.reasonId), pickNumber, voucher),
      );
  }

  /**
   * A session that can still take a referral. Returns the session it fetched,
   * so a caller that needs it — `submit`, for the two gates below — is not
   * made to fetch it a second time.
   *
   * `allowOverCapacity` exists because an admin may deliberately overfill a
   * session when moving someone — the spec's "even if that exceeds capacity,
   * with a warning". The public flow never sets it.
   *
   * Note there is deliberately **no** conditional-insert guard here. The
   * capacity check is a read followed by a write, so two simultaneous
   * submissions could both pass it and produce a 26th referral. That race was
   * explicitly accepted: an occasional extra household is harmless, and the
   * single-statement guard that would prevent it moves the rule out of this
   * service and into SQL.
   */
  async function assertSessionAccepts(
    sessionId: string,
    allowOverCapacity: boolean,
  ): Promise<Session> {
    const session = await sessions.findById(sessionId);
    if (session === undefined) {
      throw new NotFoundError('Session not found');
    }
    if (session.status === 'cancelled') {
      throw new ConflictError('That session has been cancelled');
    }
    if (session.status === 'confirmed') {
      throw new ConflictError('That session has already been confirmed');
    }
    if (allowOverCapacity) return session;

    const booked = await repository.countHoldingAPlace(sessionId);
    if (booked >= session.capacity) {
      throw new ConflictError('That session is full', {
        details: { capacity: session.capacity, booked },
      });
    }

    return session;
  }

  /**
   * A delivery referral's own capacity gate. **`submit()` only** — `move` and
   * `copy` are admin-initiated relocations of a referral that already holds a
   * place, and neither changes whether it is a delivery, so neither is
   * subject to this.
   *
   * A collection referral returns immediately: it is never affected by
   * delivery capacity, however full deliveries are on that session. Neither
   * is a `referrer_collect` one — it is a collection in every respect except
   * who walks in, so the caller passes `collectionMethod === 'delivery'`,
   * never the raw collection method.
   *
   * `deliveryCapacity: 0` is not a separate "not offered" branch — a session
   * offering no delivery places is a session for which `booked` is always
   * `>= 0`, so the same `>=` comparison already refuses it. See
   * `deliveryAvailabilityFor` in `sessions.mapper.ts`, which the public
   * session list uses for the same comparison in the other direction.
   */
  async function assertDeliveryCapacityAvailable(
    session: Session,
    isDelivery: boolean,
  ): Promise<void> {
    if (!isDelivery) return;

    const booked = await repository.countDeliveriesHoldingAPlace(session.id);
    if (booked >= session.deliveryCapacity) {
      throw new ConflictError('Delivery places for that session are full', {
        details: { deliveryCapacity: session.deliveryCapacity, booked },
      });
    }
  }

  /**
   * The public booking cutoff. **`submit()` only** — `move` and `copy` are
   * admin actions and have never been subject to it; only the unauthenticated
   * flow closes at 16:00 the day before.
   *
   * Pure and synchronous: `firstOfferableDate` is the same rule
   * `GET /public/sessions` already applies to decide what it lists, so a
   * session whose date falls before the first date currently offered has
   * closed for booking here too — closing the gap the public list's own
   * description used to describe: the list stopped offering a session at
   * 16:00, but submission itself still took it.
   */
  function assertBookingCutoffNotPassed(session: Session, nowIso: string): void {
    if (comparePlainDates(session.sessionDate, firstOfferableDate(nowIso)) < 0) {
      throw new ConflictError('Referrals for that session have closed');
    }
  }

  /**
   * Submits a referral. Unauthenticated.
   *
   * **An unrecognised referrer is not refused.** The address is still checked,
   * but the answer decides the *status* rather than whether the referral is
   * taken at all: a recognised address is `active` immediately, an unrecognised
   * one waits as `pending_review` for an administrator to accept or reject it.
   * The charity would rather look at a referral it did not expect than turn
   * away a household that needs feeding.
   *
   * Four gates remain, cheapest first: the session must be open and not full,
   * the 16:00-the-day-before cutoff must not have passed, a delivery must
   * still have a delivery place free, and the reason must still be offered.
   * All apply to a pending referral too, because a pending referral holds its
   * place on the session.
   *
   * The cutoff and delivery-capacity checks are **`submit()` only** — see
   * `assertBookingCutoffNotPassed` and `assertDeliveryCapacityAvailable`.
   * `move` and `copy` share only `assertSessionAccepts` with this.
   *
   * The dynamic answers are **not** a fifth gate. The server keeps the form's
   * releases but never reads them, so it has nothing it will check answers
   * against and stores what it is given. It records only *which* release they
   * were given to: the one the form names, or the one in use if it names none.
   */
  async function submit(input: ReferralSubmission): Promise<Referral> {
    const authorisation = await referrersService.checkAuthorisation(input.referrerEmail);

    const session = await assertSessionAccepts(input.sessionId, false);
    assertBookingCutoffNotPassed(session, clock.nowIso());
    await assertDeliveryCapacityAvailable(session, input.collectionMethod === 'delivery');

    const reason = await referrers.findActiveReasonById(input.reasonId);
    if (reason === undefined) {
      throw new UnprocessableError('That reason for referral is no longer offered');
    }

    let formId: string;
    if (input.formId === undefined) {
      formId = await releases.currentFormId();
    } else {
      await releases.assertSubmittable(input.formId);
      formId = input.formId;
    }

    const now = clock.nowIso();
    const referralId = crypto.randomUUID();
    const refereePhone = input.refereePhone ?? null;

    const referral: NewReferral = {
      id: referralId,
      sessionId: input.sessionId,
      status: authorisation.authorised ? 'active' : 'pending_review',
      referredAt: now,
      cancelledAt: null,
      reviewComment: null,
      reviewedByUserId: null,
      // Taken from the submission, because an unrecognised referrer has no row
      // to derive it from. The matched id below is still the server's own, so a
      // submitted string never decides which organisation gets the credit.
      referrerOrganisation: input.referrerOrganisation,
      authorisedReferrerId: authorisation.matchedId,
      adults: input.adults,
      children: input.children,
      // Derived, not taken from the client — `collectionMethod` is the sole
      // source of truth for whether this is a delivery. See its column
      // comment in `db/schema/referrals.ts`.
      isDelivery: input.collectionMethod === 'delivery' ? 1 : 0,
      collectionMethod: input.collectionMethod,
      reasonId: input.reasonId,
      needsFuelHelp: input.needsFuelHelp ? 1 : 0,
      referrerName: input.referrerName,
      referrerEmail: input.referrerEmail.trim().toLowerCase(),
      referrerPhone: input.referrerPhone,
      refereeFirstName: input.refereeFirstName,
      refereeSurname: input.refereeSurname,
      refereeDateOfBirth: input.refereeDateOfBirth,
      refereeAddress: input.refereeAddress,
      refereePostcode: input.refereePostcode,
      refereePhone,
      // The settled forms, kept in step with the values they derive from —
      // see `matching.ts`. Both the public submission and an administrator
      // entering a referral by phone go through this one path.
      refereeSurnameNormalised: normaliseSurname(input.refereeSurname),
      refereePostcodeNormalised: normalisePostcode(input.refereePostcode),
      refereePhoneNormalised: refereePhone === null ? null : normalisePhone(refereePhone),
      answersJson: JSON.stringify(input.answers),
      formId,
      createdByUserId: null,
      createdAt: now,
      updatedAt: now,
    };

    // Referral and audit entry in one batch — there is no transaction, and a
    // referral nobody can account for is worse than no referral.
    await db.batch([
      repository.buildInsertReferral(referral),
      repository.buildAudit({
        id: crypto.randomUUID(),
        occurredAt: now,
        actorKind: 'anonymous',
        actorUserId: null,
        entityType: 'referral',
        entityId: referralId,
        action: 'created',
        detailJson: null,
      }),
    ]);

    logger.info('referral submitted', { referralId, sessionId: input.sessionId });

    return getReferral(referralId);
  }

  /**
   * Accepts or rejects a referral that is waiting to be looked at.
   *
   * Only from `pending_review`: deciding an active referral again would be a
   * way of quietly reinstating a cancelled one, and rejecting a rejected one
   * twice says nothing new. The comment is overwritten rather than appended —
   * the charity asked for one line per decision, not a history.
   *
   * The "still pending" check is **in the statement, not here**. Checking it in
   * TypeScript first would be a read-then-write on a database with no
   * interactive transactions, so two administrators working the same queue
   * could both pass it and the second would silently overwrite the first — an
   * accept undoing a reject with nobody told.
   *
   * **Accepting lands on `active`, not `reviewed`.** Deciding a referral the
   * address held up and reading a referral through are two different passes;
   * the charity asked for every referral to be read, including the ones nothing
   * held up.
   *
   * `authoriseReferrer` is the second accept button: accept this one *and* put
   * the referrer on the authorised list so the next one is not held up. It adds
   * the referrer's own address and never the domain — see `authoriseReferrer`.
   *
   * **Rejecting cancels any parcel already picked for this referral, in the
   * same batch as the rejection.** A referral still holds its place while
   * `pending_review` — generation gives it a parcel the same as any other
   * household holding a place — so a referral can easily be rejected after a
   * pick list already has it. `INITIAL_SPEC1.txt`, `#Reviewing a referral`: a
   * rejected referral "never reaches a picking list", and leaving its parcel
   * `pending` would say the opposite — a household still expected that the
   * food bank has in fact turned away. `pickLists.buildCancelParcelsFor` is
   * the same statement `cancel` rides in its own batch, for the same reason:
   * D1 has no interactive transaction, so a separate write could land the
   * rejection while leaving the parcel behind for nobody to notice. Accepting
   * never touches a parcel — an active or reviewed referral is still coming.
   */
  async function review(
    referralId: string,
    outcome: 'active' | 'rejected',
    comment: string | null,
    actor: Actor,
    authorise?: { organisationName: string },
  ): Promise<Referral> {
    // Before the accept, not after: the accept is guarded by its own WHERE and
    // may find nothing, and there is no transaction to undo a list entry with.
    // Authorising first means the failure an administrator can see (the address
    // is already on the list) happens while nothing has changed yet.
    if (authorise !== undefined) {
      await authoriseReferrer(referralId, authorise.organisationName, actor);
    }

    const now = clock.nowIso();
    const patch = {
      status: outcome,
      reviewComment: comment,
      reviewedByUserId: actor.userId,
      updatedAt: now,
    };

    // The parcel cancel rides in the same batch as the referral update, not
    // after it: D1 has no interactive transaction, so a separate write could
    // land the rejection while leaving a `pending` parcel for nobody to
    // notice — the exact bug this exists to close. The audit insert stays
    // its own write below, conditioned on the update having matched, so a
    // lost race still produces exactly one decision on the trail; batching it
    // here would record a decision for the side that lost.
    const updated =
      outcome === 'rejected'
        ? (
            await db.batch([
              repository.buildReviewReferralIfPending(referralId, patch),
              pickLists.buildCancelParcelsFor(referralId, now),
            ])
          )[0][0]
        : await repository.updateIfStatus(referralId, 'pending_review', patch);

    if (updated === undefined) {
      // Nothing matched: there is no such referral, or it is no longer
      // pending. Tell the two apart so an admin is not sent chasing a ghost.
      await getReferral(referralId);
      throw new ConflictError('That referral is not waiting to be reviewed');
    }

    await repository.recordAudit({
      id: crypto.randomUUID(),
      occurredAt: now,
      actorKind: 'user',
      actorUserId: actor.userId,
      entityType: 'referral',
      entityId: referralId,
      action: outcome === 'active' ? 'accepted' : 'rejected',
      detailJson: null,
    });

    logger.info('referral decided', { referralId, userId: actor.userId });
    return updated;
  }

  /**
   * Adds this referral's referrer to the authorised list, by address.
   *
   * **The address only, never the domain.** One person the charity has decided
   * to trust is not everybody who works where they work, and a domain rule
   * taken from a single referral would quietly authorise a whole council.
   *
   * The organisation name is the administrator's, typed on the screen — not
   * `referrerOrganisation`, which is free text the referrer chose and is how
   * the list ends up holding three spellings of one council. The referral's own
   * `referrerOrganisation` is left exactly as it was submitted; it is a record
   * of what the referrer said, not a field to tidy.
   *
   * `authorisedReferrerId` on the referral is left null too. It records the
   * match the server made **when the referral arrived**, and no rule matched
   * then. Backfilling it would make a referral that was held for review read
   * afterwards as one that never was.
   */
  async function authoriseReferrer(
    referralId: string,
    organisationName: string,
    actor: Actor,
  ): Promise<void> {
    const referral = await getReferral(referralId);
    const email = referral.referrerEmail;
    if (email === null) {
      throw new UnprocessableError('That referral has no referrer address to authorise');
    }

    await referrersService.create({ matchType: 'email', matchValue: email, organisationName });

    await repository.recordAudit({
      id: crypto.randomUUID(),
      occurredAt: clock.nowIso(),
      actorKind: 'user',
      actorUserId: actor.userId,
      entityType: 'referral',
      entityId: referralId,
      action: 'referrer_authorised',
      detailJson: null,
    });

    logger.info('referrer authorised from referral', { referralId, userId: actor.userId });
  }

  /**
   * Marks a referral as read by an administrator.
   *
   * Only from `active`. A referral still waiting for review has not been
   * decided yet, and one already reviewed, rejected or cancelled has nothing to
   * add — so the guard rides in the `WHERE` for the same reason the accept
   * decision does.
   *
   * This changes nothing else about the referral: it holds its place, it is
   * picked, and it appears on the listener sheet exactly as before. The only
   * thing it says is that somebody has read it.
   */
  async function markReviewed(referralId: string, actor: Actor): Promise<Referral> {
    const now = clock.nowIso();
    const updated = await repository.updateIfStatus(referralId, 'active', {
      status: 'reviewed',
      reviewedByUserId: actor.userId,
      updatedAt: now,
    });

    if (updated === undefined) {
      // Two cases again, as in `review` above: no such referral, or not
      // `active`.
      await getReferral(referralId);
      throw new ConflictError('That referral is not waiting to be read');
    }

    await repository.recordAudit({
      id: crypto.randomUUID(),
      occurredAt: now,
      actorKind: 'user',
      actorUserId: actor.userId,
      entityType: 'referral',
      entityId: referralId,
      action: 'reviewed',
      detailJson: null,
    });

    logger.info('referral read', { referralId, userId: actor.userId });
    return updated;
  }

  /**
   * The dedicated first-time review screen's Save action —
   * `INITIAL_SPEC1.txt`, `#Christmas voucher and first-time selection`.
   * Records either that this household has no previous referral, or the
   * date of their last session; a referral starts `unreviewed` and this is
   * the only route that moves it off that value.
   *
   * **Gated only on the referral not having been forgotten, not on its own
   * `status`.** Settled by Pete on 2026-09-03 (closed Q49): a rejected or
   * cancelled referral, or one on a confirmed session, can still be marked
   * here — this will not come up in practice, since the screen is not
   * offered against a referral in that state, so this route does not need
   * to guard for it.
   */
  async function setFirstTimeReview(
    referralId: string,
    input: { noPreviousReferral: true } | { previousSessionDate: string },
    actor: Actor,
  ): Promise<Referral> {
    // A `404` for an unknown id, before anything is written.
    await getReferral(referralId);

    const patch: Patch<NewReferral> =
      'noPreviousReferral' in input
        ? {
            firstTimeReviewStatus: 'no_previous_referral',
            firstTimeReviewDate: null,
            updatedAt: clock.nowIso(),
          }
        : {
            firstTimeReviewStatus: 'previous_session',
            firstTimeReviewDate: input.previousSessionDate,
            updatedAt: clock.nowIso(),
          };

    const updated = await repository.update(referralId, patch);
    if (updated === undefined) {
      throw new NotFoundError('Referral not found');
    }

    logger.info('first-time review recorded', { referralId, userId: actor.userId });
    return updated;
  }

  /**
   * A referral that is finished with cannot be changed, and neither can one on
   * a session that has been confirmed.
   *
   * Shared by amending, moving and cancelling because `PATCH /referrals/{id}`
   * does the first two and refusing one while allowing the other on the same
   * object is incoherent — a move *is* an amendment, and there is no path that
   * reinstates a referral so moving a dead one only relocates a dead record.
   *
   * **The session check guards the session the referral is already on.**
   * `assertSessionAccepts` refuses a referral *arriving* at a confirmed
   * session; without this, one could still be amended off, cancelled off, or
   * moved off it afterwards. A move off a confirmed session is the worst of
   * the three: the household ends up recorded against two sessions, and a
   * session confirmed with one set of figures quietly acquires another.
   *
   * **`skipSessionConfirmedCheck` is for `adminInfo` alone.** The
   * administrators' note is the office's own record of a household, kept
   * for reasons that have nothing to do with what a session's figures say —
   * Pete, 2026-11-16, `INITIAL_SPEC1.txt`, `#Referral maintenance`. It still
   * will not reopen a cancelled or rejected referral: those are finished for
   * a different reason, and this flag does not touch that check.
   */
  async function assertOpenToChange(
    referral: Referral,
    options?: { readonly skipSessionConfirmedCheck?: boolean },
  ): Promise<void> {
    if (referral.status === 'cancelled') {
      throw new ConflictError('That referral has been cancelled');
    }
    if (referral.status === 'rejected') {
      throw new ConflictError('That referral was rejected');
    }

    if (options?.skipSessionConfirmedCheck) return;

    const session = await sessions.findById(referral.sessionId);
    if (session?.status === 'confirmed') {
      throw new ConflictError('This session has been confirmed and can no longer be changed');
    }
  }

  /**
   * Applies an amendment. Admin only — there is no self-service path.
   *
   * **The household's own details and the answers can be corrected**; moving it
   * to another session is the other thing that can happen to it. A referrer who
   * mistyped an address, or a household that has moved between being referred
   * and being fed, has to be correctable: a delivery goes to the address on the
   * referral, so a wrong one there is a parcel on the wrong doorstep.
   *
   * **The referrer's own details are not amendable, except their phone.**
   * `referrerEmail` is what the authorisation decision was made on, and the
   * name and organisation are the record of who sent the referral rather than
   * a field to tidy up. The phone is how the food bank reaches them, and a
   * landline cannot be texted a `referrer_collect` reminder.
   *
   * `adminInfo` — the administrators' own note about the household — and
   * `picklistAdmin` — their one line for the picker — are amended here too,
   * and are the two fields on this route that no referrer ever wrote. Sending
   * a string sets one, `null` clears it, omitting it leaves it.
   *
   * Only fields actually supplied are written, so a one-field correction stays
   * a one-field correction. `answers` is the exception and replaces the set
   * outright: the client holds the form, so a key it omits has been removed.
   * Which answer counts as "other information" belongs to the form and the form
   * is the client's, so nothing here polices which key moved. See
   * `INITIAL_SPEC1.txt`, "Referral maintenance".
   *
   * **`adminInfo` on its own is exempt from the confirmed-session lock.** The
   * office goes on learning things about a household after its session is
   * signed off, and the note is where that goes — Pete, 2026-11-16. Sent
   * alongside any other field, the ordinary lock applies to the whole
   * request: a session confirmed mid-way through a correction should not
   * leave the note changed and everything else refused silently. `picklistAdmin`
   * carries no such exemption — it is read by a parcel, and a sheet already
   * printed for a confirmed session must not change under it.
   *
   * The audit records **field names only, never values** — see `recordAudit`
   * below. So this overwrites: what the referrer originally sent is not kept,
   * which is the charity's decision and not an oversight.
   */
  async function applyAmendment(
    referral: Referral,
    input: ReferralAmend,
    actor: { kind: 'user'; userId: string | null },
  ): Promise<Referral> {
    const onlyAdminInfoChanging =
      input.adminInfo !== undefined &&
      Object.entries(input).every(([field, value]) => field === 'adminInfo' || value === undefined);

    await assertOpenToChange(referral, { skipSessionConfirmedCheck: onlyAdminInfoChanging });

    // Same check the submission makes, and for the same reason: `reasonId` is a
    // foreign key, so an unknown one would surface as a raw database error —
    // whose message carries the bound row. It must be refused here instead.
    // Active only: an administrator correcting a reason picks from what the
    // charity currently offers, even though a referral already citing a retired
    // one keeps it.
    if (input.reasonId !== undefined) {
      const reason = await referrers.findActiveReasonById(input.reasonId);
      if (reason === undefined) {
        throw new UnprocessableError('That reason for referral is no longer offered');
      }
    }

    const patch: Patch<NewReferral> = { updatedAt: clock.nowIso() };
    const changed: string[] = [];

    // Written one at a time rather than by spreading `input`, so the patch can
    // never carry a key the schema gains later without somebody deciding it
    // should be amendable. The mapper is the output allowlist; this is the
    // input one.
    const assign = <K extends keyof NewReferral>(
      field: K,
      value: NewReferral[K] | undefined,
      name: string,
    ): void => {
      if (value === undefined) return;
      patch[field] = value;
      changed.push(name);
    };

    assign('refereeFirstName', input.refereeFirstName, 'refereeFirstName');
    assign('refereeSurname', input.refereeSurname, 'refereeSurname');
    assign('refereeDateOfBirth', input.refereeDateOfBirth, 'refereeDateOfBirth');
    assign('refereeAddress', input.refereeAddress, 'refereeAddress');
    assign('refereePostcode', input.refereePostcode, 'refereePostcode');
    assign('refereePhone', input.refereePhone, 'refereePhone');
    // No normalised twin to keep in step: referrer replies are matched on
    // the raw column through `phonesMatch`, not on a stored settled form.
    assign('referrerPhone', input.referrerPhone, 'referrerPhone');

    // Derived, not amended: set directly on the patch rather than through
    // `assign`, so they never appear in `changed`. Recomputed whenever the
    // field they derive from is present in the patch — including when
    // `refereePhone` is corrected to `null` (its schema is
    // `phone.nullable().optional()`, so `null` is a real value meaning "no
    // number now", not "leave it alone"). Correcting one of these is often
    // the very thing that makes the match: a postcode typed wrongly the
    // first time is exactly how one household comes to look like two.
    if (input.refereeSurname !== undefined) {
      patch.refereeSurnameNormalised = normaliseSurname(input.refereeSurname);
    }
    if (input.refereePostcode !== undefined) {
      patch.refereePostcodeNormalised = normalisePostcode(input.refereePostcode);
    }
    if (input.refereePhone !== undefined) {
      patch.refereePhoneNormalised =
        input.refereePhone === null ? null : normalisePhone(input.refereePhone);
    }

    assign('adults', input.adults, 'adults');
    assign('children', input.children, 'children');
    assign('reasonId', input.reasonId, 'reasonId');

    // `isDelivery` is derived, not amended directly — set alongside
    // `collectionMethod` rather than through `assign`, so only
    // `collectionMethod` appears in `changed`. Booleans are integers in
    // SQLite either way, so `assign` could not carry this one on its own.
    if (input.collectionMethod !== undefined) {
      patch.collectionMethod = input.collectionMethod;
      patch.isDelivery = input.collectionMethod === 'delivery' ? 1 : 0;
      changed.push('collectionMethod');
    }
    if (input.needsFuelHelp !== undefined) {
      patch.needsFuelHelp = input.needsFuelHelp ? 1 : 0;
      changed.push('needsFuelHelp');
    }

    if (input.answers !== undefined) {
      // Replaced wholesale, not merged: the client holds the form and sends
      // the complete set of answers, so a key it omits has been removed.
      patch.answersJson = JSON.stringify(input.answers);
      changed.push('answers');
    }

    // Through `assign`, so an omitted key leaves the note alone and an
    // explicit `null` clears it — the same shape as `refereePhone`. It is not
    // folded into `answers`: the answers are the referrer's and are replaced
    // wholesale, and a note the office wrote must not be lost because the
    // client re-sent a form page without it.
    assign('adminInfo', input.adminInfo, 'adminInfo');
    // The picker's line is the office's too, and amended the same way. It is
    // under this route's lock on purpose: a parcel reads it live, so a sheet
    // printed for a confirmed session must not change after the fact.
    assign('picklistAdmin', input.picklistAdmin, 'picklistAdmin');

    const updated = await repository.update(referral.id, patch);
    if (updated === undefined) {
      throw new NotFoundError('Referral not found');
    }

    // Field NAMES only. Recording the values would make this table a second
    // copy of every referral's personal details.
    await repository.recordAudit({
      id: crypto.randomUUID(),
      occurredAt: clock.nowIso(),
      actorKind: actor.kind,
      actorUserId: actor.userId,
      entityType: 'referral',
      entityId: referral.id,
      action: 'amended',
      detailJson: JSON.stringify({ changedFields: changed }),
    });

    logger.info('referral amended', { referralId: referral.id, count: changed.length });
    return updated;
  }

  /**
   * Cancels a referral. Idempotent, but not a way of relabelling a rejection.
   *
   * A rejected referral is refused rather than quietly becoming `cancelled`:
   * the two are different things that happened, and `reviewComment` is the only
   * record of *why* the charity turned the household away. Overwriting the
   * status would leave that comment attached to a referral whose status no
   * longer says a review ever took place.
   *
   * **A parcel already picked for this household is marked cancelled, not
   * deleted or emptied.** It is the record of what the food bank prepared that
   * morning and it stays exactly as it was picked; what changes is that it
   * stops reading as a household still to come, so it is no longer waiting to
   * be reviewed, no longer waiting for an attendance outcome, and no longer
   * printed. Leaving it `pending` was worse than either: it held up printing
   * and it counted as somebody the session was still waiting for.
   *
   * **A referral whose parcel already has an outcome cannot be cancelled**,
   * the same rule and the same stopping point as moving. Once a household has
   * collected, been delivered to or been marked as not turning up, what
   * happened on the day is the record: the food is off the shelves and cannot
   * be un-given, and cancelling afterwards would leave the parcel's account of
   * the morning and the referral's contradicting each other. The charity
   * settled this on 2026-08-15 — `INITIAL_SPEC1.txt`, `#Referral maintenance`
   * — knowing the alternatives: an administrator who meant "this outcome was
   * recorded by mistake" takes the outcome back, and one who meant "give this
   * household another chance" copies the referral, leaving the no show where
   * it happened.
   *
   * **There is no cancellation reason.** Why a household was cancelled goes
   * into the administrators' note, which the cancel dialog shows for editing
   * and which is saved by the same statement that cancels — `INITIAL_SPEC1.txt`,
   * `#Referral maintenance`.
   *
   * The three writes go in **one batch**. Without it a failure between them
   * leaves a cancelled referral with a live parcel, which is exactly the state
   * this exists to remove — and nothing would say so.
   */
  async function cancel(
    referral: Referral,
    adminInfo: string | null | undefined,
    actor: { kind: 'user'; userId: string | null },
  ): Promise<Referral> {
    // Idempotent, and a repeat does not write the note: a cancelled referral
    // is closed to amendment, and a second press is not a way round that.
    if (referral.status === 'cancelled') return referral;
    // Same guard as amending and moving: a rejection is not a cancellation, a
    // forgotten household is not one waiting for food, and a confirmed session
    // is closed to all three.
    await assertOpenToChange(referral);

    // The same read `move` makes, for the same reason and against the same
    // test. It is what produces a `409` that says what is wrong; the condition
    // on the statement below is what makes the rule true.
    const settled = (await pickLists.listParcelsForReferral(referral.id)).filter(
      (parcel) => parcel.attendance !== 'pending',
    );
    if (settled.length > 0) {
      throw new ConflictError(CANNOT_CANCEL_WITH_OUTCOME);
    }

    const now = clock.nowIso();
    // The administrators' note rides on the same conditioned `UPDATE` as the
    // status, so a cancellation that is refused writes no note either — a
    // note saying why a household was cancelled must never be left on one
    // that was not. Omitted, it is not in the patch and the note is untouched.
    const patch = {
      status: 'cancelled',
      cancelledAt: now,
      updatedAt: now,
      ...(adminInfo === undefined ? {} : { adminInfo }),
    } as const;

    const [cancelled] = await db.batch([
      // Carries the same "no outcome" condition as the check above, so the two
      // cannot disagree if an outcome lands between them.
      repository.buildCancelReferralIfNoOutcome(referral.id, patch),
      pickLists.buildCancelParcelsFor(referral.id, now),
      repository.buildAudit({
        id: crypto.randomUUID(),
        occurredAt: now,
        actorKind: actor.kind,
        actorUserId: actor.userId,
        entityType: 'referral',
        entityId: referral.id,
        action: 'cancelled',
        detailJson: null,
      }),
    ]);

    // The conditioned `UPDATE` matched nothing, which here can only mean an
    // outcome was recorded between the read above and the batch. The referral
    // has not been cancelled and the caller is told.
    //
    // **The parcel `UPDATE` is conditioned on `pending`, not on the same `NOT
    // EXISTS`, and for the ordinary referral that is the same thing**: the one
    // parcel that acquired the outcome is no longer `pending`, so it is not
    // rewritten. It differs only for a referral holding a second, stale
    // `pending` parcel, which only a move made before moving deleted them can
    // have — that parcel would be marked `cancelled` on a list the household
    // is not on, while the referral stays live. `move` carries the same
    // asymmetry for the same reason, and the harm is a tidier stale row rather
    // than a lost outcome.
    //
    // The stray audit row is the same knowing trade `move` makes and documents.
    if (cancelled.length === 0) {
      throw new ConflictError(CANNOT_CANCEL_WITH_OUTCOME);
    }

    logger.info('referral cancelled', { referralId: referral.id });
    // Read back rather than merging the patch onto the referral as it was
    // loaded, the same way `submit` ends. The `UPDATE` names only the
    // cancellation columns and the note, so an amendment that landed in the meantime is not
    // clobbered — but merging locally would not show it either, and would hand
    // the admin who cancelled a stale address. This also restores the
    // `NotFoundError` that `.returning()` used to give when nothing matched.
    return getReferral(referral.id);
  }

  /**
   * Admin move between sessions. Over-capacity requires explicit
   * acknowledgement.
   *
   * **A referral whose parcel already has an outcome cannot be moved.** The
   * session's own `confirmed` check does not cover this: a session stays open
   * until *every* parcel has an outcome, so one household can be marked
   * attended — stock gone off the shelves — while the session is still open to
   * change. Moving that household would say it is to be fed on a day it has
   * already been fed on. `INITIAL_SPEC1.txt`, `#Referral maintenance`: an
   * outcome is where a referral stops being movable, and a household who turned
   * up somewhere else is a new referral rather than a relocated one.
   *
   * **The pending parcel on the session being left is deleted** — and so is
   * any other pending parcel the referral still holds, which only a referral
   * moved before this rule can have; see `buildDeletePendingParcelsFor`.
   * Nothing was handed over and no stock moved, so it is not a record of
   * anything; left behind it would sit on the old list as a household still to
   * come and would be picked and packed for a second time. This is the one
   * place a parcel is deleted,
   * and it is deliberately not what cancelling does — a cancelled household
   * stays on the list saying it cancelled, because the food bank really did
   * prepare that parcel for that morning.
   *
   * The three writes go in **one batch**, for the reason `cancel` does: a
   * failure between them would leave the referral on its new session with a
   * live parcel still waiting on the old one, and nothing would say so.
   */
  async function move(
    referral: Referral,
    sessionId: string,
    acknowledgeOverCapacity: boolean,
    actor: Actor,
  ): Promise<Referral> {
    if (referral.sessionId === sessionId) return referral;
    await assertOpenToChange(referral);

    const settled = (await pickLists.listParcelsForReferral(referral.id)).filter(
      (parcel) => parcel.attendance !== 'pending',
    );
    if (settled.length > 0) {
      throw new ConflictError(
        'That referral already has an attendance outcome and can no longer be moved',
      );
    }

    await assertSessionAccepts(sessionId, acknowledgeOverCapacity);

    const now = clock.nowIso();

    const [moved] = await db.batch([
      // Carries the same "no outcome" condition as the check above, so the two
      // cannot disagree if an outcome lands between them. Zero rows back means
      // it did, and the move is refused below.
      repository.buildMoveReferral(referral.id, sessionId, now),
      // Conditioned on `pending` in its own `WHERE` for the same reason, so an
      // outcome recorded in that gap survives rather than having its stock
      // movements orphaned.
      pickLists.buildDeletePendingParcelsFor(referral.id),
      repository.buildAudit({
        id: crypto.randomUUID(),
        occurredAt: now,
        actorKind: 'user',
        actorUserId: actor.userId,
        entityType: 'referral',
        entityId: referral.id,
        action: 'moved',
        detailJson: JSON.stringify({ changedFields: ['sessionId'] }),
      }),
    ]);

    // The conditioned `UPDATE` matched nothing, which here can only mean an
    // outcome was recorded between the check above and the batch. The referral
    // has not moved and the parcel has not been deleted — the delete carries
    // the same condition — so the data is right and the caller is told.
    //
    // **The audit row is written even so, and that is a knowing trade.** The
    // batch commits as one transaction and a zero-row `UPDATE` is not an error,
    // so the only ways to avoid it are an `INSERT ... SELECT ... WHERE NOT
    // EXISTS` — hand-ordered columns in raw SQL on every move, to fix a race of
    // microseconds, where an ordering slip would corrupt the audit log always
    // rather than rarely — or splitting the batch, which would let a failure
    // land a moved referral beside the live parcel this exists to remove. A
    // stray `moved` row against a referral that did not move is the smallest of
    // the three harms. If the audit log ever becomes evidence rather than a
    // record, revisit this.
    if (moved.length === 0) {
      throw new ConflictError(
        'That referral already has an attendance outcome and can no longer be moved',
      );
    }

    logger.info('referral moved', { referralId: referral.id, sessionId, userId: actor.userId });
    // Read back rather than merging locally, the same way `cancel` ends: the
    // `UPDATE` names only the two columns, so an amendment that landed in the
    // meantime is neither clobbered nor hidden from the admin who moved it.
    return getReferral(referral.id);
  }

  /**
   * Copy's eligibility, shared with `reRefer`: only a referral that can no
   * longer come to anything. See `copy` for why.
   */
  async function assertCopyable(referral: Referral): Promise<void> {
    const outcome = await outcomeFor(referral.id);

    const finishedWith =
      referral.status === 'cancelled' ||
      referral.status === 'rejected' ||
      outcome === 'no_show' ||
      outcome === 'attended';
    if (!finishedWith) {
      throw new ConflictError(
        'That referral can still be completed, so it is moved rather than copied',
      );
    }
  }

  /**
   * Copies a referral that came to nothing onto a later session, so a
   * household can be given another chance. `INITIAL_SPEC1.txt`,
   * `#Copying a referral`.
   *
   * **The original is not touched.** No status change, no parcel change, no
   * attendance change — it is the record of what actually happened, and a no
   * show stays a no show on the day it happened. That is the whole reason this
   * is a copy rather than a move: moving is refused once an outcome exists,
   * precisely so the day's record cannot be rewritten.
   *
   * **Offered only where the original can no longer come to anything**:
   * cancelled, rejected, marked as not having turned up, or already collected
   * (or delivered). A referral still on its way to being fed is *moved*, and
   * the two must never be alternatives for the same referral. A household who
   * has already collected can be copied too — the charity has decided that
   * household needs feeding again, and this is that second referral made the
   * quick way, rather than through the whole form.
   *
   * **The copy is `reviewed` with no comment.** The administrator making it has
   * just decided this household should come, so there is nothing left to accept
   * and nothing waiting to be read through. This does mean copying a *rejected*
   * referral lets the household in after all, which is the point of the button;
   * the rejection and its comment stay on the original where they happened.
   *
   * **`reasonId` comes across even if the charity has since retired it**,
   * unlike `submit` and `applyAmendment`, which both refuse one. Those two are
   * somebody *choosing* a reason; this is the same crisis being recorded a
   * second time, and a household is not made to wait because a lookup was
   * tidied up.
   *
   * `referredAt` is **now**, not the original's. The copy is a new referral and
   * the charity wants it read as one — and `referredAt` is what both the
   * fifteen-month purge and the repeat-referral lookback count from, so reusing
   * the original's would put a copy of an eleven-month-old referral a month
   * from being forgotten before the household had been fed.
   *
   * **`authorisedReferrerId` is null**, for the reason `authoriseReferrer`
   * leaves it alone: it records the match the server made when a referral
   * arrived, and no authorisation decision is made here — the copy is
   * `reviewed` because an administrator said so.
   *
   * The eligibility read and the insert are not atomic, and deliberately so.
   * Every outcome is copy-eligible except a referral still in progress, so a
   * race landing in that gap is harmless — there is no longer an outcome an
   * eligibility check needs to catch before the insert does.
   *
   * **Nor is this idempotent**: a double-clicked button makes two referrals on
   * one session, two places held and two parcels picked. That is a guess rather
   * than a decision — see `OPEN-QUESTIONS.md` Q36 and the `x-assumed` on the
   * route. Do not add a uniqueness guard before the charity has said which
   * shape it wants; the middle option (same original, same session) is not the
   * same rule as refusing every second copy.
   */
  async function copy(
    referral: Referral,
    sessionId: string,
    acknowledgeOverCapacity: boolean,
    actor: Actor,
  ): Promise<Referral> {
    await assertCopyable(referral);

    // A copy carries the original's answers, and they only mean what they
    // meant under the release they were given to. Once any newer release is in
    // use — even one that changed only the rules — the household is asked
    // again on today's form, through `reRefer`. Guessing which old answers
    // still apply is worse than asking. `INITIAL_SPEC1.txt`,
    // `#Copying a referral`.
    if (referral.formId !== (await releases.currentFormId())) {
      throw new ConflictError(
        'The referral form has changed since this referral was made, so it must be reviewed on the current form rather than copied',
      );
    }

    await assertSessionAccepts(sessionId, acknowledgeOverCapacity);

    const now = clock.nowIso();
    const copyId = crypto.randomUUID();
    const refereePhone = referral.refereePhone;

    const copied: NewReferral = {
      id: copyId,
      sessionId,
      // Accepted and read in one go — see above.
      status: 'reviewed',
      referredAt: now,
      cancelledAt: null,
      // Neither comes across: the comment explains a decision made about the
      // original, and no review has taken place on this one.
      reviewComment: null,
      reviewedByUserId: actor.userId,
      referrerOrganisation: referral.referrerOrganisation,
      authorisedReferrerId: null,
      adults: referral.adults,
      children: referral.children,
      isDelivery: referral.isDelivery,
      collectionMethod: referral.collectionMethod,
      reasonId: referral.reasonId,
      needsFuelHelp: referral.needsFuelHelp,
      referrerName: referral.referrerName,
      referrerEmail: referral.referrerEmail,
      referrerPhone: referral.referrerPhone,
      refereeFirstName: referral.refereeFirstName,
      refereeSurname: referral.refereeSurname,
      refereeDateOfBirth: referral.refereeDateOfBirth,
      refereeAddress: referral.refereeAddress,
      refereePostcode: referral.refereePostcode,
      refereePhone,
      // Recomputed rather than copied, the same way `submit` derives them: a
      // referral written before migration `0019` backfilled the two columns
      // carries `null` in them, and copying that forward would make the copy
      // invisible to repeat-referral matching.
      refereeSurnameNormalised:
        referral.refereeSurname === null ? null : normaliseSurname(referral.refereeSurname),
      refereePostcodeNormalised: normalisePostcode(referral.refereePostcode),
      refereePhoneNormalised: refereePhone === null ? null : normalisePhone(refereePhone),
      answersJson: referral.answersJson,
      // The same release, which the check above has just said is the one in use.
      formId: referral.formId,
      // Replaces rather than extends: a copy is a fresh start on what the
      // office knows about the household, and an administrator who wants the
      // old note reads the referral it was written on. The date is the
      // **original's** submission date, in London, which is how somebody
      // reading this recognises which referral it means.
      adminInfo: `Copied from referral dated ${instantToLondonWallClock(referral.referredAt).date}`,
      // Unlike the note above, the picker's line does come across: it says
      // how to pack for this household, which a copy has not changed.
      // `INITIAL_SPEC1.txt`, `#Copying a referral`.
      picklistAdmin: referral.picklistAdmin,
      // The copy has not been texted about its own session, whatever the
      // original was told about its one.
      smsReminderSentAt: null,
      createdByUserId: actor.userId,
      createdAt: now,
      updatedAt: now,
    };

    // Referral and audit entry in one batch, the same as `submit`: a referral
    // nobody can account for is worse than no referral.
    await db.batch([
      repository.buildInsertReferral(copied),
      repository.buildAudit({
        id: crypto.randomUUID(),
        occurredAt: now,
        actorKind: 'user',
        actorUserId: actor.userId,
        entityType: 'referral',
        entityId: copyId,
        action: 'copied',
        // An id, not a detail about anybody — the same rule the amendment
        // audit follows.
        detailJson: JSON.stringify({ copiedFromReferralId: referral.id }),
      }),
    ]);

    logger.info('referral copied', { referralId: copyId, sessionId, userId: actor.userId });
    return getReferral(copyId);
  }

  /**
   * A copy made on today's form: what an administrator submits after checking
   * a household through when the form has changed since their referral.
   * `INITIAL_SPEC1.txt`, `#Copying a referral`.
   *
   * `source` is the referral being copied from. It decides eligibility — the
   * same as `copy`'s — and supplies the referrer, who is carried forward
   * unchanged rather than supplied again. Everything about the household comes
   * from the form the administrator submitted, and the answers are stored as
   * sent, unchecked, like every other referral's.
   *
   * Otherwise made exactly as a copy is: `reviewed` with no comment, timestamped
   * now, `authorisedReferrerId` null, the same administrators' note, and the
   * same over-capacity warning. Allowed whether or not the source's release is
   * still the one in use — an administrator may choose to go through the form
   * again anyway.
   *
   * **The release is always the one in use**, never one the caller names: that
   * is the form the administrator has just filled in. Read before the insert
   * rather than inside it, so a publish landing in between records this under
   * the release that was current a moment ago — the one the administrator's
   * screen actually showed.
   *
   * **A reason the charity has retired is refused**, unlike `copy`, which
   * carries one across. Here the administrator is choosing the reason again on
   * today's form, the same as `submit` and `applyAmendment` do. That is a guess
   * — `x-assumed` on the route.
   *
   * Not idempotent, the same as `copy`: the charity does not want either guarded.
   */
  async function reRefer(source: Referral, input: ReReferral, actor: Actor): Promise<Referral> {
    await assertCopyable(source);
    await assertSessionAccepts(input.sessionId, input.acknowledgeOverCapacity);

    const reason = await referrers.findActiveReasonById(input.reasonId);
    if (reason === undefined) {
      throw new UnprocessableError('That reason for referral is no longer offered');
    }

    const formId = await releases.currentFormId();
    const now = clock.nowIso();
    const referralId = crypto.randomUUID();
    const refereePhone = input.refereePhone ?? null;

    const reReferred: NewReferral = {
      id: referralId,
      sessionId: input.sessionId,
      status: 'reviewed',
      referredAt: now,
      cancelledAt: null,
      reviewComment: null,
      reviewedByUserId: actor.userId,
      referrerOrganisation: source.referrerOrganisation,
      authorisedReferrerId: null,
      adults: input.adults,
      children: input.children,
      isDelivery: input.collectionMethod === 'delivery' ? 1 : 0,
      collectionMethod: input.collectionMethod,
      reasonId: input.reasonId,
      needsFuelHelp: input.needsFuelHelp ? 1 : 0,
      referrerName: source.referrerName,
      referrerEmail: source.referrerEmail,
      referrerPhone: source.referrerPhone,
      refereeFirstName: input.refereeFirstName,
      refereeSurname: input.refereeSurname,
      refereeDateOfBirth: input.refereeDateOfBirth,
      refereeAddress: input.refereeAddress,
      refereePostcode: input.refereePostcode,
      refereePhone,
      refereeSurnameNormalised: normaliseSurname(input.refereeSurname),
      refereePostcodeNormalised: normalisePostcode(input.refereePostcode),
      refereePhoneNormalised: refereePhone === null ? null : normalisePhone(refereePhone),
      answersJson: JSON.stringify(input.answers),
      formId,
      adminInfo: `Copied from referral dated ${instantToLondonWallClock(source.referredAt).date}`,
      // Carried across as `copy` carries it: it is the office's, not the form's.
      picklistAdmin: source.picklistAdmin,
      smsReminderSentAt: null,
      createdByUserId: actor.userId,
      createdAt: now,
      updatedAt: now,
    };

    await db.batch([
      repository.buildInsertReferral(reReferred),
      repository.buildAudit({
        id: crypto.randomUUID(),
        occurredAt: now,
        actorKind: 'user',
        actorUserId: actor.userId,
        entityType: 'referral',
        entityId: referralId,
        action: 're_referred',
        detailJson: JSON.stringify({ copiedFromReferralId: source.id }),
      }),
    ]);

    logger.info('referral re-referred', {
      referralId,
      sessionId: input.sessionId,
      userId: actor.userId,
    });
    return getReferral(referralId);
  }

  return {
    submit,
    listenerSheet,
    referralDetails,
    modelSummary,
    getReferral,
    viewReferral,
    listReferrals,
    listReferralsPage,
    review,
    markReviewed,
    setFirstTimeReview,
    applyAmendment,
    cancel,
    move,
    copy,
    reRefer,
    outcomeFor,
    repeatReferralSummary,
    listRepeatReferralsFor,
    searchReferrals,
  };
}

export type ReferralsService = ReturnType<typeof createReferralsService>;

/**
 * Surname first, then first name. A blank name sorts last rather than first.
 */
function bySurnameThenFirstName(left: Referral, right: Referral): number {
  const key = (referral: Referral): string =>
    `${referral.refereeSurname ?? '\uffff'} ${referral.refereeFirstName ?? ''}`.toLowerCase();
  return key(left).localeCompare(key(right));
}

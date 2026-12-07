import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  max,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import {
  REFERRAL_LIST_PAGE_SIZE,
  REFERRAL_SEARCH_LIMIT,
  REPEAT_REFERRAL_LIST_LIMIT,
} from '../../config/constants.ts';
import type { Database } from '../../db/client.ts';
import { expectAtMostOne } from '../../db/expect.ts';
import { parcels, type AttendanceStatus } from '../../db/schema/pick-lists.ts';
import {
  auditEvents,
  referrals,
  REFERRAL_STATUSES_HOLDING_A_PLACE,
  REFERRAL_STATUSES_NEEDING_ATTENTION,
  type NewAuditEvent,
  type NewReferral,
  type Referral,
  type ReferralStatus,
} from '../../db/schema/referrals.ts';
import { sessions, type SessionStatus } from '../../db/schema/sessions.ts';
import type { Patch } from '../../core/types.ts';
import type { MatchableFields } from './matching.ts';

export interface ReferralListFilter {
  readonly sessionId?: string | undefined;
  readonly status?: ReferralStatus | undefined;
  /**
   * Several statuses at once, for callers that want a stage of the pipeline
   * rather than one value — picking uses every status that holds a place, so
   * its client has a parcel for every household it may need to run.
   */
  readonly statuses?: readonly ReferralStatus[] | undefined;
  /** Statuses the caller is not allowed to know exist. See the service. */
  readonly excludeStatuses?: readonly ReferralStatus[] | undefined;
  /**
   * Referrals booked onto a session in any of these statuses are left out —
   * the caller is not allowed to know the session exists. Done as a subquery
   * so the row shape and the single query are unchanged.
   */
  readonly excludeSessionStatuses?: readonly SessionStatus[] | undefined;
}

/**
 * One candidate row for the repeat-referral list: the referral's own
 * settled fields plus its session date, and the two matched columns
 * (`postcodeNormalised`, `phoneNormalised`) so the service can work out
 * `matchedOn` without a second query. Not a response shape — the mapper is
 * the allowlist that drops the normalised columns before this reaches a
 * client.
 */
export interface RepeatReferralCandidate {
  readonly id: string;
  readonly sessionId: string;
  readonly sessionDate: string;
  readonly refereeFirstName: string | null;
  readonly refereeSurname: string | null;
  readonly refereeDateOfBirth: string | null;
  readonly refereeAddress: string | null;
  readonly refereePostcode: string | null;
  readonly refereePhone: string | null;
  readonly postcodeNormalised: string | null;
  readonly phoneNormalised: string | null;
  /** The administrators' own note — see `ReferralSearchCandidate.adminInfo`. */
  readonly adminInfo: string | null;
}

/**
 * The predicate shared by the summary and the full list.
 *
 * `INITIAL_SPEC1.txt`, `#Reviewing a referral`: the count is of referrals,
 * not of parcels handed over, so a referral counts unless it was cancelled or
 * rejected — awaiting review, active, reviewed and not-yet-attended all
 * count. Excluding `parcels` from this predicate entirely is deliberate: a
 * household referred to two sessions in the same week has to be caught
 * before either has been picked, packed and given out.
 *
 * `or(...)` carries only the comparisons whose value on the reviewed
 * referral is non-null. Each remaining comparison is `eq` against a column
 * that is itself nullable on the candidate side, and SQL's `eq` never
 * matches a `NULL` — so "the candidate has no postcode on file" already
 * fails to match without an extra `isNotNull`, and adding one would only
 * restate what `eq` already guarantees.
 *
 * Callers guard `hasAnythingToMatchOn` before reaching here, so `matchers`
 * below is never empty — but the throw is not decoration. An empty `or(...)`
 * returns `undefined`, `and(...)` silently drops an `undefined` term, and the
 * predicate would then match **every referral in the fifteen-month window**.
 * On the summary that is a wrong number; on the list it is every household
 * the food bank has fed this year, with their names, addresses and phone
 * numbers, handed to whoever opened one referral. Failing loudly is the only
 * acceptable behaviour, and it costs one comparison.
 */
function repeatReferralPredicate(
  fields: MatchableFields,
  selfId: string,
  cutoff: string,
): SQL | undefined {
  const matchers: SQL[] = [];
  if (fields.dateOfBirth !== null) {
    matchers.push(eq(referrals.refereeDateOfBirth, fields.dateOfBirth));
  }
  if (fields.postcodeNormalised !== null) {
    matchers.push(eq(referrals.refereePostcodeNormalised, fields.postcodeNormalised));
  }
  if (fields.phoneNormalised !== null) {
    matchers.push(eq(referrals.refereePhoneNormalised, fields.phoneNormalised));
  }

  if (matchers.length === 0) {
    throw new Error('Repeat-referral predicate built with nothing to match on');
  }

  return and(
    ne(referrals.id, selfId),
    notInArray(referrals.status, ['cancelled', 'rejected']),
    gte(referrals.referredAt, cutoff),
    or(...matchers),
  );
}

/**
 * One candidate row for `POST /referrals/search` — the administrator's
 * working row, and nothing beyond it.
 *
 * **It selects no date of birth, address or normalised column.** Those were
 * here to compute `matchedOn`, which the charity dropped from the result: a
 * row now says who and when, not which of the caller's three values happened
 * to be the one that hit. Not selecting them at all is a stronger guarantee
 * than mapping them away afterwards, and `referrals.mapper.ts` is still the
 * allowlist that decides what leaves.
 *
 * **It does select `adminInfo`, one of only two multi-referral responses
 * that do** (the other is `RepeatReferralCandidate`, 2026-10-22). The charity
 * settled this one on 2026-08-15: the search screen is an administrator on the
 * phone to a household, and what the office learned the last time it rang
 * them is wanted at the same moment the causes are. Each exception is bounded
 * by its route being admin-only outright — a team lead gets a `403` rather
 * than a narrower row — so widening it to any other list needs the charity,
 * not an analogy.
 */
export interface ReferralSearchCandidate {
  readonly id: string;
  readonly refereeFirstName: string | null;
  readonly refereeSurname: string | null;
  readonly refereePostcode: string | null;
  readonly refereePhone: string | null;
  readonly sessionDate: string;
  readonly status: ReferralStatus;
  /** `NOT NULL` on the table. */
  readonly reasonId: string;
  readonly referrerName: string | null;
  /** `NOT NULL` on the table, like `reasonId`. */
  readonly referrerOrganisation: string;
  /**
   * The dynamic answers blob, unparsed. The mapper turns it into an object;
   * the server never looks inside it. See `toReferralSearchResult`.
   */
  readonly answersJson: string | null;
  readonly formId: string | null;
  /** The administrators' own note about the household. */
  readonly adminInfo: string | null;
}

/**
 * The predicate for `POST /referrals/search`.
 *
 * **Deliberately not built by generalising `repeatReferralPredicate`.** That
 * one carries three conditions this search must not: it excludes the
 * referral under review, it stops at fifteen months, and it drops cancelled
 * and rejected referrals. A search reaches every referral the food bank
 * still holds details for, whatever became of it —
 * `INITIAL_SPEC1.txt`, `#Searching for a referral` — because "we turned that
 * one away in March" is exactly what the person on the phone is ringing
 * about. Threading a flag through one shared function to turn three
 * conditions on and off would risk the flag being wrong in the one place —
 * cancelled and rejected referrals leaking into the fifteen-month duplicate
 * list — that actually matters.
 *
 * A referral past the retention period cannot match because it no longer
 * exists: the nightly purge deletes it outright.
 *
 * Same "the throw is not decoration" reasoning as `repeatReferralPredicate`:
 * the service returns early when nothing settled, so there is always
 * something to match on in practice, but an empty `or(...)` returns
 * `undefined` and a `WHERE undefined` would return every referral the food
 * bank has ever held.
 *
 * **`surnameStart` always narrows and never widens.** The three identifiers
 * are `OR`ed with each other; the surname is `AND`ed around the whole of that
 * `or(...)`, or stands alone when none of the three settled. The bracketing
 * is the entire point: `A OR B AND C` binds as `A OR (B AND C)` in SQL, so a
 * surname written flat alongside the identifiers would leave the
 * date-of-birth arm unfiltered and quietly return the households the
 * administrator asked to exclude. Built for the count and the capped rows
 * through this one function, so the two cannot drift apart.
 */
function referralSearchPredicate(
  fields: MatchableFields,
  surnameStart: string | null,
): SQL | undefined {
  const matchers: SQL[] = [];
  if (fields.dateOfBirth !== null) {
    matchers.push(eq(referrals.refereeDateOfBirth, fields.dateOfBirth));
  }
  if (fields.postcodeNormalised !== null) {
    matchers.push(eq(referrals.refereePostcodeNormalised, fields.postcodeNormalised));
  }
  if (fields.phoneNormalised !== null) {
    matchers.push(eq(referrals.refereePhoneNormalised, fields.phoneNormalised));
  }

  if (matchers.length === 0 && surnameStart === null) {
    throw new Error('Referral search predicate built with nothing to match on');
  }

  const identifiers = matchers.length === 0 ? undefined : or(...matchers);
  return surnameStart === null ? identifiers : and(identifiers, surnameStartsWith(surnameStart));
}

/**
 * Settled surnames beginning with `start`, as a range: at least `start`, and
 * below `start` followed by U+10FFFF, the highest code point there is. Every
 * string that begins with `start` sorts inside that range under SQLite's
 * byte-wise `BINARY` comparison and nothing else does, and a range is what
 * `idx_referrals_search_surname` can serve.
 *
 * **Deliberately not `LIKE 'start%'`.** SQLite refuses a `LIKE` pattern over
 * fifty characters with `LIKE or GLOB pattern too complex`, the schema allows
 * a hundred, and **SQLite only evaluates the pattern once there is a row to
 * evaluate it against** — so it passes every test against an empty table. That
 * is the trap migration `0019` fell into; see
 * `docs/engineering/d1-constraints.md`. A range has no pattern, so no ceiling,
 * and no metacharacters to escape: a `%` is just a character no surname starts
 * with.
 *
 * A `NULL` settled surname drops out: a comparison with `NULL` is never true.
 */
function surnameStartsWith(start: string): SQL {
  const settled = referrals.refereeSurnameNormalised;
  const above = `${start}\u{10FFFF}`;
  return sql`(${settled} >= ${start} and ${settled} < ${above})`;
}

/**
 * The conditions shared by `list` and `listPage` — every filter but the
 * attention/staleness one, which only `listPage` applies. Kept as one
 * function so the two cannot drift apart on who a team lead or a closed
 * session hides.
 */
function listFilterConditions(db: Database, filter: ReferralListFilter): SQL[] {
  const conditions: SQL[] = [];
  if (filter.sessionId !== undefined) conditions.push(eq(referrals.sessionId, filter.sessionId));
  if (filter.status !== undefined) conditions.push(eq(referrals.status, filter.status));
  if (filter.statuses !== undefined) {
    conditions.push(inArray(referrals.status, [...filter.statuses]));
  }
  if (filter.excludeStatuses !== undefined && filter.excludeStatuses.length > 0) {
    conditions.push(notInArray(referrals.status, [...filter.excludeStatuses]));
  }
  if (filter.excludeSessionStatuses !== undefined && filter.excludeSessionStatuses.length > 0) {
    conditions.push(
      notInArray(
        referrals.sessionId,
        db
          .select({ id: sessions.id })
          .from(sessions)
          .where(inArray(sessions.status, [...filter.excludeSessionStatuses])),
      ),
    );
  }
  return conditions;
}

/**
 * `0` for a referral nobody has acted on yet — still awaiting review, or
 * accepted but not yet read through — `1` for one that is settled. Used to
 * sort those to the top of `listPage`'s result; see `INITIAL_SPEC1.txt`,
 * `#Checking referrals`.
 */
function attentionRank(): SQL<number> {
  return sql<number>`CASE WHEN ${inArray(referrals.status, [...REFERRAL_STATUSES_NEEDING_ATTENTION])} THEN 0 ELSE 1 END`;
}

export function createReferralsRepository(db: Database) {
  return {
    async findById(id: string): Promise<Referral | undefined> {
      const rows = await db.select().from(referrals).where(eq(referrals.id, id)).limit(1);
      return expectAtMostOne(rows);
    },

    async list(filter: ReferralListFilter): Promise<Referral[]> {
      const conditions = listFilterConditions(db, filter);
      return db
        .select()
        .from(referrals)
        .where(conditions.length === 0 ? undefined : and(...conditions))
        .orderBy(asc(referrals.referredAt));
    },

    /**
     * The paginated `GET /referrals/check` screen —
     * `REFERRAL_LIST_PAGE_SIZE` rows at a time, a referral nobody has acted
     * on yet sorted above every settled one, and a settled referral
     * (`reviewed`, `rejected` or `cancelled`) left out once it was referred
     * more than `REFERRAL_LIST_STALE_AFTER_DAYS` days before `staleCutoff`.
     * `staleCutoff` is computed by the service from its `Clock`, never here.
     * `page` is 1-based. **Newest referred first within each of those two
     * groups** — the opposite of `list()` above, which stays oldest first
     * for running a session.
     *
     * `totalCount` is the same `WHERE` without the limit or offset, so a
     * caller can tell how many pages there are — the same shape
     * `countHoldingAPlace` uses for a different question.
     */
    async listPage(
      filter: ReferralListFilter,
      page: number,
      staleCutoff: string,
    ): Promise<{ referrals: Referral[]; totalCount: number }> {
      const where = and(
        ...listFilterConditions(db, filter),
        or(
          inArray(referrals.status, [...REFERRAL_STATUSES_NEEDING_ATTENTION]),
          gte(referrals.referredAt, staleCutoff),
        ),
      );

      const [rows, totalRows] = await Promise.all([
        db
          .select()
          .from(referrals)
          .where(where)
          .orderBy(attentionRank(), desc(referrals.referredAt))
          .limit(REFERRAL_LIST_PAGE_SIZE)
          .offset((page - 1) * REFERRAL_LIST_PAGE_SIZE),
        db.select({ total: count() }).from(referrals).where(where),
      ]);

      return { referrals: rows, totalCount: totalRows[0]?.total ?? 0 };
    },

    /**
     * Households occupying a place on a session.
     *
     * Capacity counts referrals, not people, and a referral awaiting review
     * counts — see `REFERRAL_STATUSES_HOLDING_A_PLACE`. One aggregate query
     * rather than fetching rows to count them in TypeScript.
     */
    async countHoldingAPlace(sessionId: string): Promise<number> {
      const rows = await db
        .select({ booked: count() })
        .from(referrals)
        .where(
          and(
            eq(referrals.sessionId, sessionId),
            inArray(referrals.status, [...REFERRAL_STATUSES_HOLDING_A_PLACE]),
          ),
        );
      return rows[0]?.booked ?? 0;
    },

    /** Same shape as {@link countHoldingAPlace}, narrowed to deliveries. */
    async countDeliveriesHoldingAPlace(sessionId: string): Promise<number> {
      const rows = await db
        .select({ booked: count() })
        .from(referrals)
        .where(
          and(
            eq(referrals.sessionId, sessionId),
            inArray(referrals.status, [...REFERRAL_STATUSES_HOLDING_A_PLACE]),
            eq(referrals.isDelivery, 1),
          ),
        );
      return rows[0]?.booked ?? 0;
    },

    async insert(value: NewReferral): Promise<Referral> {
      const rows = await db.insert(referrals).values(value).returning();
      const inserted = rows[0];
      if (inserted === undefined) throw new Error('Failed to insert referral');
      return inserted;
    },

    async update(id: string, patch: Patch<NewReferral>): Promise<Referral | undefined> {
      const rows = await db.update(referrals).set(patch).where(eq(referrals.id, id)).returning();
      return expectAtMostOne(rows);
    },

    /**
     * Moves a referral along the pipeline, but **only** from the status it is
     * expected to be in.
     *
     * The condition travels with the write rather than being checked in the
     * service first. D1 has no interactive transactions, so a read-then-write
     * would let two administrators working the same queue — or one
     * double-clicking — both see `pending_review` and both write, and the last
     * one silently wins. An accept quietly overwriting a reject is the outcome
     * that matters: nobody is told, and a household the charity turned away is
     * back on the session. Same shape as `updateLeavingAnotherAdmin`.
     *
     * Returns `undefined` when nothing matched, which the service reads as
     * "somebody else got there first".
     */
    async updateIfStatus(
      id: string,
      from: ReferralStatus,
      patch: Patch<NewReferral>,
    ): Promise<Referral | undefined> {
      const rows = await db
        .update(referrals)
        .set(patch)
        .where(and(eq(referrals.id, id), eq(referrals.status, from)))
        .returning();
      return expectAtMostOne(rows);
    },

    async recordAudit(value: NewAuditEvent): Promise<void> {
      await db.insert(auditEvents).values(value);
    },

    async listAuditFor(entityType: string, entityId: string) {
      return db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.entityType, entityType), eq(auditEvents.entityId, entityId)))
        .orderBy(asc(auditEvents.occurredAt));
    },

    /**
     * The repeat-referral summary: how many, and the most recent session
     * date among them. One aggregate query, no PII selected or returned —
     * this is what the review screen shows before anybody presses the
     * button for the full list.
     *
     * `count()` and `max()` with no `GROUP BY` always return exactly one
     * row, including when nothing matches (`count` 0, `max` `null`), so
     * `expectAtMostOne` here is narrowing the type, not handling a case that
     * can occur.
     */
    async countRepeatReferrals(
      fields: MatchableFields,
      selfId: string,
      cutoff: string,
    ): Promise<{ count: number; mostRecentSessionDate: string | null }> {
      const rows = await db
        .select({ matches: count(), mostRecentSessionDate: max(sessions.sessionDate) })
        .from(referrals)
        .innerJoin(sessions, eq(sessions.id, referrals.sessionId))
        .where(repeatReferralPredicate(fields, selfId, cutoff));

      const row = expectAtMostOne(rows);
      return {
        count: row?.matches ?? 0,
        mostRecentSessionDate: row?.mostRecentSessionDate ?? null,
      };
    },

    /**
     * The matching referrals in full, for the button behind the summary.
     *
     * The session date is the referral's **own** `sessionId`, not a
     * parcel's — unlike the fuel help list, this reports referrals, and a
     * moved referral's current session is where the household is now
     * expected. Ordered by session date descending: most recent match
     * first.
     *
     * **Capped at `REPEAT_REFERRAL_LIST_LIMIT`**, and the ordering is what
     * makes the cap defensible rather than arbitrary — the fifty an
     * administrator would actually read are the fifty they get. The count
     * comes from `countRepeatReferrals` above and is **not** capped, so a
     * truncated list is visible as a shorter list than the count.
     */
    async listRepeatReferrals(
      fields: MatchableFields,
      selfId: string,
      cutoff: string,
    ): Promise<RepeatReferralCandidate[]> {
      return db
        .select({
          id: referrals.id,
          sessionId: referrals.sessionId,
          sessionDate: sessions.sessionDate,
          refereeFirstName: referrals.refereeFirstName,
          refereeSurname: referrals.refereeSurname,
          refereeDateOfBirth: referrals.refereeDateOfBirth,
          refereeAddress: referrals.refereeAddress,
          refereePostcode: referrals.refereePostcode,
          refereePhone: referrals.refereePhone,
          postcodeNormalised: referrals.refereePostcodeNormalised,
          phoneNormalised: referrals.refereePhoneNormalised,
          adminInfo: referrals.adminInfo,
        })
        .from(referrals)
        .innerJoin(sessions, eq(sessions.id, referrals.sessionId))
        .where(repeatReferralPredicate(fields, selfId, cutoff))
        .orderBy(desc(sessions.sessionDate))
        .limit(REPEAT_REFERRAL_LIST_LIMIT);
    },

    /**
     * The parcel attendance of every referral the same predicate matches, for
     * deriving `outcome` on the full list.
     *
     * A **separate query** rather than a `left join` on `listRepeatReferrals`
     * above: a referral moved to another session after a pick list was
     * generated can hold a parcel on each of two pick lists, and joining
     * would duplicate the referral row.
     *
     * **It re-runs the predicate rather than taking the ids the other query
     * returned**, which looks like the long way round and is not.
     * `inArray` binds one parameter per id and D1 allows a hundred per
     * statement, so an id list would fail once a household matched more than
     * a hundred referrals — see `docs/engineering/d1-constraints.md`, which
     * already records `inArray` as the wrong answer to exactly this shape of
     * problem. A hundred is not a hypothetical ceiling here: the spec expects
     * a postcode alone to match a whole hostel or refuge, which is precisely
     * the housing these households live in. Re-running the predicate binds
     * the same three or four values however many rows come back.
     */
    async listAttendanceForRepeatReferrals(
      fields: MatchableFields,
      selfId: string,
      cutoff: string,
    ): Promise<{ referralId: string; attendance: AttendanceStatus }[]> {
      return db
        .select({ referralId: parcels.referralId, attendance: parcels.attendance })
        .from(parcels)
        .innerJoin(referrals, eq(referrals.id, parcels.referralId))
        .where(repeatReferralPredicate(fields, selfId, cutoff));
    },

    /**
     * `POST /referrals/search`'s count, unbounded — see `searchReferrals`
     * below for why it must not be capped.
     */
    async countSearchResults(
      fields: MatchableFields,
      surnameStart: string | null,
    ): Promise<number> {
      const rows = await db
        .select({ total: count() })
        .from(referrals)
        .where(referralSearchPredicate(fields, surnameStart));
      return expectAtMostOne(rows)?.total ?? 0;
    },

    /**
     * `POST /referrals/search`'s rows, newest session first and **capped at
     * `REFERRAL_SEARCH_LIMIT`** — the same shape as
     * `listRepeatReferrals`/`countRepeatReferrals` above: the count comes
     * from `countSearchResults`, is not capped, and a list shorter than the
     * count is how an administrator is told a postcode belongs to a hostel.
     */
    async searchReferrals(
      fields: MatchableFields,
      surnameStart: string | null,
    ): Promise<ReferralSearchCandidate[]> {
      return (
        db
          .select({
            id: referrals.id,
            refereeFirstName: referrals.refereeFirstName,
            refereeSurname: referrals.refereeSurname,
            refereePostcode: referrals.refereePostcode,
            refereePhone: referrals.refereePhone,
            sessionDate: sessions.sessionDate,
            status: referrals.status,
            reasonId: referrals.reasonId,
            referrerName: referrals.referrerName,
            referrerOrganisation: referrals.referrerOrganisation,
            answersJson: referrals.answersJson,
            formId: referrals.formId,
            adminInfo: referrals.adminInfo,
          })
          .from(referrals)
          .innerJoin(sessions, eq(sessions.id, referrals.sessionId))
          .where(referralSearchPredicate(fields, surnameStart))
          // `id` breaks the tie so the fifty are the same fifty every time. A
          // hostel postcode is exactly where the cap bites and exactly where
          // dozens of referrals share one session date, so without it "50 of
          // 200" could be a different fifty on each identical request.
          .orderBy(desc(sessions.sessionDate), asc(referrals.id))
          .limit(REFERRAL_SEARCH_LIMIT)
      );
    },

    // ---- Statement builders. Compose these, then run ONE db.batch(). ----

    buildInsertReferral(value: NewReferral) {
      return db.insert(referrals).values(value);
    },

    /**
     * Moves a referral to another session **only if none of its parcels holds
     * an attendance outcome**, and returns the row when it did.
     *
     * The condition travels with the write, following
     * `updateLeavingAnotherAdmin`. D1 has no interactive transaction, so
     * `move`'s up-front read cannot make this safe on its own: between reading
     * the parcels and running the batch, a team leader can mark the household
     * as having turned up. Without the condition here the move would land
     * anyway and record a household as due food on a day they had already been
     * fed on — silently, since nothing else would object.
     *
     * The up-front read stays, because it is what produces a `409` that says
     * what is wrong. This is what makes the rule true.
     *
     * **`<> 'pending'` deliberately, the same test the service applies**, so
     * the two cannot drift into disagreeing about what an outcome is.
     */
    buildMoveReferral(id: string, sessionId: string, at: string) {
      return db
        .update(referrals)
        .set({ sessionId, updatedAt: at })
        .where(
          and(
            eq(referrals.id, id),
            sql`NOT EXISTS (SELECT 1 FROM ${parcels}
                            WHERE ${parcels.referralId} = ${id}
                              AND ${parcels.attendance} <> 'pending')`,
          ),
        )
        .returning();
    },

    /**
     * Cancels a referral **only if none of its parcels holds an attendance
     * outcome**, and returns the row when it did.
     *
     * The same shape as `buildMoveReferral`, and for the same reason: the
     * charity settled that a household who has collected, been delivered to or
     * been marked as not turning up can no longer be cancelled
     * (`INITIAL_SPEC1.txt`, `#Referral maintenance`), and D1 has no
     * interactive transaction to make the service's up-front read safe on its
     * own. Between that read and this batch a team leader can mark the
     * household as having turned up; without the condition here the
     * cancellation would land anyway, and the parcel would then say the
     * household was fed while the referral said they pulled out.
     *
     * **`<> 'pending'` deliberately, the same test the service applies**, so
     * the two cannot drift into disagreeing about what an outcome is. Note
     * that the parcel `UPDATE` that rides in the same batch is already
     * conditioned on `pending`, so it cannot rewrite an outcome either.
     */
    buildCancelReferralIfNoOutcome(id: string, patch: Patch<NewReferral>) {
      return db
        .update(referrals)
        .set(patch)
        .where(
          and(
            eq(referrals.id, id),
            sql`NOT EXISTS (SELECT 1 FROM ${parcels}
                            WHERE ${parcels.referralId} = ${id}
                              AND ${parcels.attendance} <> 'pending')`,
          ),
        )
        .returning();
    },

    /**
     * `updateIfStatus`'s condition, unexecuted so `review` can run it in the
     * same batch as the parcel cancel a rejection carries — see
     * `PickListsRepository.buildCancelParcelsFor`.
     */
    buildReviewReferralIfPending(id: string, patch: Patch<NewReferral>) {
      return db
        .update(referrals)
        .set(patch)
        .where(and(eq(referrals.id, id), eq(referrals.status, 'pending_review')))
        .returning();
    },

    buildAudit(value: NewAuditEvent) {
      return db.insert(auditEvents).values(value);
    },
  };
}

export type ReferralsRepository = ReturnType<typeof createReferralsRepository>;

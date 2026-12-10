import { and, asc, eq, gte, inArray, lt, lte, min, ne, sql, sum } from 'drizzle-orm';
import type { Database } from '../../db/client.ts';
import { expectAtMostOne } from '../../db/expect.ts';
import {
  NEEDS_ATTENTION_QUANTITY,
  parcelLines,
  parcels,
  pickLists,
  type NewParcelLine,
  type NewPickList,
  type Parcel,
  type ParcelLine,
  type PickList,
} from '../../db/schema/pick-lists.ts';
import { sessions } from '../../db/schema/sessions.ts';
import { stockItems, type StockItem } from '../../db/schema/stock.ts';
import type { Patch } from '../../core/types.ts';

/** One stock item's total across a pick list — see `sumRequiredByItem`. */
export interface RequiredQuantity {
  readonly stockItemId: string;
  readonly requiredQuantity: number;
  /** The smallest quantity in the group; `-1` if any line still needs attention. */
  readonly lowestQuantity: number;
}

export interface ParcelWithLines {
  readonly parcel: Parcel;
  readonly lines: (ParcelLine & { readonly item: StockItem })[];
}

export function createPickListsRepository(db: Database) {
  return {
    async findBySession(sessionId: string): Promise<PickList | undefined> {
      const rows = await db
        .select()
        .from(pickLists)
        .where(eq(pickLists.sessionId, sessionId))
        .limit(1);
      return expectAtMostOne(rows);
    },

    async findById(id: string): Promise<PickList | undefined> {
      const rows = await db.select().from(pickLists).where(eq(pickLists.id, id)).limit(1);
      return expectAtMostOne(rows);
    },

    async listParcels(pickListId: string): Promise<Parcel[]> {
      return db
        .select()
        .from(parcels)
        .where(eq(parcels.pickListId, pickListId))
        .orderBy(asc(parcels.pickNumber));
    },

    async findParcelById(id: string): Promise<Parcel | undefined> {
      const rows = await db.select().from(parcels).where(eq(parcels.id, id)).limit(1);
      return expectAtMostOne(rows);
    },

    /**
     * Every parcel with its lines and the stock item behind each, **in two
     * round trips** (the parcels, then one batch of lines and stock items)
     * rather than one query per parcel.
     *
     * This is what the picking screen and the print payload both read. At 25
     * parcels a per-parcel query would be 25+ on a plan that allows 50.
     * Ordered by shelf number — a plain sort of the label as typed — so a
     * picker walks the aisle once.
     */
    async listParcelsWithLines(pickListId: string): Promise<ParcelWithLines[]> {
      const parcelRows = await this.listParcels(pickListId);
      if (parcelRows.length === 0) return [];

      // Lines and stock items are read apart and paired here, not joined.
      // D1 bills rows read, and the join looked each line's item up by its
      // text id: index entry, then table row, three reads a line in all. On
      // a 26-parcel list that was 3,526 rows against 1,331 this way — the
      // catalogue is a few hundred items at most, read once.
      const [lineRows, itemRows] = await db.batch([
        db
          .select()
          .from(parcelLines)
          .where(
            inArray(
              parcelLines.parcelId,
              parcelRows.map((row) => row.id),
            ),
          ),
        db.select().from(stockItems),
      ]);

      const itemsById = new Map(itemRows.map((item) => [item.id, item]));
      const paired: (ParcelLine & { item: StockItem })[] = [];
      for (const line of lineRows) {
        const item = itemsById.get(line.stockItemId);
        // The foreign key makes this unreachable; skipping matches what the
        // inner join did.
        if (item !== undefined) paired.push({ ...line, item });
      }
      // SQLite's BINARY collation: code-unit order, so "A10" before "B2" and
      // every capital before any lower case. Not localeCompare.
      paired.sort((a, b) =>
        a.item.shelfNumber < b.item.shelfNumber
          ? -1
          : a.item.shelfNumber > b.item.shelfNumber
            ? 1
            : 0,
      );

      const byParcel = new Map<string, (ParcelLine & { item: StockItem })[]>();
      for (const row of paired) {
        const existing = byParcel.get(row.parcelId) ?? [];
        existing.push(row);
        byParcel.set(row.parcelId, existing);
      }

      return parcelRows.map((parcel) => ({
        parcel,
        lines: byParcel.get(parcel.id) ?? [],
      }));
    },

    /**
     * What a whole pick list asks for, per stock item, **in one query**.
     *
     * Aggregated in SQLite rather than by summing `listParcelsWithLines` in
     * TypeScript: the totals are all this screen wants, and the other method
     * carries every parcel and a stock item row per line back to get them.
     *
     * **Cancelled parcels are left out**, on the same grounds as printing
     * leaves them off: the household is not coming, so nothing is picked for
     * them and nothing they were going to get is owed by the warehouse.
     *
     * `lowestQuantity` travels with the total so the caller can refuse a list
     * that still holds a `NEEDS_ATTENTION_QUANTITY`. `-1` is not a quantity,
     * and inside a `SUM` it does not look like one either — it quietly takes
     * one off the figure the warehouse is being told to expect.
     */
    async sumRequiredByItem(pickListId: string): Promise<RequiredQuantity[]> {
      const rows = await db
        .select({
          stockItemId: parcelLines.stockItemId,
          required: sum(parcelLines.quantity),
          lowest: min(parcelLines.quantity),
        })
        .from(parcelLines)
        .innerJoin(parcels, eq(parcels.id, parcelLines.parcelId))
        .where(and(eq(parcels.pickListId, pickListId), ne(parcels.attendance, 'cancelled')))
        .groupBy(parcelLines.stockItemId);

      return rows.map((row) => ({
        stockItemId: row.stockItemId,
        // `SUM` comes back as a string from D1; `MIN` keeps the column's type.
        requiredQuantity: Number(row.required ?? 0),
        lowestQuantity: row.lowest ?? 0,
      }));
    },

    /**
     * What every session still to come, within a date window, is going to
     * need — `INITIAL_SPEC1.txt`, `#Stock requirement report`.
     *
     * Deliberately not `sumRequiredByItem` widened with a date filter: that
     * method's `lowestQuantity` exists so the caller can *refuse* a `-1`, and
     * this report does the opposite — a `-1` is filtered out of the sum with
     * `ne`, the same as any other cross-session total, because a total across
     * several mostly-unpicked sessions cannot wait for every parcel on all
     * of them to be reviewed. There is accordingly no review gate here at all,
     * unlike the per-session comparison.
     *
     * **A nested `IN`, not a four-table join written the other way round.**
     * Starting the join at `parcel_lines` and walking up to `sessions` reads
     * every `parcel_lines` row the food bank has ever written on every call,
     * because D1 keeps no planner statistics and SQLite will not reorder the
     * join to notice how few sessions actually qualify — verified against a
     * seeded copy of this schema at three years' volume (~780k `parcel_lines`
     * rows), where that shape cost roughly 34x the rows read of this one for
     * an identical result. The subquery finds qualifying pick lists by
     * filtering `sessions`/`pick_lists` — tables that grow by one row a
     * session, not by one row per household per item — and the outer query
     * reads only those pick lists' `parcel_lines`, via `parcels.pick_list_id`,
     * the leading column of an existing composite index.
     *
     * **This is one SQL statement with a fixed number of bound parameters,
     * not an `inArray` built from ids fetched into TypeScript first.** A
     * session still *overdue* for confirmation is always a handful, but that
     * is not what bounds this query: every session that has not happened yet
     * is equally "not confirmed" — confirming only ever happens afterwards —
     * so a forward-looking `upToDate` (which is exactly what an admin
     * planning ahead is expected to pass) can easily cover more than the
     * ~100-bound-parameter ceiling `inArray(column, idsFetchedEarlier)` would
     * hit. `referrals.repository.ts`'s `listAttendanceForRepeatReferrals` hit
     * the same trap once already — see its comment. A subquery has none of
     * that ceiling, however many sessions qualify.
     *
     * `fromDate` is the floor the service computes (the start of the current
     * week) — a deliberate scope, not a performance necessity by itself: it
     * keeps the report to sessions still being planned for, so a session
     * somebody forgot to confirm years ago does not sit in the total forever.
     */
    async sumRequiredUpTo(
      fromDate: string,
      upToDate: string,
    ): Promise<{ stockItemId: string; requiredQuantity: number }[]> {
      const openPickLists = db
        .select({ id: pickLists.id })
        .from(pickLists)
        .innerJoin(sessions, eq(sessions.id, pickLists.sessionId))
        .where(
          and(
            ne(sessions.status, 'confirmed'),
            gte(sessions.sessionDate, fromDate),
            lte(sessions.sessionDate, upToDate),
          ),
        );

      const rows = await db
        .select({
          stockItemId: parcelLines.stockItemId,
          required: sum(parcelLines.quantity),
        })
        .from(parcelLines)
        .innerJoin(parcels, eq(parcels.id, parcelLines.parcelId))
        .where(
          and(
            inArray(parcels.pickListId, openPickLists),
            ne(parcels.attendance, 'cancelled'),
            ne(parcelLines.quantity, NEEDS_ATTENTION_QUANTITY),
          ),
        )
        .groupBy(parcelLines.stockItemId);

      return rows.map((row) => ({
        stockItemId: row.stockItemId,
        // `SUM` comes back as a string from D1.
        requiredQuantity: Number(row.required ?? 0),
      }));
    },

    /**
     * What earlier sessions the same day are still going to take off the
     * shelves — the back-to-back part of the per-session comparison,
     * `INITIAL_SPEC1.txt`, the paragraph beginning "Sometimes - over
     * Christmas".
     *
     * Only `pending` parcels: an attended one has already issued its stock
     * into the ledger, so counting it would count it twice; a no-show's
     * movements were deleted; a cancelled one is not picked. A `-1` is left
     * out with `ne` rather than refused — these sessions are not gated on
     * review, and the figure is a prompt to look at the shelf, not a count.
     *
     * `startTime` is compared as text: it is validated `HH:MM` on the way in,
     * so string order is time order. Strictly earlier — a session at the same
     * time runs alongside, not before. Same nested-`IN` shape as
     * `sumRequiredUpTo`, for the same reason.
     */
    async sumPendingEarlierSameDay(
      sessionDate: string,
      startTime: string,
    ): Promise<{ stockItemId: string; requiredQuantity: number }[]> {
      const earlierPickLists = db
        .select({ id: pickLists.id })
        .from(pickLists)
        .innerJoin(sessions, eq(sessions.id, pickLists.sessionId))
        .where(
          and(
            eq(sessions.sessionDate, sessionDate),
            lt(sessions.startTime, startTime),
            ne(sessions.status, 'cancelled'),
          ),
        );

      const rows = await db
        .select({
          stockItemId: parcelLines.stockItemId,
          required: sum(parcelLines.quantity),
        })
        .from(parcelLines)
        .innerJoin(parcels, eq(parcels.id, parcelLines.parcelId))
        .where(
          and(
            inArray(parcels.pickListId, earlierPickLists),
            eq(parcels.attendance, 'pending'),
            ne(parcelLines.quantity, NEEDS_ATTENTION_QUANTITY),
          ),
        )
        .groupBy(parcelLines.stockItemId);

      return rows.map((row) => ({
        stockItemId: row.stockItemId,
        // `SUM` comes back as a string from D1.
        requiredQuantity: Number(row.required ?? 0),
      }));
    },

    /** A parcel's lines, for the stock movement when attendance is recorded. */
    async listLinesFor(parcelId: string): Promise<ParcelLine[]> {
      return db.select().from(parcelLines).where(eq(parcelLines.parcelId, parcelId));
    },

    async findLine(parcelId: string, stockItemId: string): Promise<ParcelLine | undefined> {
      const rows = await db
        .select()
        .from(parcelLines)
        .where(and(eq(parcelLines.parcelId, parcelId), eq(parcelLines.stockItemId, stockItemId)))
        .limit(1);
      return expectAtMostOne(rows);
    },

    async upsertLine(value: NewParcelLine): Promise<void> {
      await db
        .insert(parcelLines)
        .values(value)
        .onConflictDoUpdate({
          target: [parcelLines.parcelId, parcelLines.stockItemId],
          set: { quantity: value.quantity, updatedAt: value.updatedAt },
        });
    },

    async deleteLine(parcelId: string, stockItemId: string): Promise<void> {
      await db
        .delete(parcelLines)
        .where(and(eq(parcelLines.parcelId, parcelId), eq(parcelLines.stockItemId, stockItemId)));
    },

    async updatePickList(id: string, patch: Patch<NewPickList>): Promise<PickList | undefined> {
      const rows = await db.update(pickLists).set(patch).where(eq(pickLists.id, id)).returning();
      return expectAtMostOne(rows);
    },

    async updateParcel(
      id: string,
      patch: Patch<typeof parcels.$inferInsert>,
    ): Promise<Parcel | undefined> {
      const rows = await db.update(parcels).set(patch).where(eq(parcels.id, id)).returning();
      return expectAtMostOne(rows);
    },

    /**
     * Marks every parcel of a cancelled referral as cancelled.
     *
     * A **Drizzle** builder rather than a raw D1 statement, unlike the
     * generation builders below: this one is composed into the referrals
     * service's `db.batch()`, and Drizzle's batch refuses anything that is not
     * its own query builder.
     *
     * **Only from `pending`, and the condition travels with the write.** There
     * is no transaction to make read-then-write safe, and an outcome already
     * recorded is not a household still to come: a parcel marked `attended`
     * moved stock, and overwriting that would leave `parcel_issued` rows
     * belonging to a parcel that no longer says anybody was fed. The lines, the
     * note and the pick number are untouched — the parcel is the record of what
     * was picked that morning, not a row to tidy up.
     */
    buildCancelParcelsFor(referralId: string, at: string) {
      return db
        .update(parcels)
        .set({ attendance: 'cancelled', updatedAt: at })
        .where(and(eq(parcels.referralId, referralId), eq(parcels.attendance, 'pending')));
    },

    /**
     * Every parcel picked for one referral, across every pick list. A referral
     * can hold more than one: before moving deleted the old parcel, a move
     * after generation left one behind on each list.
     *
     * Read by `move` to refuse a transfer once an outcome has been recorded.
     */
    async listParcelsForReferral(referralId: string): Promise<Parcel[]> {
      return db.select().from(parcels).where(eq(parcels.referralId, referralId));
    },

    /**
     * Moving a referral to another session deletes the parcel picked for it on
     * the session it is leaving — `INITIAL_SPEC1.txt`, `#Referral maintenance`.
     * The household is being fed on a different day and will be picked for
     * again there; the parcel it leaves behind was never handed to anybody and
     * would otherwise sit on the old list as somebody still to come.
     *
     * **Scoped by referral, not by session, and that is wider than the sentence
     * above.** It clears *every* pending parcel the referral holds, on any pick
     * list. Going forward there is only ever the one, because each move clears
     * as it goes — but a referral moved before this rule existed left a parcel
     * behind on each list it passed through, and those are all equally stale:
     * the referral is on one session, so a pending parcel anywhere else is for
     * a day this household is not coming. Scoping to the session being left
     * would leave those sitting there forever. The cost of the wider sweep is
     * that moving *onto* a session where such a leftover exists deletes it too
     * and generation makes a fresh one, losing that parcel's preference lines
     * and note — acceptable, because it can only happen to a parcel that was
     * already orphaned, and the list is reconciled rather than lost.
     *
     * **This is not a third stock-ledger delete.** The ledger's two deletes
     * (a stock take, and taking an attendance outcome back) are untouched: this
     * deletes `parcels` rows, and only ones that never moved stock. Lines go
     * with it — `parcel_lines.parcel_id` is `ON DELETE CASCADE`.
     *
     * **`attendance = 'pending'` travels in the `WHERE`, and that is what makes
     * it safe.** `move` reads the parcels first to produce a clean `409`, but
     * D1 has no interactive transaction, so between that read and this write an
     * outcome could be recorded. Conditioning the delete means the race loses
     * quietly — a parcel whose stock has moved cannot be deleted here, so no
     * `stock_ledger` row is ever orphaned. `stock_ledger.parcel_id` carries no
     * foreign key, so an orphan would be silent rather than refused.
     */
    buildDeletePendingParcelsFor(referralId: string) {
      return db
        .delete(parcels)
        .where(and(eq(parcels.referralId, referralId), eq(parcels.attendance, 'pending')));
    },

    async highestPickNumber(pickListId: string): Promise<number> {
      const rows = await db
        .select({ highest: sql<number | null>`MAX(${parcels.pickNumber})` })
        .from(parcels)
        .where(eq(parcels.pickListId, pickListId));
      return rows[0]?.highest ?? 0;
    },

    // ---- Statement builders for generation ----
    //
    // These return **raw D1 prepared statements**, not Drizzle query builders,
    // and are run through `db.$client.batch()`. Two reasons:
    //
    // 1. D1 allows 100 bound parameters per statement, so a multi-row
    //    `INSERT ... VALUES` blows up at about 8 parcels. Binding the whole
    //    set as a single JSON value and expanding it with SQLite's `json_each`
    //    is one statement with one parameter, whatever the count. Drizzle has
    //    no builder for that.
    // 2. Drizzle's `db.batch()` only accepts its own query builders — a raw
    //    `db.run(sql)` is not a batchable item and fails at runtime.
    //
    // This is the one place worth stepping outside Drizzle, and it is covered
    // by integration tests against real D1.

    buildInsertPickList(value: NewPickList): D1PreparedStatement {
      return db.$client
        .prepare(
          `INSERT INTO pick_lists
             (id, session_id, status, generated_at, generated_by_user_id,
              first_printed_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          value.id,
          value.sessionId,
          value.status ?? 'draft',
          value.generatedAt,
          value.generatedByUserId ?? null,
          value.firstPrintedAt ?? null,
          value.createdAt,
          value.updatedAt,
        );
    },

    /** ~25 parcels in one statement with one bound parameter. */
    buildInsertParcels(rows: readonly NewParcel[]): D1PreparedStatement {
      return db.$client
        .prepare(
          `INSERT INTO parcels
             (id, pick_list_id, referral_id, pick_number, adults, children,
              attendance, notes, created_at, updated_at)
           SELECT
             json_extract(value, '$.id'),
             json_extract(value, '$.pickListId'),
             json_extract(value, '$.referralId'),
             json_extract(value, '$.pickNumber'),
             json_extract(value, '$.adults'),
             json_extract(value, '$.children'),
             'pending',
             json_extract(value, '$.notes'),
             json_extract(value, '$.createdAt'),
             json_extract(value, '$.updatedAt')
           FROM json_each(?)`,
        )
        .bind(JSON.stringify(rows));
    },

    /**
     * Issues a parcel: one negative ledger row per line, in a single statement.
     *
     * **This is the write the whole stock design exists to protect.** The
     * partial unique index on
     * `(parcel_id, stock_item_id, movement_type)` means a second attempt for
     * the same parcel violates the constraint rather than moving stock twice —
     * which is the failure nobody notices until a stock take will not
     * reconcile.
     *
     * There is no matching un-issue: an outcome, once recorded, is final, and
     * a mistake is put right through an audited stock adjustment.
     */
    buildParcelIssue(input: {
      parcelId: string;
      sessionId: string;
      actorUserId: string | null;
      occurredAt: string;
      lines: readonly { id: string; stockItemId: string; quantity: number }[];
    }): D1PreparedStatement {
      const rows = input.lines.map((line) => ({
        id: crypto.randomUUID(),
        stockItemId: line.stockItemId,
        quantityDelta: -line.quantity,
      }));

      return db.$client
        .prepare(
          `INSERT INTO stock_ledger
             (id, stock_item_id, quantity_delta, movement_type, parcel_id, session_id,
              actor_user_id, occurred_at, created_at)
           SELECT
             json_extract(value, '$.id'),
             json_extract(value, '$.stockItemId'),
             json_extract(value, '$.quantityDelta'),
             'parcel_issued', ?2, ?3, ?4, ?5, ?5
           FROM json_each(?1)
           WHERE EXISTS (
             SELECT 1 FROM parcels
              WHERE parcels.id = ?2 AND parcels.attendance <> 'cancelled'
           )`,
        )
        .bind(
          JSON.stringify(rows),
          input.parcelId,
          input.sessionId,
          input.actorUserId,
          input.occurredAt,
        );
    },

    /**
     * Takes a parcel back: removes every movement it wrote.
     *
     * This is what makes a mis-tapped outcome fixable now that there is no
     * hand correction to fix it with. It is safe to run when there is nothing
     * to delete, which is what makes flipping an outcome idempotent without a
     * guard — unlike issuing, which needs the unique index.
     *
     * Scoped to one `parcel_id`, and that scoping is the whole safety story:
     * this is one of only two statements in the system that delete ledger
     * rows, and a wrong `WHERE` here silently loses stock that really went out.
     */
    buildDeleteParcelIssue(parcelId: string): D1PreparedStatement {
      return db.$client.prepare(`DELETE FROM stock_ledger WHERE parcel_id = ?1`).bind(parcelId);
    },

    /**
     * Records an outcome — **never onto a cancelled parcel.**
     *
     * The condition travels with the write because `record` cannot hold one.
     * It reads the parcel, then makes three more round trips before it commits,
     * and a referral cancelled inside that window would otherwise be overwritten
     * back to `attended` by a request that read `pending` before the
     * cancellation landed. The service's own `cancelled` check catches the
     * cancellation it can see; this catches the one that arrives afterwards.
     *
     * `<> 'cancelled'` rather than `= 'pending'`: this same statement is how an
     * outcome is taken back, so it must still move `attended` to `no_show` and
     * back. **`buildParcelIssue` carries the matching condition**, so when this
     * matches nothing the ledger insert beside it in the batch inserts nothing
     * either — the pair no-ops together rather than issuing stock for a parcel
     * whose attendance was refused. Zero rows changed is the signal `record`
     * reads to tell the caller it lost the race.
     */
    buildSetAttendance(input: {
      parcelId: string;
      attendance: 'attended' | 'no_show';
      actorUserId: string | null;
      at: string;
    }): D1PreparedStatement {
      return db.$client
        .prepare(
          `UPDATE parcels
              SET attendance = ?2,
                  attendance_recorded_at = ?3,
                  attendance_recorded_by_user_id = ?4,
                  updated_at = ?3
            WHERE id = ?1 AND attendance <> 'cancelled'`,
        )
        .bind(input.parcelId, input.attendance, input.at, input.actorUserId);
    },

    /** ~250 lines in one statement with one bound parameter. */
    buildInsertParcelLines(rows: readonly NewParcelLine[]): D1PreparedStatement {
      return db.$client
        .prepare(
          `INSERT INTO parcel_lines
             (id, parcel_id, stock_item_id, quantity, created_at, updated_at)
           SELECT
             json_extract(value, '$.id'),
             json_extract(value, '$.parcelId'),
             json_extract(value, '$.stockItemId'),
             json_extract(value, '$.quantity'),
             json_extract(value, '$.createdAt'),
             json_extract(value, '$.updatedAt')
           FROM json_each(?)`,
        )
        .bind(JSON.stringify(rows));
    },
  };
}

type NewParcel = typeof parcels.$inferInsert;

export type PickListsRepository = ReturnType<typeof createPickListsRepository>;

import { Hono, type Context } from 'hono';
import { UnauthorizedError } from '../../core/errors.ts';
import type { Actor } from '../../core/actor.ts';
import { requireAuth, requireRole } from '../../http/middleware/require-auth.ts';
import { parseJsonBody, parseOptionalJsonBody, parseOrThrow } from '../../http/validate.ts';
import { createConfigurationReleasesRepository } from '../configuration-releases/configuration-releases.repository.ts';
import { createConfigurationReleasesService } from '../configuration-releases/configuration-releases.service.ts';
import { REFERRAL_LIST_PAGE_SIZE } from '../../config/constants.ts';
import type { AppEnv } from '../../http/types.ts';
import { createPickListsRepository } from '../pick-lists/pick-lists.repository.ts';
import { createReferrersRepository } from '../referrers/referrers.repository.ts';
import { createReferrersService } from '../referrers/referrers.service.ts';
import { createSessionsRepository } from '../sessions/sessions.repository.ts';
import { createVoucherConfigRepository } from '../voucher-config/voucher-config.repository.ts';
import type { Referral } from '../../db/schema/referrals.ts';
import { createReferralsRepository } from './referrals.repository.ts';
import { createReferralsService, type ReferralsService } from './referrals.service.ts';
import {
  toReferralDetailsResponse,
  toModelSummaryResponse,
  toReferralResponse,
  toReferralSearchResponse,
  toRepeatReferralListResponse,
  toRepeatReferralSummary,
  type ListenerSheetHousehold,
  type ReferralDetailsResponse,
  type ReferralListResponse,
  type ModelSummaryResponse,
  type ReferralResponse,
  type ReferralSearchResponse,
  type RepeatReferralSummaryResponse,
  type RepeatReferralListResponse,
} from './referrals.mapper.ts';
import {
  acceptReferralSchema,
  cancelReferralSchema,
  copyReferralSchema,
  reReferralSchema,
  firstTimeReviewSchema,
  referralAdminAmendSchema,
  referralCheckQuerySchema,
  referralListQuerySchema,
  referralSearchSchema,
  rejectReferralSchema,
  repeatReferralsQuerySchema,
} from './referrals.schema.ts';
import { createRulesRepository } from '../rules/rules.repository.ts';
import { createRulesService } from '../rules/rules.service.ts';

/**
 * Reads are open to any account — a team lead needs the list to run a session,
 * and the mapper withholds the reason and the review comment from them. Writes,
 * including the review decision, are admin-only.
 */
export function referralRoutes(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const readers = [requireAuth, requireRole('admin', 'team_lead')] as const;
  const admins = [requireAuth, requireRole('admin')] as const;

  routes.get('/referrals', ...readers, async (c) => {
    const query = parseOrThrow(referralListQuerySchema, {
      sessionId: c.req.query('sessionId'),
      status: c.req.query('status'),
    });

    const actor = actorOf(c);
    const referrals = await serviceFor(c).listReferrals(query, actor);

    // No `includeAdminInfo`: the administrators' note belongs on the referral
    // an administrator has open, not on every row of a list. See
    // `ReferralResponseOptions`.
    return c.json<{ referrals: ReferralResponse[] }>({
      referrals: referrals.map((referral) => toReferralResponse(referral, actor)),
    });
  });

  /**
   * The paginated "Check referrals" screen — a second view of the same
   * underlying list, not a replacement for `GET /referrals` above. That
   * plain, unbounded list is also used to run a session (the Client List,
   * the Run Sheet's `householdsOnSession` and the listener sheet all need
   * *every* referral on a session, not a bounded, attention-ordered or
   * aged-off page of one) and by the extract, so it keeps its original
   * shape. This route exists because that shape is wrong for an
   * administrator paging through every referral the food bank holds — see
   * `INITIAL_SPEC1.txt`, `#Checking referrals`.
   */
  routes.get('/referrals/check', ...readers, async (c) => {
    const query = parseOrThrow(referralCheckQuerySchema, {
      sessionId: c.req.query('sessionId'),
      status: c.req.query('status'),
      page: c.req.query('page'),
    });

    const actor = actorOf(c);
    const { referrals, totalCount } = await serviceFor(c).listReferralsPage(
      { sessionId: query.sessionId, status: query.status },
      query.page,
      actor,
    );

    // No `includeAdminInfo`, for the same reason as the plain list above.
    return c.json<ReferralListResponse>({
      referrals: referrals.map((referral) => toReferralResponse(referral, actor)),
      page: query.page,
      pageSize: REFERRAL_LIST_PAGE_SIZE,
      totalCount,
    });
  });

  /**
   * The listener sheet: one sheet for the session, every household on it.
   *
   * Session-scoped rather than under `/referrals` because it is a thing handed
   * to a volunteer on the day, not a view of the referral list. Open to a team
   * leader, and **the only place a team leader is given the reason for
   * referral** — see `toListenerSheetHousehold` for what that costs and why it
   * is narrow.
   *
   * Refused with `409 NEW_CLIENTS_ASSIGNED` if any household coming to the
   * session has not been picked for yet — see `listenerSheet` in the service.
   */
  routes.get('/sessions/:sessionId/listener-sheet', ...readers, async (c) => {
    const sessionId = c.req.param('sessionId');
    const households = await serviceFor(c).listenerSheet(sessionId, actorOf(c));

    return c.json<{ sessionId: string; households: ListenerSheetHousehold[] }>({
      sessionId,
      households,
    });
  });

  /**
   * The referral-details list behind the Run Sheet: everybody on a session
   * the team needs to be able to ring, for a team leader to print. `INITIAL_SPEC1.txt`,
   * `#Reviewing a referral`, the team-leader paragraph.
   *
   * Session-scoped and open to `readers` for the same reason the listener
   * sheet is — see `toReferralDetailsHousehold` for what it carries and
   * withholds, and why deliveries are included here when the listener sheet
   * leaves them off.
   */
  routes.get('/sessions/:sessionId/referral-details', ...readers, async (c) => {
    const { session, referrals, pickNumberByReferral, voucher, modelParcelNameByReferral } =
      await serviceFor(c).referralDetails(c.req.param('sessionId'), actorOf(c));

    return c.json<ReferralDetailsResponse>(
      toReferralDetailsResponse(
        session,
        referrals,
        pickNumberByReferral,
        voucher,
        modelParcelNameByReferral,
      ),
    );
  });

  /**
   * Which model parcel the current household grid gives each household on a
   * session, for the team leader's model summary — the only grid answer a
   * team leader is given. See `modelSummary` in the service and
   * `ModelSummaryHousehold` for what it withholds.
   */
  routes.get('/sessions/:sessionId/model-summary', ...readers, async (c) => {
    const { session, households } = await serviceFor(c).modelSummary(
      c.req.param('sessionId'),
      actorOf(c),
    );

    return c.json<ModelSummaryResponse>(toModelSummaryResponse(session.id, households));
  });

  routes.get('/referrals/:id', ...readers, async (c) => {
    const actor = actorOf(c);
    const service = serviceFor(c);
    const referral = await service.viewReferral(c.req.param('id'), actor);

    // Admin only, and only then: a team lead's read costs no extra query.
    const repeatReferrals =
      actor.role === 'admin'
        ? toRepeatReferralSummary(await service.repeatReferralSummary(referral))
        : undefined;

    return c.json(await oneReferral(service, referral, actor, repeatReferrals));
  });

  /**
   * The button behind the summary above: this household's referrals from the
   * last fifteen months, each shown in full — capped at the fifty most recent,
   * while `count` stays the true total.
   *
   * Admin only, and more sensitive than the summary — it carries another
   * household's name, address, phone number and date of birth, which is why
   * it is its own route rather than a field on the one above. Nothing fetches
   * it until an administrator presses the button.
   *
   * `?excludePostcode=true` is the review screen's `Exclude postcode
   * matches` checkbox: when set, both `count` and `matches` are recalculated
   * on date of birth and phone number only. See `listRepeatReferralsFor` for
   * how.
   */
  routes.get('/referrals/:id/repeat-referrals', ...admins, async (c) => {
    const { excludePostcode } = parseOrThrow(repeatReferralsQuerySchema, {
      excludePostcode: c.req.query('excludePostcode'),
    });
    const result = await serviceFor(c).listRepeatReferralsFor(c.req.param('id'), excludePostcode);
    return c.json<RepeatReferralListResponse>(toRepeatReferralListResponse(result));
  });

  /**
   * The administrators' own lookup: find a referral by postcode, phone
   * number and/or date of birth when somebody rings in. `INITIAL_SPEC1.txt`,
   * `#Searching for a referral`.
   *
   * **A JSON body, deliberately not query parameters** — a postcode or phone
   * number belongs in neither a URL, an access log nor a referrer header,
   * and a query string is all three. See `.claude/rules/pii-security.md`.
   *
   * Reaches every referral the food bank still holds details for, cancelled
   * and rejected included — unlike the repeat-referral list above, which
   * exists to catch a household still being fed. See `referralSearchSchema`
   * and `referralSearchPredicate` for the rest of how it differs.
   */
  routes.post('/referrals/search', ...admins, async (c) => {
    const input = await parseJsonBody(c, referralSearchSchema);
    const result = await serviceFor(c).searchReferrals(input);
    return c.json<ReferralSearchResponse>(toReferralSearchResponse(result));
  });

  routes.patch('/referrals/:id', ...admins, async (c) => {
    const service = serviceFor(c);
    const actor = actorOf(c);

    const { sessionId, acknowledgeOverCapacity, ...amendment } = await parseJsonBody(
      c,
      referralAdminAmendSchema,
    );

    let referral = await service.getReferral(c.req.param('id'));
    if (sessionId !== undefined) {
      referral = await service.move(referral, sessionId, acknowledgeOverCapacity, actor);
    }
    if (Object.keys(amendment).length > 0) {
      referral = await service.applyAmendment(referral, amendment, {
        kind: 'user',
        userId: actor.userId,
      });
    }

    return c.json(await oneReferral(service, referral, actor));
  });

  /**
   * Copying a referral that came to nothing onto a later session, so the
   * household can be given another chance. `INITIAL_SPEC1.txt`,
   * `#Copying a referral`.
   *
   * **Admin-only, which is why it is a route of its own.** The public
   * `POST /public/referrals` is the only other way a referral is created, and
   * it is unauthenticated and Turnstile-guarded because anybody may reach it.
   * Nothing here is submitted by a member of the public: the household's
   * details come off the original and the only thing the caller chooses is the
   * session.
   *
   * `201` with the copy, not the original — the original is untouched, and the
   * client navigates to what it has just made.
   */
  routes.post('/referrals/:id/copy', ...admins, async (c) => {
    const { sessionId, acknowledgeOverCapacity } = await parseJsonBody(c, copyReferralSchema);
    const actor = actorOf(c);
    const service = serviceFor(c);

    const original = await service.getReferral(c.req.param('id'));
    const copy = await service.copy(original, sessionId, acknowledgeOverCapacity, actor);

    return c.json(await oneReferral(service, copy, actor), 201);
  });

  /**
   * A copy made on today's form, for a household whose referral was made
   * under an earlier release — `copy` refuses those with a `409`. `{id}` is
   * the referral being copied from, which decides eligibility and supplies the
   * referrer; the body is the administrator's completed form. `201` with the
   * new referral. See `reRefer` in the service.
   */
  routes.post('/referrals/:id/re-refer', ...admins, async (c) => {
    const input = await parseJsonBody(c, reReferralSchema);
    const actor = actorOf(c);
    const service = serviceFor(c);

    const source = await service.getReferral(c.req.param('id'));
    const created = await service.reRefer(source, input, actor);

    return c.json(await oneReferral(service, created, actor), 201);
  });

  /**
   * The two halves of deciding a referral that arrived from an unrecognised
   * address. Both refuse anything that is not waiting to be reviewed.
   *
   * Accepting takes an optional `authoriseReferrer`, which is the second accept
   * button: let this one through *and* add the referrer's address to the
   * authorised list so the next one is not held up. Rejecting does not, which
   * is why the two bodies have separate schemas rather than one with a field
   * that is meaningless on half of it.
   *
   * Written out rather than looped because `check:openapi` reads the routes
   * out of this file as text, and a route it cannot see is a route the contract
   * stops being checked against.
   */
  routes.post('/referrals/:id/accept', ...admins, async (c) => {
    const { comment, authoriseReferrer } = await parseOptionalJsonBody(c, acceptReferralSchema);
    const actor = actorOf(c);
    const service = serviceFor(c);
    const accepted = await service.review(
      c.req.param('id'),
      'active',
      comment ?? null,
      actor,
      authoriseReferrer,
    );

    return c.json(await oneReferral(service, accepted, actor));
  });

  routes.post('/referrals/:id/reject', ...admins, async (c) => {
    const { comment } = await parseOptionalJsonBody(c, rejectReferralSchema);
    const actor = actorOf(c);
    const service = serviceFor(c);
    // No read first: the "still pending" guard is in the UPDATE itself, so a
    // read here would only add a query and a race window. See the service.
    const rejected = await service.review(c.req.param('id'), 'rejected', comment ?? null, actor);

    return c.json(await oneReferral(service, rejected, actor));
  });

  /**
   * The administrator has read this referral through.
   *
   * A separate pass from accepting one: every referral is meant to be read,
   * including the ones nothing held up, and this is what makes "which has
   * nobody looked at yet?" answerable. Only an `active` referral can be marked;
   * the guard is in the statement, as it is for the decision above.
   */
  routes.post('/referrals/:id/review', ...admins, async (c) => {
    const actor = actorOf(c);
    const service = serviceFor(c);
    const reviewed = await service.markReviewed(c.req.param('id'), actor);
    return c.json(await oneReferral(service, reviewed, actor));
  });

  /**
   * The dedicated first-time review screen's Save action —
   * `INITIAL_SPEC1.txt`, `#Christmas voucher and first-time selection`. The
   * candidate previous-session dates come from the unchanged
   * `GET /referrals/{id}/repeat-referrals`; this route only stores the
   * client's choice.
   */
  routes.post('/referrals/:id/first-time-review', ...admins, async (c) => {
    const actor = actorOf(c);
    const service = serviceFor(c);
    const { previousSessionDate } = await parseJsonBody(c, firstTimeReviewSchema);
    const updated = await service.setFirstTimeReview(
      c.req.param('id'),
      previousSessionDate === undefined ? { noPreviousReferral: true } : { previousSessionDate },
      actor,
    );

    return c.json(await oneReferral(service, updated, actor));
  });

  routes.post('/referrals/:id/cancel', ...admins, async (c) => {
    const service = serviceFor(c);
    const actor = actorOf(c);

    const { adminInfo } = await parseOptionalJsonBody(c, cancelReferralSchema);
    const referral = await service.getReferral(c.req.param('id'));
    const cancelled = await service.cancel(referral, adminInfo, {
      kind: 'user',
      userId: actor.userId,
    });

    return c.json(await oneReferral(service, cancelled, actor));
  });

  return routes;
}

/**
 * Every response carrying **one** referral, assembled the same way.
 *
 * The referral list deliberately does not come through here: it withholds the
 * administrators' note, and it does not pay for the outcome query — see
 * `ReferralResponse.outcome` and `ReferralResponseOptions.includeAdminInfo`.
 * One helper rather than six copies, so a route added later cannot quietly
 * ship a referral without what became of the household on it.
 */
async function oneReferral(
  service: ReferralsService,
  referral: Referral,
  actor: Actor,
  repeatReferrals?: RepeatReferralSummaryResponse,
): Promise<ReferralResponse> {
  return toReferralResponse(referral, actor, {
    outcome: await service.outcomeFor(referral.id),
    includeAdminInfo: true,
    ...(repeatReferrals === undefined ? {} : { repeatReferrals }),
  });
}

function actorOf(c: Context<AppEnv>): Actor {
  const actor = c.get('actor');
  if (actor === undefined) {
    throw new UnauthorizedError('Authentication required');
  }
  return actor;
}

function serviceFor(c: Context<AppEnv>) {
  const db = c.get('db');
  const clock = c.get('clock');
  const referrers = createReferrersRepository(db);

  return createReferralsService({
    db,
    clock,
    logger: c.get('logger'),
    repository: createReferralsRepository(db),
    sessions: createSessionsRepository(db),
    referrers,
    referrersService: createReferrersService({ repository: referrers, clock }),
    pickLists: createPickListsRepository(db),
    voucherConfig: createVoucherConfigRepository(db),
    releases: createConfigurationReleasesService({
      db,
      clock,
      repository: createConfigurationReleasesRepository(db),
    }),
    householdGrid: createRulesService({ repository: createRulesRepository(db), clock }),
  });
}

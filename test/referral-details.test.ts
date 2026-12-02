import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { fixedClock } from '../src/core/clock.ts';
import { createDatabase } from '../src/db/client.ts';
import { parcelLines, parcels, pickLists } from '../src/db/schema/pick-lists.ts';
import { auditEvents, referrals } from '../src/db/schema/referrals.ts';
import { authorisedReferrers, referralReasons } from '../src/db/schema/referrers.ts';
import { modelParcels, parcelGrid } from '../src/db/schema/rules.ts';
import { recurringSessions, sessions } from '../src/db/schema/sessions.ts';
import { stockItems, stockLedger } from '../src/db/schema/stock.ts';
import { refreshTokens, users } from '../src/db/schema/users.ts';
import { voucherConfig } from '../src/db/schema/voucher-config.ts';
import { type ParcelGrid } from '../src/modules/rules/engine.ts';
import { authHeaders, buildTestApp, devLogin, type TestApp } from './helpers/app.ts';
import {
  BASELINE_FORM_ID,
  setUpReferralWorld,
  submitReferral,
  UNKNOWN_REFERRER,
  type ReferralWorld,
} from './helpers/referral-fixtures.ts';
import {
  generatePickList,
  gridOf,
  reviewEveryParcel,
  saveGrid,
  setUpPickingWorld,
  type PickingWorld,
} from './helpers/picking-fixtures.ts';

/**
 * `GET /sessions/{sessionId}/referral-details` — the contact list for the
 * day. `INITIAL_SPEC1.txt`, `#Reviewing a referral`, the team-leader
 * paragraph; `API.md`, "5h. Session referral details".
 *
 * A wider read than the listener sheet (address, postcode, phone, the
 * referrer's name, organisation and number) and deliberately open to a team
 * leader, so
 * these tests are as much about the contrast with the listener sheet — what
 * it carries that the listener sheet does not, and what it withholds that
 * the listener sheet is the one place a team leader gets — as about the
 * endpoint on its own.
 */

const db = createDatabase(env.DB);
const NOW = '2026-08-04T09:00:00.000Z';

function json(token: string): Record<string, string> {
  return { ...authHeaders(token), 'content-type': 'application/json' };
}

let clientIpCounter = 0;
function nextClientIp(): string {
  clientIpCounter += 1;
  return `203.0.115.${String(clientIpCounter)}`;
}

interface ReferralDetailsHouseholdBody {
  readonly referralId: string;
  readonly refereeFirstName: string | null;
  readonly refereeSurname: string | null;
  readonly refereeAddress: string | null;
  readonly refereePostcode: string | null;
  readonly refereePhone: string | null;
  readonly referrerName: string | null;
  readonly referrerOrganisation: string;
  readonly referrerPhone: string | null;
  readonly pickNumber: number | null;
  readonly picklistAdmin: string | null;
  readonly answers: Record<string, unknown>;
  readonly formId: string | null;
  readonly voucherInstruction: 'provide_voucher' | 'already_received' | 'refer_to_admin' | null;
  readonly modelParcelName: string | null;
}

interface ReferralDetailsResponseBody {
  readonly sessionId: string;
  readonly sessionDate: string;
  readonly startTime: string;
  readonly location: string;
  readonly referrals: ReferralDetailsHouseholdBody[];
}

async function adminWorld(
  options: { deliveryCapacity?: number } = {},
): Promise<{ testApp: TestApp; token: string; world: ReferralWorld }> {
  const testApp = buildTestApp({ clock: fixedClock(NOW) });
  const { accessToken } = await devLogin(testApp, { email: 'admin@foodbank.org' });
  const world = await setUpReferralWorld(testApp, accessToken, options);
  return { testApp, token: accessToken, world };
}

async function readDetails(
  testApp: TestApp,
  token: string,
  sessionId: string,
): Promise<{ status: number; body: Partial<ReferralDetailsResponseBody> }> {
  const response = await testApp.request(`/api/v1/sessions/${sessionId}/referral-details`, {
    headers: authHeaders(token),
  });
  const body: Partial<ReferralDetailsResponseBody> = await response.json();
  return { status: response.status, body };
}

async function readListenerSheet(
  testApp: TestApp,
  token: string,
  sessionId: string,
): Promise<{ status: number; households: { referralId: string; pickNumber: number }[] }> {
  const response = await testApp.request(`/api/v1/sessions/${sessionId}/listener-sheet`, {
    headers: authHeaders(token),
  });
  const body: { households?: { referralId: string; pickNumber: number }[] } = await response.json();
  return { status: response.status, households: body.households ?? [] };
}

beforeEach(async () => {
  await db.delete(stockLedger);
  await db.delete(parcelLines);
  await db.delete(parcels);
  await db.delete(pickLists);
  await db.delete(parcelGrid);
  await db.delete(modelParcels);
  await db.delete(auditEvents);
  await db.delete(referrals);
  await db.delete(referralReasons);
  await db.delete(authorisedReferrers);
  await db.delete(stockItems);
  await db.delete(sessions);
  await db.delete(recurringSessions);
  await db.delete(refreshTokens);
  await db.delete(users);
  await db.delete(voucherConfig);
});

describe('GET /sessions/{sessionId}/referral-details — role access', () => {
  it('is open to an admin and a team lead, refused to a fuel administrator, and refused without a token', async () => {
    const { testApp, token, world } = await adminWorld();
    await submitReferral(testApp, world, {}, { clientIp: nextClientIp() });

    const admin = await readDetails(testApp, token, world.sessionId);
    expect(admin.status).toBe(200);

    const lead = buildTestApp({ clock: fixedClock(NOW) });
    const { accessToken: leadToken } = await devLogin(lead, {
      email: 'lead@foodbank.org',
      role: 'team_lead',
    });
    const leadResponse = await lead.request(
      `/api/v1/sessions/${world.sessionId}/referral-details`,
      {
        headers: authHeaders(leadToken),
      },
    );
    expect(leadResponse.status).toBe(200);

    // The referrer's organisation is on this list for a team lead as well as
    // an administrator — the point of it is that whoever is running the
    // session can see who has rung, and that is the team lead.
    // `INITIAL_SPEC1.txt`, `#Reviewing a referral`.
    const leadBody: Partial<ReferralDetailsResponseBody> = await leadResponse.json();
    expect(leadBody.referrals?.[0]?.referrerOrganisation).toBe('Guildford Borough Council');
    expect(admin.body.referrals?.[0]?.referrerOrganisation).toBe('Guildford Borough Council');

    const fuel = buildTestApp({ clock: fixedClock(NOW) });
    const { accessToken: fuelToken } = await devLogin(fuel, {
      email: 'fuel@foodbank.org',
      role: 'fuel_admin',
    });
    const fuelResponse = await fuel.request(
      `/api/v1/sessions/${world.sessionId}/referral-details`,
      {
        headers: authHeaders(fuelToken),
      },
    );
    expect(fuelResponse.status).toBe(403);

    const unauth = await testApp.request(`/api/v1/sessions/${world.sessionId}/referral-details`);
    expect(unauth.status).toBe(401);
  });
});

describe('the body carries the session and every household on it', () => {
  it('returns sessionId, sessionDate, startTime, location and the households', async () => {
    const { testApp, token, world } = await adminWorld();
    const { id } = await submitReferral(testApp, world, {}, { clientIp: nextClientIp() });

    const details = await readDetails(testApp, token, world.sessionId);

    expect(details.status).toBe(200);
    expect(details.body.sessionId).toBe(world.sessionId);
    expect(details.body.sessionDate).toBe('2026-08-11');
    expect(details.body.startTime).toBe('10:00');
    expect(details.body.location).toBe('Church Hall');
    expect(details.body.referrals?.map((referral) => referral.referralId)).toEqual([id]);
  });

  it('reports an unknown session as 404', async () => {
    const { testApp, token } = await adminWorld();

    const details = await readDetails(testApp, token, crypto.randomUUID());
    expect(details.status).toBe(404);
  });
});

describe('who is included', () => {
  it('includes pending_review, active and reviewed referrals, and excludes cancelled and rejected ones', async () => {
    const { testApp, token, world } = await adminWorld();

    const pending = await submitReferral(
      testApp,
      world,
      { ...UNKNOWN_REFERRER, refereeSurname: 'Pending' },
      { clientIp: nextClientIp() },
    );
    const active = await submitReferral(
      testApp,
      world,
      { refereeSurname: 'Active' },
      { clientIp: nextClientIp() },
    );
    const toBeReviewed = await submitReferral(
      testApp,
      world,
      { refereeSurname: 'Reviewed' },
      { clientIp: nextClientIp() },
    );
    const toBeCancelled = await submitReferral(
      testApp,
      world,
      { refereeSurname: 'Cancelled' },
      { clientIp: nextClientIp() },
    );
    const toBeRejected = await submitReferral(
      testApp,
      world,
      { ...UNKNOWN_REFERRER, refereeSurname: 'Rejected' },
      { clientIp: nextClientIp() },
    );

    await testApp.request(`/api/v1/referrals/${toBeReviewed.id}/review`, {
      method: 'POST',
      headers: json(token),
    });
    await testApp.request(`/api/v1/referrals/${toBeCancelled.id}/cancel`, {
      method: 'POST',
      headers: json(token),
    });
    await testApp.request(`/api/v1/referrals/${toBeRejected.id}/reject`, {
      method: 'POST',
      headers: json(token),
    });

    const details = await readDetails(testApp, token, world.sessionId);
    expect(details.body.referrals?.map((referral) => referral.referralId).sort()).toEqual(
      [pending.id, active.id, toBeReviewed.id].sort(),
    );
  });

  it('includes a delivery household — the deliberate difference from the listener sheet, which drops it', async () => {
    const testApp = buildTestApp({ clock: fixedClock(NOW) });
    const { accessToken: token } = await devLogin(testApp, { email: 'admin@foodbank.org' });
    const world: PickingWorld = await setUpPickingWorld(testApp, token, { deliveryCapacity: 1 });
    const collecting = await submitReferral(testApp, world, {}, { clientIp: nextClientIp() });
    const delivery = await submitReferral(
      testApp,
      world,
      { collectionMethod: 'delivery' },
      { clientIp: nextClientIp() },
    );
    // Both households need a pick number before the listener sheet will
    // produce anything at all.
    await generatePickList(testApp, token, world.sessionId);

    const details = await readDetails(testApp, token, world.sessionId);
    expect(details.body.referrals?.map((referral) => referral.referralId).sort()).toEqual(
      [collecting.id, delivery.id].sort(),
    );

    // The contrast, made visible in the same test: the listener sheet drops
    // the same delivery household.
    const sheet = await readListenerSheet(testApp, token, world.sessionId);
    expect(sheet.households.map((household) => household.referralId)).toEqual([collecting.id]);
  });

  it('is ordered by surname, then first name', async () => {
    const { testApp, token, world } = await adminWorld();
    await submitReferral(
      testApp,
      world,
      { refereeFirstName: 'Zack', refereeSurname: 'Robinson' },
      { clientIp: nextClientIp() },
    );
    await submitReferral(
      testApp,
      world,
      { refereeFirstName: 'Amy', refereeSurname: 'Ashworth' },
      { clientIp: nextClientIp() },
    );
    await submitReferral(
      testApp,
      world,
      { refereeFirstName: 'Amy', refereeSurname: 'Robinson' },
      { clientIp: nextClientIp() },
    );

    const details = await readDetails(testApp, token, world.sessionId);
    expect(details.body.referrals?.map((referral) => referral.refereeSurname)).toEqual([
      'Ashworth',
      'Robinson',
      'Robinson',
    ]);
    expect(
      details.body.referrals?.map(
        (referral) => `${referral.refereeSurname ?? ''} ${referral.refereeFirstName ?? ''}`,
      ),
    ).toEqual(['Ashworth Amy', 'Robinson Amy', 'Robinson Zack']);
  });
});

describe('pickNumber', () => {
  it('matches the number shown on the listener sheet once a pick list has been generated', async () => {
    const testApp = buildTestApp({ clock: fixedClock(NOW) });
    const { accessToken: token } = await devLogin(testApp, { email: 'admin@foodbank.org' });
    const world: PickingWorld = await setUpPickingWorld(testApp, token);
    const first = await submitReferral(
      testApp,
      world,
      { refereeSurname: 'Ashworth' },
      { clientIp: nextClientIp() },
    );
    const second = await submitReferral(
      testApp,
      world,
      { refereeSurname: 'Robinson' },
      { clientIp: nextClientIp() },
    );
    await generatePickList(testApp, token, world.sessionId);

    const details = await readDetails(testApp, token, world.sessionId);
    const sheet = await readListenerSheet(testApp, token, world.sessionId);

    const pickNumberOnSheet = new Map(
      sheet.households.map((household) => [household.referralId, household.pickNumber]),
    );
    expect(pickNumberOnSheet.size).toBe(2);
    for (const referral of details.body.referrals ?? []) {
      expect(referral.pickNumber).toBe(pickNumberOnSheet.get(referral.referralId));
    }
    // Not a vacuous cross-check: both households genuinely have a number.
    expect(
      details.body.referrals?.find((referral) => referral.referralId === first.id)?.pickNumber,
    ).toEqual(expect.any(Number));
    expect(
      details.body.referrals?.find((referral) => referral.referralId === second.id)?.pickNumber,
    ).toEqual(expect.any(Number));
  });

  it('is null when no pick list has been generated for the session yet', async () => {
    const { testApp, token, world } = await adminWorld();
    const { id } = await submitReferral(testApp, world, {}, { clientIp: nextClientIp() });

    const details = await readDetails(testApp, token, world.sessionId);

    expect(details.status).toBe(200);
    expect(
      details.body.referrals?.find((referral) => referral.referralId === id)?.pickNumber,
    ).toBeNull();
  });

  it('shows null for a household referred after the pick list was already generated', async () => {
    const testApp = buildTestApp({ clock: fixedClock(NOW) });
    const { accessToken: token } = await devLogin(testApp, { email: 'admin@foodbank.org' });
    const world: PickingWorld = await setUpPickingWorld(testApp, token);
    const early = await submitReferral(
      testApp,
      world,
      { refereeSurname: 'Ashworth' },
      { clientIp: nextClientIp() },
    );
    await generatePickList(testApp, token, world.sessionId);

    const late = await submitReferral(
      testApp,
      world,
      { refereeSurname: 'Robinson' },
      { clientIp: nextClientIp() },
    );

    const details = await readDetails(testApp, token, world.sessionId);
    const byId = new Map(
      (details.body.referrals ?? []).map((referral) => [referral.referralId, referral.pickNumber]),
    );
    expect(byId.get(early.id)).toEqual(expect.any(Number));
    expect(byId.get(late.id)).toBeNull();
  });
});

/**
 * Identical lookup to `ModelSummaryHousehold.modelParcelName` — see
 * `test/model-summary.test.ts`. Settled by Pete, 2026-12-02: the Run Sheet
 * needs it too, `INITIAL_SPEC1.txt`, `#Model parcels and the household grid`.
 */
describe('modelParcelName', () => {
  it('is null when no grid has been configured yet', async () => {
    const { testApp, token, world } = await adminWorld();
    const { id } = await submitReferral(testApp, world, {}, { clientIp: nextClientIp() });

    const details = await readDetails(testApp, token, world.sessionId);
    expect(
      details.body.referrals?.find((referral) => referral.referralId === id)?.modelParcelName,
    ).toBeNull();
  });

  it('reflects a grid edit on the next read, for a household with or without a parcel yet', async () => {
    const testApp = buildTestApp({ clock: fixedClock(NOW) });
    const { accessToken: token } = await devLogin(testApp, { email: 'admin@foodbank.org' });
    const world: PickingWorld = await setUpPickingWorld(testApp, token);
    // Household of 1: sum <= 2, so the fixture's grid resolves it to the
    // small "Single parcel".
    const { id } = await submitReferral(
      testApp,
      world,
      { refereeSurname: 'Ashworth', adults: 1, children: 0 },
      { clientIp: nextClientIp() },
    );

    const before = await readDetails(testApp, token, world.sessionId);
    expect(
      before.body.referrals?.find((referral) => referral.referralId === id)?.modelParcelName,
    ).toBe('Single parcel');
    // No pick list generated yet — the lookup works before a parcel exists.
    expect(
      before.body.referrals?.find((referral) => referral.referralId === id)?.pickNumber,
    ).toBeNull();

    await generatePickList(testApp, token, world.sessionId);

    const editedGrid: ParcelGrid = { ...gridOf('Single parcel', 'Family parcel') };
    editedGrid['1-0'] = 'Family parcel';
    const saveResponse = await saveGrid(testApp, token, editedGrid);
    expect(saveResponse.status).toBe(200);

    const after = await readDetails(testApp, token, world.sessionId);
    expect(
      after.body.referrals?.find((referral) => referral.referralId === id)?.modelParcelName,
    ).toBe('Family parcel');
  });

  it('is null when the current grid has no entry for a household size, and leaks no grid or model-parcel contents', async () => {
    const testApp = buildTestApp({ clock: fixedClock(NOW) });
    const { accessToken: token } = await devLogin(testApp, { email: 'admin@foodbank.org' });
    const world: PickingWorld = await setUpPickingWorld(testApp, token);
    await submitReferral(
      testApp,
      world,
      { refereeSurname: 'Nocell', adults: 3, children: 3 },
      { clientIp: nextClientIp() },
    );

    const incompleteGrid: ParcelGrid = { ...gridOf('Single parcel', 'Family parcel') };
    delete incompleteGrid['3-3'];
    const saveResponse = await saveGrid(testApp, token, incompleteGrid);
    expect(saveResponse.status).toBe(200);

    const details = await readDetails(testApp, token, world.sessionId);
    const household = details.body.referrals?.find(
      (referral) => referral.refereeSurname === 'Nocell',
    );
    expect(household?.modelParcelName).toBeNull();

    const text = JSON.stringify(details.body);
    expect(text).not.toContain('Single parcel');
    expect(text).not.toContain('Family parcel');
    expect(text).not.toContain(world.stockItems.Beans);
    expect(text).not.toContain('quantity');
    expect(text).not.toContain('stockItemId');
  });
});

describe('picklistAdmin, answers and formId', () => {
  it('gives both a team lead and an admin the current picklistAdmin', async () => {
    const { testApp, token, world } = await adminWorld();
    const { id } = await submitReferral(testApp, world, {}, { clientIp: nextClientIp() });
    const NOTE = 'Use the side door';
    await testApp.request(`/api/v1/referrals/${id}`, {
      method: 'PATCH',
      headers: json(token),
      body: JSON.stringify({ picklistAdmin: NOTE }),
    });

    const admin = await readDetails(testApp, token, world.sessionId);
    expect(
      admin.body.referrals?.find((referral) => referral.referralId === id)?.picklistAdmin,
    ).toBe(NOTE);

    const lead = buildTestApp({ clock: fixedClock(NOW) });
    const { accessToken: leadToken } = await devLogin(lead, {
      email: 'lead@foodbank.org',
      role: 'team_lead',
    });
    const leadDetails = await readDetails(lead, leadToken, world.sessionId);
    expect(
      leadDetails.body.referrals?.find((referral) => referral.referralId === id)?.picklistAdmin,
    ).toBe(NOTE);
  });

  it('reflects a picklistAdmin amendment made after a pick list has been generated, on the next read, without regenerating', async () => {
    const testApp = buildTestApp({ clock: fixedClock(NOW) });
    const { accessToken: token } = await devLogin(testApp, { email: 'admin@foodbank.org' });
    const world: PickingWorld = await setUpPickingWorld(testApp, token);
    const { id } = await submitReferral(testApp, world, {}, { clientIp: nextClientIp() });
    await generatePickList(testApp, token, world.sessionId);

    const beforeAmend = await readDetails(testApp, token, world.sessionId);
    const pickNumberBefore = beforeAmend.body.referrals?.find(
      (referral) => referral.referralId === id,
    )?.pickNumber;
    expect(pickNumberBefore).toEqual(expect.any(Number));

    const NOTE = 'Ring ahead: gate code changed';
    const patchResponse = await testApp.request(`/api/v1/referrals/${id}`, {
      method: 'PATCH',
      headers: json(token),
      body: JSON.stringify({ picklistAdmin: NOTE }),
    });
    expect(patchResponse.status).toBe(200);

    const afterAmend = await readDetails(testApp, token, world.sessionId);
    const household = afterAmend.body.referrals?.find((referral) => referral.referralId === id);
    // The note shows up without the pick list being regenerated — the same
    // pick number as before the amendment.
    expect(household?.picklistAdmin).toBe(NOTE);
    expect(household?.pickNumber).toBe(pickNumberBefore);
  });

  it('is null when no picklistAdmin has been set', async () => {
    const { testApp, token, world } = await adminWorld();
    const { id } = await submitReferral(testApp, world, {}, { clientIp: nextClientIp() });

    const details = await readDetails(testApp, token, world.sessionId);
    expect(
      details.body.referrals?.find((referral) => referral.referralId === id)?.picklistAdmin,
    ).toBeNull();
  });

  it('carries the answers whole and the formId they were given under, same as the listener sheet', async () => {
    const { testApp, token, world } = await adminWorld();
    const { id } = await submitReferral(
      testApp,
      world,
      {
        answers: {
          'How is this being collected?': 'A neighbour is collecting it',
          Dietary: 'no pork',
        },
      },
      { clientIp: nextClientIp() },
    );

    const details = await readDetails(testApp, token, world.sessionId);
    const household = details.body.referrals?.find((referral) => referral.referralId === id);

    // The whole map, untouched — the server does not pick anything out of it.
    expect(household?.answers).toEqual({
      'How is this being collected?': 'A neighbour is collecting it',
      Dietary: 'no pork',
    });
    expect(household?.formId).toBe(BASELINE_FORM_ID);
  });
});

describe('the response allowlist', () => {
  it('carries the contact details and the answers, and never carries date of birth, the reason, the review comment, referrerEmail, or any parcel or line data — asserted on the raw response text', async () => {
    const testApp = buildTestApp({ clock: fixedClock(NOW) });
    const { accessToken: token } = await devLogin(testApp, { email: 'admin@foodbank.org' });
    const world: PickingWorld = await setUpPickingWorld(testApp, token);

    await testApp.request('/api/v1/stock/take', {
      method: 'POST',
      headers: json(token),
      body: JSON.stringify({
        counts: [
          { stockItemId: world.stockItems.Beans, countedQuantity: 500 },
          { stockItemId: world.stockItems.Pasta, countedQuantity: 500 },
          { stockItemId: world.stockItems.Cereal, countedQuantity: 500 },
        ],
      }),
    });

    const { id } = await submitReferral(
      testApp,
      world,
      {
        ...UNKNOWN_REFERRER,
        refereeDateOfBirth: '1949-08-04',
        answers: { Dietary: 'Allergic to shellfish specifically' },
      },
      { clientIp: nextClientIp() },
    );
    await testApp.request(`/api/v1/referrals/${id}/accept`, {
      method: 'POST',
      headers: json(token),
      body: JSON.stringify({ comment: 'Confidential referral note, admin eyes only' }),
    });

    // Give the session parcel and line data too, so their absence here is
    // proven against a session that actually has some, not an empty one.
    const pickList = await generatePickList(testApp, token, world.sessionId);
    await reviewEveryParcel(testApp, token, pickList.id);

    const response = await testApp.request(`/api/v1/sessions/${world.sessionId}/referral-details`, {
      headers: authHeaders(token),
    });
    expect(response.status).toBe(200);
    const text = await response.text();

    // Present on purpose.
    expect(text).toContain('refereeAddress');
    expect(text).toContain('refereePostcode');
    expect(text).toContain('refereePhone');
    expect(text).toContain('referrerName');
    expect(text).toContain('referrerOrganisation');
    expect(text).toContain('referrerPhone');
    expect(text).toContain('pickNumber');
    expect(text).toContain('12 Bramble Cottages'); // the fixture's refereeAddress
    expect(text).toContain('GU1 4AA'); // the fixture's refereePostcode
    expect(text).toContain('07700 900123'); // the fixture's refereePhone
    expect(text).toContain('Jane Fieldsworth'); // referrerName
    expect(text).toContain(UNKNOWN_REFERRER.referrerOrganisation);
    expect(text).toContain('01483 000111'); // referrerPhone
    expect(text).toContain('picklistAdmin');
    expect(text).toContain('"answers"');
    expect(text).toContain('"formId"');
    expect(text).toContain('Allergic to shellfish specifically');
    expect(text).toContain(BASELINE_FORM_ID);
    expect(text).toContain('modelParcelName');

    // Absent on purpose.
    for (const shouldNotLeak of [
      '1949-08-04',
      'refereeDateOfBirth',
      'reasonId',
      '"reason"',
      world.reasonId,
      'reviewComment',
      'Confidential referral note',
      UNKNOWN_REFERRER.referrerEmail,
      'referrerEmail',
      'lines',
      'stockItemId',
      'pickListId',
      'parcelId',
      'quantity',
      world.stockItems.Beans,
      'collectionMethod',
      'isDelivery',
      'firstTimeMarker',
    ]) {
      expect(text).not.toContain(shouldNotLeak);
    }
  });
});

/**
 * The Run Sheet shows Voucher and Referrer comments for every household, and
 * a household not yet picked for has no parcel to read them from — so they
 * come with the referral. Same derivation as `Parcel.voucherInstruction`;
 * the answers whole, as the listener sheet sends them, since which one is
 * "other information" is the form's business.
 *
 * **No `firstTimeMarker` here** — removed from the Run Sheet, Pete,
 * 2026-11-25. Its derivation is covered on the Client List and the listener
 * sheet instead; see `pick-list-first-time.test.ts` and
 * `listener-sheet.test.ts`.
 */
describe('Voucher and Referrer comments, without depending on the pick list', () => {
  async function asAdmin(testApp: TestApp, token: string, path: string, body: unknown) {
    const response = await testApp.request(path, {
      method: path.endsWith('voucher-config') ? 'PUT' : 'POST',
      headers: json(token),
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
  }

  it('carries picklistAdmin, answers and formId before any pick list exists, with no pick number yet', async () => {
    const { testApp, token, world } = await adminWorld({ deliveryCapacity: 1 });
    const { id } = await submitReferral(
      testApp,
      world,
      { collectionMethod: 'delivery', answers: { 'Other information': 'Gate code is 1234' } },
      { clientIp: nextClientIp() },
    );
    await testApp.request(`/api/v1/referrals/${id}`, {
      method: 'PATCH',
      headers: json(token),
      body: JSON.stringify({ picklistAdmin: 'Use the side door' }),
    });

    const details = await readDetails(testApp, token, world.sessionId);
    const household = details.body.referrals?.find((referral) => referral.referralId === id);

    expect(household?.pickNumber).toBeNull();
    expect(household?.picklistAdmin).toBe('Use the side door');
    expect(household?.answers).toEqual({ 'Other information': 'Gate code is 1234' });
    expect(household?.formId).toBe(BASELINE_FORM_ID);
  });

  it('derives the voucher instruction for households with no parcel, matching the pick list once one exists', async () => {
    const testApp = buildTestApp({ clock: fixedClock(NOW) });
    const { accessToken: token } = await devLogin(testApp, { email: 'admin@foodbank.org' });
    const world: PickingWorld = await setUpPickingWorld(testApp, token);
    const unreviewed = await submitReferral(
      testApp,
      world,
      { refereeSurname: 'Ashdown' },
      { clientIp: nextClientIp() },
    );
    const noPrevious = await submitReferral(
      testApp,
      world,
      { refereeSurname: 'Bracken' },
      { clientIp: nextClientIp() },
    );
    const previousInRange = await submitReferral(
      testApp,
      world,
      { refereeSurname: 'Cotswold' },
      { clientIp: nextClientIp() },
    );
    await asAdmin(testApp, token, `/api/v1/referrals/${noPrevious.id}/first-time-review`, {
      noPreviousReferral: true,
    });
    await asAdmin(testApp, token, `/api/v1/referrals/${previousInRange.id}/first-time-review`, {
      previousSessionDate: '2026-08-05',
    });
    await asAdmin(testApp, token, '/api/v1/voucher-config', {
      startDate: '2026-08-01',
      endDate: '2026-08-31',
    });

    const instructions = async () => {
      const details = await readDetails(testApp, token, world.sessionId);
      return new Map(
        (details.body.referrals ?? []).map((referral) => [
          referral.referralId,
          referral.voucherInstruction,
        ]),
      );
    };

    const beforePicking = await instructions();
    expect(beforePicking.get(unreviewed.id)).toBe('refer_to_admin');
    expect(beforePicking.get(noPrevious.id)).toBe('provide_voucher');
    expect(beforePicking.get(previousInRange.id)).toBe('already_received');

    // The same values the Client List reads off the parcels.
    await generatePickList(testApp, token, world.sessionId);
    const pickList = await testApp.request(`/api/v1/sessions/${world.sessionId}/pick-list`, {
      headers: authHeaders(token),
    });
    const pickListBody: {
      parcels?: { referralId: string; voucherInstruction: string | null }[];
    } = await pickList.json();
    const afterPicking = await instructions();
    expect(pickListBody.parcels?.length).toBe(3);
    for (const parcel of pickListBody.parcels ?? []) {
      expect(afterPicking.get(parcel.referralId)).toBe(parcel.voucherInstruction);
    }
  });

  it('leaves voucherInstruction null when no voucher range covers the session', async () => {
    const { testApp, token, world } = await adminWorld();
    const { id } = await submitReferral(testApp, world, {}, { clientIp: nextClientIp() });

    const details = await readDetails(testApp, token, world.sessionId);
    const household = details.body.referrals?.find((referral) => referral.referralId === id);

    expect(household?.voucherInstruction).toBeNull();
  });
});

import { allGridKeys, type ParcelGrid } from '../../src/modules/rules/engine.ts';
import { authHeaders, type TestApp } from './app.ts';
import {
  setUpReferralWorld,
  submitReferral,
  UNKNOWN_REFERRER,
  type ReferralWorld,
} from './referral-fixtures.ts';

function json(token: string): Record<string, string> {
  return { ...authHeaders(token), 'content-type': 'application/json' };
}

/** The three stock items every picking test works with. */
export interface StockItemIds {
  readonly Beans: string;
  readonly Pasta: string;
  readonly Cereal: string;
}

export interface PickingWorld extends ReferralWorld {
  readonly stockItems: StockItemIds;
}

/**
 * A session, a published form, a published rule set with two model parcels and
 * a complete grid, and an authorised referrer — everything a pick list needs.
 */
export async function setUpPickingWorld(
  testApp: TestApp,
  token: string,
  options: { capacity?: number; deliveryCapacity?: number } = {},
): Promise<PickingWorld> {
  const base = await setUpReferralWorld(testApp, token, options);

  const created: Record<'Beans' | 'Pasta' | 'Cereal', string> = {
    Beans: '',
    Pasta: '',
    Cereal: '',
  };
  // Shelf order, category order and insertion order are deliberately all
  // different, so a test asserting one cannot pass by accident against
  // another. Shelf order is a plain sort of the label as typed — Pasta (A1),
  // Cereal (A2), Beans (A3); category order is Breakfast (Cereal), Dried Goods
  // (Pasta), Tinned Goods (Beans); insertion order is Beans, Pasta, Cereal.
  for (const [name, category, shelf] of [
    ['Beans', 'Tinned Goods', 'A3'],
    ['Pasta', 'Dried Goods', 'A1'],
    ['Cereal', 'Breakfast', 'A2'],
  ] as const) {
    const response = await testApp.request('/api/v1/stock/items', {
      method: 'POST',
      headers: json(token),
      body: JSON.stringify({ name, category, shelfNumber: shelf }),
    });
    const { id }: { id: string } = await response.json();
    created[name] = id;
  }
  const stockItems: StockItemIds = created;

  await addModelParcel(testApp, token, 'Single parcel', [
    { stockItemId: stockItems.Beans, quantity: 2 },
  ]);
  await addModelParcel(testApp, token, 'Family parcel', [
    { stockItemId: stockItems.Beans, quantity: 4 },
    { stockItemId: stockItems.Pasta, quantity: 2 },
    { stockItemId: stockItems.Cereal, quantity: 1 },
  ]);

  await saveGrid(testApp, token, gridOf('Single parcel', 'Family parcel'));

  return { ...base, stockItems };
}

export async function addModelParcel(
  testApp: TestApp,
  token: string,
  name: string,
  contents: { stockItemId: string; quantity: number }[],
): Promise<Response> {
  return testApp.request('/api/v1/model-parcels', {
    method: 'POST',
    headers: json(token),
    body: JSON.stringify({ name, contents }),
  });
}

export async function saveGrid(
  testApp: TestApp,
  token: string,
  grid: ParcelGrid,
): Promise<Response> {
  return testApp.request('/api/v1/parcel-grid', {
    method: 'PUT',
    headers: json(token),
    body: JSON.stringify({ grid }),
  });
}

/** Households of 1-2 get the small parcel, everyone else the family one. */
export function gridOf(smallName: string, largeName: string): ParcelGrid {
  const grid: ParcelGrid = {};
  for (const key of allGridKeys()) {
    const [adults, children] = key.split('-').map(Number);
    grid[key] = (adults ?? 0) + (children ?? 0) <= 2 ? smallName : largeName;
  }
  return grid;
}

/** One household's preference lines, as the client's own rules resolved them. */
export interface PreferenceLineInput {
  readonly referralId: string;
  readonly lines: { stockItemId: string; quantity: number }[];
}

/** One household's pick-list information, as the client composed it from the form answers. */
export interface PickListInformationInput {
  readonly referralId: string;
  readonly notes: string;
}

/**
 * Every referral id on the session, whatever its status — the server itself
 * decides who is actually owed a parcel, so this does not need to filter.
 */
async function everyReferralIdOn(
  testApp: TestApp,
  token: string,
  sessionId: string,
): Promise<string[]> {
  const response = await testApp.request(`/api/v1/referrals?sessionId=${sessionId}`, {
    headers: authHeaders(token),
  });
  const { referrals }: { referrals: { id: string }[] } = await response.json();
  return referrals.map((referral) => referral.id);
}

/**
 * Generates or reconciles, with or without preference lines and pick-list
 * information.
 *
 * `preferenceLines` left `undefined` is **not** the same as the server's bare
 * POST any more: the server now holds back a referral's parcel until it has
 * an entry, `lines: []` included (`generation.service.ts`, `#A referral with
 * no preference-lines entry gets no parcel yet`). Most callers here only want
 * "give everyone their model parcel, I am not testing preferences", so
 * `undefined` backfills `{ referralId, lines: [] }` for every referral the
 * session already has, which is what a correctly-behaving client does. Pass
 * an explicit array — `[]` included — to test preference behaviour itself,
 * including a referral deliberately left out of it.
 */
export async function generatePickList(
  testApp: TestApp,
  token: string,
  sessionId: string,
  preferenceLines?: PreferenceLineInput[],
  pickListInformation?: PickListInformationInput[],
): Promise<{
  status: number;
  id: string;
  parcelsCreated: number;
  skipped: unknown[];
  preferenceLinesApplied: number;
  preferenceLinesDropped: number;
  preferenceReferralsIgnored: number;
  referralsAwaitingPreferences: number;
}> {
  const resolvedPreferenceLines =
    preferenceLines ??
    (await everyReferralIdOn(testApp, token, sessionId)).map((referralId) => ({
      referralId,
      lines: [],
    }));

  const response = await testApp.request(`/api/v1/sessions/${sessionId}/pick-list`, {
    method: 'POST',
    headers: json(token),
    body: JSON.stringify({
      preferenceLines: resolvedPreferenceLines,
      ...(pickListInformation === undefined ? {} : { pickListInformation }),
    }),
  });
  const body: {
    id?: string;
    parcelsCreated?: number;
    skipped?: unknown[];
    preferenceLinesApplied?: number;
    preferenceLinesDropped?: number;
    preferenceReferralsIgnored?: number;
    referralsAwaitingPreferences?: number;
  } = await response.json();

  return {
    status: response.status,
    id: body.id ?? '',
    parcelsCreated: body.parcelsCreated ?? 0,
    skipped: body.skipped ?? [],
    preferenceLinesApplied: body.preferenceLinesApplied ?? 0,
    preferenceLinesDropped: body.preferenceLinesDropped ?? 0,
    preferenceReferralsIgnored: body.preferenceReferralsIgnored ?? 0,
    referralsAwaitingPreferences: body.referralsAwaitingPreferences ?? 0,
  };
}

/**
 * Generates or reconciles with **no body at all** — the literal bare POST a
 * session with nothing new to add still uses. Kept separate from
 * `generatePickList` now that `undefined` there means "look the referrals up
 * and send empty entries", not "send no body".
 */
export async function generatePickListBare(
  testApp: TestApp,
  token: string,
  sessionId: string,
): Promise<{ status: number; parcelsCreated: number; referralsAwaitingPreferences: number }> {
  const response = await testApp.request(`/api/v1/sessions/${sessionId}/pick-list`, {
    method: 'POST',
    headers: authHeaders(token),
  });
  const body: { parcelsCreated?: number; referralsAwaitingPreferences?: number } =
    await response.json();

  return {
    status: response.status,
    parcelsCreated: body.parcelsCreated ?? 0,
    referralsAwaitingPreferences: body.referralsAwaitingPreferences ?? 0,
  };
}

/**
 * Reviews every parcel on a list, which is what printing now requires.
 *
 * Most print tests are about the sheet's contents rather than the review rule,
 * so they get their prerequisite from here; the rule itself has its own tests.
 */
export async function reviewEveryParcel(
  testApp: TestApp,
  token: string,
  pickListId: string,
): Promise<void> {
  const { parcels } = await readPickList(testApp, token, pickListId);
  for (const parcel of parcels) {
    await testApp.request(`/api/v1/parcels/${parcel.id}/review`, {
      method: 'POST',
      headers: authHeaders(token),
    });
  }
}

export async function readPickList(testApp: TestApp, token: string, pickListId: string) {
  const response = await testApp.request(`/api/v1/pick-lists/${pickListId}`, {
    headers: authHeaders(token),
  });
  const body: {
    pickList: { status: string };
    parcels: {
      id: string;
      referralId: string;
      pickNumber: number;
      adults: number;
      children: number;
      notes: string | null;
      attendance: string;
      lines: {
        stockItemId: string;
        name: string;
        description: string | null;
        quantity: number;
      }[];
    }[];
  } = await response.json();
  return body;
}

export { submitReferral, UNKNOWN_REFERRER };

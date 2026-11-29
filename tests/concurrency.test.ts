import { afterEach, beforeEach, expect, test } from 'vitest';
import { buildApp } from '../src/api/app';
import { matches } from '../src/config/matches';
import { openDb, type Db } from '../src/db/connection';
import { seedMatches } from '../src/db/seed';
import type { Ball, PushEvent, Snapshot } from '../src/domain/types';

// These tests cover simultaneous requests to ONE app instance.
// They do not show that several instances can share a database safely.

const COUNT = 20;

let db: Db;
let app: ReturnType<typeof buildApp>['app'];
let baseUrl: string;

beforeEach(async () => {
    db = openDb(':memory:');
    seedMatches(db, matches);
    ({ app } = buildApp({ db }));
    // A real port, so that requests are in flight together
    baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
});

afterEach(async () => {
    await app.close();
    db.close();
});

// 1..COUNT in a fixed, mixed-up order. 7 and 20 share no factor, so none repeats.
const mixed = Array.from({ length: COUNT }, (_, i) => ((i * 7 + 3) % COUNT) + 1);

function snapshot(sequence: number, revision = 1, runs = sequence * 10): Snapshot {
    return { sequence, revision, status: 'live', innings: 1, runs, wickets: 0, overs: '1.0' };
}

function ball(ballId: string, sequence: number, revision = 1): Ball {
    const text = `${ballId} revision ${revision}`;
    return { ballId, sequence, revision, innings: 1, over: 0, ball: 1, text };
}

function event(deliveryId: string, data: Pick<PushEvent, 'snapshot' | 'commentary'>): PushEvent {
    return {
        provider: 'provider-a',
        deliveryId,
        occurredAt: '2026-10-22T14:03:11.000Z',
        providerMatchId: 'a-match-1001',
        ...data,
    };
}

async function sendAll(events: PushEvent[]) {
    return Promise.all(
        events.map(async (payload) => {
            const response = await fetch(`${baseUrl}/webhooks/provider-a`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
            });
            expect(response.status).toBe(200);
            return (await response.json()) as { duplicate: boolean };
        }),
    );
}

async function get(path: string) {
    return (await fetch(`${baseUrl}${path}`)).json() as Promise<any>;
}

test('simultaneous copies of one delivery are processed exactly once', async () => {
    const payload = event('same', { snapshot: snapshot(1), commentary: ball('b1', 1) });

    const results = await sendAll(Array.from({ length: COUNT }, () => payload));

    expect(results.filter((result) => !result.duplicate)).toHaveLength(1);
    expect(db.prepare('SELECT count(*) FROM deliveries').pluck().get()).toBe(1);
    expect((await get('/matches/match-1/commentary')).items).toHaveLength(1);
});

test('simultaneous scores and balls: the newest score wins and no ball is lost', async () => {
    await sendAll(
        mixed.map((n) => event(`d${n}`, { snapshot: snapshot(n), commentary: ball(`b${n}`, n) })),
    );

    expect((await get('/matches/match-1/score')).score.runs).toBe(COUNT * 10);
    const { items } = await get('/matches/match-1/commentary');
    expect(items.map((item: Ball) => item.sequence)).toEqual(
        Array.from({ length: COUNT }, (_, i) => i + 1),
    );
});

test('simultaneous corrections: the highest revisions win', async () => {
    await sendAll(
        mixed.map((revision) =>
            event(`r${revision}`, {
                snapshot: snapshot(5, revision, revision),
                commentary: ball('b1', 1, revision),
            }),
        ),
    );

    expect((await get('/matches/match-1/score')).score.runs).toBe(COUNT);
    expect((await get('/matches/match-1/commentary')).items).toEqual([ball('b1', 1, COUNT)]);
});
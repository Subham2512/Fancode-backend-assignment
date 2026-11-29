import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildPollMock } from '../mocks/poll/server';
import { pollSteps } from '../mocks/poll/steps';
import { buildApp } from '../src/api/app';
import { matches } from '../src/config/matches';
import { openDb, type Db } from '../src/db/connection';
import { seedMatches } from '../src/db/seed';
import type { Ingest, Logger } from '../src/ingestion/ingest';
import { createPoller } from '../src/ingestion/poller';

let db: Db;
let app: ReturnType<typeof buildApp>['app'];
let ingest: Ingest;
let warn: ReturnType<typeof vi.fn<Logger['warn']>>;
let cleanups: (() => unknown)[];

beforeEach(() => {
    db = openDb(':memory:');
    // B is primary here, so the public API shows what was polled
    seedMatches(db, matches.map((match) => ({ ...match, primaryProvider: 'provider-b' })));
    ({ app, ingest } = buildApp({ db }));
    warn = vi.fn<Logger['warn']>();
    cleanups = [];
});

afterEach(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    await app.close();
    db.close();
});

type PollerSettings = { intervalMs?: number; timeoutMs?: number };

function makePoller(baseUrl: string, settings: PollerSettings = {}) {
    const poller = createPoller({
        baseUrl,
        providerMatchId: 'b-match-1001',
        ingest,
        logger: { warn },
        ...settings,
    });
    cleanups.push(() => poller.stop());
    return poller;
}

async function startMock() {
    const mock = buildPollMock();
    const url = await mock.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(() => mock.close());

    // Moves the mock forward until it reaches the named step
    async function goTo(name: string) {
        const target = pollSteps.findIndex((step) => step.name === name);
        expect(target, `step "${name}" exists`).toBeGreaterThanOrEqual(0);

        await mock.inject({ method: 'POST', url: '/control/reset' });
        for (let i = 0; i < target; i++) {
            await mock.inject({ method: 'POST', url: '/control/advance' });
        }
    }

    return { url, goTo };
}

// A bare server, for replies that the poll mock does not produce
async function startServer(handler: RequestListener) {
    const server: Server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
        server.closeAllConnections();
        server.close();
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

// Valid replies, taken from the first step of the mock
const firstStep = pollSteps[0]!;
if ('errorStatus' in firstStep) throw new Error('the first step must be a success');

const { score: validScore, commentary: validCommentary } = firstStep;

function isScoreRequest(url = '') {
    return url.endsWith('/score');
}

function validBody(url?: string) {
    return JSON.stringify(isScoreRequest(url) ? validScore : validCommentary);
}

async function publicView() {
    const score = (await app.inject('/matches/match-1/score')).json().score;
    const commentary = (await app.inject('/matches/match-1/commentary')).json().items;
    return {
        score: score ? `${score.runs}/${score.wickets}` : null,
        balls: commentary.map((item: { sequence: number }) => item.sequence),
    };
}

// Every stored row, to prove that nothing changed
function storedRows() {
    return {
        scores: db.prepare('SELECT * FROM scores').all(),
        balls: db.prepare('SELECT * FROM balls ORDER BY ball_id').all(),
    };
}

const ok = { score: true, commentary: true };
const failed = { score: false, commentary: false };

describe('polling the mock provider', () => {
    test('repeated identical polls leave stored rows unchanged', async () => {
        const mock = await startMock();
        const poller = makePoller(mock.url);

        await poller.pollOnce();
        const before = storedRows();

        await poller.pollOnce();
        await mock.goTo('unchanged response');
        await poller.pollOnce();

        expect(storedRows()).toEqual(before);
        expect(before.balls).toHaveLength(1);
        expect(warn).not.toHaveBeenCalled();
    });

    test('applies a newer score and a new ball', async () => {
        const mock = await startMock();
        const poller = makePoller(mock.url);
        await poller.pollOnce();

        await mock.goTo('newer score');
        await poller.pollOnce();
        expect(await publicView()).toEqual({ score: '99/2', balls: [76] });

        await mock.goTo('new commentary item');
        await poller.pollOnce();
        expect(await publicView()).toEqual({ score: '99/2', balls: [76, 77] });
    });

    test('a stale poll with a recent timestamp changes nothing', async () => {
        const mock = await startMock();
        const poller = makePoller(mock.url);
        await mock.goTo('new commentary item');
        await poller.pollOnce();
        const before = storedRows();

        await mock.goTo('stale score with a recent timestamp');

        expect(await poller.pollOnce()).toEqual(ok);
        expect(storedRows()).toEqual(before);
        expect((await publicView()).score).toBe('99/2');
    });

    test('a provider error keeps the last good state, then polling recovers', async () => {
        const mock = await startMock();
        const poller = makePoller(mock.url);
        await mock.goTo('new commentary item');
        await poller.pollOnce();
        const before = storedRows();

        await mock.goTo('temporary error');

        expect(await poller.pollOnce()).toEqual(failed);
        expect(storedRows()).toEqual(before);
        expect(await publicView()).toEqual({ score: '99/2', balls: [76, 77] });
        expect(warn).toHaveBeenCalledTimes(2);

        await mock.goTo('recovery');

        expect(await poller.pollOnce()).toEqual(ok);
        expect(await publicView()).toEqual({ score: '103/2', balls: [76, 77, 78] });
    });
});

describe('bad provider replies', () => {
    test.each([
        ['broken JSON', '<html>'],
        ['an invalid payload', '{"provider":"provider-b"}'],
    ])('%s saves nothing', async (_name, body) => {
        const url = await startServer((_request, response) => response.end(body));

        expect(await makePoller(url).pollOnce()).toEqual(failed);
        expect(storedRows()).toEqual({ scores: [], balls: [] });
    });

    test('a reply for another match saves nothing', async () => {
        // The other match is known too, so only the poller can catch the mix-up
        seedMatches(db, [
            {
                id: 'match-2',
                primaryProvider: 'provider-b',
                providerMatchIds: { 'provider-a': 'a-match-9999', 'provider-b': 'b-match-9999' },
            },
        ]);
        const url = await startServer((request, response) => {
            response.end(validBody(request.url).replace('b-match-1001', 'b-match-9999'));
        });

        expect(await makePoller(url).pollOnce()).toEqual(failed);
        expect(storedRows()).toEqual({ scores: [], balls: [] });
        expect(warn).toHaveBeenCalledTimes(2);
    });

    test('a reply that never arrives times out', async () => {
        const url = await startServer(() => { });

        expect(await makePoller(url, { timeoutMs: 100 }).pollOnce()).toEqual(failed);
        expect(storedRows()).toEqual({ scores: [], balls: [] });
    });

    test('a failed score request does not block commentary', async () => {
        const url = await startServer((request, response) => {
            if (isScoreRequest(request.url)) response.statusCode = 503;
            response.end(validBody(request.url));
        });

        expect(await makePoller(url).pollOnce()).toEqual({ score: false, commentary: true });
        expect(await publicView()).toEqual({ score: null, balls: [76] });
    });
});

describe('polling loop', () => {
    test('never overlaps polls, even when replies are slower than the interval', async () => {
        let requests = 0;
        let active = 0;
        let mostActive = 0;
        const url = await startServer(async (request, response) => {
            requests++;
            mostActive = Math.max(mostActive, ++active);
            await sleep(60);
            active--;
            response.end(validBody(request.url));
        });
        const poller = makePoller(url, { intervalMs: 10 });

        poller.start();
        poller.start(); // a second call must not begin a second loop
        await vi.waitFor(() => expect(requests).toBeGreaterThanOrEqual(6), { timeout: 3000 });
        await poller.stop();

        expect(mostActive).toBe(2); // one poll: score and commentary
    });

    test('stop cancels requests that are still waiting', async () => {
        let requests = 0;
        const url = await startServer(() => void requests++); // never replies
        const poller = makePoller(url, { timeoutMs: 60_000 });

        poller.start();
        await vi.waitFor(() => expect(requests).toBe(2));

        // Without cancellation this would wait for the timeout and fail the test
        await poller.stop();

        expect(warn).not.toHaveBeenCalled();
    }, 2000);

    test('after stop, nothing is saved and no more requests are made', async () => {
        let requests = 0;
        const url = await startServer(async (request, response) => {
            requests++;
            await sleep(200);
            response.end(validBody(request.url));
        });
        const poller = makePoller(url, { intervalMs: 10 });

        poller.start();
        await vi.waitFor(() => expect(requests).toBe(2));
        await poller.stop();
        await sleep(300); // long enough for the slow replies and another poll

        expect(requests).toBe(2);
        expect(storedRows()).toEqual({ scores: [], balls: [] });
        expect(warn).not.toHaveBeenCalled();
    });
});
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { timeline } from '../mocks/push/timeline';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));

let directory: string;
let server: ChildProcess | undefined;

beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'aggregator-'));
});

afterEach(async () => {
    await killServer();
    // Windows can take a moment to release the database files
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function freePort(): Promise<number> {
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address() as AddressInfo;
    probe.close();
    await once(probe, 'close');
    return port;
}

// Starts the real server as a separate process
async function startServer(): Promise<string> {
    const port = await freePort();
    let output = '';

    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
        cwd: projectRoot,
        env: {
            ...process.env,
            HOST: '127.0.0.1',
            PORT: String(port),
            DB_PATH: join(directory, 'matches.db'),
            // Nothing listens here, so a poll mock you are running cannot affect the test
            PROVIDER_B_URL: 'http://127.0.0.1:1',
            POLL_INTERVAL_MS: '60000',
            LOG_LEVEL: 'error',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    server = child;
    child.stdout?.on('data', (chunk) => (output += chunk));
    child.stderr?.on('data', (chunk) => (output += chunk));

    const baseUrl = `http://127.0.0.1:${port}`;

    await vi.waitFor(
        async () => {
            if (child.exitCode !== null) throw new Error(`server exited early:\n${output}`);
            const response = await fetch(`${baseUrl}/matches`);
            expect(response.ok).toBe(true);
        },
        { timeout: 15_000, interval: 100 },
    );

    return baseUrl;
}

// SIGKILL gives the app no chance to clean up, like a crash
async function killServer(): Promise<void> {
    const child = server;
    server = undefined;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;

    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
}

async function send(baseUrl: string, deliveryId: string) {
    const step = timeline.find((item) => item.event.deliveryId === deliveryId)!;
    const response = await fetch(`${baseUrl}/webhooks/provider-a`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(step.event),
    });
    expect(response.status).toBe(200);
    return response.json();
}

async function readMatch(baseUrl: string) {
    const get = async (path: string) => (await fetch(`${baseUrl}${path}`)).json();
    return {
        match: await get('/matches/match-1'),
        score: await get('/matches/match-1/score'),
        commentary: await get('/matches/match-1/commentary'),
    };
}

test('stored data and processed deliveries survive a process restart', { timeout: 40_000 }, async () => {
    const firstUrl = await startServer();
    await send(firstUrl, 'd2');
    await send(firstUrl, 'd4');
    await send(firstUrl, 'd5');
    const before = await readMatch(firstUrl);

    expect(before.score).toMatchObject({ score: { status: 'live', runs: 10, wickets: 1 } });
    expect(before.commentary).toMatchObject({
        items: [{ ballId: 'b2', revision: 2 }, { ballId: 'b4' }],
    });

    await killServer();
    const secondUrl = await startServer();

    // Everything is the same, including scoreUpdatedAt
    expect(await readMatch(secondUrl)).toEqual(before);

    // A delivery from before the restart is still a duplicate
    expect(await send(secondUrl, 'd4')).toMatchObject({ duplicate: true });

    // The saved versions still apply: the old score is ignored, the late ball is saved
    expect(await send(secondUrl, 'd3')).toEqual({
        duplicate: false,
        scoreApplied: false,
        ballsApplied: 1,
    });
    expect((await readMatch(secondUrl)).score).toEqual(before.score);
});
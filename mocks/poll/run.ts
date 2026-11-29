import { z } from 'zod';
import { buildPollMock } from './server';

// Local only by default. In Docker it must be 0.0.0.0 so other containers can connect.
const hostSchema = z.string().min(1).default('127.0.0.1');
const portSchema = z.coerce.number().int().min(1).max(65535).default(4000);

async function main(): Promise<void> {
    const port = portSchema.safeParse(process.env.MOCK_PORT);
    if (!port.success) {
        throw new Error(`MOCK_PORT is not a valid port: "${process.env.MOCK_PORT}"`);
    }

    const host = hostSchema.safeParse(process.env.MOCK_HOST);
    if (!host.success) {
        throw new Error('MOCK_HOST must not be empty');
    }

    const app = buildPollMock();
    const url = await app.listen({ host: host.data, port: port.data });

    console.log(`poll mock listening at ${url}`);
    console.log(`move to the next step with: POST ${url}/control/advance`);
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
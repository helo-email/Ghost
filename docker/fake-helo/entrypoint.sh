#!/bin/sh
set -eu

exec node --import tsx --input-type=module <<'JS'
import { FakeHeloServer, behaviorFromEnv } from './helpers/services/helo/fake-helo-server.ts';

const server = new FakeHeloServer({
    port: 4011,
    mailpitUrl: 'http://mailpit:8025',
    behavior: behaviorFromEnv(process.env),
});
await server.start();
console.log('Fake Helo listening on port 4011; bulk email goes to Mailpit.');
console.log('Behavior:', JSON.stringify(server.behavior));

for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
        await server.stop();
    });
}
JS

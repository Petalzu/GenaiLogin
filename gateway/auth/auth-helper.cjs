const fs = require('node:fs');
const { Session } = require('./auth');
const { browserLogin } = require('./browser-auth');

async function main() {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const session = new Session(input.saved || undefined);
    const controller = new AbortController();
    const onSignal = () => controller.abort(new Error('browser helper interrupted'));
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    try {
        await browserLogin(session, input.credentials, controller.signal, message => process.stderr.write(`${message}\n`), undefined, false, true, { force: false, recoverSession: true });
        process.stdout.write(JSON.stringify({ session: JSON.stringify(session.jar.toJSON()) }));
    } finally {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
    }
}

main().catch(() => {
    process.stderr.write('Browser authentication failed.\n');
    process.exitCode = 1;
});

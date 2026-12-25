const { json } = require('node:stream/consumers');
const { Session } = require('./auth');
const { browserLogin } = require('./browser-auth');

async function main() {
    const input = await json(process.stdin);
    const session = new Session(input.saved || undefined);
    const controller = new AbortController();
    const onSignal = () => controller.abort(new Error('browser helper interrupted'));
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    try {
        // Rust checks saved sessions before starting this one-shot helper.
        await browserLogin(session, input.credentials, controller.signal, () => {}, require('playwright-core').chromium, false, true, { force: true });
        process.stdout.write(JSON.stringify({ session: JSON.stringify(session.jar.toJSON()) }));
    } finally {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
    }
}

main().catch(error => {
    // Only a fixed exit code crosses the process boundary on failure.
    const code = error.code || error.cause?.code || '';
    if (code === 'CREDENTIALS_REJECTED') process.exitCode = 11;
    else if (code === 'MFA_TIMEOUT') process.exitCode = 12;
    else if (code === 'DUO_UNAVAILABLE') process.exitCode = 13;
    else if ([429, 502, 503, 504].includes(error.status)) process.exitCode = 15;
    else if (/^ERR_|^(ENOTFOUND|ECONNRESET|ETIMEDOUT|BROWSER_SESSION_TRANSPORT)$/.test(code)) process.exitCode = 14;
    else if (error.name === 'TimeoutError' || code === 'SESSION_CHECK_TIMEOUT') process.exitCode = 16;
    else if (error.phase === 'launch') process.exitCode = 10;
    else process.exitCode = 17;
});

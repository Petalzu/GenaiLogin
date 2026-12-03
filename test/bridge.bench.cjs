// Offline benchmark of the built bridge. Timings are diagnostic, not CI thresholds.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { Writable } = require('node:stream');
const { resolve } = require('node:path');
const dist = resolve(process.env.GENAI_BENCH_DIST || resolve(__dirname, '../dist'));
const { createRequestLifetime, forwardBody } = require(resolve(dist, 'bridge-stream'));
const { createUsageParser } = require(resolve(dist, 'stats'));

const MiB = 1024 * 1024;
function median(values) {
    return values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
}
async function measure(label, bytes, run) {
    const writes = await run();
    const times = [], cpuTimes = [];
    for (let i = 0; i < 9; i++) {
        const startCpu = process.cpuUsage();
        const start = performance.now();
        assert.equal(await run(), writes);
        times.push(performance.now() - start);
        const cpu = process.cpuUsage(startCpu);
        cpuTimes.push((cpu.user + cpu.system) / 1000);
    }
    const work = writes === undefined ? '' : ', ' + writes + ' sink writes';
    console.log(label + ': ' + (bytes / MiB).toFixed(1) + ' MiB input, median ' + median(times).toFixed(3) +
        ' ms elapsed, ' + median(cpuTimes).toFixed(3) + ' ms CPU' + work);
}

async function main() {
    const part = Buffer.from('abc\u4e2d'.repeat(8192));
    const head = Buffer.from('{"text":"'), tail = Buffer.from('","usage":{"prompt_tokens":17}}');
    await measure('Oversized JSON usage inspection (4 responses)', 4 * (head.length + 512 * part.length + tail.length), () => {
        for (let i = 0; i < 4; i++) {
            const request = {};
            const parser = createUsageParser('application/json', request);
            parser.consume(head);
            for (let chunk = 0; chunk < 512; chunk++) parser.consume(part);
            parser.consume(tail);
            parser.finish();
            assert.equal(request.hasUsage, undefined);
        }
    });

    const fittingParts = 32;
    await measure('In-budget JSON usage inspection (4 responses)', 4 * (head.length + fittingParts * part.length + tail.length), () => {
        for (let i = 0; i < 4; i++) {
            const request = {};
            const parser = createUsageParser('application/json', request);
            parser.consume(head);
            for (let chunk = 0; chunk < fittingParts; chunk++) parser.consume(part);
            parser.consume(tail);
            parser.finish();
            assert.equal(request.tokensIn, 17);
        }
    });

    const event = 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'x'.repeat(256) } }] }) + '\n\n';
    const block = Buffer.from(event.repeat(32));
    const end = Buffer.from('data: {"choices":[],"usage":{"completion_tokens":2048}}\n\ndata: [DONE]\n\n');
    const blocks = 64, concurrency = 8;
    const expected = createHash('sha256');
    for (let i = 0; i < blocks; i++) expected.update(block);
    const digest = expected.update(end).digest('hex');
    async function stream() {
        const request = {};
        const parser = createUsageParser('text/event-stream', request);
        const actual = createHash('sha256');
        let writes = 0;
        const sink = new Writable({ write(chunk, _, done) { writes++; actual.update(chunk); done(); } });
        const lifetime = createRequestLifetime(sink, new AbortController().signal, 30000);
        let sent = 0;
        const source = new ReadableStream({ pull(controller) {
            if (sent++ < blocks) controller.enqueue(block);
            else { controller.enqueue(end); controller.close(); }
        } });
        try {
            await forwardBody(source, sink, lifetime, () => {}, true, parser.consumeEvent);
            parser.finish();
            assert.equal(actual.digest('hex'), digest);
            assert.equal(request.tokensOut, 2048);
            return writes;
        } finally { lifetime.dispose(); }
    }
    await measure('SSE forwarding (8 concurrent streams)', concurrency * (blocks * block.length + end.length),
        async () => (await Promise.all(Array.from({ length: concurrency }, stream))).reduce((total, writes) => total + writes, 0));
}

main().catch(error => { console.error(error); process.exitCode = 1; });

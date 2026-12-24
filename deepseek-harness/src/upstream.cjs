const http = require('node:http');
const { addAbortListener } = require('node:events');
const { Readable, pipeline } = require('node:stream');

class Agent {
    #http;
    #https;
    #destroyed = false;
    #options;

    constructor({ connect = {} } = {}) {
        this.#options = { keepAlive: connect.keepAlive ?? true, keepAliveMsecs: connect.keepAliveInitialDelay ?? 15000,
            timeout: 4000 };
    }

    forProtocol(transport) {
        if (this.#destroyed) throw new Error('Upstream connection pool is closed');
        if (transport === http) return this.#http ??= new transport.Agent(this.#options);
        return this.#https ??= new transport.Agent(this.#options);
    }

    async destroy() {
        this.#destroyed = true;
        this.#http?.destroy();
        this.#https?.destroy();
    }
}

function watchConnection(request, secure) {
    request.once('socket', socket => {
        if (request.reusedSocket || !socket.connecting) return;
        const readyEvent = secure ? 'secureConnect' : 'connect';
        const done = () => {
            clearTimeout(timer);
            socket.removeListener(readyEvent, done);
            socket.removeListener('close', done);
        };
        const timer = setTimeout(() => request.destroy(Object.assign(new Error('Upstream connect timeout'), { code: 'ETIMEDOUT' })), 10000);
        timer.unref();
        socket.once(readyEvent, done);
        socket.once('close', done);
    });
}

function decode(message, encoding) {
    const codings = encoding.toLowerCase().split(',').map(coding => coding.trim());
    if (codings.length > 5) throw new Error('Too many upstream content encodings');
    if (codings.some(coding => !['gzip', 'x-gzip', 'deflate', 'br', 'zstd'].includes(coding))) return message;
    const zlib = require('node:zlib');
    if (codings.includes('zstd') && !zlib.createZstdDecompress) return message;
    const syncFlush = { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH };
    const decompress = {
        gzip: () => zlib.createGunzip(syncFlush),
        'x-gzip': () => zlib.createGunzip(syncFlush),
        br: () => zlib.createBrotliDecompress({ flush: zlib.constants.BROTLI_OPERATION_FLUSH, finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH }),
        zstd: () => zlib.createZstdDecompress(),
        // Some HTTP servers send raw DEFLATE under the same Content-Encoding.
        deflate: () => async function* (source) {
            const iterator = source[Symbol.asyncIterator]();
            const first = await iterator.next();
            if (first.done) return;
            const decoder = (first.value[0] & 15) === 8 ? zlib.createInflate(syncFlush) : zlib.createInflateRaw(syncFlush);
            const input = Readable.from((async function* () {
                try {
                    for (let next = first; !next.done; next = await iterator.next()) yield next.value;
                } finally { await iterator.return?.(); }
            })(), { objectMode: false });
            pipeline(input, decoder, () => {});
            yield* decoder;
        }
    };
    return pipeline(message, ...codings.reverse().map(coding => decompress[coding]()), () => {});
}

function responseFor(message, url, method, signal) {
    const status = message.statusCode;
    const header = name => message.headers[name.toLowerCase()];
    const headers = {
        get(name) {
            const value = header(name);
            return Array.isArray(value) ? value.join(', ') : value ?? null;
        },
        has: name => header(name) !== undefined,
        getSetCookie: () => message.headers['set-cookie'] || []
    };
    let readable = null;
    if (method === 'HEAD' || [204, 205, 304].includes(status)) {
        message.on('error', () => {});
        message.resume();
    } else {
        const encoding = message.headers['content-encoding'];
        readable = encoding ? decode(message, encoding) : message;
        // The bridge may await Cookie updates before it starts consuming the stream.
        readable.on('error', () => {});
        if (signal) {
            const abortListener = addAbortListener(signal, () => readable.destroy(signal.reason));
            readable.once('close', () => abortListener[Symbol.dispose]());
        }
    }
    let webBody;
    return {
        status, ok: status >= 200 && status < 300, headers, url: url.href, readable,
        get body() {
            if (!readable) return null;
            return webBody ??= Readable.toWeb(readable, {
                strategy: { highWaterMark: readable.readableHighWaterMark, size: chunk => chunk.byteLength }
            });
        }
    };
}

// Session.request handles redirect validation and only passes buffered request bodies.
async function fetch(input, { method = 'GET', headers, body, signal, dispatcher } = {}) {
    signal?.throwIfAborted();
    const url = new URL(input);
    const secure = url.protocol === 'https:';
    if ((!secure && url.protocol !== 'http:') || url.username || url.password) throw new TypeError('Invalid upstream URL');
    const transport = secure ? require('node:https') : http;
    return new Promise((resolve, reject) => {
        const request = transport.request(url, {
            method, signal, agent: dispatcher?.forProtocol(transport), joinDuplicateHeaders: true,
            headers: { accept: '*/*', 'accept-language': '*', 'accept-encoding': secure ? 'br, gzip, deflate' : 'gzip, deflate',
                'sec-fetch-mode': 'cors', 'user-agent': 'undici', ...headers }
        }, message => {
            try { resolve(responseFor(message, url, method, signal)); }
            catch (error) { message.destroy(); reject(error); }
        });
        request.once('error', error => reject(signal?.aborted ? signal.reason : error));
        request.once('upgrade', (_message, socket) => {
            socket.destroy();
            reject(new Error('Unexpected upstream protocol upgrade'));
        });
        watchConnection(request, secure);
        request.end(body);
    });
}

module.exports = { Agent, fetch };

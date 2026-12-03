const { Cookie, CookieJar, MemoryCookieStore } = require('tough-cookie');
const ORIGIN = 'https://chat.genai.um.edu.mo';
const HOSTS = new Set(['chat.genai.um.edu.mo', 'login.um.edu.mo', 'websso.um.edu.mo']);
const sessionWrites = new WeakMap();

class VersionedCookieStore extends MemoryCookieStore {
    revision = {};

    // updateCookie also uses putCookie. Reads only change lastAccessed unless they remove an expired cookie.
    putCookie(...args) {
        this.revision = {};
        return super.putCookie(...args);
    }

    removeCookie(...args) {
        this.revision = {};
        return super.removeCookie(...args);
    }

    removeCookies(...args) {
        this.revision = {};
        return super.removeCookies(...args);
    }

    removeAllCookies(...args) {
        this.revision = {};
        return super.removeAllCookies(...args);
    }
}

function cookieRevision(jar) {
    return jar.store instanceof VersionedCookieStore ? jar.store.revision : undefined;
}

function retryAfterMilliseconds(headers, now = Date.now()) {
    const value = headers.get('retry-after');
    const valueMs = headers.get('retry-after-ms');
    let delay = 0;
    if (value) delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
    const milliseconds = valueMs && /^\d+$/.test(valueMs) ? Number(valueMs) : 0;
    // Retain the advertised deadline up to the largest representable Date.
    return Math.min(8.64e15 - now, Math.max(0, Number.isNaN(delay) ? 0 : delay, milliseconds));
}

function createKeepaliveSchedule(session, now = Date.now, cooldown = { until: 0 }) {
    const healthyIdleMs = 120000;
    let lastActivityAt = now(), lastCheckAt = now(), failures = 0, retryAt, activityVersion = 0;
    let lastVerifiedProbeAt = -Infinity;
    const defer = retryAfterMs => {
        if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) cooldown.until = Math.max(cooldown.until, now() + retryAfterMs);
    };
    const snapshot = () => {
        const current = now();
        const expiresAt = session.expiresAt?.() ?? null;
        let nextCheckAt = retryAt ?? Math.min(lastActivityAt + healthyIdleMs, lastCheckAt + 300000);
        // A successful check at or after this deadline resolves the expiry hint.
        if (expiresAt !== null && expiresAt > lastCheckAt && retryAt === undefined) {
            const deadline = expiresAt - 60000 > lastCheckAt ? expiresAt - 60000 : expiresAt;
            nextCheckAt = Math.min(nextCheckAt, Math.max(lastCheckAt + 30000, deadline));
        }
        return { nextCheckAt: Math.max(current, nextCheckAt, cooldown.until), expiresAt, lastActivityAt, activityVersion, cooldownAt: cooldown.until,
            expiring: expiresAt !== null && expiresAt - current <= 60000 };
    };
    return {
        activity(authenticated = true) {
            lastActivityAt = now();
            if (authenticated) { activityVersion++; failures = 0; retryAt = undefined; }
        },
        checked(verifiedProbe = false) {
            lastCheckAt = now(); lastActivityAt = lastCheckAt; failures = 0; retryAt = undefined;
            lastVerifiedProbeAt = verifiedProbe ? lastCheckAt : -Infinity;
            if (cooldown.until <= lastCheckAt) cooldown.until = 0;
        },
        defer,
        expedite(notBefore) {
            const current = now();
            if (current < lastVerifiedProbeAt + healthyIdleMs) return false;
            retryAt ??= Math.min(snapshot().nextCheckAt, Math.max(current, notBefore));
            return true;
        },
        failed(retryAfterMs = 0, fast = false) {
            lastCheckAt = now();
            lastVerifiedProbeAt = -Infinity;
            const baseDelay = fast ? 1000 : 30000;
            const delay = Math.min(baseDelay * 2 ** Math.min(failures++, 9), 300000);
            defer(retryAfterMs);
            retryAt = now() + delay;
        },
        lastActivityAt: () => lastActivityAt,
        activityVersion: () => activityVersion,
        retryAt: () => retryAt,
        cooldownAt: () => cooldown.until,
        snapshot
    };
}

function createSessionPersistence(session, secrets, isCurrent, onState = () => {}, initiallySaved = false) {
    const fingerprint = snapshot => JSON.stringify({ ...snapshot, cookies: snapshot.cookies?.map(cookie => {
        const value = { ...cookie }; delete value.lastAccessed; return value;
    }) });
    let saved = initiallySaved ? fingerprint(session.jar.toJSON()) : undefined;
    let savedRevision = initiallySaved ? cookieRevision(session.jar) : undefined;
    let requested, pending;
    const save = () => {
        if (!isCurrent()) return Promise.resolve(false);
        const jar = session.jar;
        const revision = cookieRevision(jar);
        if (revision && revision === savedRevision && !pending) return Promise.resolve(true);
        const snapshot = jar.toJSON();
        const nextFingerprint = fingerprint(snapshot);
        if (nextFingerprint === saved && !pending) {
            savedRevision = revision;
            return Promise.resolve(true);
        }
        requested = { fingerprint: nextFingerprint, value: JSON.stringify(snapshot), revision };
        if (pending) return pending;
        const previous = sessionWrites.get(secrets) || Promise.resolve();
        pending = previous.catch(() => {}).then(async () => {
            try {
                while (requested && isCurrent()) {
                    const value = requested; requested = undefined;
                    if (value.fingerprint === saved) {
                        savedRevision = value.revision;
                        continue;
                    }
                    await secrets.store('session', value.value);
                    if (!isCurrent()) return false;
                    saved = value.fingerprint;
                    savedRevision = value.revision;
                    onState('saved');
                }
                return isCurrent();
            } catch {
                requested = undefined;
                if (isCurrent()) onState('error');
                return false;
            } finally { pending = undefined; } // Later changes must start a new writer as soon as this one drains.
        });
        sessionWrites.set(secrets, pending);
        return pending;
    };
    return { save, flush: () => pending || Promise.resolve() };
}

class Session {
    constructor(saved, trace = () => {}) {
        const store = new VersionedCookieStore();
        this.jar = saved ? CookieJar.fromJSON(saved, store) : new CookieJar(store);
        this.trace = trace;
    }
    expiresAt() {
        const token = this.jar.getCookiesSync(ORIGIN, { expire: false }).find(cookie => cookie.key === 'token');
        if (!token) return null;
        const deadlines = [];
        const cookieExpiry = token.expiryTime();
        if (Number.isFinite(cookieExpiry)) deadlines.push(cookieExpiry);
        if (token.value.length <= 16384) {
            try {
                const parts = token.value.split('.');
                const claims = parts.length === 3 ? JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) : null;
                if (Number.isSafeInteger(claims?.exp) && claims.exp > 0 && claims.exp <= 8640000000000) deadlines.push(claims.exp * 1000);
            } catch {}
        }
        return deadlines.length ? Math.min(...deadlines) : null;
    }
    async request(url, options = {}) {
        const jar = this.jar;
        let current = new URL(url);
        let method = options.method || 'GET';
        let body = options.body;
        for (let count = 0; count < 20; count++) {
            if (current.protocol !== 'https:' || !HOSTS.has(current.host)) throw new Error('Untrusted authentication destination');
            const headers = { ...options.headers, Cookie: await jar.getCookieString(current.href) };
            this.trace(`HTTP ${method} ${current.hostname}`);
            let response;
            try {
                response = await (options.fetch || fetch)(current, { method, body, headers, redirect: 'manual', signal: options.signal || AbortSignal.timeout(120000), ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}) });
            } catch (error) {
                const code = error.cause?.code || (typeof error.code === 'string' ? error.code : error.name);
                this.trace(`Transport failure: ${/^[A-Za-z0-9_]+$/.test(code) ? code : 'UNKNOWN'}`);
                throw error;
            }
            this.trace(`HTTP status ${response.status}`);
            const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
            for (const cookie of setCookies) await jar.setCookie(cookie, current.href);
            const location = response.headers.get('location');
            if (![301, 302, 303, 307, 308].includes(response.status) || !location) return response;
            const next = new URL(location, current);
            if (options.checkSession && next.protocol === 'https:' && HOSTS.has(next.host) &&
                (next.origin !== ORIGIN || /^\/(?:auth|oauth\/oidc\/login)\/?$/.test(next.pathname))) return response;
            await response.body?.cancel();
            if (response.status === 303 || ([301, 302].includes(response.status) && method === 'POST')) { method = 'GET'; body = undefined; }
            if (body && next.origin !== current.origin) throw new Error('Cross-origin POST redirect refused');
            current = next;
        }
        throw new Error('Too many authentication redirects');
    }
    async valid(signal, fetch) {
        const response = await this.request(`${ORIGIN}/api/v1/auths/`, { signal, checkSession: true, ...(fetch ? { fetch } : {}) });
        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        await response.body?.cancel();
        if (response.ok && contentType.includes('application/json')) return true;
        if (response.status === 401) return false;
        if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.get('location')) {
            const next = new URL(response.headers.get('location'), response.url || ORIGIN);
            if (next.protocol === 'https:' && HOSTS.has(next.host) &&
                (next.origin !== ORIGIN || /^\/(?:auth|oauth\/oidc\/login)\/?$/.test(next.pathname))) return false;
        }
        if (response.ok && contentType.includes('text/html') && response.url &&
            ['login.um.edu.mo', 'websso.um.edu.mo'].includes(new URL(response.url).hostname)) return false;
        throw Object.assign(new Error('Session check temporarily unavailable'), {
            code: 'SESSION_UNAVAILABLE', status: response.status, retryAfterMs: retryAfterMilliseconds(response.headers)
        });
    }
}

function forms(html, url) {
    return require('./auth-forms').forms(html, url);
}
async function login(session, credentials, signal, trace = () => {}) {
    trace('Checking saved session');
    if (await session.valid(signal)) return;
    trace('Starting OIDC redirects');
    let response = await session.request(`${ORIGIN}/oauth/oidc/login`, { signal });
    let submitted = false;
    for (let step = 0; step < 12; step++) {
        const html = await response.text();
        const available = forms(html, response.url);
        const passwordForm = available.find(form => form.fields.some(field => field.type === 'password'));
        trace(`Authentication step ${step + 1}: ${passwordForm ? 'password form' : 'federation or completion page'}`);
        let form;
        if (passwordForm) {
            if (submitted) { trace('Password form returned after submission; credentials rejected or additional verification required'); throw new Error('UMPASS rejected login. Check credentials or required verification.'); }
            if (new URL(passwordForm.action).origin !== 'https://websso.um.edu.mo') throw new Error('Unexpected password destination');
            form = passwordForm;
            submitted = true;
        } else {
            form = available.find(item => item.fields.some(field => ['SAMLRequest', 'SAMLResponse', 'wresult'].includes(field.name)) && item.fields.every(field => field.type === 'hidden'));
        }
        if (!form) {
            trace('No supported form; validating resulting API session');
            if (await session.valid(signal)) return;
            trace('Resulting API session invalid; unsupported or interactive step');
            throw new Error('Interactive verification or unsupported login step required; no browser was opened.');
        }
        if (form.method !== 'POST') throw new Error('Unsupported authentication form method');
        const body = new URLSearchParams();
        for (const field of form.fields) {
            if (['checkbox', 'submit', 'button'].includes(field.type)) continue;
            body.append(field.name, field.name === 'UserName' && passwordForm ? credentials.username : field.type === 'password' ? credentials.password : field.value);
        }
        trace(passwordForm ? 'Submitting credentials once' : 'Submitting federation form');
        response = await session.request(form.action, { method: 'POST', body, signal });
    }
    throw new Error('Authentication step limit exceeded');
}
module.exports = { Cookie, Session, createKeepaliveSchedule, createSessionPersistence, retryAfterMilliseconds, forms, ORIGIN, login };

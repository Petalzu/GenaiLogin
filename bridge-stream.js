function createRequestLifetime(response, parentSignal, idleMs = 0) {
	const controller = new AbortController();
	const signal = AbortSignal.any([parentSignal, controller.signal]);
	let timer;
	let disposed = false;
	const expire = () => controller.abort(new DOMException('Upstream idle timeout', 'TimeoutError'));
	const touch = () => {
		if (idleMs === 0 || disposed || signal.aborted) return;
		if (timer) { timer.refresh(); return; }
		timer = setTimeout(expire, idleMs);
		timer.unref?.();
	};
	const cancel = () => {
		if (!response.writableFinished) controller.abort(new DOMException('Client disconnected', 'AbortError'));
	};
	const dispose = () => {
		if (disposed) return;
		disposed = true;
		clearTimeout(timer);
		timer = undefined;
		response.off('close', cancel);
		signal.removeEventListener('abort', dispose);
	};
	response.once('close', cancel);
	signal.addEventListener('abort', dispose, { once: true });
	if (response.destroyed) cancel();
	if (signal.aborted) dispose();
	touch();
	const setIdleTimeout = milliseconds => {
		if (idleMs !== milliseconds) {
			clearTimeout(timer);
			timer = undefined;
			idleMs = milliseconds;
		}
		touch();
	};
	return { signal, touch, dispose, setIdleTimeout };
}

function waitForSignal(promise, signal) {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const aborted = () => { signal.removeEventListener('abort', aborted); reject(signal.reason); };
		signal.addEventListener('abort', aborted, { once: true });
		Promise.resolve(promise).then(value => {
			signal.removeEventListener('abort', aborted); resolve(value);
		}, error => {
			signal.removeEventListener('abort', aborted); reject(error);
		});
		if (signal.aborted) aborted();
	});
}

const reasoningFields = ['cot_summary', 'reasoning_text', 'reasoning_content', 'reasoning', 'thinking'];
const reasoningMetadata = ['cot_id', 'reasoning_opaque', 'signature'];
const thinkingFields = [...reasoningFields, ...reasoningMetadata];
const separatedFields = [...thinkingFields, 'role'];
const controlFields = new Set([...separatedFields, 'content', 'tool_calls', 'function_call', 'refusal']);

function hasText(value) { return typeof value === 'string' && value.length > 0; }

function splitMixedEvent(bytes, start, end, singleLineBytes, onEvent, normalize, reasoningByChoice, metadataByChoice, reasoningIds) {
	const text = bytes.toString('utf8', start, singleLineBytes >= 0 ? start + singleLineBytes : end);
	let data, lineLength, lines;
	if (singleLineBytes >= 0 && text.startsWith('data:')) {
		data = text.slice(text[5] === ' ' ? 6 : 5);
		lineLength = text.length;
	} else {
		lines = text.split(/\r\n|\r|\n/).filter(Boolean);
		lineLength = 0;
		const dataLines = [];
		for (const line of lines) {
			lineLength = Math.max(lineLength, line.length);
			if (line.startsWith('data:')) dataLines.push(line.slice(line[5] === ' ' ? 6 : 5));
		}
		if (!dataLines.length) {
			if (lineLength > 64 * 1024) onEvent?.(undefined, { dropped: true });
			return;
		}
		data = dataLines.join('\n');
	}
	const trimmed = data.trim();
	if (!trimmed || trimmed === '[DONE]') return;
	let event;
	try { event = JSON.parse(data); }
	catch { onEvent?.(undefined, { invalid: true, dataLength: data.length, lineLength }); return; }
	onEvent?.(event, { dataLength: data.length, lineLength });
	if (!normalize || !Array.isArray(event?.choices) || !event.choices.length) return;
	let thinkingChoices;
	let choices;
	for (let index = 0; index < event.choices.length; index++) {
		const choice = event.choices[index];
		if (!choice || typeof choice !== 'object') continue;
		let delta = choice.delta ?? {};
		if (typeof delta !== 'object') continue;
		const choiceIndex = choice.index ?? 0;
		const hasReasoningText = hasText(delta.cot_summary) || hasText(delta.reasoning_text) || hasText(delta.reasoning_content) ||
			hasText(delta.reasoning) || hasText(delta.thinking);
		if (!hasReasoningText && !delta.cot_id && !delta.reasoning_opaque && !delta.signature && !reasoningByChoice.has(choiceIndex)) {
			if (choice.finish_reason) metadataByChoice.delete(choiceIndex);
			continue;
		}
		if (hasReasoningText && !reasoningByChoice.has(choiceIndex)) {
			metadataByChoice.delete(choiceIndex);
			reasoningIds.delete(choiceIndex);
		}
		let metadata = metadataByChoice.get(choiceIndex), upstreamId, normalizedDelta;
		let hasReasoning = hasReasoningText;
		for (const field of reasoningMetadata) {
			const value = delta[field];
			if (typeof value !== 'string' || !value) continue;
			// Keep the upstream ID preference: opaque, then cot_id, then signature.
			if (!upstreamId || field === 'reasoning_opaque') upstreamId = value;
			if (!hasReasoningText && metadata?.[field] === value) {
				normalizedDelta ??= { ...delta };
				delete normalizedDelta[field];
			} else {
				hasReasoning = true;
				metadata ??= {};
				metadata[field] = value;
				metadataByChoice.set(choiceIndex, metadata);
			}
		}
		if (upstreamId) reasoningIds.set(choiceIndex, upstreamId);
		else if (hasReasoningText && reasoningMetadata.every(field => delta[field] == null || delta[field] === '')) {
			let identifier = reasoningIds.get(choiceIndex);
			if (!identifier) {
				identifier = `genai-${require('node:crypto').randomUUID()}`;
				reasoningIds.set(choiceIndex, identifier);
			}
			normalizedDelta ??= { ...delta };
			normalizedDelta.cot_id = identifier;
		}
		if (normalizedDelta) {
			delta = normalizedDelta;
			choices ??= event.choices.slice();
			choices[index] = { ...choice, delta };
		}
		if (choice.finish_reason) metadataByChoice.delete(choiceIndex);
		const hasOutput = Boolean(delta.content || delta.tool_calls?.length || delta.function_call || delta.refusal || choice.finish_reason);
		if (hasReasoning) {
			reasoningByChoice.add(choiceIndex);
		} else if (reasoningByChoice.has(choiceIndex) && !hasOutput &&
			Object.entries(choice).every(([field, value]) => ['index', 'delta', 'finish_reason'].includes(field) ||
				['logprobs', 'stop_reason', 'token_ids'].includes(field) && value == null) &&
			Object.entries(delta).every(([field, value]) => controlFields.has(field) &&
				(field === 'role' && value === 'assistant' || value === '' || value == null || Array.isArray(value) && value.length === 0))) {
			choices ??= event.choices.slice();
			choices[index] = undefined;
			continue;
		}
		if (hasOutput || !hasReasoning) {
			reasoningByChoice.delete(choiceIndex);
			reasoningIds.delete(choiceIndex);
		}
		if (!hasReasoning || typeof delta.content !== 'string' || !delta.content) continue;
		const thinking = {};
		const content = { ...delta };
		for (const field of separatedFields) {
			if (Object.hasOwn(delta, field)) { thinking[field] = delta[field]; delete content[field]; }
		}
		(thinkingChoices ??= []).push({ index: choice.index ?? 0, delta: thinking, finish_reason: null });
		choices ??= event.choices.slice();
		choices[index] = { ...choice, delta: content };
	}
	if (!choices) return;
	const metadata = lines?.filter(line => !line.startsWith('data:')).join('\n');
	const prefix = metadata ? metadata + '\n' : '';
	choices = choices.filter(choice => choice !== undefined);
	if (!thinkingChoices) return Buffer.from(`${prefix}data: ${JSON.stringify({ ...event, choices })}\n\n`);
	const first = { ...event, choices: thinkingChoices };
	delete first.usage;
	return Buffer.from(`${prefix}data: ${JSON.stringify(first)}\n\n${prefix}data: ${JSON.stringify({ ...event, choices })}\n\n`);
}

const SSE_HEARTBEAT = Buffer.from(': keep-alive\n\n');
const UTF8_BOM = Buffer.from('\uFEFF');

function createMixedReasoningTransform(Transform, lifetime, consume, onEvent, heartbeatEnabled) {
	const reasoningByChoice = new Set();
	const metadataByChoice = new Map();
	const reasoningIds = new Map();
	// Set by the framing scan. An unfinished event can still have another data or metadata line.
	const noLine = -1, multipleLines = -2;
	let singleLineBytes = noLine;
	const rewrite = (bytes, start, end, normalize = true) => splitMixedEvent(bytes, start, end, normalize ? singleLineBytes : noLine,
		onEvent, normalize, reasoningByChoice, metadataByChoice, reasoningIds);
	const parts = [];
	let batches;
	let size = 0;
	let passthrough = false;
	let lineHasBytes = false;
	let pendingCR = false;
	let pendingBoundary = false;
	const limit = 1024 * 1024;
	const bufferedEvent = () => batches ? Buffer.concat(batches.concat(parts), size) : parts.length === 1 ? parts[0] : Buffer.concat(parts, size);
	const resetEvent = () => { batches = undefined; parts.length = 0; size = 0; passthrough = false; };
	let checkingBOM = heartbeatEnabled, bomBytes = 0, sentHeartbeat = false;
	const monitor = new Transform({
		transform(chunk, encoding, callback) {
			lifetime.touch();
			try { consume(chunk); } catch (error) { callback(error); return; }
			if (checkingBOM) {
				// A UTF-8 BOM is valid only at the start of the stream, before comments.
				let matched = 0;
				while (matched < chunk.length && bomBytes < UTF8_BOM.length && chunk[matched] === UTF8_BOM[bomBytes]) {
					matched++;
					bomBytes++;
				}
				if (bomBytes === UTF8_BOM.length) {
					if (!sentHeartbeat) this.push(UTF8_BOM);
					chunk = chunk.subarray(matched);
				} else if (matched === chunk.length) {
					callback(); return;
				} else if (bomBytes > matched) {
					chunk = Buffer.concat([UTF8_BOM.subarray(0, bomBytes - matched), chunk]);
				}
				checkingBOM = false;
			}
			if (!chunk.length) { callback(); return; }
			const append = bytes => {
				if (!bytes.length) return;
				if (!passthrough && size + bytes.length > limit) {
					if (batches) for (const batch of batches) this.push(batch);
					for (const part of parts) this.push(part);
					resetEvent();
					passthrough = true;
				}
				if (passthrough) this.push(bytes);
				else {
					parts.push(bytes);
					size += bytes.length;
					// Keep a fragmented event from retaining one backing buffer per network read.
					if (parts.length === 256) {
						(batches ??= []).push(Buffer.concat(parts));
						parts.length = 0;
					}
				}
			};
			let start = 0;
			let unsent = 0;
			// Batch adjacent unchanged events from the same upstream chunk.
			const emit = end => {
				if (unsent < end) this.push(unsent === 0 && end === chunk.length ? chunk : chunk.subarray(unsent, end));
				unsent = end;
			};
			const finish = end => {
				if (!size && !passthrough && end - start <= limit) {
					const replacement = rewrite(chunk, start, end);
					if (replacement) { emit(start); this.push(replacement); unsent = end; }
				} else {
					emit(start);
					append(chunk.subarray(start, end));
					if (passthrough) onEvent?.(undefined, { dropped: true });
					else {
						const event = bufferedEvent();
						this.push(rewrite(event, 0, event.length) ?? event);
					}
					resetEvent();
					unsent = end;
				}
				singleLineBytes = noLine;
				start = end;
			};
			let offset = 0;
			if (pendingCR) {
				if (chunk[0] === 10) offset = 1;
				if (pendingBoundary) finish(offset);
				pendingCR = pendingBoundary = false;
			}
			// Keep independent cursors so CR/LF searches never rescan the same range.
			let cr = chunk.indexOf(13, offset), lf = chunk.indexOf(10, offset);
			while (cr >= 0 || lf >= 0) {
				const isCR = cr >= 0 && (lf < 0 || cr < lf);
				const newline = isCR ? cr : lf;
				const boundary = newline === offset && !lineHasBytes;
				if (!boundary) singleLineBytes = singleLineBytes === noLine ? size + newline - start : multipleLines;
				lineHasBytes = false;
				offset = newline + 1;
				if (isCR) {
					if (offset === chunk.length) {
						pendingCR = true;
						pendingBoundary = boundary;
						break;
					}
					if (lf === offset) lf = chunk.indexOf(10, ++offset);
					cr = chunk.indexOf(13, offset);
				} else {
					// A blank LF line immediately after this line closes the event.
					if (!boundary && chunk[offset] === 10) finish(++offset);
					lf = chunk.indexOf(10, offset);
				}
				if (boundary) finish(offset);
			}
			if (offset < chunk.length) lineHasBytes = true;
			emit(start);
			if (start < chunk.length) append(start === 0 ? chunk : chunk.subarray(start));
			callback();
		},
		flush(callback) {
			if (checkingBOM && bomBytes) this.push(UTF8_BOM.subarray(0, bomBytes));
			if (passthrough) onEvent?.(undefined, { dropped: true });
			else if (size) {
				const event = bufferedEvent();
				this.push(rewrite(event, 0, event.length, pendingBoundary) ?? event);
			}
			resetEvent();
			callback();
		},
		destroy(error, callback) {
			if (passthrough) onEvent?.(undefined, { dropped: true });
			else if (size) {
				const event = bufferedEvent();
				rewrite(event, 0, event.length, false);
			}
			resetEvent();
			callback(error);
		}
	});
	if (heartbeatEnabled) monitor.sendHeartbeat = () => {
		// An oversized event can already have been partially written downstream.
		if (passthrough) return;
		sentHeartbeat = true;
		monitor.push(SSE_HEARTBEAT);
	};
	return monitor;
}

async function forwardBody(body, response, lifetime, consume, normalizeMixedReasoning = false, onEvent, { writeHead, heartbeatMs = 0 } = {}) {
	const { Readable, Transform } = require('node:stream');
	const { pipeline, finished } = require('node:stream/promises');
	const heartbeatEnabled = Boolean(writeHead && normalizeMixedReasoning && heartbeatMs > 0);
	const monitor = normalizeMixedReasoning ? createMixedReasoningTransform(Transform, lifetime, consume, onEvent, heartbeatEnabled) : new Transform({
		transform(chunk, encoding, callback) {
			lifetime.touch();
			try { consume(chunk); callback(null, chunk); } catch (error) { callback(error); }
		}
	});
	const source = body instanceof Readable ? body : Readable.fromWeb(body);
	if (!writeHead) {
		await pipeline(source, monitor, response, { signal: lifetime.signal });
		return;
	}
	// A body chunk or the first heartbeat commits the response headers.
	const startResponse = () => { if (!response.headersSent) writeHead(); };
	const heartbeat = heartbeatEnabled ? setTimeout(() => {
		if (lifetime.signal.aborted || response.destroyed || response.writableEnded || monitor.destroyed || monitor.writableEnded) return;
		if (!response.writableNeedDrain && !monitor.readableLength) monitor.sendHeartbeat();
		heartbeat.refresh();
	}, heartbeatMs) : undefined;
	heartbeat?.unref();
	const onData = () => { startResponse(); heartbeat?.refresh(); };
	monitor.on('data', onData);
	try {
		// Leave the HTTP response writable after an upstream failure before the first write.
		await pipeline(source, monitor, response, { signal: lifetime.signal, end: false });
		startResponse();
		const done = finished(response, { cleanup: true });
		response.end();
		await done;
	} finally {
		clearTimeout(heartbeat);
		monitor.off('data', onData);
	}
}

function createBridgeAdmission({ maxActive = 32, maxQueued = 64, maxBytes = 128 * 1024 * 1024, queueTimeoutMs = 60000 } = {}) {
	let active = 0, reservedBytes = 0;
	const queue = new Set(); // Insertion order preserves FIFO with constant-time cancellation.
	const busy = code => Object.assign(new Error(code === 'BRIDGE_QUEUE_TIMEOUT' ? 'GENAI bridge queue timed out; retry later.' : 'GENAI bridge is busy; retry later.'), { code });
	const canGrant = bytes => active < maxActive && reservedBytes + bytes <= maxBytes;
	const drain = () => {
		for (const entry of queue) {
			if (!canGrant(entry.bytes)) break;
			queue.delete(entry);
			entry.grant();
		}
	};
	const grant = bytes => {
		active++;
		reservedBytes += bytes;
		let released = false, retained = bytes;
		return { bytes, shrink(value) {
			if (released || !Number.isSafeInteger(value) || value < 0 || value >= retained) return;
			reservedBytes -= retained - value; retained = value; drain();
		}, release() {
			if (released) return;
			released = true; active--; reservedBytes -= retained; drain();
		} };
	};
	return {
		acquire(bytes, signal) {
			signal.throwIfAborted();
			if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > maxBytes) return Promise.reject(busy('BRIDGE_BUSY'));
			if (!queue.size && canGrant(bytes)) return Promise.resolve(grant(bytes));
			if (queue.size >= maxQueued) return Promise.reject(busy('BRIDGE_BUSY'));
			return new Promise((resolve, reject) => {
				const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
				const remove = error => {
					if (!queue.delete(entry)) return;
					cleanup(); reject(error); drain();
				};
				const abort = () => remove(signal.reason);
				const entry = { bytes, grant() { cleanup(); resolve(grant(bytes)); } };
				queue.add(entry);
				signal.addEventListener('abort', abort, { once: true });
				const timer = setTimeout(() => remove(busy('BRIDGE_QUEUE_TIMEOUT')), queueTimeoutMs);
				timer.unref?.();
				if (signal.aborted) abort();
			});
		},
		snapshot: () => ({ active, queued: queue.size, reservedBytes, maxActive, maxQueued, maxBytes })
	};
}

function proxyResponseHeaders(headers, contentType = headers.get('content-type') || 'application/json') {
	const result = { 'content-type': contentType };
	for (const name of ['retry-after', 'retry-after-ms', 'x-request-id', 'request-id', 'x-correlation-id']) {
		const value = headers.get(name);
		if (value) result[name] = value;
	}
	return result;
}

function transportCode(error) {
	return [error?.cause?.code, error?.code, error?.name].find(code =>
		typeof code === 'string' && /^[A-Za-z0-9_]+$/.test(code)) || 'UNKNOWN';
}

module.exports = { createRequestLifetime, waitForSignal, forwardBody, createBridgeAdmission, proxyResponseHeaders, transportCode };

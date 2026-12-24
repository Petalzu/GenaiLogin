window.__ModuleLoader__.load({
	id: '@local/genai-deepseek',
	factory(require) {
		const React = require('react');
		const h = React.createElement;
		const { useState, useEffect, useRef, useCallback } = React;
		const PANEL_ID = 'genai-deepseek';
		const API = '/genai-deepseek';
		const MODEL_ID = 'DeepSeek-V4.1-Flash-1214';
		const BRIDGE_KEY = 'local-browser-session';
		const CSS = ".gd-root {\n\t--gd-green: var(--dsw-alias-state-success-primary, #43d392);\n\t--gd-blue: var(--dsw-alias-brand-primary, #6ba9ff);\n\t--gd-amber: var(--dsw-alias-state-warn-primary, #f3bd69);\n\t--gd-red: var(--dsw-alias-state-error-primary, #f27a7a);\n\t--gd-muted: var(--dsw-alias-label-secondary, #8c99a8);\n\t--gd-text: var(--dsw-alias-label-primary, #e8eef5);\n\t--gd-border: var(--dsw-alias-border-l1, rgba(150, 170, 190, 0.2));\n\t--gd-border-strong: var(--dsw-alias-border-l2, rgba(150, 170, 190, 0.34));\n\t--gd-bg: var(--dsw-alias-bg-base, #10151c);\n\t--gd-panel: var(--dsw-alias-bg-layer-1, #1a222c);\n\t--gd-raised: var(--dsw-alias-bg-layer-2, #202a35);\n\t--gd-overlay: var(--dsw-alias-bg-overlay, #202a35);\n\theight: 100%;\n\toverflow-x: hidden;\n\toverflow-y: auto;\n\tbox-sizing: border-box;\n\tcolor: var(--gd-text);\n\tbackground: var(--gd-bg);\n\tfont-family: \"Aptos\", \"Segoe UI\", sans-serif;\n\tfont-size: 12px;\n\tscrollbar-gutter: stable;\n}\n.gd-root *, .gd-root *::before, .gd-root *::after { box-sizing: border-box; }\n.gd-root button, .gd-root input { font: inherit; color: inherit; }\n.gd-page {\n\tpadding: calc(var(--dsh-frame-top-clearance, 0px) + 28px) 20px 48px;\n\tmin-height: 100%;\n}\n.gd-shell { width: 100%; max-width: 620px; margin: 0 auto; padding: 0 0 16px; }\n.gd-brand { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; }\n.gd-brand-copy { min-width: 0; flex: 1; }\n.gd-brand-mark {\n\tdisplay: grid;\n\twidth: 36px;\n\theight: 36px;\n\tplace-items: center;\n\tborder: 1px solid color-mix(in srgb, var(--gd-green) 50%, transparent);\n\tborder-radius: 10px;\n\tcolor: var(--dsw-alias-bg-base, #0d1c18);\n\tbackground: var(--gd-green);\n\tfont-size: 19px;\n\tfont-weight: 800;\n\tflex: 0 0 auto;\n}\n.gd-eyebrow { color: var(--gd-green); font-size: 9px; font-weight: 800; letter-spacing: 1.1px; }\n.gd-root h1 { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; margin: 2px 0 0; font-size: 18px; letter-spacing: 0; line-height: 1.3; }\n.gd-subtitle { display: block; margin-top: 4px; color: var(--gd-muted); font-size: 11px; line-height: 1.45; }\n.gd-version-tag { margin-left: 7px; padding: 2px 7px; border: 1px solid var(--gd-border); border-radius: 999px; color: var(--gd-muted); background: color-mix(in srgb, var(--gd-text) 5%, transparent); font-size: 10px; font-weight: 650; vertical-align: 2px; }\n.gd-icon-button {\n\twidth: 31px;\n\theight: 31px;\n\tmargin-left: auto;\n\tborder: 1px solid var(--gd-border);\n\tborder-radius: 8px;\n\tbackground: transparent;\n\tcursor: pointer;\n\tfont-size: 17px;\n\tline-height: 1;\n\tflex: 0 0 auto;\n}\n.gd-icon-button:hover, .gd-icon-button:focus-visible { border-color: var(--gd-blue); background: color-mix(in srgb, var(--gd-blue) 12%, transparent); outline: none; }\n.gd-icon-button:disabled { opacity: 0.5; cursor: default; }\n.gd-status-banner {\n\tdisplay: flex;\n\talign-items: center;\n\tgap: 9px;\n\tmin-height: 58px;\n\tpadding: 10px 11px;\n\tborder: 1px solid var(--gd-border);\n\tborder-radius: 11px;\n\tbackground: color-mix(in srgb, var(--gd-text) 4%, transparent);\n}\n.gd-status-dot { width: 9px; height: 9px; flex: 0 0 auto; border-radius: 50%; background: var(--gd-muted); box-shadow: 0 0 0 4px color-mix(in srgb, var(--gd-muted) 14%, transparent); }\n.gd-status-dot.gd-connected { background: var(--gd-green); box-shadow: 0 0 0 4px color-mix(in srgb, var(--gd-green) 14%, transparent); }\n.gd-status-dot.gd-busy { background: var(--gd-amber); box-shadow: 0 0 0 4px color-mix(in srgb, var(--gd-amber) 14%, transparent); }\n.gd-status-dot.gd-error { background: var(--gd-red); box-shadow: 0 0 0 4px color-mix(in srgb, var(--gd-red) 14%, transparent); }\n.gd-status-dot.gd-warning { background: var(--gd-amber); box-shadow: 0 0 0 4px color-mix(in srgb, var(--gd-amber) 14%, transparent); }\n.gd-status-copy { min-width: 0; display: flex; flex-direction: column; gap: 3px; }\n.gd-status-copy strong { overflow-wrap: anywhere; font-size: 13px; }\n.gd-status-copy small { color: var(--gd-muted); overflow-wrap: anywhere; line-height: 1.4; }\n.gd-session-warning { color: var(--gd-amber); line-height: 1.5; margin: 8px 2px 0; }\n.gd-port-badge { margin-left: auto; padding: 4px 7px; border: 1px solid color-mix(in srgb, var(--gd-blue) 35%, transparent); border-radius: 6px; color: var(--gd-blue); background: color-mix(in srgb, var(--gd-blue) 10%, transparent); font-size: 10px; white-space: nowrap; }\n.gd-error-banner {\n\tdisplay: flex;\n\tflex-wrap: wrap;\n\talign-items: center;\n\tgap: 8px;\n\tmargin-top: 10px;\n\tpadding: 9px 10px;\n\tborder: 1px solid color-mix(in srgb, var(--gd-red) 45%, transparent);\n\tborder-radius: 9px;\n\tcolor: var(--gd-text);\n\tbackground: color-mix(in srgb, var(--gd-red) 10%, transparent);\n\tline-height: 1.45;\n}\n.gd-error-banner span { flex: 1; min-width: 150px; overflow-wrap: anywhere; }\n.gd-notice {\n\tmargin-top: 10px;\n\tpadding: 8px 10px;\n\tborder: 1px solid color-mix(in srgb, var(--gd-green) 40%, transparent);\n\tborder-radius: 9px;\n\tcolor: var(--gd-text);\n\tbackground: color-mix(in srgb, var(--gd-green) 9%, transparent);\n\tline-height: 1.45;\n}\n.gd-section-label { display: flex; align-items: center; justify-content: space-between; margin: 16px 2px 7px; color: var(--gd-muted); font-size: 9px; font-weight: 800; letter-spacing: 1px; }\n.gd-metric-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }\n.gd-metric {\n\tposition: relative;\n\tmin-width: 0;\n\tmin-height: 78px;\n\tpadding: 10px;\n\tborder: 1px solid var(--gd-border);\n\tborder-radius: 10px;\n\tbackground: color-mix(in srgb, var(--gd-text) 5%, transparent);\n\tcursor: default;\n\toutline: none;\n\ttransition: border-color 120ms ease, background 120ms ease;\n}\n.gd-metric:hover, .gd-metric:focus-visible { z-index: 10; border-color: color-mix(in srgb, var(--gd-blue) 60%, transparent); background: color-mix(in srgb, var(--gd-blue) 9%, transparent); }\n.gd-metric-label { color: var(--gd-muted); font-size: 9px; font-weight: 800; letter-spacing: 0.7px; }\n.gd-metric-value { display: block; margin-top: 7px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--gd-text); font-size: 19px; font-weight: 750; }\n.gd-metric-detail { display: block; margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--gd-muted); font-size: 10px; }\n.gd-token-detail { white-space: pre-line; overflow-wrap: anywhere; overflow: visible; }\n.gd-usage-breakdown { margin-top: 10px; overflow-wrap: anywhere; white-space: normal; }\n.gd-usage-row { padding: 8px 0; border-top: 1px solid var(--gd-border); }\n.gd-usage-row strong, .gd-usage-row small { display: block; }\n.gd-usage-row small { margin-top: 4px; color: var(--gd-muted); line-height: 1.5; }\n.gd-usage-note { color: var(--gd-muted); white-space: normal; line-height: 1.5; }\n.gd-usage-hover:hover, .gd-usage-hover:focus-within { z-index: 10; }\n.gd-usage-hover > .gd-hover-card { top: 100%; pointer-events: auto; max-height: 320px; overflow-y: auto; }\n.gd-usage-hover:hover > .gd-hover-card, .gd-usage-hover:focus-within > .gd-hover-card { display: block; }\n.gd-history-bar {\n\tposition: relative;\n\tdisplay: flex;\n\tflex-wrap: wrap;\n\talign-items: center;\n\tgap: 7px;\n\tmin-width: 0;\n\tmargin-top: 15px;\n\tpadding: 7px 9px;\n\tborder: 1px solid var(--gd-border);\n\tborder-radius: 8px;\n\tbackground: color-mix(in srgb, var(--gd-text) 4%, transparent);\n\tcolor: var(--gd-muted);\n\tfont-size: 10px;\n\twhite-space: nowrap;\n}\n.gd-history-bar strong { flex: 0 0 auto; color: var(--gd-amber); font-size: 11px; }\n.gd-history-meta { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }\n.gd-history-cost { flex: 0 0 100%; color: var(--gd-text); white-space: normal; overflow-wrap: anywhere; }\n.gd-hover-card {\n\tdisplay: none;\n\twhite-space: normal;\n\tposition: absolute;\n\ttop: calc(100% + 6px);\n\tleft: 0;\n\tright: 0;\n\tz-index: 1;\n\tpadding: 9px 10px;\n\tborder: 1px solid color-mix(in srgb, var(--gd-blue) 45%, transparent);\n\tborder-radius: 8px;\n\tcolor: var(--gd-text);\n\tbackground: var(--gd-overlay);\n\tbox-shadow: 0 8px 22px color-mix(in srgb, #000 25%, transparent);\n\topacity: 1;\n\tpointer-events: none;\n\toverflow-wrap: anywhere;\n\ttransition: opacity 120ms ease, transform 120ms ease;\n}\n.gd-metric:hover .gd-hover-card, .gd-metric:focus-visible .gd-hover-card { display: block; }\n.gd-model-list { display: flex; flex-direction: column; gap: 5px; }\n.gd-model-row {\n\tdisplay: flex;\n\talign-items: center;\n\tgap: 8px;\n\tmin-width: 0;\n\tpadding: 8px 9px;\n\tborder-left: 2px solid var(--gd-blue);\n\tborder-radius: 0 7px 7px 0;\n\tbackground: color-mix(in srgb, var(--gd-text) 4%, transparent);\n}\n.gd-model-name { min-width: 0; flex: 1; overflow-wrap: anywhere; color: var(--gd-text); }\n.gd-model-count { flex: 0 0 auto; color: var(--gd-amber); font-size: 10px; }\n.gd-empty-models { padding: 12px 8px; border: 1px dashed var(--gd-border); border-radius: 8px; color: var(--gd-muted); text-align: center; }\n.gd-action-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 16px; }\n.gd-action-tile {\n\tdisplay: flex;\n\talign-items: center;\n\tgap: 8px;\n\tmin-width: 0;\n\tmin-height: 48px;\n\tpadding: 8px 9px;\n\tborder: 1px solid var(--gd-border);\n\tborder-radius: 9px;\n\tbackground: color-mix(in srgb, var(--gd-text) 4%, transparent);\n\tcursor: pointer;\n\ttext-align: left;\n\ttransition: border-color 120ms ease, background 120ms ease, transform 120ms ease;\n}\n.gd-action-tile:hover, .gd-action-tile:focus-visible { border-color: var(--gd-blue); background: color-mix(in srgb, var(--gd-blue) 10%, transparent); outline: none; transform: translateY(-1px); }\n.gd-action-tile:disabled { opacity: 0.5; cursor: default; transform: none; background: color-mix(in srgb, var(--gd-text) 4%, transparent); border-color: var(--gd-border); }\n.gd-action-tile.gd-primary { border-color: color-mix(in srgb, var(--gd-green) 45%, transparent); }\n.gd-action-tile.gd-primary:hover, .gd-action-tile.gd-primary:focus-visible { border-color: var(--gd-green); background: color-mix(in srgb, var(--gd-green) 10%, transparent); }\n.gd-action-tile.gd-danger:hover, .gd-action-tile.gd-danger:focus-visible { border-color: var(--gd-red); background: color-mix(in srgb, var(--gd-red) 10%, transparent); }\n.gd-action-icon { display: grid; width: 24px; height: 24px; flex: 0 0 auto; place-items: center; border-radius: 6px; color: var(--gd-blue); background: color-mix(in srgb, var(--gd-blue) 13%, transparent); font-size: 16px; font-weight: 700; }\n.gd-primary .gd-action-icon { color: var(--gd-green); background: color-mix(in srgb, var(--gd-green) 13%, transparent); }\n.gd-danger .gd-action-icon { color: var(--gd-red); background: color-mix(in srgb, var(--gd-red) 13%, transparent); }\n.gd-action-copy { min-width: 0; }\n.gd-action-copy strong, .gd-action-copy small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n.gd-action-copy strong { font-size: 11px; }\n.gd-action-copy small { margin-top: 2px; color: var(--gd-muted); font-size: 9px; }\n.gd-footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 15px; color: var(--gd-muted); font-size: 9px; }\n.gd-footer button { padding: 0; border: 0; color: var(--gd-blue); background: transparent; cursor: pointer; }\n.gd-footer button:hover { color: var(--gd-text); }\n.gd-loading { padding: 20px 4px; color: var(--gd-muted); text-align: center; }\n.gd-modal-backdrop {\n\tposition: fixed;\n\tinset: 0;\n\tz-index: 100;\n\tdisplay: flex;\n\talign-items: center;\n\tjustify-content: center;\n\tpadding: 24px;\n\tbackground: color-mix(in srgb, #000 46%, transparent);\n}\n.gd-modal {\n\twidth: min(440px, 100%);\n\tmax-height: min(620px, calc(100vh - 64px));\n\toverflow: hidden;\n\tdisplay: flex;\n\tflex-direction: column;\n\tborder: 1px solid var(--gd-border-strong);\n\tborder-radius: 13px;\n\tcolor: var(--gd-text);\n\tbackground: var(--gd-overlay);\n\tbox-shadow: 0 18px 48px color-mix(in srgb, #000 42%, transparent);\n}\n.gd-modal-head { display: flex; align-items: flex-start; gap: 10px; padding: 15px 16px 10px; }\n.gd-modal-head h2 { margin: 0; font-size: 15px; line-height: 1.35; flex: 1; }\n.gd-modal-close { border: 0; background: transparent; color: var(--gd-muted); cursor: pointer; font-size: 18px; line-height: 1; padding: 1px 3px; }\n.gd-modal-close:hover { color: var(--gd-text); }\n.gd-modal-body { padding: 4px 16px 14px; overflow-y: auto; line-height: 1.55; color: var(--gd-text); }\n.gd-modal-body p { margin: 0 0 10px; }\n.gd-modal-actions { display: flex; justify-content: flex-end; gap: 8px; padding: 10px 16px 15px; }\n.gd-btn {\n\tmin-height: 32px;\n\tpadding: 6px 12px;\n\tborder: 1px solid var(--gd-border);\n\tborder-radius: 8px;\n\tcolor: var(--gd-text);\n\tbackground: transparent;\n\tcursor: pointer;\n}\n.gd-btn:hover, .gd-btn:focus-visible { border-color: var(--gd-blue); background: color-mix(in srgb, var(--gd-blue) 10%, transparent); outline: none; }\n.gd-btn:disabled { opacity: 0.5; cursor: default; }\n.gd-btn-primary { border-color: color-mix(in srgb, var(--gd-green) 50%, transparent); background: color-mix(in srgb, var(--gd-green) 12%, transparent); }\n.gd-btn-primary:hover, .gd-btn-primary:focus-visible { border-color: var(--gd-green); background: color-mix(in srgb, var(--gd-green) 18%, transparent); }\n.gd-btn-danger { border-color: color-mix(in srgb, var(--gd-red) 50%, transparent); color: var(--gd-red); }\n.gd-btn-danger:hover, .gd-btn-danger:focus-visible { border-color: var(--gd-red); background: color-mix(in srgb, var(--gd-red) 12%, transparent); }\n.gd-field { display: flex; flex-direction: column; gap: 5px; margin: 0 0 12px; }\n.gd-field-label { color: var(--gd-muted); font-size: 10px; font-weight: 700; letter-spacing: 0.4px; }\n.gd-input {\n\twidth: 100%;\n\tmin-height: 34px;\n\tpadding: 6px 9px;\n\tborder: 1px solid var(--gd-border-strong);\n\tborder-radius: 8px;\n\tcolor: var(--gd-text);\n\tbackground: var(--gd-bg);\n\toutline: none;\n}\n.gd-input:focus { border-color: var(--gd-blue); box-shadow: 0 0 0 2px color-mix(in srgb, var(--gd-blue) 18%, transparent); }\n.gd-hint { color: var(--gd-muted); font-size: 10px; line-height: 1.55; }\n.gd-error-text { color: var(--gd-red); font-size: 11px; line-height: 1.5; margin: 0 0 10px; }\n.gd-model-card { padding: 11px 12px; border: 1px solid var(--gd-border); border-radius: 10px; background: color-mix(in srgb, var(--gd-text) 4%, transparent); margin-bottom: 11px; }\n.gd-model-card strong { display: block; font-size: 13px; overflow-wrap: anywhere; }\n.gd-model-card small { display: block; margin-top: 4px; color: var(--gd-muted); line-height: 1.5; }\n.gd-kv { display: grid; grid-template-columns: minmax(90px, auto) minmax(0, 1fr); gap: 6px 10px; margin: 10px 0 12px; font-size: 11px; }\n.gd-kv dt { color: var(--gd-muted); margin: 0; }\n.gd-kv dd { margin: 0; overflow-wrap: anywhere; }\n.gd-kv code { font-family: ui-monospace, Consolas, monospace; font-size: 10.5px; }\n.gd-log-list { max-height: 330px; overflow-y: auto; padding: 8px 10px; border: 1px solid var(--gd-border); border-radius: 8px; background: var(--gd-bg); font-family: ui-monospace, Consolas, monospace; font-size: 10.5px; line-height: 1.55; }\n.gd-log-line { margin: 0 0 4px; color: var(--gd-muted); overflow-wrap: anywhere; }\n.gd-log-line:last-child { margin-bottom: 0; }\n.gd-visually-hidden { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }\n.gd-inline { display: inline-flex; align-items: center; gap: 6px; }\n.gd-spacer { flex: 1; }\n@media (max-width: 270px) {\n\t.gd-metric-grid, .gd-action-grid { grid-template-columns: 1fr; }\n\t.gd-page { padding-left: 12px; padding-right: 12px; }\n}\n@media (prefers-reduced-motion: reduce) {\n\t.gd-root * { transition: none !important; }\n}\n.gd-modal-actions { flex-wrap: wrap; }\n.gd-modal-body, .gd-model-card, .gd-modal-head { overflow-wrap: anywhere; }\n.gd-kv code { user-select: all; }\n.gd-copy { margin-left: 6px; padding: 2px 6px; color: inherit; cursor: pointer; border-radius: 5px; background: transparent; border: 1px solid var(--gd-border-strong); }\n.gd-root button:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }\n@media (max-width: 380px) {\n\t.gd-kv { grid-template-columns: 1fr; gap: 3px; }\n\t.gd-kv dd { margin-bottom: 6px; }\n\t.gd-modal-actions { padding: 8px; gap: 5px; }\n\t.gd-modal-actions .gd-btn { white-space: normal; flex: 1 1 auto; }\n\t.gd-modal-backdrop { padding: 8px; }\n\t.gd-modal { max-height: calc(100dvh - 16px); }\n}\n";

		const number = value => Number.isFinite(Number(value)) ? Number(value) : 0;
		const numberFormatter = new Intl.NumberFormat('zh-CN');
		const clockFormatter = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
		const formatNumber = value => numberFormatter.format(number(value));
		const formatTokens = value => value === null || value === undefined ? '--' :
			(number(value) / 1e6).toFixed(number(value) > 0 && number(value) < 10000 ? 6 : 2) + ' M';
		const money = value => number(value).toFixed(6);
		const formatClock = timestamp => timestamp ? clockFormatter.format(timestamp) : '--';
		const formatDuration = milliseconds => {
			const seconds = Math.max(0, Math.floor(milliseconds / 1000));
			const hours = Math.floor(seconds / 3600);
			const minutes = Math.floor((seconds % 3600) / 60);
			const rest = seconds % 60;
			return hours ? hours + 'h ' + minutes + 'm' : minutes ? minutes + 'm ' + rest + 's' : rest + 's';
		};
		const cacheRate = usage => number(usage.cacheInputTokens) > 0 ? (100 * number(usage.cachedTokens) / number(usage.cacheInputTokens)).toFixed(1) + '%' : '--';
		const connectionState = data => data.connection || (String(data.status || '').startsWith('Connected') ? 'connected' :
			String(data.status || '').startsWith('Authenticating') ? 'authenticating' : String(data.status || '').startsWith('Connecting') ? 'connecting' :
				String(data.status || '').startsWith('Disconnected') ? 'disconnected' : 'error');
		const connected = data => Boolean(data.connectedAt && connectionState(data) === 'connected');

		async function callRpc(ctx, endpoint, payload, signal) {
			const result = await ctx.connection.rpc.call(API, endpoint, payload, signal);
			if (!result.ok) {
				const error = new Error(result.error?.message || 'DSH Host 操作失败');
				error.code = result.error?.code;
				throw error;
			}
			const value = result.value;
			if (value && typeof value === 'object' && value.ok === false) {
				const error = new Error(value.message || '操作失败');
				error.code = value.code;
				throw error;
			}
			return value;
		}

		function Icon({ name, size = 18 }) {
			const common = { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };
			if (name === 'refresh') return h('svg', common, h('path', { d: 'M20 11a8 8 0 1 0-2.3 5.7' }), h('path', { d: 'M20 4v7h-7' }));
			if (name === 'port') return h('svg', common, h('circle', { cx: 12, cy: 12, r: 8 }), h('path', { d: 'M12 8v4l2.5 2.5' }));
			if (name === 'model') return h('svg', common, h('path', { d: 'M12 3 4 7v10l8 4 8-4V7l-8-4Z' }), h('path', { d: 'm4 7 8 4 8-4M12 11v10' }));
			if (name === 'connect') return h('svg', common, h('path', { d: 'M12 5v14M5 12h14' }));
			if (name === 'account') return h('svg', common, h('circle', { cx: 12, cy: 8, r: 3.5 }), h('path', { d: 'M5 20c.7-3.6 3.2-5.5 7-5.5s6.3 1.9 7 5.5' }));
			if (name === 'disconnect') return h('svg', common, h('path', { d: 'M5 12h14' }));
			if (name === 'clear') return h('svg', common, h('path', { d: 'm6 6 12 12M18 6 6 18' }));
			if (name === 'diagnose') return h('svg', common, h('rect', { x: 4, y: 5, width: 16, height: 12, rx: 2 }), h('path', { d: 'M8 21h8M12 17v4M8 9h5' }));
			return h('svg', common, h('circle', { cx: 12, cy: 12, r: 7 }));
		}

		function UsageBreakdown({ rows, mode }) {
			if (!rows.length) return h('p', { className: 'gd-usage-note' }, '暂无用量');
			return rows.map((usage, index) => h('div', { className: 'gd-usage-row', key: usage.name + ':' + index },
				h('strong', null, mode === 'cost' ? usage.name : usage.name + ' · ' + formatTokens(number(usage.tokensIn) + number(usage.tokensOut)) + ' tok'),
				mode === 'cost'
					? h('small', null, usage.pricedReports ? 'USD ' + money(usage.costMin) : '未定价')
					: h('small', null, 'IN ' + (usage.inputUsageReports ? formatTokens(usage.tokensIn) : '--') +
						' / OUT ' + (usage.outputUsageReports ? formatTokens(usage.tokensOut) : '--') + ' · 缓存命中 ' + cacheRate(usage)),
				mode === 'cost' ? null : h('small', null, usage.pricedReports ? '估算 USD ' + money(usage.costMin) : '未定价')
			));
		}

		function keepaliveText(data) {
			const mode = connectionState(data);
			const keepalive = data.keepalive || {};
			const expiring = keepalive.expiresAt && keepalive.expiresAt - Date.now() <= 60000;
			const phases = {
				'checking-session': '正在验证保存的会话',
				'opening-browser': '正在启动 Edge',
				'webui-entry': '正在打开 GENAI 登录页',
				credentials: '正在提交 UMPASS 登录',
				mfa: '等待 Duo 验证并返回 GENAI',
				umpass: '等待 UMPASS 验证',
				redirect: '等待身份认证跳转',
				callback: '正在验证 GENAI 会话',
			};
			if (mode === 'authenticating') return phases[data.loginPhase] || '正在验证登录';
			if (mode === 'connecting') return '正在准备会话';
			if (keepalive.reason === 'duo-unavailable') return keepalive.state === 'checking' ? 'Duo 连接失败，正在复查会话' :
				keepalive.nextCheckAt ? 'Duo 连接失败，将自动复查会话' : 'Duo 连接失败，网络恢复后请重新连接';
			if (keepalive.reason === 'mfa-timeout') return keepalive.nextCheckAt ? '验证超时，后台将复查会话' : '验证超时，请重新连接并完成验证';
			if (keepalive.state === 'needs-login') return '验证未完成，请重新连接';
			if (keepalive.reason === 'upstream-session-valid') return '会话有效，可重试模型请求';
			if (keepalive.reason === 'upstream-unavailable') return keepalive.state === 'checking' ? '正在检查上游连接' :
				'上游暂不可用' + (keepalive.nextCheckAt ? '，' + formatClock(keepalive.nextCheckAt) + ' 自动复查' : '');
			if (keepalive.reason === 'auth-retry-probe') return keepalive.state === 'checking' ? '正在重新检查会话' :
				'验证暂时失败' + (keepalive.nextCheckAt ? '，' + formatClock(keepalive.nextCheckAt) + ' 自动复查' : '');
			if (keepalive.state === 'retrying') return '重登暂时失败' + (keepalive.nextCheckAt ? '，' + formatClock(keepalive.nextCheckAt) + ' 自动重试' : '，等待自动重试');
			if (keepalive.state === 'error' && keepalive.reason === 'session-check-timeout') return '会话检查超时，连接可重试';
			if (keepalive.state === 'error') return '保活暂时失败' + (keepalive.nextCheckAt ? '，' + formatClock(keepalive.nextCheckAt) + ' 重试' : '，等待重试');
			if (keepalive.state === 'checking') return '正在检查会话';
			if (keepalive.state === 'reauthenticating') return '认证已失效，正在重认证';
			if (expiring) return '会话即将或已经到期，服务端可能要求重新登录';
			if (keepalive.state === 'healthy') return '会话有效';
			return connected(data) ? '等待首次检查' : '等待连接';
		}

		function PanelIcon({ size = 18, active = false }) {
			return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
				h('path', { d: 'M5 7.5A3.5 3.5 0 0 1 8.5 4h7A3.5 3.5 0 0 1 19 7.5v9a3.5 3.5 0 0 1-3.5 3.5h-7A3.5 3.5 0 0 1 5 16.5v-9Z', stroke: 'currentColor', strokeWidth: active ? 2 : 1.7, strokeLinejoin: 'round' }),
				h('path', { d: 'M8.5 9h7M8.5 12h7M8.5 15h4', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }),
				h('circle', { cx: 18.4, cy: 5.6, r: 2.2, fill: 'var(--gd-green, #43d392)' })
			);
		}

		function Field({ label, children }) {
			return h('label', { className: 'gd-field' }, h('span', { className: 'gd-field-label' }, label), children);
		}

		function Modal({ title, onClose, children, actions, disabled }) {
			const dialog = useRef(null);
			useEffect(() => {
				const panel = dialog.current;
				if (!panel.contains(document.activeElement)) panel.querySelector('input,button')?.focus();
			}, []);
			function trapFocus(event) {
				if (event.key !== 'Tab') return;
				const fields = dialog.current.querySelectorAll('button:enabled,input:enabled');
				if (!fields.length) { event.preventDefault(); return; }
				const first = fields[0], last = fields[fields.length - 1];
				if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
				if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
			}
			return h('div', {
				className: 'gd-modal-backdrop',
				onMouseDown: event => { if (event.target === event.currentTarget && !disabled) onClose(); },
			}, h('section', { ref: dialog, onKeyDown: trapFocus, className: 'gd-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
				h('div', { className: 'gd-modal-head' }, h('h2', null, title),
					h('button', { className: 'gd-modal-close', type: 'button', onClick: onClose, disabled, 'aria-label': '关闭' }, '×')),
				h('div', { className: 'gd-modal-body' }, children),
				actions ? h('div', { className: 'gd-modal-actions' }, actions) : null
			));
		}

		function GenaiPage({ ctx }) {
			const [snapshot, setSnapshot] = useState(null);
			const [loadError, setLoadError] = useState(null);
			const [actionError, setActionError] = useState(null);
			const [busy, setBusy] = useState(null);
			const [modal, setModal] = useState(null);
			const [modalError, setModalError] = useState(null);
			const [notice, setNotice] = useState(null);
			const [refreshTick, setRefreshTick] = useState(0);
			const [now, setNow] = useState(Date.now());
			const [syncedAt, setSyncedAt] = useState(null);
			const [portValue, setPortValue] = useState('58380');
			const [username, setUsername] = useState('');
			const [password, setPassword] = useState('');
			const [copied, setCopied] = useState(null);
			const opener = useRef(null);
			useEffect(() => {
				if (!modal) {
					setUsername('');
					setPassword('');
					setModalError(null);
					opener.current?.focus();
					opener.current = null;
				}
			}, [modal]);
			useEffect(() => {
				if (!copied) return;
				const timer = setTimeout(() => setCopied(null), 2500);
				return () => clearTimeout(timer);
			}, [copied]);
			const busyRef = useRef(null);

			busyRef.current = busy;

			useEffect(() => {
				const controller = new AbortController();
				let active = true;
				let inFlight = false;
				const load = async () => {
					if (inFlight || !active) return;
					inFlight = true;
					try {
						const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
						const value = await callRpc(ctx, 'state', {}, signal);
						if (!active) return;
						setSnapshot(value);
						setLoadError(null);
						setSyncedAt(Date.now());
					} catch (error) {
						if (active && error?.name !== 'AbortError') setLoadError(error?.message || '无法读取状态');
					} finally { inFlight = false; }
				};
				void load();
				const timer = setInterval(() => { if (!document.hidden) void load(); }, 1500);
				return () => { active = false; controller.abort(); clearInterval(timer); };
			}, [ctx, refreshTick]);

			const connectedNow = snapshot ? connected(snapshot) : false;
			useEffect(() => {
				if (!connectedNow) return;
				setNow(Date.now());
				const timer = setInterval(() => setNow(Date.now()), 1000);
				return () => clearInterval(timer);
			}, [connectedNow, snapshot?.connectedAt]);

			useEffect(() => {
				if (!notice) return;
				const timer = setTimeout(() => setNotice(null), 6500);
				return () => clearTimeout(timer);
			}, [notice]);

			useEffect(() => {
				if (!modal) return;
				const onKey = event => { if (event.key === 'Escape' && !busyRef.current) setModal(null); };
				window.addEventListener('keydown', onKey);
				return () => window.removeEventListener('keydown', onKey);
			}, [modal]);

			const refresh = useCallback(() => {
				setActionError(null);
				setRefreshTick(value => value + 1);
			}, []);

			const handleError = useCallback(error => {
				if (error?.code === 'NEED_CREDENTIALS') {
					setActionError(null);
					opener.current = document.activeElement;
					setModal({ kind: 'credentials' });
					return;
				}
				setActionError(error?.message || String(error));
			}, []);

			const run = useCallback(async (name, payload, { close = false, noticeText, keepErrorInModal = false } = {}) => {
				if (busyRef.current) return undefined;
				busyRef.current = name;
				setBusy(name);
				setActionError(null);
				if (modal) setModalError(null);
				try {
					const value = await callRpc(ctx, name, payload || {}, AbortSignal.timeout(30000));
					if (noticeText) setNotice({ text: typeof noticeText === 'function' ? noticeText(value) : noticeText });
					if (close) setModal(null);
					setRefreshTick(tick => tick + 1);
					return value;
				} catch (error) {
					if (keepErrorInModal) setModalError(error?.message || '操作失败');
					else handleError(error);
					return undefined;
				} finally {
					busyRef.current = null;
					setBusy(null);
				}
			}, [ctx, modal, handleError]);

			const openModal = kind => {
				setModalError(null);
				opener.current = document.activeElement;
				setCopied(null);
				if (kind === 'port') setPortValue(String(snapshot?.port ?? 58380));
				if (kind === 'credentials') { setUsername(''); setPassword(''); }
				setModal({ kind });
			};

			const copyConnection = async (field = 'all') => {
				const text = `Base URL: http://127.0.0.1:${snapshot?.port ?? 58380}/v1\nAPI Key: ${BRIDGE_KEY}\nModel: ${MODEL_ID}`;
				try {
					const values = { all: text, Model: MODEL_ID, 'Base URL': 'http://127.0.0.1:' + (snapshot?.port ?? 58380) + '/v1', 'API Key': BRIDGE_KEY };
					await navigator.clipboard.writeText(values[field]);
					setModalError(null);
					setCopied(field);
				} catch {
					setModalError('无法访问剪贴板，请手动复制连接信息。');
				}
			};

			const data = snapshot || {
				status: 'Disconnected', connection: 'disconnected', listening: false, port: 58380,
				keepalive: {}, pendingActions: [], modelUsage: [], models: [], historyState: 'loading',
			};
			const mode = connectionState(data);
			const isConnected = connected(data);
			const busyState = mode === 'authenticating' || mode === 'connecting';
			const active = data.active ?? (isConnected || busyState || Boolean(data.connectedAt));
			const duoUnavailable = data.keepalive?.reason === 'duo-unavailable';
			const recoverable = !busyState && (duoUnavailable || ['error', 'retrying', 'needs-login'].includes(data.keepalive?.state));
			const pending = Array.isArray(data.pendingActions) ? data.pendingActions : [];
			const exclusivePending = pending.some(command => ['connect', 'diagnose', 'credentials', 'clear'].includes(command));
			const anyBusy = Boolean(busy) || busyState;
			const pendingWithBusy = busy ? pending.concat([busy]) : pending;
			const disabledFor = command => pendingWithBusy.includes(command) ||
				(command === 'connect' && ((active && !recoverable) || busyState || exclusivePending)) ||
				(['diagnose', 'credentials', 'clear'].includes(command) && (busyState || exclusivePending)) ||
				(command === 'disconnect' && (!(active || data.listening || pending.includes('connect')) || pending.includes('credentials') || pending.includes('clear'))) ||
				(command === 'port' && (exclusivePending || busyState));
			const warning = data.sessionPersistence === 'error' || ['error', 'retrying', 'needs-login'].includes(data.keepalive?.state) ||
				(data.keepalive?.expiresAt && data.keepalive.expiresAt - Date.now() <= 60000);
			const dotClass = 'gd-status-dot ' + (busyState ? 'gd-busy' : mode === 'error' ? 'gd-error' : warning ? 'gd-warning' : isConnected ? 'gd-connected' : '');
			const statusLabel = loadError ? '状态同步失败' : !snapshot ? '正在读取状态' : mode === 'disconnected' && data.listening ? '待命' : ({ connected: '已连接', disconnected: '未连接', connecting: '正在连接', authenticating: '正在登录', error: '请求暂时失败' }[mode] || '未连接');
			const hasUsage = number(data.usageReports) > 0;
			const inputKnown = number(data.inputUsageReports ?? data.usageReports) > 0;
			const outputKnown = number(data.outputUsageReports ?? data.usageReports) > 0;
			const usageRows = Array.isArray(data.modelUsage) ? data.modelUsage : [];
			const cache = { cachedTokens: 0, cacheInputTokens: 0, cacheReports: 0 };
			let cost = 0, priced = false, unpriced = false;
			for (const usage of usageRows) {
				cache.cachedTokens += number(usage.cachedTokens);
				cache.cacheInputTokens += number(usage.cacheInputTokens);
				cache.cacheReports += number(usage.cacheReports);
				if (usage.pricedReports) { priced = true; cost += number(usage.costMin); }
				else unpriced = true;
			}
			const keepalive = data.keepalive || {};
			const expiring = keepalive.expiresAt && keepalive.expiresAt - Date.now() <= 60000;
			const models = Array.isArray(data.models) ? data.models : [];
			const history = data.history;
			const historyPending = !history && data.historyState === 'loading';
			const historyRows = Array.isArray(history?.modelUsage) ? history.modelUsage : [];
			let historyCost = 0, historyPriced = false, historyUnpriced = false;
			for (const usage of historyRows) {
				if (usage.pricedReports) { historyPriced = true; historyCost += number(usage.costMin); }
				else historyUnpriced = true;
			}
			const errorMessage = actionError || loadError || data.error?.message;
			const defaultModel = data.defaultModel;
			const isDefault = defaultModel?.provider === 'genai' && defaultModel?.model === MODEL_ID;
			const logs = Array.isArray(data.logs) ? data.logs : [];
			const historyText = history ? (number(history.inputUsageReports) + number(history.outputUsageReports) ?
				'调用 ' + formatNumber(history.requests) + ' 次 · IN ' + (history.inputUsageReports ? formatTokens(history.tokensIn) : '--') + ' · OUT ' + (history.outputUsageReports ? formatTokens(history.tokensOut) : '--') :
				'调用 ' + formatNumber(history.requests) + ' 次 · 等待 usage') : historyPending ? '正在读取历史' : data.historyState === 'error' ? '历史暂不可用' : '未连接，无历史统计';
			const lastCheck = keepalive.nextCheckAt ? '下次检查 ' + formatClock(keepalive.nextCheckAt) : '保活：尚未安排';
			const lastCheckTitle = '上次检查 ' + formatClock(keepalive.lastCheckAt) + (keepalive.expiresAt ? ' · 会话到期 ' + formatClock(keepalive.expiresAt) : ' · 会话到期时间未知');
			const sessionWarning = data.sessionPersistence === 'error';
			const busyNotice = busy ? ({ connect: '正在连接 GENAI…', diagnose: '正在打开可见诊断…', disconnect: '正在断开…', saveCredentials: '正在保存账号…', clear: '正在清除数据…', port: '正在更新端口…', setDefaultModel: '正在保存默认模型…' }[busy] || '正在处理…') : null;

			const errorActions = [
				h('button', { key: 'logs', type: 'button', className: 'gd-btn', onClick: () => { setModalError(null); setModal({ kind: 'logs' }); } }, '查看日志'),
				h('button', { key: 'diagnose', type: 'button', className: 'gd-btn', disabled: anyBusy || disabledFor('diagnose'), onClick: () => { void run('diagnose', {}, { noticeText: '已打开可见 Edge 诊断；完成验证后可回到面板查看状态。' }); } }, '可见诊断'),
				h('button', { key: 'close', type: 'button', className: 'gd-btn', onClick: refresh }, '关闭'),
			];

			return h('div', { className: 'gd-root' },
				h('style', null, CSS),
				h('div', { className: 'gd-page' },
					h('main', { className: 'gd-shell' },
						h('header', { className: 'gd-brand' },
							h('div', { className: 'gd-brand-mark', 'aria-hidden': true }, 'G'),
							h('div', { className: 'gd-brand-copy' },
								h('div', { className: 'gd-eyebrow' }, 'DEEPSEEK HARNESS'),
								h('h1', null, 'GENAI Login', h('span', { className: 'gd-version-tag', title: 'GENAI DeepSeek v' + (data.version || '0.0.32') }, 'v' + (data.version || '0.0.32'))),
								h('span', { className: 'gd-subtitle' }, '仅接入 DeepSeek 模型 · UMPASS / Duo 会话与本地 OpenAI 兼容桥接')
							),
							h('button', { className: 'gd-icon-button', type: 'button', title: '刷新状态', 'aria-label': '刷新状态', onClick: refresh, disabled: anyBusy }, h(Icon, { name: 'refresh', size: 17 }))
						),
						h('section', { className: 'gd-status-banner', 'aria-live': 'polite' },
							h('span', { id: 'gd-status-dot', className: dotClass, 'aria-hidden': true }),
							h('div', { className: 'gd-status-copy' },
								h('strong', null, statusLabel),
								h('small', null, keepaliveText(data))
							),
							h('span', { className: 'gd-port-badge' }, (data.listening ?? isConnected) ? ':' + data.port : '未监听')
						),
						h('p', { className: 'gd-session-warning', role: 'status', hidden: !sessionWarning }, sessionWarning ? 'Cookie 保存失败，当前连接可继续；重载后可能需要重新登录。' : ''),
						errorMessage ? h('div', { className: 'gd-error-banner', role: 'alert' },
							h('span', null, errorMessage), ...errorActions) : null,
						notice ? h('div', { className: 'gd-notice', role: 'status' }, notice.text) : null,
						busyNotice ? h('div', { className: 'gd-notice', role: 'status' }, busyNotice) : null,
						h('div', { className: 'gd-section-label' }, h('span', null, '实时概览'), h('span', null, '同步 ' + formatClock(syncedAt || Date.now()))),
						h('section', { className: 'gd-metric-grid' },
							h('div', { className: 'gd-metric', tabIndex: 0 },
								h('span', { className: 'gd-metric-label' }, 'UPTIME / 时长'),
								h('strong', { className: 'gd-metric-value' }, isConnected ? formatDuration(now - data.connectedAt) : '--'),
								h('small', { className: 'gd-metric-detail' }, '从本次连接开始'),
								h('span', { className: 'gd-hover-card' }, '连接保持期间持续更新，不包含断开前的历史时长。')
							),
							h('div', { className: 'gd-metric gd-usage-hover', tabIndex: 0 },
								h('span', { className: 'gd-metric-label' }, 'TOKENS / 总用量'),
								h('strong', { className: 'gd-metric-value' }, hasUsage ? formatTokens(number(data.tokensIn) + number(data.tokensOut)) : '--'),
								h('small', { className: 'gd-metric-detail gd-token-detail' }, 'IN 输入：' + (inputKnown ? formatTokens(data.tokensIn) : '--') + '\nOUT 输出：' + (outputKnown ? formatTokens(data.tokensOut) : '--')),
								h('div', { className: 'gd-hover-card', tabIndex: 0, role: 'region', 'aria-label': '总用量明细' },
									h('div', { className: 'gd-usage-breakdown' }, h(UsageBreakdown, { rows: usageRows, mode: 'tokens' })))
							),
							h('div', { className: 'gd-metric', tabIndex: 0 },
								h('span', { className: 'gd-metric-label' }, 'CACHE / 缓存命中率'),
								h('strong', { className: 'gd-metric-value' }, cacheRate(cache)),
								h('small', { className: 'gd-metric-detail' }, '缓存报告 ' + cache.cacheReports + '/' + number(data.requests) + ' 次'),
								h('span', { className: 'gd-hover-card' }, '按输入 token 加权的缓存命中率。')
							),
							h('div', { className: 'gd-metric gd-usage-hover', tabIndex: 0 },
								h('span', { className: 'gd-metric-label' }, 'AI使用量 / 估算 USD'),
								h('strong', { className: 'gd-metric-value' }, priced ? money(cost) : '--'),
								h('small', { className: 'gd-metric-detail' }, unpriced ? '已计价模型合计' : '所有模型合计'),
								h('div', { className: 'gd-hover-card', tabIndex: 0, role: 'region', 'aria-label': '各模型费用' },
									h('div', { className: 'gd-usage-breakdown' }, h(UsageBreakdown, { rows: usageRows, mode: 'cost' })))
							)
						),
						h('div', { className: 'gd-section-label' }, h('span', null, '使用的模型'), h('span', null, String(models.length))),
						h('section', { className: 'gd-model-list', 'aria-label': '模型请求统计' },
							models.length ? models.map((model, index) => h('div', { className: 'gd-model-row', key: model.name + ':' + index },
								h('span', { className: 'gd-model-name' }, model.name),
								h('span', { className: 'gd-model-count' }, formatNumber(model.requests) + ' 次'))) :
								h('div', { className: 'gd-empty-models' }, '还没有聊天请求')
						),
						h('section', { className: 'gd-action-grid', 'aria-label': '连接操作' },
							ActionTile({ command: 'port', icon: 'port', title: '设置端口', subtitle: '本地监听端口', disabled: disabledFor('port'), onClick: () => openModal('port'), busy: busy === 'port' }),
							ActionTile({ command: 'models', icon: 'model', title: 'DeepSeek 模型', subtitle: '仅接入 DeepSeek', disabled: pendingWithBusy.includes('models'), onClick: () => openModal('models'), busy: busy === 'models' }),
							ActionTile({ command: 'connect', icon: 'connect', title: active && recoverable ? '重新连接' : '连接 GENAI', subtitle: '登录并启动桥接', primary: true, disabled: disabledFor('connect'), onClick: () => { void run('connect', {}, { noticeText: '已开始连接 GENAI；请在 Edge 中完成 UMPASS / Duo 验证。' }); }, busy: busy === 'connect' }),
							ActionTile({ command: 'credentials', icon: 'account', title: '账号设置', subtitle: '更新安全凭据', disabled: disabledFor('credentials'), onClick: () => openModal('credentials'), busy: busy === 'credentials' }),
							ActionTile({ command: 'disconnect', icon: 'disconnect', title: '断开连接', subtitle: '停止端口与保活', disabled: disabledFor('disconnect'), onClick: () => { void run('disconnect', {}, { noticeText: '已断开连接；本地端口继续待命。' }); }, busy: busy === 'disconnect' }),
							ActionTile({ command: 'clear', icon: 'clear', title: '清除数据', subtitle: '删除账号与 Cookie', danger: true, disabled: disabledFor('clear'), onClick: () => openModal('clear'), busy: busy === 'clear' }),
							ActionTile({ command: 'diagnose', icon: 'diagnose', title: '可见诊断', subtitle: 'Edge', disabled: disabledFor('diagnose'), onClick: () => { void run('diagnose', {}, { noticeText: '已打开可见 Edge 诊断；完成验证后可回到面板查看状态。' }); }, busy: busy === 'diagnose' })
						),
						h('div', { className: 'gd-history-bar gd-usage-hover', tabIndex: 0 },
							h('strong', { id: 'gd-history-tokens' }, history && (history.inputUsageReports || history.outputUsageReports) ? formatTokens(number(history.tokensIn) + number(history.tokensOut)) + ' tok' : '--'),
							h('span', { id: 'gd-history-detail', className: 'gd-history-meta' }, historyText),
							h('span', { id: 'gd-history-cost', className: 'gd-history-cost', title: historyUnpriced ? '含未计价模型，未计价部分未计入合计' : '所有模型估算合计' }, '估算 USD ' + (historyPriced ? money(historyCost) : '--')),
							h('div', { className: 'gd-hover-card', tabIndex: 0, role: 'region', 'aria-label': '历史用量明细' },
								h('div', { className: 'gd-usage-breakdown' }, h(UsageBreakdown, { rows: historyRows, mode: 'tokens' })))
						),
						h('footer', { className: 'gd-footer' },
							h('span', { id: 'gd-last-check', title: lastCheckTitle }, lastCheck),
							h('button', { type: 'button', onClick: refresh, disabled: anyBusy }, '刷新数据')
						)
					)
				),
				modal ? renderModal() : null
			);

			function ActionTile({ command, icon, title, subtitle, primary, danger, disabled, onClick, busy: tileBusy }) {
				return h('button', {
					type: 'button', className: 'gd-action-tile' + (primary ? ' gd-primary' : '') + (danger ? ' gd-danger' : ''),
					'data-command': command, title, 'aria-label': title, disabled, onClick,
				}, h('span', { className: 'gd-action-icon', 'aria-hidden': true }, h(Icon, { name: icon, size: 16 })),
					h('span', { className: 'gd-action-copy' }, h('strong', null, title), h('small', null, subtitle)),
					tileBusy ? h('span', { className: 'gd-visually-hidden' }, '正在处理') : null);
			}

			function renderModal() {
				if (!modal) return null;
				if (modal.kind === 'port') {
					const savePort = () => {
						const next = Number(portValue);
						if (!/^\d+$/.test(portValue.trim()) || !Number.isInteger(next) || next < 1024 || next > 65535) {
							setModalError('端口必须是 1024–65535 的整数。');
							return;
						}
						void run('port', { port: next }, { close: true, keepErrorInModal: true, noticeText: value => '端口已设为 ' + (value?.port ?? next) + '；桥接已重新启动，请重新连接 GENAI。' });
					};
					return h(Modal, {
						title: '设置 GENAI DeepSeek 端口', onClose: () => !busy && setModal(null), disabled: Boolean(busy),
						actions: [
							h('button', { key: 'cancel', type: 'button', className: 'gd-btn', onClick: () => setModal(null), disabled: Boolean(busy) }, '取消'),
							h('button', { key: 'save', type: 'button', className: 'gd-btn gd-btn-primary', onClick: savePort, disabled: Boolean(busy) }, busy === 'port' ? '正在保存…' : '保存端口'),
						],
					},
					modalError ? h('p', { className: 'gd-error-text', role: 'alert' }, modalError) : null,
					h(Field, { label: '本地监听端口（1024–65535）' }, h('input', { className: 'gd-input', type: 'text', inputMode: 'numeric', value: portValue, autoFocus: true, disabled: Boolean(busy), onChange: event => setPortValue(event.target.value), onKeyDown: event => { if (event.key === 'Enter') savePort(); } })),
					h('p', { className: 'gd-hint' }, '当前端口：' + (data.port ?? 58380) + '。保存后会重新启动本地桥接并断开当前连接；DSH 的 DeepSeek 模型路由会同步更新为新的地址。修改后请将外部客户端的 Base URL 更新为 http://127.0.0.1:<端口>/v1。'),
					h('p', { className: 'gd-hint' }, '本地桥接只接受 127.0.0.1 上的连接，使用固定兼容密钥 local-browser-session；请勿将端口暴露到不受信任的网络。'));
				}
				if (modal.kind === 'credentials') {
					const saveCredentials = () => {
						if (!username.trim() || !password) { setModalError('请输入 UMPASS 账号和密码。'); return; }
						void run('saveCredentials', { username: username.trim(), password }, { close: true, keepErrorInModal: true, noticeText: '账号已保存；旧 Cookie 已清除，请重新连接 GENAI。' });
					};
					return h(Modal, {
						title: '账号设置', onClose: () => !busy && setModal(null), disabled: Boolean(busy),
						actions: [
							h('button', { key: 'cancel', type: 'button', className: 'gd-btn', onClick: () => setModal(null), disabled: Boolean(busy) }, '取消'),
							h('button', { key: 'save', type: 'button', className: 'gd-btn gd-btn-primary', onClick: saveCredentials, disabled: Boolean(busy) }, busy === 'saveCredentials' ? '正在保存…' : '保存账号'),
						],
					},
					modalError ? h('p', { className: 'gd-error-text', role: 'alert' }, modalError) : null,
					h('p', { className: 'gd-hint' }, '使用澳门大学 UMPASS 账号与 Duo 验证登录 GENAI。账号仅保存到 DSH 凭据库。服务不可用时无法保存。'),
					h(Field, { label: 'UMPASS 账号' }, h('input', { className: 'gd-input', type: 'text', autoComplete: 'username', value: username, autoFocus: true, disabled: Boolean(busy), onChange: event => setUsername(event.target.value), onKeyDown: event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.closest('.gd-modal').querySelector('input[type=password]').focus(); } })),
					h(Field, { label: 'UMPASS 密码' }, h('input', { className: 'gd-input', type: 'password', autoComplete: 'current-password', value: password, disabled: Boolean(busy), onChange: event => setPassword(event.target.value), onKeyDown: event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) saveCredentials(); } })),
					h('p', { className: 'gd-hint' }, '保存后会清除旧 Cookie 并断开当前连接；请重新连接 GENAI 完成 UMPASS / Duo 验证。此操作不会清除历史用量。'));
				}
				if (modal.kind === 'clear') {
					return h(Modal, {
						title: '清除保存的账号和 Cookie？', onClose: () => !busy && setModal(null), disabled: Boolean(busy),
						actions: [
							h('button', { key: 'cancel', type: 'button', className: 'gd-btn', onClick: () => setModal(null), disabled: Boolean(busy) }, '取消'),
							h('button', { key: 'clear', type: 'button', className: 'gd-btn gd-btn-danger', disabled: Boolean(busy), onClick: () => { void run('clear', {}, { close: true, keepErrorInModal: true, noticeText: '账号和 Cookie 已清除；历史用量保留。' }); } }, busy === 'clear' ? '正在清除…' : '清除凭据'),
						],
					},
					modalError ? h('p', { className: 'gd-error-text', role: 'alert' }, modalError) : null,
					h('p', null, '当前连接将断开，账号和 Cookie 将删除。历史用量保留；此操作不会撤销服务器端会话。'),
					h('p', { className: 'gd-hint' }, '清除后需要重新填写账号和密码才能再次连接 GENAI。'));
				}
				if (modal.kind === 'logs') {
					return h(Modal, {
						title: 'GENAI DeepSeek 日志', onClose: () => setModal(null), disabled: false,
						actions: [
							h('button', { key: 'refresh', type: 'button', className: 'gd-btn', onClick: refresh }, '刷新日志'),
							h('button', { key: 'close', type: 'button', className: 'gd-btn gd-btn-primary', onClick: () => setModal(null) }, '关闭'),
						],
					},
					modalError ? h('p', { className: 'gd-error-text', role: 'alert' }, modalError) : null,
					logs.length ? h('div', { className: 'gd-log-list', role: 'log' }, logs.map((line, index) => h('p', { className: 'gd-log-line', key: index }, line))) : h('p', { className: 'gd-usage-note' }, '暂无日志。'),
					h('p', { className: 'gd-hint' }, '日志仅包含脱敏的阶段、状态码与传输错误，不记录账号、密码、Cookie、认证链接或对话正文。'));
				}
				if (modal.kind === 'models') {
					const copyField = (name, value) => h('dd', null, h('code', null, value),
						h('button', { type: 'button', className: 'gd-copy', 'aria-label': '复制 ' + name,
							onClick: () => copyConnection(name) }, copied === name ? '已复制' : '复制'));
					const setDefault = () => { void run('setDefaultModel', {}, { keepErrorInModal: true, noticeText: '已将 DeepSeek-V4.1-Flash-1214 设为 DSH 默认模型。' }); };
					return h(Modal, {
						title: 'DeepSeek 模型', onClose: () => !busy && setModal(null), disabled: Boolean(busy),
						actions: [
							h('button', { key: 'copy', type: 'button', className: 'gd-btn', onClick: () => copyConnection() }, copied === 'all' ? '已复制连接信息' : '复制连接信息'),
							h('button', { key: 'default', type: 'button', className: 'gd-btn gd-btn-primary', onClick: setDefault, disabled: Boolean(busy) || isDefault }, busy === 'setDefaultModel' ? '正在保存…' : isDefault ? '已是 DSH 默认模型' : '设为 DSH 默认模型'),
							h('button', { key: 'close', type: 'button', className: 'gd-btn', onClick: () => setModal(null), disabled: Boolean(busy) }, '关闭'),
						],
					},
					modalError ? h('p', { className: 'gd-error-text', role: 'alert' }, modalError) : null,
					h('div', { className: 'gd-model-card' },
						h('strong', null, MODEL_ID),
						h('small', null, '这是本插件唯一接入的模型。DSH 模型选择器中的 genai 分组只提供该 DeepSeek 模型；其他模型会被本地桥接拒绝。')
					),
					h('dl', { className: 'gd-kv' },
						h('dt', null, 'Provider'), h('dd', null, h('code', null, 'genai')),
						h('dt', null, 'Model'), copyField('Model', MODEL_ID),
						h('dt', null, '推理强度'), h('dd', null, 'off / low / medium / high / max（默认 max）'),
						h('dt', null, '输入模态'), h('dd', null, 'text / image'),
						h('dt', null, '上下文窗口'), h('dd', null, '917,504 tokens'),
						h('dt', null, '最大输出'), h('dd', null, '131,072 tokens'),
						h('dt', null, 'Base URL'), copyField('Base URL', 'http://127.0.0.1:' + (data.port ?? 58380) + '/v1'),
						h('dt', null, 'API Key'), copyField('API Key', BRIDGE_KEY)
					),
					h('p', { className: 'gd-hint' }, '当前 DSH 默认模型：' + (defaultModel ? defaultModel.provider + ' / ' + defaultModel.model + (defaultModel.reasoningEffort ? ' / ' + defaultModel.reasoningEffort : '') : '未设置') + '。'),
					h('p', { className: 'gd-hint' }, '插件自动把 DeepSeek 路由注册到 DSH；不需要修改 Copilot 配置。外部 OpenAI 兼容客户端可使用上面的 Base URL 与固定兼容密钥。'));
				}
				return null;
			}
		}

		function GenaiHost(ctx) {
			return h(GenaiPage, { ctx });
		}

		return {
			inject: ['slots', 'connection', 'layout'],
			apply(ctx) {
				ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
					name: 'sidebar.panellist', id: PANEL_ID, order: 5, label: 'GENAI DeepSeek',
				}, PanelIcon));
				ctx.slots.inject('main', () => ctx.slots.register({
					name: 'main', key: PANEL_ID, label: 'GENAI DeepSeek',
				}, GenaiHost));
			},
		};
	},
});

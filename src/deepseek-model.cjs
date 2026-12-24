const DEEPSEEK_MODEL_ID = 'DeepSeek-V4.1-Flash-1214';

/** The plugin only routes DeepSeek models. Anything else is refused before upstream I/O. */
function isDeepSeekModel(model) {
	return typeof model === 'string' && /^deepseek(?:[-_.]|$)/i.test(model.trim());
}

module.exports = { DEEPSEEK_MODEL_ID, isDeepSeekModel };

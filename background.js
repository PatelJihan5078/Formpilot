// FormPilot Background Service Worker
// Handles image fetching (bypassing content-script CORS) and AI multimodal API calls.

const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const DEPRECATED_GEMINI_MODELS = new Set(['gemini-2.5-flash', 'models/gemini-2.5-flash']);

const DEFAULT_SETTINGS = {
  provider: 'gemini',
  geminiApiKey: '',
  geminiModel: DEFAULT_GEMINI_MODEL,
  openaiApiKey: '',
  openaiBaseUrl: 'https://api.openai.com/v1',
  openaiModel: 'gpt-4o-mini',
  systemContext: '',
  showPageButton: true,
  maxImagesPerRequest: 12
};

function normalizeGeminiModel(model) {
  const cleaned = (model || '').trim().replace(/^models\//i, '');
  if (!cleaned || DEPRECATED_GEMINI_MODELS.has(cleaned) || DEPRECATED_GEMINI_MODELS.has(`models/${cleaned}`)) {
    return DEFAULT_GEMINI_MODEL;
  }
  return cleaned;
}

chrome.runtime.onInstalled.addListener(async (details) => {
  const existing = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const toSet = {};
  for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
    if (existing[key] === undefined) {
      toSet[key] = val;
    }
  }
  if (existing.geminiModel && normalizeGeminiModel(existing.geminiModel) !== existing.geminiModel) {
    toSet.geminiModel = normalizeGeminiModel(existing.geminiModel);
  }
  if (Object.keys(toSet).length > 0) {
    await chrome.storage.local.set(toSet);
  }

  // Ask user for their API key right after first install
  if (details.reason === 'install') {
    const merged = { ...DEFAULT_SETTINGS, ...existing, ...toSet };
    if (!merged.geminiApiKey && !merged.openaiApiKey) {
      chrome.runtime.openOptionsPage();
    }
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === 'GET_SETTINGS') {
    getSettings()
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === 'SAVE_SETTINGS') {
    chrome.storage.local
      .set(message.settings || {})
      .then(() => getSettings())
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === 'FETCH_IMAGE_AS_BASE64') {
    fetchImageAsBase64(message.url)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === 'ANSWER_QUESTIONS') {
    handleAnswerQuestions(message.payload)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === 'OPEN_OPTIONS') {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

async function getSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const merged = { ...DEFAULT_SETTINGS, ...stored };
  merged.geminiModel = normalizeGeminiModel(merged.geminiModel);
  return merged;
}

/**
 * Fetch an image URL and convert it to base64 + mimeType.
 * Handles Googleusercontent URLs and downscales oversized images via OffscreenCanvas if needed.
 */
async function fetchImageAsBase64(url) {
  if (!url) throw new Error('Missing image URL');

  if (url.startsWith('data:')) {
    const match = url.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) throw new Error('Invalid data URL');
    return { mimeType: match[1], base64: match[2] };
  }

  let response = await fetch(url, { credentials: 'omit' });
  let contentType = response.headers.get('content-type') || '';

  // Retry with credentials if image is gated behind Google Workspace session
  if (!response.ok || (contentType && !contentType.startsWith('image/'))) {
    const authResp = await fetch(url, { credentials: 'include' });
    const authCt = authResp.headers.get('content-type') || '';
    if (authResp.ok && (!authCt || authCt.startsWith('image/'))) {
      response = authResp;
      contentType = authCt;
    }
  }

  if (!response.ok) {
    throw new Error(`Image fetch failed (${response.status})`);
  }

  const mimeType = (contentType || 'image/jpeg').split(';')[0].trim();
  if (!mimeType.startsWith('image/')) {
    throw new Error(`Expected image but received ${mimeType}`);
  }
  const blob = await response.blob();

  // Keep payload sizes reasonable for multimodal APIs (compress if > 1.5MB)
  const finalBlob = await maybeResizeBlob(blob, mimeType);
  const finalMime = finalBlob.type || mimeType || 'image/jpeg';
  const arrayBuffer = await finalBlob.arrayBuffer();
  const base64 = arrayBufferToBase64(arrayBuffer);

  return { mimeType: finalMime, base64 };
}

async function maybeResizeBlob(blob, mimeType) {
  const MAX_BYTES = 1.5 * 1024 * 1024;
  if (blob.size <= MAX_BYTES || typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') {
    return blob;
  }

  try {
    const bitmap = await createImageBitmap(blob);
    const maxDim = 1600;
    let { width, height } = bitmap;
    if (width > maxDim || height > maxDim) {
      const scale = Math.min(maxDim / width, maxDim / height);
      width = Math.round(width * scale);
      height = Math.round(height * scale);
    }
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const outType = mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
    return await canvas.convertToBlob({ type: outType, quality: 0.85 });
  } catch {
    return blob;
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

/**
 * Main handler: fetches any images attached to questions, builds multimodal prompt,
 * invokes configured AI provider, and returns normalized answer instructions.
 */
async function handleAnswerQuestions(payload) {
  const settings = await getSettings();
  const { formTitle = '', formDescription = '', questions = [], extraContext = '' } = payload || {};

  if (!questions.length) {
    throw new Error('No fillable questions were found on this page.');
  }

  // Fetch images in parallel with a concurrency cap
  const imageRecords = [];
  let imageCounter = 0;
  const maxImages = Number(settings.maxImagesPerRequest) || 12;

  for (const q of questions) {
    if (!Array.isArray(q.images) || q.images.length === 0) continue;
    for (const img of q.images) {
      if (imageCounter >= maxImages) break;
      if (!img.url) continue;
      imageCounter += 1;
      imageRecords.push({
        imageId: `IMG_${imageCounter}`,
        questionId: q.id,
        source: img.source || 'question',
        optionIndex: img.optionIndex,
        alt: img.alt || '',
        url: img.url
      });
    }
  }

  const resolvedImages = await Promise.all(
    imageRecords.map(async (rec) => {
      try {
        const data = await fetchImageAsBase64(rec.url);
        return { ...rec, ...data, loaded: true };
      } catch (err) {
        return { ...rec, loaded: false, error: err.message };
      }
    })
  );

  const loadedImages = resolvedImages.filter((r) => r.loaded);
  const imageIdsByQuestion = {};
  for (const img of loadedImages) {
    if (!imageIdsByQuestion[img.questionId]) imageIdsByQuestion[img.questionId] = [];
    imageIdsByQuestion[img.questionId].push({
      imageId: img.imageId,
      source: img.source,
      optionIndex: img.optionIndex,
      alt: img.alt
    });
  }

  const promptPayload = buildQuestionPromptPayload(
    formTitle,
    formDescription,
    questions,
    imageIdsByQuestion,
    settings.systemContext,
    extraContext
  );

  let rawResponseText;
  if (settings.provider === 'gemini') {
    if (!settings.geminiApiKey.trim()) {
      throw new Error('Gemini API key is missing. Click Settings in the popup to add your API key.');
    }
    rawResponseText = await callGeminiApi(settings, promptPayload, loadedImages);
  } else if (settings.provider === 'openai') {
    if (!settings.openaiApiKey.trim() && !settings.openaiBaseUrl.includes('localhost') && !settings.openaiBaseUrl.includes('127.0.0.1')) {
      throw new Error('API key is missing. Click Settings in the popup to add your API key.');
    }
    rawResponseText = await callOpenAiCompatibleApi(settings, promptPayload, loadedImages);
  } else {
    throw new Error(`Unsupported provider: ${settings.provider}`);
  }

  const parsed = parseJsonResponse(rawResponseText);
  if (!parsed || !Array.isArray(parsed.answers)) {
    throw new Error('AI returned an unexpected format (missing answers array).');
  }

  return {
    answers: parsed.answers,
    imagesProcessed: loadedImages.length,
    imagesFailed: resolvedImages.length - loadedImages.length
  };
}

function buildQuestionPromptPayload(formTitle, formDescription, questions, imageIdsByQuestion, systemContext, extraContext) {
  const cleanQuestions = questions.map((q) => {
    const item = {
      id: q.id,
      type: q.type,
      title: q.title,
      required: Boolean(q.required)
    };
    if (q.description) item.description = q.description;
    if (q.options && q.options.length > 0) {
      item.options = q.options.map((o) => ({
        index: o.index,
        label: o.label,
        ...(o.isOther ? { isOther: true } : {})
      }));
    }
    if (q.rows && q.rows.length > 0) item.rows = q.rows;
    if (q.columns && q.columns.length > 0) item.columns = q.columns;
    if (q.scaleLabels) item.scaleLabels = q.scaleLabels;
    if (imageIdsByQuestion[q.id]) item.attachedImages = imageIdsByQuestion[q.id];
    return item;
  });

  const instructions = [
    'You are an accurate assistant filling out a Google Form.',
    'Analyze every question carefully. If a question references an image (check `attachedImages` and the corresponding labeled image provided), examine that image carefully before answering.',
    'Return ONLY valid JSON matching this exact structure:',
    '{',
    '  "answers": [',
    '    {',
    '      "id": "q_0",',
    '      "type": "<same type as input>",',
    '      "selectedIndex": 0,',
    '      "selectedLabel": "exact option label",',
    '      "selectedIndices": [0, 2],',
    '      "selectedLabels": ["Option A", "Option C"],',
    '      "textAnswer": "string for short_text or long_text",',
    '      "otherText": "string if isOther option is chosen",',
    '      "gridAnswers": [ { "rowIndex": 0, "selectedColumnIndices": [1] } ]',
    '    }',
    '  ]',
    '}',
    '',
    'Rules by question type:',
    '- multiple_choice / dropdown / linear_scale: provide `selectedIndex` (0-based integer from `options`) and `selectedLabel`. If choosing an `isOther` option, also set `otherText`.',
    '- checkboxes: provide `selectedIndices` (array of 0-based integers) and `selectedLabels`. Choose ALL options that apply.',
    '- short_text: provide `textAnswer` as a concise, direct string matching any expected format (e.g. number, email, date YYYY-MM-DD, name, or short phrase).',
    '- long_text: provide `textAnswer` as a clear, complete, well-written paragraph or explanation.',
    '- grid_radio: provide `gridAnswers` with 1 item per rowIndex and `selectedColumnIndices` containing 1 column index.',
    '- grid_checkbox: provide `gridAnswers` with 1 item per rowIndex and `selectedColumnIndices` containing 1 or more column indices.',
    '- Only include fields relevant to the question type. Every question id in the input must appear in `answers`.'
  ];

  const userContext = [systemContext, extraContext].filter(Boolean).join('\n\n').trim();
  if (userContext) {
    instructions.push('', 'Additional user instructions / reference context:', userContext);
  }

  return {
    systemPrompt: instructions.join('\n'),
    formPayload: {
      formTitle,
      formDescription,
      questions: cleanQuestions
    }
  };
}

async function callGeminiApi(settings, promptPayload, loadedImages) {
  const model = normalizeGeminiModel(settings.geminiModel);
  const apiKey = settings.geminiApiKey.trim();
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions';

  const input = [
    {
      type: 'text',
      text: `${promptPayload.systemPrompt}\n\nForm JSON:\n${JSON.stringify(promptPayload.formPayload, null, 2)}`
    }
  ];

  for (const img of loadedImages) {
    const labelParts = [`Image ${img.imageId} belongs to question "${img.questionId}"`];
    if (img.source === 'option' && img.optionIndex !== undefined) {
      labelParts.push(`(specifically option index ${img.optionIndex})`);
    } else if (img.source === 'preceding_block') {
      labelParts.push('(from image block directly above this question)');
    }
    if (img.alt) labelParts.push(`alt: "${img.alt}"`);

    input.push({ type: 'text', text: labelParts.join(' ') + ':' });
    input.push({
      type: 'image',
      mime_type: img.mimeType,
      data: img.base64
    });
  }

  const body = {
    model,
    store: false,
    input,
    generation_config: {
      temperature: 0.2
    },
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: {
        type: 'object',
        properties: {
          answers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                type: { type: 'string' },
                selectedIndex: { type: 'integer' },
                selectedLabel: { type: 'string' },
                selectedIndices: { type: 'array', items: { type: 'integer' } },
                selectedLabels: { type: 'array', items: { type: 'string' } },
                textAnswer: { type: 'string' },
                otherText: { type: 'string' },
                gridAnswers: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      rowIndex: { type: 'integer' },
                      selectedColumnIndices: { type: 'array', items: { type: 'integer' } }
                    },
                    required: ['rowIndex', 'selectedColumnIndices']
                  }
                }
              },
              required: ['id', 'type']
            }
          }
        },
        required: ['answers']
      }
    }
  };

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
      'Api-Revision': '2026-05-20'
    },
    body: JSON.stringify(body)
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errMsg = data?.error?.message || `Gemini Interactions API error (${response.status})`;
    throw new Error(errMsg);
  }

  const text = extractInteractionsText(data);
  if (!text) {
    const status = data?.status ? ` (${data.status})` : '';
    throw new Error(`Gemini Interactions API returned an empty response${status}.`);
  }

  return text;
}

function extractInteractionsText(data) {
  if (!data || typeof data !== 'object') return '';

  if (typeof data.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }

  if (Array.isArray(data.steps)) {
    const chunks = [];
    for (const step of data.steps) {
      if (step?.type === 'model_output' && Array.isArray(step.content)) {
        for (const item of step.content) {
          if (item?.type === 'text' && typeof item.text === 'string') {
            chunks.push(item.text);
          }
        }
      }
    }
    const joined = chunks.join('').trim();
    if (joined) return joined;
  }

  if (Array.isArray(data.outputs)) {
    const joined = data.outputs
      .filter((o) => o?.type === 'text' && typeof o.text === 'string')
      .map((o) => o.text)
      .join('')
      .trim();
    if (joined) return joined;
  }

  return '';
}

async function callOpenAiCompatibleApi(settings, promptPayload, loadedImages) {
  const baseUrl = (settings.openaiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const endpoint = `${baseUrl}/chat/completions`;
  const model = (settings.openaiModel || 'gpt-4o-mini').trim();

  const userContent = [
    {
      type: 'text',
      text: `Form JSON:\n${JSON.stringify(promptPayload.formPayload, null, 2)}`
    }
  ];

  for (const img of loadedImages) {
    const label = img.source === 'option' && img.optionIndex !== undefined
      ? `Image ${img.imageId} for question "${img.questionId}", option index ${img.optionIndex}:`
      : `Image ${img.imageId} for question "${img.questionId}":`;
    userContent.push({ type: 'text', text: label });
    userContent.push({
      type: 'image_url',
      image_url: {
        url: `data:${img.mimeType};base64,${img.base64}`
      }
    });
  }

  const headers = { 'Content-Type': 'application/json' };
  if (settings.openaiApiKey && settings.openaiApiKey.trim()) {
    headers.Authorization = `Bearer ${settings.openaiApiKey.trim()}`;
  }

  const body = {
    model,
    temperature: 0.2,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: promptPayload.systemPrompt },
      { role: 'user', content: userContent }
    ]
  };

  let response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });

  // Fallback if custom OpenAI-compatible server doesn't support response_format: json_object
  if (response.status === 400) {
    const errPreview = await response.clone().text().catch(() => '');
    if (/response_format/i.test(errPreview)) {
      delete body.response_format;
      response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
      });
    }
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errMsg = data?.error?.message || `API error (${response.status})`;
    throw new Error(errMsg);
  }

  const text = data?.choices?.[0]?.message?.content;
  if (!text) {
    throw new Error('Model returned an empty response.');
  }

  return text;
}

function parseJsonResponse(text) {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    }
    throw new Error('Could not parse JSON from AI response.');
  }
}

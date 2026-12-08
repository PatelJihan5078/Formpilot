// FormPilot Popup Script

const providerPill = document.getElementById('provider-pill');
const notFormBanner = document.getElementById('not-form-banner');
const apiSetupCard = document.getElementById('api-setup-card');
const setupProviderEl = document.getElementById('setup-provider');
const setupOpenaiUrlWrap = document.getElementById('setup-openai-url-wrap');
const setupBaseUrlEl = document.getElementById('setup-base-url');
const setupApiKeyEl = document.getElementById('setup-api-key');
const btnSaveKey = document.getElementById('btn-save-key');
const btnCancelKey = document.getElementById('btn-cancel-key');

const formPanel = document.getElementById('form-panel');
const statQuestions = document.getElementById('stat-questions');
const statImages = document.getElementById('stat-images');
const questionListEl = document.getElementById('question-list');
const extraContextEl = document.getElementById('extra-context');
const btnScan = document.getElementById('btn-scan');
const btnFill = document.getElementById('btn-fill');
const btnChangeKey = document.getElementById('btn-change-key');
const btnSettings = document.getElementById('btn-settings');
const statusBar = document.getElementById('status-bar');

let activeTabId = null;
let currentSettings = null;
let isGoogleForm = false;

const TYPE_LABELS = {
  multiple_choice: 'Multiple Choice',
  checkboxes: 'Checkboxes',
  dropdown: 'Dropdown',
  short_text: 'Short Text',
  long_text: 'Paragraph',
  linear_scale: 'Linear Scale',
  grid_radio: 'Choice Grid',
  grid_checkbox: 'Checkbox Grid'
};

document.addEventListener('DOMContentLoaded', init);

btnSettings.addEventListener('click', () => chrome.runtime.openOptionsPage());
btnChangeKey.addEventListener('click', () => openKeyPrompt(true));
btnCancelKey.addEventListener('click', () => closeKeyPrompt());
setupProviderEl.addEventListener('change', syncSetupProviderFields);
btnSaveKey.addEventListener('click', saveApiKeyFromPopup);
setupApiKeyEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') saveApiKeyFromPopup();
});

btnScan.addEventListener('click', () => scanActiveForm());
btnFill.addEventListener('click', () => fillActiveForm());

async function init() {
  const settingsResp = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
  currentSettings = settingsResp?.settings || {};
  updateProviderBadge(currentSettings);

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  isGoogleForm = Boolean(tab && tab.id && isGoogleFormUrl(tab.url || ''));

  if (isGoogleForm) {
    activeTabId = tab.id;
  } else {
    notFormBanner.hidden = false;
  }

  if (!hasConfiguredKey(currentSettings)) {
    openKeyPrompt(false);
    return;
  }

  if (isGoogleForm) {
    formPanel.hidden = false;
    await ensureContentScript(activeTabId);
    await scanActiveForm();
  }
}

function isGoogleFormUrl(url) {
  return /^https:\/\/docs\.google\.com\/forms\//i.test(url);
}

function hasConfiguredKey(settings) {
  if (!settings) return false;
  if (settings.provider === 'gemini') {
    return Boolean(settings.geminiApiKey && settings.geminiApiKey.trim());
  }
  const isLocal = /localhost|127\.0\.0\.1/.test(settings.openaiBaseUrl || '');
  return isLocal || Boolean(settings.openaiApiKey && settings.openaiApiKey.trim());
}

function updateProviderBadge(settings) {
  if (!settings) {
    providerPill.textContent = 'Not configured';
    return;
  }
  if (settings.provider === 'gemini') {
    providerPill.textContent = `Gemini · ${settings.geminiModel || 'gemini-3.5-flash-lite'}`;
  } else {
    providerPill.textContent = `OpenAI · ${settings.openaiModel || 'gpt-4o-mini'}`;
  }
}

function openKeyPrompt(allowCancel) {
  setupProviderEl.value = currentSettings?.provider || 'gemini';
  setupBaseUrlEl.value = currentSettings?.openaiBaseUrl || 'https://api.openai.com/v1';
  setupApiKeyEl.value =
    setupProviderEl.value === 'gemini'
      ? currentSettings?.geminiApiKey || ''
      : currentSettings?.openaiApiKey || '';

  syncSetupProviderFields();
  apiSetupCard.hidden = false;
  btnCancelKey.hidden = !allowCancel;
  formPanel.hidden = true;
  setupApiKeyEl.focus();
}

function closeKeyPrompt() {
  apiSetupCard.hidden = true;
  if (isGoogleForm && hasConfiguredKey(currentSettings)) {
    formPanel.hidden = false;
  }
}

function syncSetupProviderFields() {
  const isOpenAi = setupProviderEl.value === 'openai';
  setupOpenaiUrlWrap.hidden = !isOpenAi;
  setupApiKeyEl.placeholder = isOpenAi
    ? 'Paste your OpenAI / compatible API key (sk-...)'
    : 'Paste your Gemini API key (AIza...)';
}

async function saveApiKeyFromPopup() {
  const provider = setupProviderEl.value;
  const apiKey = setupApiKeyEl.value.trim();
  const baseUrl = (setupBaseUrlEl.value.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const isLocal = provider === 'openai' && /localhost|127\.0\.0\.1/.test(baseUrl);

  if (!apiKey && !isLocal) {
    setStatus('error', 'Please enter your API key before saving.');
    setupApiKeyEl.focus();
    return;
  }

  if (provider === 'openai') {
    try {
      const parsed = new URL(baseUrl);
      if (parsed.hostname !== 'api.openai.com') {
        const granted = await chrome.permissions.request({ origins: [`${parsed.protocol}//${parsed.hostname}/*`] });
        if (!granted) {
          setStatus('error', 'Permission is required to reach your custom API Base URL.');
          return;
        }
      }
    } catch {
      setStatus('error', 'Please enter a valid API Base URL.');
      return;
    }
  }

  const update = { provider };
  if (provider === 'gemini') {
    update.geminiApiKey = apiKey;
  } else {
    update.openaiApiKey = apiKey;
    update.openaiBaseUrl = baseUrl;
  }

  await chrome.storage.local.set(update);
  currentSettings = { ...currentSettings, ...update };
  updateProviderBadge(currentSettings);
  apiSetupCard.hidden = true;
  setStatus('success', 'API key saved!');

  if (isGoogleForm && activeTabId) {
    formPanel.hidden = false;
    await ensureContentScript(activeTabId);
    await scanActiveForm();
  }
}

async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'PING' });
  } catch {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  }
}

async function scanActiveForm() {
  if (!activeTabId) return;
  setBusy(true);
  setStatus('info', 'Scanning questions on this page...');

  try {
    const resp = await chrome.tabs.sendMessage(activeTabId, { type: 'SCAN_FORM' });
    if (!resp?.ok) {
      throw new Error(resp?.error || 'Could not scan Google Form.');
    }

    const { questions = [] } = resp.data || {};
    const imageCount = questions.reduce((sum, q) => sum + (q.images?.length || 0), 0);

    statQuestions.textContent = String(questions.length);
    statImages.textContent = String(imageCount);
    renderQuestions(questions);

    if (questions.length === 0) {
      setStatus('info', 'No fillable questions found on this page.');
    } else {
      setStatus('success', `Ready: ${questions.length} question(s) and ${imageCount} image(s) detected.`);
    }
  } catch (err) {
    setStatus('error', err.message);
  } finally {
    setBusy(false);
  }
}

async function fillActiveForm() {
  if (!activeTabId) return;

  if (!hasConfiguredKey(currentSettings)) {
    openKeyPrompt(true);
    setStatus('error', 'Please enter your API key first.');
    return;
  }

  setBusy(true);
  setStatus('info', 'Fetching images & generating answers...');

  try {
    const extraContext = extraContextEl.value.trim();
    const resp = await chrome.tabs.sendMessage(activeTabId, {
      type: 'FILL_FORM',
      extraContext
    });

    if (!resp?.ok) {
      throw new Error(resp?.error || 'Auto-fill failed.');
    }

    const { filledCount = 0, totalQuestions = 0, imagesProcessed = 0 } = resp.result || {};
    setStatus(
      'success',
      `Filled ${filledCount}/${totalQuestions} question(s)` +
        (imagesProcessed > 0 ? ` (analyzed ${imagesProcessed} image(s))` : '') +
        '. Review answers before submitting!'
    );
  } catch (err) {
    setStatus('error', err.message);
    if (/api key/i.test(err.message)) {
      openKeyPrompt(true);
    }
  } finally {
    setBusy(false);
  }
}

function renderQuestions(questions) {
  questionListEl.innerHTML = '';
  for (const q of questions) {
    const card = document.createElement('div');
    card.className = 'q-item';

    const title = document.createElement('div');
    title.className = 'q-title';
    title.textContent = q.title;
    card.appendChild(title);

    const meta = document.createElement('div');
    meta.className = 'q-meta';

    const typeTag = document.createElement('span');
    typeTag.className = 'tag';
    typeTag.textContent = TYPE_LABELS[q.type] || q.type;
    meta.appendChild(typeTag);

    if (q.options?.length) {
      const optTag = document.createElement('span');
      optTag.className = 'tag';
      optTag.textContent = `${q.options.length} opts`;
      meta.appendChild(optTag);
    }

    if (q.images?.length) {
      const imgTag = document.createElement('span');
      imgTag.className = 'tag tag-img';
      imgTag.textContent = `📷 ${q.images.length}`;
      meta.appendChild(imgTag);
    }

    card.appendChild(meta);
    questionListEl.appendChild(card);
  }
}

function setBusy(busy) {
  btnScan.disabled = busy;
  btnFill.disabled = busy;
}

function setStatus(kind, message) {
  statusBar.hidden = false;
  statusBar.className = `status-bar status-${kind}`;
  statusBar.textContent = message;
}

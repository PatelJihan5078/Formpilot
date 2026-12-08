// FormPilot Options Page Script

const form = document.getElementById('settings-form');
const providerEl = document.getElementById('provider');
const geminiSection = document.getElementById('gemini-section');
const openaiSection = document.getElementById('openai-section');

const geminiKeyEl = document.getElementById('gemini-api-key');
const geminiModelEl = document.getElementById('gemini-model');
const openaiBaseUrlEl = document.getElementById('openai-base-url');
const openaiKeyEl = document.getElementById('openai-api-key');
const openaiModelEl = document.getElementById('openai-model');
const systemContextEl = document.getElementById('system-context');
const showPageButtonEl = document.getElementById('show-page-button');
const saveStatusEl = document.getElementById('save-status');

document.addEventListener('DOMContentLoaded', loadSettings);
providerEl.addEventListener('change', toggleSections);
form.addEventListener('submit', saveSettings);

async function loadSettings() {
  const resp = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
  const s = resp?.settings || {};

  providerEl.value = s.provider || 'gemini';
  geminiKeyEl.value = s.geminiApiKey || '';
  geminiModelEl.value = s.geminiModel || 'gemini-3.5-flash-lite';
  openaiBaseUrlEl.value = s.openaiBaseUrl || 'https://api.openai.com/v1';
  openaiKeyEl.value = s.openaiApiKey || '';
  openaiModelEl.value = s.openaiModel || 'gpt-4o-mini';
  systemContextEl.value = s.systemContext || '';
  showPageButtonEl.checked = s.showPageButton !== false;

  toggleSections();
}

function toggleSections() {
  const isGemini = providerEl.value === 'gemini';
  geminiSection.hidden = !isGemini;
  openaiSection.hidden = isGemini;
}

async function saveSettings(e) {
  e.preventDefault();
  saveStatusEl.hidden = true;
  saveStatusEl.classList.remove('error');

  const provider = providerEl.value;
  const openaiBaseUrl = (openaiBaseUrlEl.value.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');

  // Request host permission if user configured a custom OpenAI-compatible URL
  if (provider === 'openai') {
    try {
      const parsedUrl = new URL(openaiBaseUrl);
      const originPattern = `${parsedUrl.protocol}//${parsedUrl.hostname}/*`;
      if (parsedUrl.hostname !== 'api.openai.com') {
        const granted = await chrome.permissions.request({ origins: [originPattern] });
        if (!granted) {
          showStatus('Host permission is required to call your custom API endpoint.', true);
          return;
        }
      }
    } catch {
      showStatus('Please enter a valid API Base URL.', true);
      return;
    }
  }

  const nextSettings = {
    provider,
    geminiApiKey: geminiKeyEl.value.trim(),
    geminiModel: (geminiModelEl.value.trim().replace(/^models\//i, '') || 'gemini-3.5-flash-lite'),
    openaiBaseUrl,
    openaiApiKey: openaiKeyEl.value.trim(),
    openaiModel: openaiModelEl.value.trim() || 'gpt-4o-mini',
    systemContext: systemContextEl.value,
    showPageButton: showPageButtonEl.checked
  };

  await chrome.storage.local.set(nextSettings);

  // Sync floating button visibility on any open Google Forms tabs
  const tabs = await chrome.tabs.query({ url: 'https://docs.google.com/forms/*' });
  for (const tab of tabs) {
    if (!tab.id) continue;
    chrome.tabs.sendMessage(tab.id, {
      type: 'SET_FLOATING_BUTTON_VISIBILITY',
      visible: nextSettings.showPageButton
    }).catch(() => {});
  }

  showStatus('Settings saved!', false);
}

function showStatus(msg, isError) {
  saveStatusEl.hidden = false;
  saveStatusEl.textContent = msg;
  saveStatusEl.classList.toggle('error', Boolean(isError));
  if (!isError) {
    setTimeout(() => {
      saveStatusEl.hidden = true;
    }, 3000);
  }
}

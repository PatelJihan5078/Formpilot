# FormPilot — AI Google Form Auto-Filler

FormPilot is a Manifest V3 browser extension for Chrome, Edge, and Brave that reads Google Form questions—including attached images—and automatically fills option-based and text-based fields.

## Features
- **Reads text & images**: Extracts question titles, descriptions, options, grid rows/columns, and any images attached to a question, above a question block, or inside answer options.
- **Supports all major Google Form question types**:
  - Multiple Choice & Linear Scale (`[role="radio"]`)
  - Checkboxes (`[role="checkbox"]`)
  - Dropdowns (`[role="listbox"]`)
  - Short Answer & Paragraph (`input` / `textarea`)
  - Multiple Choice Grid & Checkbox Grid
  - `"Other:"` option text inputs
- **Multimodal AI support**:
  - **Google Gemini** (`gemini-3.5-flash-lite` / `gemini-3.5-flash` via the Gemini Interactions API)
  - **OpenAI / OpenAI-Compatible** (`gpt-4o-mini`, `gpt-4o`, OpenRouter, or local Ollama)
- **Safe by design**: Never auto-submits the form—highlights filled questions so you can review before submitting.

## How to Install in Chrome / Edge / Brave
1. Open your browser and go to `chrome://extensions` (or `edge://extensions`).
2. Turn on **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked** and select this folder:
   `c:\Users\jihan\OneDrive\Desktop\Extension`
4. Click the **FormPilot** extension icon -> **⚙ Settings**, choose your AI provider (e.g. **Google Gemini**), paste your API key, and click **Save Settings**.

## How to Use
1. Open any Google Form (`https://docs.google.com/forms/...`).
2. Click the floating **✦ Fill Form** button in the bottom-right corner—or open the **FormPilot** popup to preview detected questions/images, add optional context, and click **✦ Auto-Fill Current Page**.
3. Review the green-highlighted answers and submit when ready.

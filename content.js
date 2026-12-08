// FormPilot Content Script for Google Forms
// Extracts questions (including images, options, grids, text fields) and fills answers into the DOM.

(() => {
  if (window.__formPilotInitialized) return;
  window.__formPilotInitialized = true;

  // Maps question ID (e.g. "q_0") to its live DOM metadata for the latest scan
  const questionRegistry = new Map();
  let floatingRoot = null;
  let isBusy = false;

  // Listen for messages from popup.js
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return false;

    if (message.type === 'PING') {
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'SCAN_FORM') {
      extractFormQuestions()
        .then((data) => sendResponse({ ok: true, data }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (message.type === 'FILL_FORM') {
      runAutoFill(message.extraContext || '')
        .then((result) => sendResponse({ ok: true, result }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (message.type === 'APPLY_ANSWERS') {
      applyAnswersToForm(message.answers || [])
        .then((result) => sendResponse({ ok: true, result }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (message.type === 'SET_FLOATING_BUTTON_VISIBILITY') {
      if (message.visible) {
        ensureFloatingWidget();
      } else {
        removeFloatingWidget();
      }
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  // Initialize optional floating widget based on stored settings
  chrome.runtime.sendMessage({ type: 'GET_SETTINGS' }, (resp) => {
    if (chrome.runtime.lastError) return;
    if (resp?.ok && resp.settings?.showPageButton !== false) {
      ensureFloatingWidget();
    }
  });

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function cleanText(str) {
    return (str || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function normalizeForMatch(str) {
    return cleanText(str).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isRelevantQuestionImage(img) {
    if (!img) return false;
    const src = img.currentSrc || img.src || '';
    if (!src) return false;
    // Skip Google UI icons / sprites / tiny badges
    if (src.includes('gstatic.com/images') || src.endsWith('.svg')) return false;
    const rect = img.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && rect.width < 28 && rect.height < 28) return false;
    if (img.naturalWidth > 0 && img.naturalHeight > 0 && img.naturalWidth < 28 && img.naturalHeight < 28) {
      return false;
    }
    return true;
  }

  function getImageRecord(img, source, optionIndex) {
    const url = img.currentSrc || img.src;
    return {
      url,
      alt: cleanText(img.alt || ''),
      source,
      ...(optionIndex !== undefined ? { optionIndex } : {})
    };
  }

  function getFormMetadata() {
    const titleEl =
      document.querySelector('[role="heading"][aria-level="1"]') ||
      document.querySelector('.F9yp7e');
    const formTitle = cleanText(titleEl ? titleEl.innerText : document.title);

    let formDescription = '';
    const headerCard = titleEl ? titleEl.closest('div[role="listitem"], div.N0gd6, div.m7w29c') : null;
    if (headerCard) {
      const descEl = headerCard.querySelector('.cBGGJ, [jsname="bN97Pc"]');
      if (descEl) formDescription = cleanText(descEl.innerText);
    }
    return { formTitle, formDescription };
  }

  /**
   * Extracts question title and optional helper description from a listitem block.
   */
  function extractTitleAndDescription(item) {
    const heading = item.querySelector('[role="heading"]');
    let title = '';
    let required = false;

    if (heading) {
      const clone = heading.cloneNode(true);
      const reqSpan = clone.querySelector('[aria-label*="Required"], .vnumgf');
      if (reqSpan) {
        required = true;
        reqSpan.remove();
      }
      title = cleanText(clone.innerText || clone.textContent);
      if (title.endsWith('*')) {
        required = true;
        title = title.slice(0, -1).trim();
      }
    }

    if (!required && item.querySelector('[aria-required="true"]')) {
      required = true;
    }

    // Look for description text directly associated with the heading
    let description = '';
    const descCandidates = item.querySelectorAll('.gubaDc, .M4DNQ, [id^="i.desc"]');
    for (const el of descCandidates) {
      if (heading && heading.contains(el)) continue;
      const txt = cleanText(el.innerText);
      if (txt && txt !== title) {
        description = txt;
        break;
      }
    }

    return { title, description, required };
  }

  /**
   * Extracts option label text without leaking nested descriptions or hidden control text.
   */
  function extractChoiceLabel(controlEl) {
    const aria = cleanText(controlEl.getAttribute('aria-label') || '');
    const dataVal = cleanText(controlEl.getAttribute('data-value') || controlEl.getAttribute('data-answer-value') || '');
    if (dataVal === '__other_option__') {
      return { label: 'Other', isOther: true };
    }

    // Walk up briefly to the option row wrapper to find visible label text
    const row =
      controlEl.closest('label') ||
      controlEl.closest('.docssharedWizToggleLabeledContainer') ||
      controlEl.closest('[role="presentation"]')?.parentElement ||
      controlEl.parentElement;

    let labelText = '';
    if (row) {
      const clone = row.cloneNode(true);
      clone.querySelectorAll('input, textarea').forEach((n) => n.remove());
      labelText = cleanText(clone.innerText || clone.textContent);
    }

    const finalLabel = labelText || aria || (dataVal && dataVal !== '__other_option__' ? dataVal : '');
    const isOther = /^other\b:?$/i.test(finalLabel);
    return { label: finalLabel, isOther };
  }

  /**
   * Finds the "Other" text input inside a choice question if one exists.
   */
  function findOtherTextInput(item) {
    const otherControl = item.querySelector('[data-value="__other_option__"], [data-answer-value="__other_option__"]');
    if (otherControl) {
      const row = otherControl.closest('.docssharedWizToggleLabeledContainer, .nWQGrd, .eBFwI, div[class]');
      if (row) {
        const input = row.parentElement?.querySelector('input[type="text"], input:not([type])');
        if (input && isVisible(input)) return input;
      }
    }
    const candidates = Array.from(item.querySelectorAll('input[type="text"], input:not([type])'));
    return candidates.find((inp) => /other/i.test(inp.getAttribute('aria-label') || '') && isVisible(inp)) || null;
  }

  /**
   * Reads dropdown options. If options are not yet rendered inside the DOM,
   * briefly opens the listbox, reads them, and closes it.
   */
  async function extractDropdownOptions(item, listbox) {
    const readOptionsFromElements = (optEls) => {
      const results = [];
      for (const opt of optEls) {
        const val = cleanText(opt.getAttribute('data-value') || '');
        const label = cleanText(opt.innerText || opt.textContent || opt.getAttribute('aria-label') || '');
        if (!label) continue;
        // Skip Google Forms' default placeholder item ("Choose")
        if (!val && /^choose$/i.test(label)) continue;
        results.push({ label, dataValue: val, isOther: false });
      }
      return results;
    };

    // First try options already inside the listbox DOM
    let optionEls = Array.from(listbox.querySelectorAll('[role="option"]'));
    let parsed = readOptionsFromElements(optionEls);
    if (parsed.length > 0) {
      return parsed.map((o, idx) => ({ index: idx, ...o }));
    }

    // Otherwise open the listbox temporarily to inspect the portal options
    listbox.scrollIntoView({ block: 'center', behavior: 'instant' });
    listbox.click();
    await sleep(220);

    // Portal options usually appear inside [role="listbox"] or floating .OA0qNb menu
    const popupListboxes = Array.from(document.querySelectorAll('[role="listbox"] [role="option"], .OA0qNb [role="option"]'))
      .filter((el) => isVisible(el));
    parsed = readOptionsFromElements(popupListboxes);

    // Close dropdown cleanly without changing selection
    const escapeEvt = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true });
    (document.activeElement || listbox).dispatchEvent(escapeEvt);
    document.dispatchEvent(escapeEvt);
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur();
    }
    await sleep(120);

    return parsed.map((o, idx) => ({ index: idx, ...o }));
  }

  /**
   * Scans the current Google Form page and builds normalized question objects.
   */
  async function extractFormQuestions() {
    questionRegistry.clear();
    const { formTitle, formDescription } = getFormMetadata();
    const listItems = Array.from(document.querySelectorAll('form div[role="listitem"], div[role="list"] > div[role="listitem"]'));
    // Deduplicate nested listitems if any
    const topItems = listItems.filter((el) => !el.parentElement?.closest('div[role="listitem"]'));

    const questions = [];
    let pendingImages = [];
    let qCounter = 0;

    for (const item of topItems) {
      if (!isVisible(item)) continue;

      const radios = Array.from(item.querySelectorAll('[role="radio"]')).filter(isVisible);
      const checkboxes = Array.from(item.querySelectorAll('[role="checkbox"]')).filter(isVisible);
      const listboxes = Array.from(item.querySelectorAll('[role="listbox"]')).filter(isVisible);
      const textareas = Array.from(item.querySelectorAll('textarea')).filter(isVisible);
      const otherInput = findOtherTextInput(item);
      const textInputs = Array.from(
        item.querySelectorAll(
          'input[type="text"], input[type="email"], input[type="url"], input[type="number"], input[type="tel"], input[type="date"], input[type="time"], input:not([type])'
        )
      ).filter((inp) => isVisible(inp) && inp !== otherInput);

      const hasInteractive =
        radios.length > 0 ||
        checkboxes.length > 0 ||
        listboxes.length > 0 ||
        textareas.length > 0 ||
        textInputs.length > 0;

      // Standalone image block above a question: attach to the next question
      if (!hasInteractive) {
        const blockImgs = Array.from(item.querySelectorAll('img')).filter(isRelevantQuestionImage);
        if (blockImgs.length > 0) {
          const blockCaption = cleanText(item.innerText);
          for (const img of blockImgs) {
            const rec = getImageRecord(img, 'preceding_block');
            if (blockCaption && !rec.alt) rec.alt = blockCaption;
            pendingImages.push(rec);
          }
        }
        continue;
      }

      const id = `q_${qCounter++}`;
      const { title, description, required } = extractTitleAndDescription(item);

      // Collect images inside this question block (separating option images vs question images)
      const images = [...pendingImages];
      pendingImages = [];

      const seenUrls = new Set(images.map((i) => i.url));
      const allImgsInItem = Array.from(item.querySelectorAll('img')).filter(isRelevantQuestionImage);

      let type = null;
      let options = [];
      let rows = [];
      let columns = [];
      let scaleLabels = null;
      let domRef = { item, type: null };

      const radioGroups = Array.from(item.querySelectorAll('[role="radiogroup"]')).filter(isVisible);
      const checkboxGroups = Array.from(item.querySelectorAll('[role="group"]')).filter((g) => {
        return isVisible(g) && g.querySelectorAll('[role="checkbox"]').length > 1;
      });

      if (radioGroups.length > 1) {
        // Multiple Choice Grid
        type = 'grid_radio';
        const parsedGrid = parseGridQuestion(item, radioGroups, '[role="radio"]');
        rows = parsedGrid.rows;
        columns = parsedGrid.columns;
        domRef = { item, type, rowControls: parsedGrid.rowControls };
      } else if (checkboxGroups.length > 1) {
        // Checkbox Grid
        type = 'grid_checkbox';
        const parsedGrid = parseGridQuestion(item, checkboxGroups, '[role="checkbox"]');
        rows = parsedGrid.rows;
        columns = parsedGrid.columns;
        domRef = { item, type, rowControls: parsedGrid.rowControls };
      } else if (radios.length > 0) {
        options = radios.map((r, idx) => {
          const info = extractChoiceLabel(r);
          return { index: idx, label: info.label, isOther: info.isOther };
        });

        // Detect Linear Scale (all labels are consecutive numbers like 1..5 or 0..10)
        const allNumeric =
          options.length >= 2 &&
          options.every((o) => /^-?\d+$/.test(o.label));
        if (allNumeric) {
          type = 'linear_scale';
          const endpointEls = Array.from(item.querySelectorAll('.Zki2Ve, .gZ8Ypd'))
            .map((el) => cleanText(el.innerText))
            .filter(Boolean);
          if (endpointEls.length >= 2) {
            scaleLabels = { low: endpointEls[0], high: endpointEls[endpointEls.length - 1] };
          }
        } else {
          type = 'multiple_choice';
        }

        domRef = { item, type, controls: radios, otherInput };

        // Map any images inside option containers
        radios.forEach((r, idx) => {
          const optContainer = r.closest('.docssharedWizToggleLabeledContainer, .nWQGrd, label') || r.parentElement;
          if (!optContainer) return;
          for (const img of Array.from(optContainer.querySelectorAll('img')).filter(isRelevantQuestionImage)) {
            const url = img.currentSrc || img.src;
            if (!seenUrls.has(url)) {
              seenUrls.add(url);
              images.push(getImageRecord(img, 'option', idx));
            }
          }
        });
      } else if (checkboxes.length > 0) {
        type = 'checkboxes';
        options = checkboxes.map((c, idx) => {
          const info = extractChoiceLabel(c);
          return { index: idx, label: info.label, isOther: info.isOther };
        });
        domRef = { item, type, controls: checkboxes, otherInput };

        checkboxes.forEach((c, idx) => {
          const optContainer = c.closest('.docssharedWizToggleLabeledContainer, .eBFwI, label') || c.parentElement;
          if (!optContainer) return;
          for (const img of Array.from(optContainer.querySelectorAll('img')).filter(isRelevantQuestionImage)) {
            const url = img.currentSrc || img.src;
            if (!seenUrls.has(url)) {
              seenUrls.add(url);
              images.push(getImageRecord(img, 'option', idx));
            }
          }
        });
      } else if (listboxes.length > 0) {
        type = 'dropdown';
        const listbox = listboxes[0];
        options = await extractDropdownOptions(item, listbox);
        domRef = { item, type, listbox };
      } else if (textareas.length > 0) {
        type = 'long_text';
        domRef = { item, type, inputEl: textareas[0] };
      } else if (textInputs.length > 0) {
        type = 'short_text';
        const primaryInput = textInputs[0];
        const inputType = primaryInput.getAttribute('type') || 'text';
        domRef = { item, type, inputEl: primaryInput, allInputs: textInputs };
        if (inputType !== 'text' && !description) {
          // Provide input type hint so AI formats e.g. date/email/number cleanly
        }
      }

      if (!type) continue;

      // Add remaining question-level images not already attributed to options
      for (const img of allImgsInItem) {
        const url = img.currentSrc || img.src;
        if (!seenUrls.has(url)) {
          seenUrls.add(url);
          images.push(getImageRecord(img, 'question'));
        }
      }

      let effectiveDesc = description;
      if (type === 'short_text' && domRef.inputEl) {
        const inpType = (domRef.inputEl.getAttribute('type') || 'text').toLowerCase();
        if (inpType === 'date') effectiveDesc = [effectiveDesc, 'Expected format: YYYY-MM-DD'].filter(Boolean).join(' ');
        if (inpType === 'time') effectiveDesc = [effectiveDesc, 'Expected format: HH:MM (24h)'].filter(Boolean).join(' ');
        if (inpType === 'email') effectiveDesc = [effectiveDesc, 'Expected format: valid email address'].filter(Boolean).join(' ');
      }

      questionRegistry.set(id, domRef);
      questions.push({
        id,
        type,
        title: title || `Question ${qCounter}`,
        description: effectiveDesc,
        required,
        options,
        rows,
        columns,
        scaleLabels,
        images
      });
    }

    return { formTitle, formDescription, questions };
  }

  function parseGridQuestion(item, rowGroups, controlSelector) {
    const columnHeaderEls = Array.from(item.querySelectorAll('.ssX1Bd .V4d7Ke, [role="columnheader"]'));
    let columns = columnHeaderEls.map((el) => cleanText(el.innerText)).filter(Boolean);

    const rows = [];
    const rowControls = [];

    rowGroups.forEach((group, rIdx) => {
      const controls = Array.from(group.querySelectorAll(controlSelector)).filter(isVisible);
      let rowLabel = cleanText(group.getAttribute('aria-label') || '');
      if (!rowLabel) {
        const rowContainer = group.closest('.lLfZXe, [role="row"]') || group.parentElement;
        const labelEl = rowContainer?.querySelector('.V4d7Ke, [role="rowheader"]');
        if (labelEl) rowLabel = cleanText(labelEl.innerText);
      }

      // Fallback column extraction from control aria-label / data-value if header wasn't found
      if (columns.length === 0 && controls.length > 0) {
        columns = controls.map((c, cIdx) => {
          const dv = cleanText(c.getAttribute('data-value') || '');
          if (dv) return dv;
          const al = cleanText(c.getAttribute('aria-label') || '');
          const parts = al.split(/,\s*response\s*/i);
          return parts.length > 1 ? cleanText(parts[parts.length - 1]) : `Column ${cIdx + 1}`;
        });
      }

      rows.push({ index: rIdx, label: rowLabel || `Row ${rIdx + 1}` });
      rowControls.push(controls);
    });

    return { rows, columns, rowControls };
  }

  /**
   * Orchestrates scanning, sending to background AI, and applying returned answers.
   */
  async function runAutoFill(extraContext = '') {
    if (isBusy) {
      throw new Error('FormPilot is already processing this form.');
    }
    isBusy = true;
    setFloatingState('busy', 'Scanning form...');

    try {
      const formData = await extractFormQuestions();
      if (!formData.questions.length) {
        throw new Error('No questions detected on this Google Form page.');
      }

      const imageCount = formData.questions.reduce((acc, q) => acc + (q.images?.length || 0), 0);
      setFloatingState(
        'busy',
        imageCount > 0
          ? `Analyzing ${formData.questions.length} questions & ${imageCount} image(s)...`
          : `Generating answers for ${formData.questions.length} questions...`
      );

      const aiResponse = await chrome.runtime.sendMessage({
        type: 'ANSWER_QUESTIONS',
        payload: {
          ...formData,
          extraContext
        }
      });

      if (!aiResponse?.ok) {
        throw new Error(aiResponse?.error || 'Failed to get answers from AI.');
      }

      setFloatingState('busy', 'Filling form fields...');
      const fillResult = await applyAnswersToForm(aiResponse.answers);

      const summary = `Filled ${fillResult.filledCount}/${formData.questions.length} question(s)`;
      setFloatingState('done', `${summary}. Review before submitting!`);
      return {
        ...fillResult,
        totalQuestions: formData.questions.length,
        imagesProcessed: aiResponse.imagesProcessed || 0
      };
    } catch (err) {
      setFloatingState('error', err.message || 'Auto-fill failed');
      throw err;
    } finally {
      isBusy = false;
    }
  }

  /**
   * Applies AI answers back into Google Forms DOM controls.
   */
  async function applyAnswersToForm(answers) {
    let filledCount = 0;
    const details = [];

    for (const ans of answers) {
      const ref = questionRegistry.get(ans.id);
      if (!ref) continue;

      let success = false;
      try {
        switch (ref.type) {
          case 'short_text':
          case 'long_text': {
            const text = ans.textAnswer ?? ans.answer ?? '';
            if (text !== '' && ref.inputEl) {
              success = await fillTextField(ref.inputEl, String(text));
            }
            break;
          }
          case 'multiple_choice':
          case 'linear_scale': {
            success = await fillSingleChoice(ref, ans);
            break;
          }
          case 'checkboxes': {
            success = await fillCheckboxes(ref, ans);
            break;
          }
          case 'dropdown': {
            success = await fillDropdown(ref, ans);
            break;
          }
          case 'grid_radio': {
            success = await fillGrid(ref, ans, false);
            break;
          }
          case 'grid_checkbox': {
            success = await fillGrid(ref, ans, true);
            break;
          }
          default:
            break;
        }
      } catch (err) {
        details.push({ id: ans.id, ok: false, error: err.message });
      }

      if (success) {
        filledCount += 1;
        markCardFeedback(ref.item, 'filled');
        details.push({ id: ans.id, ok: true });
      } else {
        markCardFeedback(ref.item, 'skipped');
      }
    }

    return { filledCount, details };
  }

  async function fillTextField(el, text) {
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    await sleep(60);
    el.focus();

    const proto =
      el.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;

    if (nativeSetter) {
      nativeSetter.call(el, text);
    } else {
      el.value = text;
    }

    el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }));
    el.dispatchEvent(new Event('change', { bubbles: true }));

    // Fallback via execCommand if framework didn't register native setter
    if (el.value !== text) {
      el.select?.();
      document.execCommand('insertText', false, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    el.dispatchEvent(new Event('blur', { bubbles: true }));
    await sleep(40);
    return el.value === text || Boolean(el.value);
  }

  function findMatchingControlIndex(controls, selectedIndex, selectedLabel) {
    if (
      typeof selectedIndex === 'number' &&
      Number.isInteger(selectedIndex) &&
      selectedIndex >= 0 &&
      selectedIndex < controls.length
    ) {
      return selectedIndex;
    }
    if (!selectedLabel) return -1;

    const target = normalizeForMatch(selectedLabel);
    const labels = controls.map((c) => normalizeForMatch(extractChoiceLabel(c).label));

    let idx = labels.findIndex((l) => l === target);
    if (idx !== -1) return idx;

    idx = labels.findIndex((l) => l.includes(target) || target.includes(l));
    return idx;
  }

  async function fillSingleChoice(ref, ans) {
    const idx = findMatchingControlIndex(ref.controls, ans.selectedIndex, ans.selectedLabel);
    if (idx === -1) return false;

    const targetControl = ref.controls[idx];
    targetControl.scrollIntoView({ block: 'center', behavior: 'smooth' });
    await sleep(60);

    if (targetControl.getAttribute('aria-checked') !== 'true') {
      targetControl.click();
      await sleep(60);
    }

    const choiceInfo = extractChoiceLabel(targetControl);
    if (choiceInfo.isOther && ans.otherText && ref.otherInput) {
      await fillTextField(ref.otherInput, String(ans.otherText));
    }
    return true;
  }

  async function fillCheckboxes(ref, ans) {
    const chosenIndices = new Set();

    if (Array.isArray(ans.selectedIndices)) {
      for (const idx of ans.selectedIndices) {
        if (Number.isInteger(idx) && idx >= 0 && idx < ref.controls.length) {
          chosenIndices.add(idx);
        }
      }
    }

    if (chosenIndices.size === 0 && Array.isArray(ans.selectedLabels)) {
      for (const lbl of ans.selectedLabels) {
        const matched = findMatchingControlIndex(ref.controls, -1, lbl);
        if (matched !== -1) chosenIndices.add(matched);
      }
    }

    if (chosenIndices.size === 0) return false;

    for (let i = 0; i < ref.controls.length; i++) {
      const ctrl = ref.controls[i];
      const shouldCheck = chosenIndices.has(i);
      const isChecked = ctrl.getAttribute('aria-checked') === 'true';

      if (shouldCheck !== isChecked) {
        ctrl.scrollIntoView({ block: 'center', behavior: 'smooth' });
        await sleep(45);
        ctrl.click();
        await sleep(45);
      }

      if (shouldCheck) {
        const choiceInfo = extractChoiceLabel(ctrl);
        if (choiceInfo.isOther && ans.otherText && ref.otherInput) {
          await fillTextField(ref.otherInput, String(ans.otherText));
        }
      }
    }

    return true;
  }

  async function fillDropdown(ref, ans) {
    const listbox = ref.listbox;
    if (!listbox) return false;

    listbox.scrollIntoView({ block: 'center', behavior: 'smooth' });
    await sleep(60);
    listbox.click();

    // Wait for visible options in portal
    let visibleOptions = [];
    for (let attempt = 0; attempt < 12; attempt++) {
      await sleep(60);
      const candidates = Array.from(
        document.querySelectorAll('[role="listbox"] [role="option"], .OA0qNb [role="option"]')
      ).filter((el) => {
        if (!isVisible(el)) return false;
        const val = cleanText(el.getAttribute('data-value') || '');
        const txt = cleanText(el.innerText || el.textContent || '');
        if (!txt) return false;
        if (!val && /^choose$/i.test(txt)) return false;
        return true;
      });
      if (candidates.length > 0) {
        visibleOptions = candidates;
        break;
      }
    }

    if (!visibleOptions.length) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      return false;
    }

    let matchIdx = -1;
    if (
      typeof ans.selectedIndex === 'number' &&
      ans.selectedIndex >= 0 &&
      ans.selectedIndex < visibleOptions.length
    ) {
      matchIdx = ans.selectedIndex;
    } else if (ans.selectedLabel) {
      const target = normalizeForMatch(ans.selectedLabel);
      const labels = visibleOptions.map((o) => normalizeForMatch(o.innerText || o.textContent || ''));
      matchIdx = labels.findIndex((l) => l === target);
      if (matchIdx === -1) {
        matchIdx = labels.findIndex((l) => l.includes(target) || target.includes(l));
      }
    }

    if (matchIdx === -1) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      return false;
    }

    visibleOptions[matchIdx].click();
    await sleep(140);
    return true;
  }

  async function fillGrid(ref, ans, isCheckbox) {
    if (!Array.isArray(ans.gridAnswers) || !ref.rowControls?.length) return false;
    let anyFilled = false;

    for (const rowAns of ans.gridAnswers) {
      const rIdx = rowAns.rowIndex;
      if (!Number.isInteger(rIdx) || rIdx < 0 || rIdx >= ref.rowControls.length) continue;
      const controls = ref.rowControls[rIdx];
      const colIndices = Array.isArray(rowAns.selectedColumnIndices) ? rowAns.selectedColumnIndices : [];
      const chosenSet = new Set(colIndices.filter((c) => Number.isInteger(c) && c >= 0 && c < controls.length));

      if (chosenSet.size === 0) continue;

      for (let cIdx = 0; cIdx < controls.length; cIdx++) {
        const ctrl = controls[cIdx];
        const shouldSelect = chosenSet.has(cIdx);
        const isSelected = ctrl.getAttribute('aria-checked') === 'true';

        if (isCheckbox) {
          if (shouldSelect !== isSelected) {
            ctrl.click();
            await sleep(35);
            anyFilled = true;
          }
        } else if (shouldSelect && !isSelected) {
          ctrl.click();
          await sleep(35);
          anyFilled = true;
        } else if (shouldSelect && isSelected) {
          anyFilled = true;
        }
      }
    }

    return anyFilled;
  }

  function markCardFeedback(item, status) {
    if (!item) return;
    item.classList.remove('fp-card-filled', 'fp-card-skipped');
    item.classList.add(status === 'filled' ? 'fp-card-filled' : 'fp-card-skipped');
  }

  function ensureFloatingWidget() {
    if (floatingRoot && floatingRoot.isConnected) return;
    if (!document.body) return;

    floatingRoot = document.createElement('div');
    floatingRoot.id = 'fp-floating-widget';
    floatingRoot.innerHTML = `
      <div class="fp-toast" id="fp-toast" hidden></div>
      <button type="button" class="fp-fab" id="fp-fab" title="Auto-fill this Google Form with FormPilot">
        <span class="fp-fab-icon">✦</span>
        <span class="fp-fab-label">Fill Form</span>
      </button>
    `;
    document.body.appendChild(floatingRoot);

    const btn = floatingRoot.querySelector('#fp-fab');
    btn.addEventListener('click', async () => {
      if (isBusy) return;
      try {
        const resp = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
        const settings = resp?.settings;
        if (!hasConfiguredApiKey(settings)) {
          const saved = await promptForApiKeyModal(settings);
          if (!saved) return;
        }
        await runAutoFill();
      } catch (err) {
        if (/api key/i.test(err?.message || '')) {
          const resp = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' }).catch(() => null);
          const saved = await promptForApiKeyModal(resp?.settings);
          if (saved) {
            runAutoFill().catch(() => {});
          }
        }
      }
    });
  }

  function hasConfiguredApiKey(settings) {
    if (!settings) return false;
    if (settings.provider === 'gemini') {
      return Boolean(settings.geminiApiKey && settings.geminiApiKey.trim());
    }
    const isLocal = /localhost|127\.0\.0\.1/.test(settings.openaiBaseUrl || '');
    return isLocal || Boolean(settings.openaiApiKey && settings.openaiApiKey.trim());
  }

  function promptForApiKeyModal(currentSettings) {
    return new Promise((resolve) => {
      const existing = document.getElementById('fp-key-modal-backdrop');
      if (existing) existing.remove();

      const provider = currentSettings?.provider || 'gemini';
      const existingKey =
        provider === 'gemini'
          ? currentSettings?.geminiApiKey || ''
          : currentSettings?.openaiApiKey || '';

      const backdrop = document.createElement('div');
      backdrop.id = 'fp-key-modal-backdrop';
      backdrop.className = 'fp-modal-backdrop';
      backdrop.innerHTML = `
        <div class="fp-modal" role="dialog" aria-modal="true" aria-labelledby="fp-modal-title">
          <div class="fp-modal-head">
            <h2 id="fp-modal-title">✦ Enter AI API Key</h2>
            <button type="button" class="fp-modal-close" id="fp-modal-close" aria-label="Close">✕</button>
          </div>
          <p class="fp-modal-desc">
            FormPilot needs an API key to read form questions & images and fill answers. Your key is stored locally in your browser.
          </p>
          <label class="fp-modal-label" for="fp-modal-provider">AI Provider</label>
          <select id="fp-modal-provider" class="fp-modal-input">
            <option value="gemini">Google Gemini (Recommended)</option>
            <option value="openai">OpenAI / OpenAI-Compatible</option>
          </select>
          <label class="fp-modal-label" for="fp-modal-key">API Key</label>
          <input id="fp-modal-key" class="fp-modal-input" type="password" placeholder="Paste your API key (AIza... or sk-...)" autocomplete="off" />
          <div id="fp-modal-err" class="fp-modal-err" hidden></div>
          <div class="fp-modal-actions">
            <button type="button" class="fp-modal-btn-sec" id="fp-modal-options">More Settings</button>
            <button type="button" class="fp-modal-btn-pri" id="fp-modal-save">Save & Fill Form</button>
          </div>
        </div>
      `;

      document.body.appendChild(backdrop);

      const providerSel = backdrop.querySelector('#fp-modal-provider');
      const keyInput = backdrop.querySelector('#fp-modal-key');
      const errBox = backdrop.querySelector('#fp-modal-err');
      const closeBtn = backdrop.querySelector('#fp-modal-close');
      const optionsBtn = backdrop.querySelector('#fp-modal-options');
      const saveBtn = backdrop.querySelector('#fp-modal-save');

      providerSel.value = provider;
      keyInput.value = existingKey;
      keyInput.focus();

      const cleanup = (result) => {
        backdrop.remove();
        resolve(result);
      };

      closeBtn.addEventListener('click', () => cleanup(false));
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) cleanup(false);
      });

      optionsBtn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS' });
        cleanup(false);
      });

      const handleSave = async () => {
        const chosenProvider = providerSel.value;
        const enteredKey = keyInput.value.trim();
        if (!enteredKey) {
          errBox.hidden = false;
          errBox.textContent = 'Please enter a valid API key.';
          keyInput.focus();
          return;
        }

        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving...';

        const update = { provider: chosenProvider };
        if (chosenProvider === 'gemini') {
          update.geminiApiKey = enteredKey;
        } else {
          update.openaiApiKey = enteredKey;
        }

        const resp = await chrome.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings: update });
        if (!resp?.ok) {
          errBox.hidden = false;
          errBox.textContent = resp?.error || 'Could not save API key.';
          saveBtn.disabled = false;
          saveBtn.textContent = 'Save & Fill Form';
          return;
        }
        cleanup(true);
      };

      saveBtn.addEventListener('click', handleSave);
      keyInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') handleSave();
      });
    });
  }

  function removeFloatingWidget() {
    if (floatingRoot && floatingRoot.isConnected) {
      floatingRoot.remove();
    }
    floatingRoot = null;
  }

  let toastTimer = null;
  function setFloatingState(state, text) {
    if (!floatingRoot) return;
    const btn = floatingRoot.querySelector('#fp-fab');
    const label = floatingRoot.querySelector('.fp-fab-label');
    const toast = floatingRoot.querySelector('#fp-toast');

    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }

    if (state === 'busy') {
      btn.disabled = true;
      btn.classList.add('fp-fab-busy');
      label.textContent = 'Filling...';
    } else {
      btn.disabled = false;
      btn.classList.remove('fp-fab-busy');
      label.textContent = 'Fill Form';
    }

    if (text) {
      toast.hidden = false;
      toast.textContent = text;
      toast.className = `fp-toast fp-toast-${state}`;
      if (state === 'done' || state === 'error') {
        toastTimer = setTimeout(() => {
          if (toast) toast.hidden = true;
        }, 5500);
      }
    }
  }
})();
